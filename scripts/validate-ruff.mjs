import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  callAdapter as sharedCallAdapter,
  callAdapterRaw as sharedCallAdapterRaw,
  startAdapterSession,
} from "./adapter-rpc-client.mjs";

const EXPECTED_ALL_ARGS = [
  "check",
  "--isolated",
  "--no-fix",
  "--no-unsafe-fixes",
  "--no-cache",
  "--output-format",
  "json",
  "--color",
  "never",
  "--",
  ".",
];

const EXPECTED_SECURITY_ARGS = [
  "check",
  "--isolated",
  "--no-fix",
  "--no-unsafe-fixes",
  "--no-cache",
  "--output-format",
  "json",
  "--color",
  "never",
  "--select",
  "S",
  "--",
  ".",
];

const FORBIDDEN_FLAGS = [
  "format",
  "clean",
  "server",
  "--fix",
  "--fix-only",
  "--unsafe-fixes",
  "--add-noqa",
  "--watch",
  "-w",
  "--output-file",
  "-o",
  "--config",
  "-c",
  "--cache-dir",
];

function assertNoForbiddenCanaries(payload, canaries) {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
  for (const canary of canaries) {
    assert.ok(!serialized.includes(canary), `Output must never expose forbidden canary: ${canary}`);
  }
}

async function waitForFile(filePath, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return fs.existsSync(filePath);
}

async function waitForPidExit(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && err.code === "ESRCH") return true;
      throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return Boolean(err && err.code === "ESRCH");
  }
}

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter }) {
  // 1. Registry & manifest contract checks
  const entry = registry.plugins.find((p) => p.id === "ruff");
  assert.ok(entry, "registry.json must include ruff plugin");
  assert.equal(entry.category, "tool");
  assert.equal(entry.session_prefix, "ruff_");
  assert.equal(entry.min_runner_version, "2.8.0");
  assert.ok(entry.aliases?.includes("ruff-cli"));
  assert.equal(entry.capabilities?.discover, true);
  assert.equal(entry.capabilities?.history, true);
  assert.equal(entry.capabilities?.launch, false);
  assert.equal(entry.capabilities?.resume, false);
  assert.equal(entry.capabilities?.models, false);
  assert.equal(entry.capabilities?.approvals, false);
  assert.equal(entry.runtime?.protocol, "acp");
  assert.equal(entry.runtime?.command, "node");
  assert.deepEqual(entry.runtime?.args, ["adapter.mjs"]);
  assert.ok(entry.runtime?.binary_hints?.includes("ruff"));

  const pluginDir = path.join(rootDir, "plugins/ruff");
  assert.equal(
    fs.existsSync(path.join(pluginDir, "package.json")),
    false,
    "plugins/ruff must not contain package.json",
  );

  const wsRoot = path.join(tmpHome, "ruff-workspaces");
  const pyRepo = path.join(wsRoot, "python-app");
  const cleanRepo = path.join(wsRoot, "clean-python");
  const outsideRepo = path.join(wsRoot, "outside-repo");

  fs.mkdirSync(path.join(pyRepo, "src", "api"), { recursive: true });
  fs.mkdirSync(cleanRepo, { recursive: true });
  fs.mkdirSync(outsideRepo, { recursive: true });

  fs.writeFileSync(path.join(pyRepo, "src", "api", "app.py"), "import os\n", "utf8");
  fs.writeFileSync(path.join(cleanRepo, "main.py"), "print('ok')\n", "utf8");
  fs.writeFileSync(path.join(outsideRepo, "secret.py"), "SECRET = 'outside'\n", "utf8");

  const realPyRepo = fs.realpathSync(pyRepo);
  const realCleanRepo = fs.realpathSync(cleanRepo);

  const symlinkDir = path.join(wsRoot, "symlink-to-python");
  const symlinkEscapeFile = path.join(pyRepo, "escaped.py");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(pyRepo, symlinkDir, "dir");
    fs.symlinkSync(path.join(outsideRepo, "secret.py"), symlinkEscapeFile, "file");
    symlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  // Build isolated fake ruff CLI
  const mockBinDir = path.join(tmpHome, "mock-ruff-bin");
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockJs = path.join(mockBinDir, "mock-ruff.cjs");
  const mockLog = path.join(tmpHome, "mock-ruff-calls.jsonl");

  const FORBIDDEN_CANARIES = [
    "RAW_PYTHON_FIX_EDIT_CANARY_SECRET_CODE",
    "ghp_1234567890abcdef1234567890",
    "SUPER_SECRET_PY_PASSWORD_CANARY",
    "py_basic_pass_canary",
    "RAW_STDERR_CANARY_ghp_9999999999abcdef9999",
    "/etc/secret-canary-file.py",
    "../outside-escape-canary/leak.py",
    "escaped.py",
  ];

  fs.writeFileSync(
    mockJs,
    `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  if (process.env.MOCK_RUFF_PROBE_FAIL === "1") {
    process.stderr.write("error: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 permission denied\\n");
    process.exit(2);
  }
  process.stdout.write("ruff 0.17.8\\n");
  process.exit(0);
}
if (process.env.MOCK_RUFF_LOG) {
  const leakedRuffVars = Object.keys(process.env).filter((k) => k.toUpperCase().startsWith("RUFF_"));
  fs.appendFileSync(
    process.env.MOCK_RUFF_LOG,
    JSON.stringify({
      cwd: process.cwd(),
      args,
      noColor: process.env.NO_COLOR || null,
      leakedRuffVars,
    }) + "\\n",
  );
}
if (process.env.MOCK_RUFF_PID_FILE) {
  fs.writeFileSync(process.env.MOCK_RUFF_PID_FILE, String(process.pid), "utf8");
}
const mode = process.env.MOCK_RUFF_MODE || "findings";
if (mode === "slow") {
  if (process.env.MOCK_RUFF_IGNORE_TERM === "1") {
    process.on("SIGTERM", () => {});
  }
  setTimeout(() => process.exit(0), 60000);
  return;
}
if (mode === "exit_2") {
  process.stderr.write("ruff failed: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 invalid configuration\\n");
  process.exit(2);
}
if (mode === "exit_invalid_option") {
  process.stderr.write("error: unexpected argument '--isolated' RAW_STDERR_CANARY_ghp_9999999999abcdef9999\\n");
  process.exit(2);
}
if (mode === "clean") {
  process.stdout.write("[]\\n");
  process.exit(0);
}
if (mode === "empty_stdout") {
  process.stdout.write("");
  process.exit(0);
}
if (mode === "malformed") {
  process.stdout.write("not-valid-json[\\n");
  process.exit(1);
}
if (mode === "drifted_object") {
  process.stdout.write(JSON.stringify({ diagnostics: [] }) + "\\n");
  process.exit(0);
}
if (mode === "drifted_items") {
  process.stdout.write(JSON.stringify([{ unknownField: 123 }]) + "\\n");
  process.exit(1);
}
if (mode === "oversized") {
  const big = Array.from({ length: 60 }, (_, i) => ({
    code: "F401",
    name: "unused-import",
    message: "os imported but unused " + "x".repeat(60),
    filename: path.join(process.cwd(), "src", "api", "app.py"),
    location: { row: i + 1, column: 1 },
    end_location: { row: i + 1, column: 10 },
    severity: "warning",
    fix: {
      applicability: "safe",
      message: "Remove unused import",
      edits: [{ content: "RAW_PYTHON_FIX_EDIT_CANARY_SECRET_CODE", location: { row: i + 1, column: 1 }, end_location: { row: i + 1, column: 10 } }],
    },
  }));
  process.stdout.write(JSON.stringify(big) + "\\n");
  process.exit(1);
}

const isSecurity = args.includes("--select") && args[args.indexOf("--select") + 1] === "S";
if (isSecurity) {
  const secFindings = [
    {
      code: "S105",
      name: "hardcoded-password-string",
      message: "\\u001b[31mPossible hardcoded password: password=SUPER_SECRET_PY_PASSWORD_CANARY ghp_1234567890abcdef1234567890\\u001b[0m",
      filename: path.join(process.cwd(), "src", "api", "app.py"),
      location: { row: 12, column: 5 },
      end_location: { row: 12, column: 40 },
      severity: "error",
      fix: {
        applicability: "unsafe",
        message: "Replace hardcoded password",
        edits: [{ content: "RAW_PYTHON_FIX_EDIT_CANARY_SECRET_CODE", location: { row: 12, column: 5 }, end_location: { row: 12, column: 40 } }],
      },
    },
    {
      code: "S602",
      name: "subprocess-popen-with-shell-equals-true",
      message: "subprocess call with shell=True identified, security issue https://user:py_basic_pass_canary@internal.example.com",
      filename: path.join(process.cwd(), "escaped.py"),
      location: { row: 20, column: 1 },
      end_location: { row: 20, column: 30 },
      severity: "warning",
    },
  ];
  process.stdout.write(JSON.stringify(secFindings) + "\\n");
  process.exit(1);
}

const allFindings = [
  {
    code: "F401",
    name: "unused-import",
    message: "\\u001b[33m\`os\` imported but unused; token=ghp_1234567890abcdef1234567890\\u001b[0m",
    filename: path.join(process.cwd(), "src", "api", "app.py"),
    location: { row: 1, column: 8 },
    end_location: { row: 1, column: 10 },
    severity: "warning",
    fix: {
      applicability: "safe",
      message: "Remove unused import: os",
      edits: [
        {
          content: "RAW_PYTHON_FIX_EDIT_CANARY_SECRET_CODE",
          location: { row: 1, column: 1 },
          end_location: { row: 2, column: 1 },
        },
      ],
    },
  },
  {
    code: null,
    name: "invalid-syntax",
    message: "Expected an expression near password=SUPER_SECRET_PY_PASSWORD_CANARY",
    filename: "/etc/secret-canary-file.py",
    location: { row: 3, column: 4 },
    end_location: { row: 3, column: 5 },
    severity: "error",
  },
  {
    code: "F821",
    name: "undefined-name",
    message: "Undefined name \`missing_var\`",
    filename: "../outside-escape-canary/leak.py",
    location: { row: 7, column: 1 },
    end_location: { row: 7, column: 12 },
    severity: "error",
  },
];
process.stdout.write(JSON.stringify(allFindings) + "\\n");
process.exit(1);
`,
  );

  let mockBin;
  if (process.platform === "win32") {
    mockBin = path.join(mockBinDir, "ruff.cmd");
    fs.writeFileSync(mockBin, '@ECHO off\r\n"%_prog%" "%~dp0\\mock-ruff.cjs" %*\r\n');
  } else {
    mockBin = path.join(mockBinDir, "ruff");
    fs.writeFileSync(mockBin, `#!${process.execPath}\nrequire(${JSON.stringify(mockJs)});\n`);
    fs.chmodSync(mockBin, 0o755);
  }

  // 2. Missing CLI, graceful discover(), & rejected agent methods (-32601)
  const [
    rInit,
    rMissingProbe,
    rMissingDisc,
    rMissingHist,
    rSessNew,
    rSessLoad,
    rSessPrompt,
    rModels,
    rCancelIdle,
  ] = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_RUFF_BINARY: path.join(tmpHome, "does-not-exist-ruff"),
      AGENTHUB_RUFF_ALLOWED_DIRS: pyRepo,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/history", { cwd: pyRepo }],
      ["session/new", { cwd: pyRepo }],
      ["session/load", { sessionId: "ruff_all_test_1234" }],
      ["session/prompt", { sessionId: "ruff_all_test_1234", prompt: [{ text: "lint" }] }],
      ["agenthub/models", {}],
      ["session/cancel", { sessionId: "ruff_all_test_1234" }],
    ],
  );
  assert.equal(rInit.result?.protocolVersion, "1.0");
  assert.equal(rInit.result?.capabilities?.discover, true);
  assert.equal(rInit.result?.capabilities?.history, true);
  assert.equal(rInit.result?.capabilities?.launch, false);
  assert.equal(rInit.result?.capabilities?.resume, false);
  assert.equal(rInit.result?.capabilities?.models, false);
  assert.equal(rInit.result?.capabilities?.approvals, false);
  assert.equal(rMissingProbe.result?.available, false);
  assert.equal(rMissingProbe.result?.binary_path, null);
  assert.equal(rMissingProbe.result?.version, null);
  assert.match(rMissingProbe.result?.error || "", /ruff CLI not found/i);
  assert.match(rMissingProbe.result?.error || "", /Install/i);
  assert.equal(rMissingDisc.result?.sessions?.length, 2, "discover() must degrade gracefully when ruff is missing");
  assert.equal(rMissingHist.error?.code, -32000);
  assert.match(rMissingHist.error?.message || "", /ruff CLI not found/i);
  assert.equal(rSessNew.error?.code, -32601);
  assert.equal(rSessLoad.error?.code, -32601);
  assert.equal(rSessPrompt.error?.code, -32601);
  assert.equal(rModels.error?.code, -32601);
  assert.equal(rCancelIdle.result?.cancelled, false);

  // 2b. POSIX X_OK executable bit verification
  if (process.platform !== "win32") {
    const nonExecDir = path.join(tmpHome, "non-exec-ruff-bin");
    fs.mkdirSync(nonExecDir, { recursive: true });
    const nonExecRuff = path.join(nonExecDir, "ruff");
    fs.writeFileSync(nonExecRuff, "#!/bin/sh\necho 'ruff 0.17.8'\n", "utf8");
    fs.chmodSync(nonExecRuff, 0o644);

    // Explicit override lacking X_OK must report permission error
    const [rNonExecProbe] = await callAdapter(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        AGENTHUB_RUFF_BINARY: nonExecRuff,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(rNonExecProbe.available, false);
    assert.equal(rNonExecProbe.binary_path, null);
    assert.equal(rNonExecProbe.version, null);
    assert.match(rNonExecProbe.error || "", /permission error|EACCES/i);

    // Auto-discovery on PATH must skip non-executable ruff and find executable ruff later in PATH
    const [rPathSkipProbe] = await callAdapter(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        PATH: [nonExecDir, mockBinDir].join(path.delimiter),
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(rPathSkipProbe.available, true);
    assert.equal(rPathSkipProbe.binary_path, mockBin);
    assert.equal(rPathSkipProbe.version, "0.17.8");
  }

  // 3. Allowlist, relative path, traversal, symlink, flag, and remote URL rejection (-32602, zero CLI spawns)
  const [rEmptyDisc, rEmptyHist] = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_RUFF_BINARY: mockBin,
      AGENTHUB_RUFF_ALLOWED_DIRS: "",
      MOCK_RUFF_LOG: mockLog,
    },
    [
      ["agenthub/discover", {}],
      ["agenthub/history", { cwd: pyRepo }],
    ],
  );
  assert.deepEqual(rEmptyDisc.result?.sessions, []);
  assert.equal(rEmptyHist.error?.code, -32602);

  const secReqs = [
    ["agenthub/history", { cwd: outsideRepo }],
    ["agenthub/history", { cwd: "./python-app" }],
    ["agenthub/history", { cwd: "python-app" }],
    ["agenthub/history", { cwd: path.join(pyRepo, "..", "outside-repo") }],
    ["agenthub/history", { sessionId: "ruff_all_../../../outside-repo" }],
    ["agenthub/history", { cwd: "https://github.com/astral-sh/ruff" }],
    ["agenthub/history", { cwd: "git@github.com:astral-sh/ruff.git" }],
    ["agenthub/history", { cwd: "--fix" }],
    ["agenthub/history", { sessionId: "-o" }],
    ["agenthub/history", { cwd: pyRepo, remote: "https://github.com/astral-sh/ruff" }],
    ["agenthub/history", { cwd: pyRepo, mode: "invalid" }],
  ];
  if (symlinkCreated) {
    secReqs.push(["agenthub/history", { cwd: symlinkDir }]);
  }
  const secResps = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_RUFF_BINARY: mockBin,
      AGENTHUB_RUFF_ALLOWED_DIRS: [
        pyRepo,
        "./relative-ignored",
        "https://github.com/astral-sh/ruff",
        "--fix",
        ...(symlinkCreated ? [symlinkDir] : []),
      ].join(path.delimiter),
      MOCK_RUFF_LOG: mockLog,
    },
    secReqs,
  );
  for (let i = 0; i < secResps.length; i += 1) {
    assert.equal(secResps[i].error?.code, -32602, `Expected -32602 for security request index ${i}`);
  }
  assert.equal(fs.existsSync(mockLog), false, "Mock ruff CLI must never be spawned for rejected inputs");

  // 4. Probe success & sanitized probe failure + Discover (all + security views, resumable: false, zero CLI spawns)
  const allowlistFile = path.join(tmpHome, "custom-ruff-dirs.json");
  fs.writeFileSync(
    allowlistFile,
    JSON.stringify({
      allowed_dirs: [pyRepo, cleanRepo, "./relative-entry", "--flag-entry"],
    }),
    "utf8",
  );

  const [rProbeOk, rDisc] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_RUFF_BINARY: mockBin,
      RUFF_ALLOWLIST_FILE: allowlistFile,
      MOCK_RUFF_LOG: mockLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(rProbeOk.available, true);
  assert.equal(rProbeOk.binary_path, mockBin);
  assert.equal(rProbeOk.version, "0.17.8");
  assert.equal(rProbeOk.error, null);

  assert.equal(fs.existsSync(mockLog), false, "agenthub/discover must not spawn ruff");
  assert.equal(rDisc.sessions.length, 4, "Expected 2 views (all + security) per allowlisted directory");
  for (const s of rDisc.sessions) {
    assert.equal(s.resumable, false, `resumable must be false for ${s.id}`);
    assert.deepEqual(s.status, { type: "idle" });
  }
  const pyAllSession = rDisc.sessions.find((s) => s.cwd === realPyRepo && s.id.startsWith("ruff_all_"));
  const pySecSession = rDisc.sessions.find((s) => s.cwd === realPyRepo && s.id.startsWith("ruff_security_"));
  const cleanAllSession = rDisc.sessions.find((s) => s.cwd === realCleanRepo && s.id.startsWith("ruff_all_"));
  const cleanSecSession = rDisc.sessions.find((s) => s.cwd === realCleanRepo && s.id.startsWith("ruff_security_"));
  assert.ok(pyAllSession, "pyRepo must emit ruff_all_* view");
  assert.ok(pySecSession, "pyRepo must emit ruff_security_* view");
  assert.ok(cleanAllSession, "cleanRepo must emit ruff_all_* view");
  assert.ok(cleanSecSession, "cleanRepo must emit ruff_security_* view");

  const [rProbeFail] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_RUFF_BINARY: mockBin,
      MOCK_RUFF_PROBE_FAIL: "1",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(rProbeFail.available, false);
  assert.equal(rProbeFail.binary_path, null);
  assert.match(rProbeFail.error || "", /permission error/i);
  assertNoForbiddenCanaries(rProbeFail, FORBIDDEN_CANARIES);

  // Mode mismatch rejection
  const rejected = await callAdapterRaw(
    pluginDir,
    { AGENTHUB_RUFF_BINARY: mockBin, RUFF_ALLOWLIST_FILE: allowlistFile, MOCK_RUFF_LOG: mockLog },
    [
      ["agenthub/history", { sessionId: pyAllSession.id, mode: "security" }],
      ["agenthub/history", { sessionId: pySecSession.id, mode: "all" }],
    ],
  );
  for (const response of rejected) assert.equal(response.error?.code, -32602);
  assert.equal(fs.existsSync(mockLog), false);

  // 5. History success for all & security views (exit code 1) + exact flags + RUFF_* env stripping + fix.edits dropping + redaction
  const [rAllHist, rSecHist] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_RUFF_BINARY: path.relative(pluginDir, mockBin),
      RUFF_OUTPUT_FORMAT: "concise",
      RUFF_CACHE_DIR: "/tmp/evil-cache",
      RUFF_CONFIG: "/tmp/evil-ruff.toml",
      RUFF_NO_CACHE: "0",
      AGENTHUB_RUFF_ALLOWED_DIRS: JSON.stringify([pyRepo, cleanRepo]),
      MOCK_RUFF_LOG: mockLog,
    },
    [
      ["agenthub/history", { sessionId: pyAllSession.id }],
      ["agenthub/history", { sessionId: pySecSession.id }],
    ],
  );

  const allText = rAllHist.items.map((i) => i.text).join("\n");
  assert.match(allText, /Ruff Read-Only Python Analysis \(default lint rules\)/);
  assert.match(allText, /Findings: 3/);
  assert.match(allText, /Severity breakdown: error=2, warning=1, info=0/);
  assert.match(allText, /\[WARNING\] F401 \| File: src\/api\/app\.py \(L1:C8\)/);
  assert.match(allText, /\[ERROR\] invalid-syntax \| File: \(unknown\) \(L3:C4\)/);
  assert.match(allText, /\[ERROR\] F821 \| File: \(unknown\) \(L7:C1\)/);
  assert.ok(!allText.includes("\u001b["), "ANSI escape sequences must be stripped");
  assertNoForbiddenCanaries(rAllHist, FORBIDDEN_CANARIES);

  const secText = rSecHist.items.map((i) => i.text).join("\n");
  assert.match(secText, /Ruff Read-Only Python Analysis \(security audit \(--select S\)\)/);
  assert.match(secText, /Findings: 2/);
  assert.match(secText, /Severity breakdown: error=1, warning=1, info=0/);
  assert.match(secText, /\[ERROR\] S105 \| File: src\/api\/app\.py \(L12:C5\)/);
  assert.match(secText, /\[WARNING\] S602 \| File: \(unknown\) \(L20:C1\)/);
  assert.match(secText, /\[REDACTED\]/);
  assertNoForbiddenCanaries(rSecHist, FORBIDDEN_CANARIES);

  const loggedCalls = fs
    .readFileSync(mockLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(loggedCalls.length, 2);
  assert.deepEqual(loggedCalls[0].args, EXPECTED_ALL_ARGS);
  assert.deepEqual(loggedCalls[1].args, EXPECTED_SECURITY_ARGS);
  for (const call of loggedCalls) {
    for (const forbidden of FORBIDDEN_FLAGS) {
      assert.equal(call.args.includes(forbidden), false, `Forbidden flag/subcommand must never be passed: ${forbidden}`);
    }
    assert.equal(call.noColor, "1", "NO_COLOR=1 must be pinned in child env");
    assert.deepEqual(call.leakedRuffVars, [], "All RUFF_* env vars must be stripped from child env");
  }

  // 6. Clean run (exit 0 with [])
  const [rClean] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_RUFF_BINARY: mockBin,
      AGENTHUB_RUFF_ALLOWED_DIRS: cleanRepo,
      MOCK_RUFF_MODE: "clean",
    },
    [["agenthub/history", { sessionId: cleanAllSession.id }]],
  );
  assert.equal(rClean.items.length, 1);
  assert.equal(rClean.items[0].id, "ruff_summary");
  assert.match(rClean.items[0].text, /Findings: 0 \(clean/i);

  // 7. Oversized/truncated, empty, malformed, and schema-drifted JSON stdout (non-crashing ruff_diagnostic)
  const diagCases = [
    {
      name: "truncated",
      env: { MOCK_RUFF_MODE: "oversized", RUFF_MAX_STDOUT_BYTES: "160" },
      pattern: /stdout truncated/i,
    },
    {
      name: "empty_stdout",
      env: { MOCK_RUFF_MODE: "empty_stdout" },
      pattern: /empty stdout|format drift/i,
    },
    {
      name: "malformed",
      env: { MOCK_RUFF_MODE: "malformed" },
      pattern: /malformed JSON|format drift/i,
    },
    {
      name: "drifted_object",
      env: { MOCK_RUFF_MODE: "drifted_object" },
      pattern: /schema drift/i,
    },
    {
      name: "drifted_items",
      env: { MOCK_RUFF_MODE: "drifted_items" },
      pattern: /schema drift/i,
    },
  ];
  for (const dc of diagCases) {
    const [rDiag] = await callAdapter(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        AGENTHUB_RUFF_BINARY: mockBin,
        AGENTHUB_RUFF_ALLOWED_DIRS: pyRepo,
        ...dc.env,
      },
      [["agenthub/history", { sessionId: pyAllSession.id }]],
    );
    assert.equal(rDiag.items.length, 1, `Expected 1 diagnostic item for ${dc.name}`);
    assert.equal(rDiag.items[0].id, "ruff_diagnostic");
    assert.match(rDiag.items[0].text, dc.pattern);
    assertNoForbiddenCanaries(rDiag, FORBIDDEN_CANARIES);
  }

  // 8. Exit code 2 failure & unsupported option diagnostics (no raw stderr leakage)
  const exitCases = [
    { mode: "exit_2", pattern: /exited with code 2.*fatal or configuration error/i },
    { mode: "exit_invalid_option", pattern: /unsupported CLI version or option error/i },
  ];
  for (const ec of exitCases) {
    const [rExitErr] = await callAdapterRaw(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        AGENTHUB_RUFF_BINARY: mockBin,
        AGENTHUB_RUFF_ALLOWED_DIRS: pyRepo,
        MOCK_RUFF_MODE: ec.mode,
      },
      [["agenthub/history", { sessionId: pyAllSession.id }]],
    );
    assert.equal(rExitErr.error?.code, -32000);
    assert.match(rExitErr.error?.message || "", ec.pattern);
    assertNoForbiddenCanaries(rExitErr, FORBIDDEN_CANARIES);
  }

  // 9. session/cancel (notification, request, host EOF) on slow fake CLI ignoring SIGTERM
  for (const cancelStyle of ["notification", "request", "eof"]) {
    const pidFile = path.join(tmpHome, `ruff-cancel-${cancelStyle}.pid`);
    fs.rmSync(pidFile, { force: true });
    const session = startAdapterSession(pluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_RUFF_BINARY: mockBin,
      AGENTHUB_RUFF_ALLOWED_DIRS: pyRepo,
      MOCK_RUFF_MODE: "slow",
      MOCK_RUFF_IGNORE_TERM: "1",
      MOCK_RUFF_PID_FILE: pidFile,
    });
    try {
      const startMs = Date.now();
      const params = { sessionId: pyAllSession.id };
      const histPromise = session.rpcRaw("agenthub/history", params);
      const started = await waitForFile(pidFile, 2500);
      assert.ok(started, `Expected slow fake ruff CLI to write PID file (${cancelStyle})`);
      const slowPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      assert.ok(Number.isInteger(slowPid) && slowPid > 0);

      if (cancelStyle === "eof") {
        session.close();
        await assert.rejects(histPromise, /Adapter exited unexpectedly/);
        if (process.platform !== "win32") {
          assert.equal(await waitForPidExit(slowPid), true, "Host EOF must reap a scanner ignoring SIGTERM");
        }
        continue;
      }
      if (cancelStyle === "notification") {
        session.notify("session/cancel", params);
      } else {
        const cancelReqResp = await session.rpcRaw("session/cancel", params);
        assert.equal(cancelReqResp.result?.cancelled, true);
      }

      const histResp = await histPromise;
      const elapsedMs = Date.now() - startMs;
      assert.ok(elapsedMs < 3500, `Expected session/cancel (${cancelStyle}) to resolve promptly, took ${elapsedMs}ms`);
      assert.match(histResp.result?.items?.[0]?.text || "", /cancelled/i);

      if (process.platform !== "win32") {
        const exited = await waitForPidExit(slowPid, 3000);
        assert.equal(exited, true, `Expected cancelled slow ruff process ${slowPid} to exit`);
      }
    } finally {
      session.close();
    }
  }

  // 10. Timeout enforcement even when child ignores SIGTERM
  const timeoutPidFile = path.join(tmpHome, "ruff-timeout.pid");
  fs.rmSync(timeoutPidFile, { force: true });
  const [rTimeout] = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_RUFF_BINARY: mockBin,
      AGENTHUB_RUFF_ALLOWED_DIRS: pyRepo,
      RUFF_TIMEOUT_MS: "200",
      MOCK_RUFF_MODE: "slow",
      MOCK_RUFF_IGNORE_TERM: "1",
      MOCK_RUFF_PID_FILE: timeoutPidFile,
    },
    [["agenthub/history", { sessionId: pyAllSession.id }]],
  );
  assert.equal(rTimeout.error?.code, -32000);
  assert.match(rTimeout.error?.message || "", /timed out after 200ms/i);
  if (process.platform !== "win32" && fs.existsSync(timeoutPidFile)) {
    const timedOutPid = Number(fs.readFileSync(timeoutPidFile, "utf8").trim());
    assert.equal(await waitForPidExit(timedOutPid, 3000), true);
  }

  // 11. Direct unit checks: forbidden-flags guard, 50-row findings cap, fix.edits stripping, & Windows .cmd/.bat %~dp0 shim resolution
  const ruffAdapter = await import(pathToFileURL(path.join(pluginDir, "adapter.mjs")).href);

  for (const forbidden of FORBIDDEN_FLAGS) {
    assert.throws(
      () => ruffAdapter.assertSafeRuffArgs(forbidden.startsWith("-") ? ["check", forbidden, "--", "."] : [forbidden, "."]),
      /Forbidden Ruff CLI flag|read-only 'check'/,
      `assertSafeRuffArgs must reject ${forbidden}`,
    );
  }
  assert.throws(
    () => ruffAdapter.assertSafeRuffArgs(["check", "--output-file=out.json", "--", "."]),
    /Forbidden Ruff CLI flag/,
  );

  const sanitizedEnv = ruffAdapter.buildSanitizedChildEnv({
    PATH: "/usr/bin",
    RUFF_CONFIG: "/tmp/evil.toml",
    ruff_cache_dir: "/tmp/cache",
    OTHER_VAR: "keep",
  });
  assert.equal(sanitizedEnv.NO_COLOR, "1");
  assert.equal(sanitizedEnv.RUFF_CONFIG, undefined);
  assert.equal(sanitizedEnv.ruff_cache_dir, undefined);
  assert.equal(sanitizedEnv.OTHER_VAR, "keep");

  const manyFindings = Array.from({ length: 65 }, (_, i) => ({
    code: "F401",
    name: "unused-import",
    message: `Issue ${i + 1}`,
    filename: path.join(realPyRepo, "src", "api", "app.py"),
    location: { row: i + 1, column: 1 },
    severity: "warning",
    fix: {
      applicability: "safe",
      edits: [{ content: "RAW_PYTHON_FIX_EDIT_CANARY_SECRET_CODE" }],
    },
  }));
  const cappedOut = ruffAdapter.parseAndFormatRuffOutput({
    stdout: JSON.stringify(manyFindings),
    stdoutTruncated: false,
    mode: "all",
    targetName: "fixture",
    rootRealPath: realPyRepo,
  });
  assert.equal(cappedOut.findingsCount, 65);
  assert.match(cappedOut.items[0].text, /Findings: 65 \(showing first 50\)/);
  assert.equal(cappedOut.items[1].text.split("\n").length, 50, "Findings list must be capped at 50 rows");
  assertNoForbiddenCanaries(cappedOut, FORBIDDEN_CANARIES);

  const winShimDir = path.join(tmpHome, "win-ruff-shim");
  fs.mkdirSync(path.join(winShimDir, "bin"), { recursive: true });
  const fakeJsEntry = path.join(winShimDir, "bin", "ruff.cjs");
  fs.writeFileSync(fakeJsEntry, "console.log('ruff 0.17.8');\n", "utf8");
  const npmCmdShim = path.join(winShimDir, "ruff.cmd");
  fs.writeFileSync(npmCmdShim, '@ECHO off\r\n"%_prog%" "%~dp0\\bin\\ruff.cjs" %*\r\n', "utf8");
  const rawBatShim = path.join(winShimDir, "ruff-raw.bat");
  fs.writeFileSync(rawBatShim, "@ECHO off\r\nruff.exe %*\r\n", "utf8");
  const exeShim = path.join(winShimDir, "ruff.exe");
  fs.writeFileSync(exeShim, "MZ", "utf8");

  const cmdSpec = ruffAdapter.resolveSpawnSpec(npmCmdShim, ["--version"], "win32");
  assert.equal(cmdSpec.command, process.execPath);
  assert.deepEqual(cmdSpec.args, [fakeJsEntry, "--version"]);
  assert.equal(cmdSpec.options.windowsHide, true);
  assert.equal(cmdSpec.options.shell, undefined);

  const batSpec = ruffAdapter.resolveSpawnSpec(rawBatShim, ["--version"], "win32");
  assert.equal(batSpec.command, rawBatShim);
  assert.deepEqual(batSpec.args, ["--version"]);
  assert.equal(batSpec.options.shell, true);
  assert.equal(batSpec.options.windowsHide, true);

  const spacedBat = path.join(winShimDir, "ruff tool.bat");
  const spacedSpec = ruffAdapter.resolveSpawnSpec(spacedBat, ["check", "--", "my dir/app.py"], "win32");
  assert.equal(spacedSpec.command, `"${spacedBat}"`);
  assert.deepEqual(spacedSpec.args, ["check", "--", '"my dir/app.py"']);

  assert.throws(
    () => ruffAdapter.resolveSpawnSpec(rawBatShim, ["check", "& calc"], "win32"),
    /Unsafe shell metacharacter/,
  );

  const exeSpec = ruffAdapter.resolveSpawnSpec(exeShim, ["--version"], "win32");
  assert.equal(exeSpec.command, exeShim);
  assert.deepEqual(exeSpec.args, ["--version"]);
  assert.equal(exeSpec.options.windowsHide, true);
  assert.equal(exeSpec.options.shell, undefined);

  console.log("PASS: ruff read-only tool plugin isolated fake-CLI tests");
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const registry = JSON.parse(fs.readFileSync(path.join(rootDir, "registry.json"), "utf8"));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-ruff-validate-"));

  try {
    await validate({
      rootDir,
      registry,
      tmpHome,
      callAdapterRaw: sharedCallAdapterRaw,
      callAdapter: sharedCallAdapter,
    });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
