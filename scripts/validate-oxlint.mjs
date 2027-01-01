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

const FORBIDDEN_FLAGS = [
  "--fix",
  "--fix-suggestions",
  "--fix-dangerously",
  "--init",
  "--suppress-all",
  "--prune-suppressions",
  "--lsp",
  "--type-aware",
  "--type-check",
  "--type-check-only",
  "--print-config",
];

const STRIPPED_ENV_SAMPLES = {
  OXLINT_CONFIG: "/tmp/evil-oxlint.json",
  OXLINT_FORMAT: "github",
  OXC_CONFIG: "/tmp/evil-oxc.json",
  VP_VERSION: "1.0.0",
  GITHUB_ACTIONS: "true",
  AI_AGENT: "1",
  CLAUDECODE: "1",
  GEMINI_CLI: "1",
  CODEX_SANDBOX: "1",
  CURSOR_AGENT: "1",
  OPENCODE: "1",
  COPILOT_CLI: "1",
  JUNIE_SESSION: "1",
  REPL_ID: "repl-123",
};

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
  const entry = registry.plugins.find((p) => p.id === "oxlint");
  assert.ok(entry, "registry.json must include oxlint plugin");
  assert.equal(entry.category, "tool");
  assert.equal(entry.session_prefix, "oxlint_");
  assert.equal(entry.min_runner_version, "2.8.0");
  assert.ok(entry.aliases?.includes("oxlint-cli"));
  assert.equal(entry.capabilities?.discover, true);
  assert.equal(entry.capabilities?.history, true);
  assert.equal(entry.capabilities?.launch, false);
  assert.equal(entry.capabilities?.resume, false);
  assert.equal(entry.capabilities?.models, false);
  assert.equal(entry.capabilities?.approvals, false);
  assert.equal(entry.runtime?.protocol, "acp");
  assert.equal(entry.runtime?.command, "node");
  assert.deepEqual(entry.runtime?.args, ["adapter.mjs"]);
  assert.ok(entry.runtime?.binary_hints?.includes("oxlint"));

  const pluginDir = path.join(rootDir, "plugins/oxlint");
  const wsRoot = path.join(tmpHome, "oxlint-workspaces");
  const jsRepo = path.join(wsRoot, "js-project");
  const emptyRepo = path.join(wsRoot, "empty-project");
  const outsideRepo = path.join(wsRoot, "outside-repo");
  const capRepo = path.join(wsRoot, "cap-project");

  fs.mkdirSync(path.join(jsRepo, "src", "ui"), { recursive: true });
  fs.mkdirSync(path.join(jsRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(jsRepo, ".jj"), { recursive: true });
  fs.mkdirSync(path.join(jsRepo, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(jsRepo, "dist"), { recursive: true });
  fs.mkdirSync(path.join(jsRepo, "build"), { recursive: true });
  // Deeply nested directory beyond MAX_DISCOVERY_DEPTH (depth 7)
  fs.mkdirSync(path.join(jsRepo, "d1", "d2", "d3", "d4", "d5", "d6", "d7"), { recursive: true });
  fs.mkdirSync(path.join(emptyRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(emptyRepo, ".jj"), { recursive: true });
  fs.mkdirSync(path.join(emptyRepo, "node_modules"), { recursive: true });
  fs.mkdirSync(path.join(emptyRepo, "dist"), { recursive: true });
  fs.mkdirSync(outsideRepo, { recursive: true });
  fs.mkdirSync(capRepo, { recursive: true });

  // Populate jsRepo with all 8 supported JS/TS extensions + excluded paths/files
  fs.writeFileSync(path.join(jsRepo, "index.js"), "const x = 1;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "mod.mjs"), "export const a = 1;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "legacy.cjs"), "module.exports = 1;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "src", "ui", "App.jsx"), "export const App = () => null;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "src", "main.ts"), "export const v: number = 1;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "src", "types.mts"), "export type Id = string;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "src", "compat.cts"), "export const ok = true;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "src", "ui", "View.tsx"), "export const View = () => <div />;\n", "utf8");
  // Untrusted repo config that must never be loaded
  fs.writeFileSync(path.join(jsRepo, "oxlint.config.ts"), "throw new Error('UNTRUSTED_CONFIG_EXECUTED');\n", "utf8");
  // Note: oxlint.config.ts is itself a .ts file so it may be linted as a source file, never executed as config
  // Excluded dirs/files:
  fs.writeFileSync(path.join(jsRepo, ".git", "hook.js"), "const g = 1;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, ".jj", "state.js"), "const j = 1;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "node_modules", "pkg", "index.js"), "const n = 1;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "dist", "bundle.js"), "const d = 1;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "build", "out.js"), "const b = 1;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "vendor.min.js"), "var a=1;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "src", "bundle.min.mjs"), "export var b=1;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "d1", "d2", "d3", "d4", "d5", "d6", "d7", "deep.ts"), "export const z = 1;\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "README.md"), "# not js\n", "utf8");
  fs.writeFileSync(path.join(jsRepo, "oversized.js"), "// " + "a".repeat(520 * 1024) + "\n", "utf8");
  fs.writeFileSync(path.join(outsideRepo, "secret.ts"), "export const secret = 'outside';\n", "utf8");

  // Populate emptyRepo with only excluded/non-JS/minified/oversized files
  fs.writeFileSync(path.join(emptyRepo, "README.txt"), "no js or ts files\n", "utf8");
  fs.writeFileSync(path.join(emptyRepo, ".git", "a.js"), "const a = 1;\n", "utf8");
  fs.writeFileSync(path.join(emptyRepo, ".jj", "b.ts"), "const b = 1;\n", "utf8");
  fs.writeFileSync(path.join(emptyRepo, "node_modules", "c.js"), "const c = 1;\n", "utf8");
  fs.writeFileSync(path.join(emptyRepo, "dist", "d.js"), "const d = 1;\n", "utf8");
  fs.writeFileSync(path.join(emptyRepo, "app.min.js"), "var a=1;\n", "utf8");
  fs.writeFileSync(path.join(emptyRepo, "too-big.ts"), "// " + "x".repeat(530 * 1024) + "\n", "utf8");

  // Populate capRepo with 210 TS files to verify 200-file cap
  for (let i = 0; i < 210; i += 1) {
    const name = `file_${String(i).padStart(3, "0")}.ts`;
    fs.writeFileSync(path.join(capRepo, name), "export const n = 1;\n", "utf8");
  }

  const realJsRepo = fs.realpathSync(jsRepo);
  const realEmptyRepo = fs.realpathSync(emptyRepo);

  const symlinkDir = path.join(wsRoot, "symlink-to-js");
  const symlinkEscapeFile = path.join(jsRepo, "escape.ts");
  const emptySymlinkFile = path.join(emptyRepo, "linked.js");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(jsRepo, symlinkDir, "dir");
    fs.symlinkSync(path.join(outsideRepo, "secret.ts"), symlinkEscapeFile, "file");
    fs.symlinkSync(path.join(outsideRepo, "secret.ts"), emptySymlinkFile, "file");
    symlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  // Build isolated fake oxlint CLI
  const mockBinDir = path.join(tmpHome, "mock-oxlint-bin");
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockJs = path.join(mockBinDir, "mock-oxlint.cjs");
  const mockLog = path.join(tmpHome, "mock-oxlint-calls.jsonl");

  const FORBIDDEN_CANARIES = [
    "ghp_1234567890abcdef1234567890",
    "SUPER_SECRET_MSG_CANARY",
    "SUPER_SECRET_HELP_CANARY",
    "SUPER_SECRET_NOTE_CANARY",
    "SUPER_SECRET_LABEL_CANARY",
    "oxlint_basic_pass_canary",
    "RAW_STDERR_CANARY_ghp_9999999999abcdef9999",
    "/etc/secret-canary-file.ts",
    "../outside-escape-canary/secret.js",
  ];

  fs.writeFileSync(
    mockJs,
    `const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  if (process.env.MOCK_OXLINT_PROBE_FAIL === "1") {
    process.stderr.write("fatal: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 permission denied\\n");
    process.exit(2);
  }
  process.stdout.write("Version: 1.100.0\\n");
  process.exit(0);
}
const configIdx = args.indexOf("--config");
const configPath = configIdx !== -1 ? args[configIdx + 1] : null;
let configExists = false;
let configContent = null;
let configMode = null;
if (configPath) {
  try {
    configExists = fs.existsSync(configPath);
    if (configExists) {
      configContent = fs.readFileSync(configPath, "utf8").trim();
      configMode = fs.statSync(configPath).mode & 0o777;
    }
  } catch {}
}
if (process.env.MOCK_OXLINT_CONFIG_PATH_FILE && configPath) {
  fs.writeFileSync(process.env.MOCK_OXLINT_CONFIG_PATH_FILE, configPath, "utf8");
}
if (process.env.MOCK_OXLINT_LOG) {
  const leakedVars = Object.keys(process.env).filter((k) => {
    const u = k.toUpperCase();
    return (
      u.startsWith("OXLINT_") ||
      u.startsWith("OXC_") ||
      u.startsWith("CODEX_") ||
      u.startsWith("JUNIE_") ||
      [
        "VP_VERSION",
        "GITHUB_ACTIONS",
        "AI_AGENT",
        "CLAUDECODE",
        "GEMINI_CLI",
        "CURSOR_AGENT",
        "OPENCODE",
        "COPILOT_CLI",
        "REPL_ID",
      ].includes(u)
    );
  });
  fs.appendFileSync(
    process.env.MOCK_OXLINT_LOG,
    JSON.stringify({
      cwd: process.cwd(),
      args,
      configPath,
      configExists,
      configContent,
      configMode,
      noColor: process.env.NO_COLOR || null,
      leakedVars,
    }) + "\\n",
  );
}
if (process.env.MOCK_OXLINT_PID_FILE) {
  fs.writeFileSync(process.env.MOCK_OXLINT_PID_FILE, String(process.pid), "utf8");
}
const mode = process.env.MOCK_OXLINT_MODE || "findings_exit1";
if (mode === "slow") {
  if (process.env.MOCK_OXLINT_IGNORE_TERM === "1") {
    process.on("SIGTERM", () => {});
  }
  setTimeout(() => process.exit(0), 60000);
  return;
}
if (mode === "exit_1_no_json") {
  process.stderr.write("error: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 invalid configuration\\n");
  process.stdout.write("not json at all\\n");
  process.exit(1);
}
if (mode === "exit_1_empty") {
  process.stderr.write("error: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 runtime failure\\n");
  process.exit(1);
}
if (mode === "exit_invalid_option") {
  process.stderr.write("error: unknown flag --disable-nested-config RAW_STDERR_CANARY_ghp_9999999999abcdef9999\\n");
  process.exit(2);
}
if (mode === "clean") {
  process.stdout.write(JSON.stringify({
    diagnostics: [],
    number_of_files: 8,
    number_of_rules: 98,
    threads_count: 4,
    start_time: 0.01,
  }) + "\\n");
  process.exit(0);
}
if (mode === "malformed") {
  process.stdout.write("not-valid-json{\\n");
  process.exit(0);
}
if (mode === "drifted_array") {
  process.stdout.write(JSON.stringify([{ message: "wrong shape" }]) + "\\n");
  process.exit(0);
}
if (mode === "drifted_object") {
  process.stdout.write(JSON.stringify({ issues: [] }) + "\\n");
  process.exit(0);
}
if (mode === "drifted_items") {
  process.stdout.write(JSON.stringify({ diagnostics: [{ unknownField: 123 }] }) + "\\n");
  process.exit(0);
}
if (mode === "oversized") {
  const big = Array.from({ length: 60 }, (_, i) => ({
    message: "Unused variable " + "x".repeat(60),
    code: "eslint(no-unused-vars)",
    severity: "warning",
    filename: "src/main.ts",
    labels: [{ label: "declared here", span: { offset: i * 10, length: 4, line: i + 1, column: 1 } }],
  }));
  process.stdout.write(JSON.stringify({ diagnostics: big, number_of_files: 1 }) + "\\n");
  process.exit(1);
}
const isStrict = args.includes("-W") && args.includes("suspicious") && args.includes("perf");
const diagnostics = [
  {
    message: "\\u001b[31mUnexpected token near TOKEN=SUPER_SECRET_MSG_CANARY ghp_1234567890abcdef1234567890 https://user:oxlint_basic_pass_canary@registry.example.com\\u001b[0m",
    code: "eslint(no-debugger)",
    severity: "error",
    help: "\\u001b[33mRemove password=SUPER_SECRET_HELP_CANARY before commit\\u001b[0m",
    note: "Found secret=SUPER_SECRET_NOTE_CANARY in expression",
    filename: "src/main.ts",
    labels: [
      {
        label: "\\u001b[36mapi_key=SUPER_SECRET_LABEL_CANARY\\u001b[0m",
        span: { offset: 12, length: 8, line: 4, column: 3 },
      },
    ],
  },
  {
    message: "Variable 'x' is declared but never used.",
    code: "eslint(no-unused-vars)",
    severity: "warning",
    filename: "index.js",
    labels: [{ label: "declared here", span: { offset: 6, length: 1, line: 1, column: 7 } }],
  },
  {
    message: "Unsafe path check 1.",
    code: "eslint(no-unused-vars)",
    severity: "warning",
    filename: "/etc/secret-canary-file.ts",
    labels: [{ span: { offset: 0, length: 1, line: 2, column: 1 } }],
  },
  {
    message: "Unsafe path check 2.",
    code: "oxc(bad-comparison-sequence)",
    severity: "advice",
    filename: "../outside-escape-canary/secret.js",
    labels: [{ span: { offset: 0, length: 1, line: 3, column: 1 } }],
  },
];
if (isStrict) {
  diagnostics.push({
    message: "Avoid spread inside accumulator in reduce.",
    code: "oxc(no-accumulating-spread)",
    severity: "warning",
    filename: "src/ui/View.tsx",
    labels: [{ label: "spread here", span: { offset: 10, length: 6, line: 8, column: 5 } }],
  });
}
process.stdout.write(JSON.stringify({
  diagnostics,
  number_of_files: 8,
  number_of_rules: isStrict ? 180 : 98,
  threads_count: 4,
  start_time: 0.015,
}) + "\\n");
process.exit(1);
`,
  );

  let mockBin;
  if (process.platform === "win32") {
    mockBin = path.join(mockBinDir, "oxlint.cmd");
    fs.writeFileSync(mockBin, '@ECHO off\r\n"%_prog%" "%dp0%\\mock-oxlint.cjs" %*\r\n');
  } else {
    mockBin = path.join(mockBinDir, "oxlint");
    fs.writeFileSync(mockBin, `#!${process.execPath}\nrequire(${JSON.stringify(mockJs)});\n`);
    fs.chmodSync(mockBin, 0o755);
  }

  // 2. Missing CLI & rejected agent methods (-32601)
  const [
    rInit,
    rMissingProbe,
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
      OXLINT_BINARY: path.join(tmpHome, "does-not-exist-oxlint"),
      OXLINT_ALLOWED_DIRS: jsRepo,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/history", { cwd: jsRepo }],
      ["session/new", { cwd: jsRepo }],
      ["session/load", { sessionId: "oxlint_default_test_1234" }],
      ["session/prompt", { sessionId: "oxlint_default_test_1234", prompt: [{ text: "lint" }] }],
      ["agenthub/models", {}],
      ["session/cancel", { sessionId: "oxlint_default_test_1234" }],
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
  assert.match(rMissingProbe.result?.error || "", /oxlint CLI not found/i);
  assert.match(rMissingProbe.result?.error || "", /Install/i);
  assert.equal(rMissingHist.error?.code, -32000);
  assert.match(rMissingHist.error?.message || "", /oxlint CLI not found/i);
  assert.equal(rSessNew.error?.code, -32601);
  assert.equal(rSessLoad.error?.code, -32601);
  assert.equal(rSessPrompt.error?.code, -32601);
  assert.equal(rModels.error?.code, -32601);
  assert.equal(rCancelIdle.result?.cancelled, false);

  // 3. Allowlist, relative path, traversal, symlink, flag, and remote URL rejection (-32602, zero CLI spawns)
  const [rEmptyDisc, rEmptyHist] = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OXLINT_BINARY: mockBin,
      OXLINT_ALLOWED_DIRS: "",
      MOCK_OXLINT_LOG: mockLog,
    },
    [
      ["agenthub/discover", {}],
      ["agenthub/history", { cwd: jsRepo }],
    ],
  );
  assert.deepEqual(rEmptyDisc.result?.sessions, []);
  assert.equal(rEmptyHist.error?.code, -32602);

  const secReqs = [
    ["agenthub/history", { cwd: outsideRepo }],
    ["agenthub/history", { cwd: "./js-project" }],
    ["agenthub/history", { cwd: "js-project" }],
    ["agenthub/history", { cwd: path.join(jsRepo, "..", "outside-repo") }],
    ["agenthub/history", { sessionId: "oxlint_default_../../../outside-repo" }],
    ["agenthub/history", { cwd: "https://github.com/oxc-project/oxc" }],
    ["agenthub/history", { cwd: "git@github.com:oxc-project/oxc.git" }],
    ["agenthub/history", { cwd: "--fix" }],
    ["agenthub/history", { sessionId: "--init" }],
    ["agenthub/history", { cwd: jsRepo, remote: "https://github.com/oxc-project/oxc" }],
    ["agenthub/history", { cwd: jsRepo, url: "https://github.com/oxc-project/oxc" }],
    ["agenthub/history", { cwd: jsRepo, mode: "invalid" }],
  ];
  if (symlinkCreated) {
    secReqs.push(["agenthub/history", { cwd: symlinkDir }]);
  }
  const secResps = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OXLINT_BINARY: mockBin,
      OXLINT_ALLOWED_DIRS: [
        jsRepo,
        "./relative-ignored",
        "https://github.com/oxc-project/oxc",
        "--fix",
        ...(symlinkCreated ? [symlinkDir] : []),
      ].join(path.delimiter),
      MOCK_OXLINT_LOG: mockLog,
    },
    secReqs,
  );
  for (let i = 0; i < secResps.length; i += 1) {
    assert.equal(secResps[i].error?.code, -32602, `Expected -32602 for security request index ${i}`);
  }
  assert.equal(fs.existsSync(mockLog), false, "Mock oxlint CLI must never be spawned for rejected inputs");

  // 4. Probe success & sanitized probe failure + Discover (default + strict views, resumable: false, zero CLI spawns)
  const allowlistFile = path.join(tmpHome, "custom-oxlint-dirs.json");
  fs.writeFileSync(
    allowlistFile,
    JSON.stringify({
      allowed_dirs: [jsRepo, emptyRepo, "./relative-entry", "--flag-entry"],
    }),
    "utf8",
  );

  const [rProbeOk, rDisc] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OXLINT_BINARY: mockBin,
      OXLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_OXLINT_LOG: mockLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(rProbeOk.available, true);
  assert.equal(rProbeOk.binary_path, mockBin);
  assert.equal(rProbeOk.version, "1.100.0");
  assert.equal(rProbeOk.error, null);

  assert.equal(fs.existsSync(mockLog), false, "agenthub/discover must not spawn oxlint");
  assert.equal(rDisc.sessions.length, 4, "Expected 2 views (default + strict) per allowlisted directory");
  for (const s of rDisc.sessions) {
    assert.equal(s.resumable, false, `resumable must be false for ${s.id}`);
    assert.deepEqual(s.status, { type: "idle" });
  }
  const jsDefaultSession = rDisc.sessions.find((s) => s.cwd === realJsRepo && s.id.startsWith("oxlint_default_"));
  const jsStrictSession = rDisc.sessions.find((s) => s.cwd === realJsRepo && s.id.startsWith("oxlint_strict_"));
  const emptyDefaultSession = rDisc.sessions.find((s) => s.cwd === realEmptyRepo && s.id.startsWith("oxlint_default_"));
  const emptyStrictSession = rDisc.sessions.find((s) => s.cwd === realEmptyRepo && s.id.startsWith("oxlint_strict_"));
  assert.ok(jsDefaultSession, "jsRepo must emit oxlint_default_* view");
  assert.ok(jsStrictSession, "jsRepo must emit oxlint_strict_* view");
  assert.ok(emptyDefaultSession, "emptyRepo must emit oxlint_default_* view");
  assert.ok(emptyStrictSession, "emptyRepo must emit oxlint_strict_* view");

  const [rProbeFail] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OXLINT_BINARY: mockBin,
      MOCK_OXLINT_PROBE_FAIL: "1",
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
    { OXLINT_BINARY: mockBin, OXLINT_ALLOWLIST_FILE: allowlistFile, MOCK_OXLINT_LOG: mockLog },
    [
      ["agenthub/history", { sessionId: jsDefaultSession.id, mode: "strict" }],
      ["agenthub/history", { sessionId: jsStrictSession.id, mode: "default" }],
    ],
  );
  for (const response of rejected) assert.equal(response.error?.code, -32602);
  assert.equal(fs.existsSync(mockLog), false);

  // 5. Empty directory (zero matching JS/TS files) returns clean summary WITHOUT spawning oxlint
  const [rZeroFiles] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OXLINT_BINARY: mockBin,
      OXLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_OXLINT_LOG: mockLog,
    },
    [["agenthub/history", { sessionId: emptyDefaultSession.id }]],
  );
  assert.equal(rZeroFiles.items.length, 1);
  assert.equal(rZeroFiles.items[0].id, "oxlint_summary");
  assert.match(rZeroFiles.items[0].text, /Scanned files: 0/i);
  assert.match(rZeroFiles.items[0].text, /no matching JS\/TS files/i);
  assert.equal(fs.existsSync(mockLog), false, "Zero-JS/TS directory must not spawn oxlint");

  // 6. History success for default & strict views (exit 1 with valid JSON) + temp config cleanup + env stripping + redaction
  const [rDefaultHist, rStrictHist] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OXLINT_BINARY: path.relative(pluginDir, mockBin),
      OXLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_OXLINT_LOG: mockLog,
      ...STRIPPED_ENV_SAMPLES,
    },
    [
      ["agenthub/history", { sessionId: jsDefaultSession.id }],
      ["agenthub/history", { sessionId: jsStrictSession.id }],
    ],
  );

  const defaultText = rDefaultHist.items.map((i) => i.text).join("\n");
  assert.match(defaultText, /Oxlint Read-Only JS\/TS Analysis \(default \(correctness\)\)/);
  assert.match(defaultText, /Scanned files: 9 \(1 oversized >512 KiB skipped; 1 dirs skipped beyond depth 6\)/);
  assert.match(defaultText, /Findings: 4/);
  assert.match(defaultText, /Severity breakdown: error=1, warning=2, advice=1/);
  assert.match(defaultText, /Top rules: eslint\(no-unused-vars\) \(2\)/);
  assert.match(defaultText, /\[ERROR\] eslint\(no-debugger\) \| File: src\/main\.ts \(L4:C3\)/);
  assert.match(defaultText, /File: \(unknown\)/);
  assert.ok(!defaultText.includes("\u001b["), "ANSI escape sequences must be stripped");
  assertNoForbiddenCanaries(rDefaultHist, FORBIDDEN_CANARIES);

  const strictText = rStrictHist.items.map((i) => i.text).join("\n");
  assert.match(strictText, /Oxlint Read-Only JS\/TS Analysis \(strict \(correctness \+ suspicious \+ perf\)\)/);
  assert.match(strictText, /Findings: 5/);
  assert.match(strictText, /Severity breakdown: error=1, warning=3, advice=1/);
  assert.match(strictText, /oxc\(no-accumulating-spread\)/);
  assertNoForbiddenCanaries(rStrictHist, FORBIDDEN_CANARIES);

  const loggedCalls = fs
    .readFileSync(mockLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(loggedCalls.length, 2);

  const expectedSourceFiles = [
    "index.js",
    "legacy.cjs",
    "mod.mjs",
    "oxlint.config.ts",
    "src/compat.cts",
    "src/main.ts",
    "src/types.mts",
    "src/ui/App.jsx",
    "src/ui/View.tsx",
  ];

  // Verify default call args and temp config
  const defaultCall = loggedCalls[0];
  assert.ok(defaultCall.configPath, "default scan must pass --config <temp>");
  assert.equal(defaultCall.configExists, true, "temp config must exist during scan");
  assert.equal(defaultCall.configContent, "{}", "temp config must be empty JSON object {}");
  if (process.platform !== "win32") {
    assert.equal(defaultCall.configMode, 0o600, "temp config must have 0o600 permissions");
  }
  assert.equal(fs.existsSync(defaultCall.configPath), false, "temp config must be deleted after default scan");
  assert.deepEqual(defaultCall.args, [
    "--format",
    "json",
    "--disable-nested-config",
    "--config",
    defaultCall.configPath,
    "--no-error-on-unmatched-pattern",
    "--",
    ...expectedSourceFiles,
  ]);

  // Verify strict call args and temp config
  const strictCall = loggedCalls[1];
  assert.ok(strictCall.configPath, "strict scan must pass --config <temp>");
  assert.equal(strictCall.configExists, true, "temp config must exist during strict scan");
  assert.equal(strictCall.configContent, "{}", "temp config must be empty JSON object {}");
  if (process.platform !== "win32") {
    assert.equal(strictCall.configMode, 0o600, "temp config must have 0o600 permissions");
  }
  assert.equal(fs.existsSync(strictCall.configPath), false, "temp config must be deleted after strict scan");
  assert.deepEqual(strictCall.args, [
    "--format",
    "json",
    "--disable-nested-config",
    "--config",
    strictCall.configPath,
    "--no-error-on-unmatched-pattern",
    "-W",
    "suspicious",
    "-W",
    "perf",
    "--",
    ...expectedSourceFiles,
  ]);

  for (const call of loggedCalls) {
    for (const forbidden of FORBIDDEN_FLAGS) {
      assert.equal(call.args.includes(forbidden), false, `Forbidden flag must never be passed: ${forbidden}`);
    }
    assert.equal(call.noColor, "1", "NO_COLOR=1 must be pinned in child env");
    assert.deepEqual(call.leakedVars, [], "All stripped env vars must be absent from child env");
  }

  // 7. Clean run (exit 0 with { diagnostics: [] })
  const [rClean] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OXLINT_BINARY: mockBin,
      OXLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_OXLINT_MODE: "clean",
    },
    [["agenthub/history", { sessionId: jsDefaultSession.id }]],
  );
  assert.equal(rClean.items.length, 1);
  assert.equal(rClean.items[0].id, "oxlint_summary");
  assert.match(rClean.items[0].text, /Findings: 0 \(clean/i);

  // 8. Oversized/truncated, malformed, and schema-drifted JSON stdout (non-crashing oxlint_diagnostic)
  const diagCases = [
    {
      name: "truncated",
      env: { MOCK_OXLINT_MODE: "oversized", OXLINT_MAX_STDOUT_BYTES: "160" },
      pattern: /stdout truncated/i,
    },
    {
      name: "malformed",
      env: { MOCK_OXLINT_MODE: "malformed" },
      pattern: /malformed JSON/i,
    },
    {
      name: "drifted_array",
      env: { MOCK_OXLINT_MODE: "drifted_array" },
      pattern: /schema drift/i,
    },
    {
      name: "drifted_object",
      env: { MOCK_OXLINT_MODE: "drifted_object" },
      pattern: /schema drift/i,
    },
    {
      name: "drifted_items",
      env: { MOCK_OXLINT_MODE: "drifted_items" },
      pattern: /schema drift/i,
    },
  ];
  for (const dc of diagCases) {
    const [rDiag] = await callAdapter(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        OXLINT_BINARY: mockBin,
        OXLINT_ALLOWLIST_FILE: allowlistFile,
        ...dc.env,
      },
      [["agenthub/history", { sessionId: jsDefaultSession.id }]],
    );
    assert.equal(rDiag.items.length, 1, `Expected 1 diagnostic item for ${dc.name}`);
    assert.equal(rDiag.items[0].id, "oxlint_diagnostic");
    assert.match(rDiag.items[0].text, dc.pattern);
    assertNoForbiddenCanaries(rDiag, FORBIDDEN_CANARIES);
  }

  // 9. Exit 1 without valid JSON & other non-zero exit diagnostics (-32000, no raw stderr, temp config cleaned up)
  const exitCases = [
    { mode: "exit_1_no_json", pattern: /configuration or diagnostic error/i },
    { mode: "exit_1_empty", pattern: /diagnostic or runtime error/i },
    { mode: "exit_invalid_option", pattern: /unsupported CLI version or option error/i },
  ];
  for (const ec of exitCases) {
    const cfgRecordFile = path.join(tmpHome, `oxlint-exit-cfg-${ec.mode}.txt`);
    fs.rmSync(cfgRecordFile, { force: true });
    const [rExitErr] = await callAdapterRaw(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        OXLINT_BINARY: mockBin,
        OXLINT_ALLOWLIST_FILE: allowlistFile,
        MOCK_OXLINT_MODE: ec.mode,
        MOCK_OXLINT_CONFIG_PATH_FILE: cfgRecordFile,
      },
      [["agenthub/history", { sessionId: jsDefaultSession.id }]],
    );
    assert.equal(rExitErr.error?.code, -32000);
    assert.match(rExitErr.error?.message || "", ec.pattern);
    assertNoForbiddenCanaries(rExitErr, FORBIDDEN_CANARIES);
    if (fs.existsSync(cfgRecordFile)) {
      const recordedCfg = fs.readFileSync(cfgRecordFile, "utf8").trim();
      assert.equal(fs.existsSync(recordedCfg), false, `temp config must be cleaned up on ${ec.mode}`);
    }
  }

  // 10. session/cancel (notification, request, host EOF) on slow fake CLI ignoring SIGTERM
  for (const cancelStyle of ["notification", "request", "eof"]) {
    const pidFile = path.join(tmpHome, `oxlint-cancel-${cancelStyle}.pid`);
    const cfgFile = path.join(tmpHome, `oxlint-cancel-${cancelStyle}.cfg`);
    fs.rmSync(pidFile, { force: true });
    fs.rmSync(cfgFile, { force: true });
    const session = startAdapterSession(pluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OXLINT_BINARY: mockBin,
      OXLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_OXLINT_MODE: "slow",
      MOCK_OXLINT_IGNORE_TERM: "1",
      MOCK_OXLINT_PID_FILE: pidFile,
      MOCK_OXLINT_CONFIG_PATH_FILE: cfgFile,
    });
    try {
      const startMs = Date.now();
      const params = { sessionId: jsDefaultSession.id };
      const histPromise = session.rpcRaw("agenthub/history", params);
      const started = await waitForFile(pidFile, 2500);
      assert.ok(started, `Expected slow fake oxlint CLI to write PID file (${cancelStyle})`);
      const slowPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      assert.ok(Number.isInteger(slowPid) && slowPid > 0);

      if (cancelStyle === "eof") {
        session.close();
        await assert.rejects(histPromise, /Adapter exited unexpectedly/);
        if (process.platform !== "win32") {
          assert.equal(await waitForPidExit(slowPid), true, "Host EOF must reap a scanner ignoring SIGTERM");
        }
        if (fs.existsSync(cfgFile)) {
          const recordedCfg = fs.readFileSync(cfgFile, "utf8").trim();
          assert.equal(fs.existsSync(recordedCfg), false, "Host EOF must clean up temp config file");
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
        assert.equal(exited, true, `Expected cancelled slow oxlint process ${slowPid} to exit`);
      }
      if (fs.existsSync(cfgFile)) {
        const recordedCfg = fs.readFileSync(cfgFile, "utf8").trim();
        assert.equal(fs.existsSync(recordedCfg), false, `Cancel (${cancelStyle}) must clean up temp config file`);
      }
    } finally {
      session.close();
    }
  }

  // 11. Timeout enforcement even when child ignores SIGTERM
  const timeoutPidFile = path.join(tmpHome, "oxlint-timeout.pid");
  const timeoutCfgFile = path.join(tmpHome, "oxlint-timeout.cfg");
  fs.rmSync(timeoutPidFile, { force: true });
  fs.rmSync(timeoutCfgFile, { force: true });
  const [rTimeout] = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OXLINT_BINARY: mockBin,
      OXLINT_ALLOWLIST_FILE: allowlistFile,
      OXLINT_TIMEOUT_MS: "200",
      MOCK_OXLINT_MODE: "slow",
      MOCK_OXLINT_IGNORE_TERM: "1",
      MOCK_OXLINT_PID_FILE: timeoutPidFile,
      MOCK_OXLINT_CONFIG_PATH_FILE: timeoutCfgFile,
    },
    [["agenthub/history", { sessionId: jsDefaultSession.id }]],
  );
  assert.equal(rTimeout.error?.code, -32000);
  assert.match(rTimeout.error?.message || "", /timed out after 200ms/i);
  if (process.platform !== "win32" && fs.existsSync(timeoutPidFile)) {
    const timedOutPid = Number(fs.readFileSync(timeoutPidFile, "utf8").trim());
    assert.equal(await waitForPidExit(timedOutPid, 3000), true);
  }
  if (fs.existsSync(timeoutCfgFile)) {
    const recordedCfg = fs.readFileSync(timeoutCfgFile, "utf8").trim();
    assert.equal(fs.existsSync(recordedCfg), false, "Timeout must clean up temp config file");
  }

  // 12. Direct unit checks: 200-file preflight cap, 50-row findings cap, & Windows .exe/.cmd/.bat shim resolution
  const oxlintAdapter = await import(pathToFileURL(path.join(pluginDir, "adapter.mjs")).href);

  const capPreflight = oxlintAdapter.discoverJsTsFiles(capRepo);
  assert.equal(capPreflight.files.length, 200, "Preflight discovery must cap at 200 files");
  assert.equal(capPreflight.truncatedByFileCap, true, "Preflight discovery must record truncation when >200 files");

  const manyDiagnostics = Array.from({ length: 65 }, (_, i) => ({
    message: `Issue ${i + 1}`,
    code: "eslint(no-unused-vars)",
    severity: "warning",
    filename: "src/main.ts",
    labels: [{ span: { offset: i, length: 1, line: i + 1, column: 1 } }],
  }));
  const cappedOut = oxlintAdapter.parseAndFormatOxlintOutput({
    stdout: JSON.stringify({ diagnostics: manyDiagnostics }),
    stdoutTruncated: false,
    mode: "default",
    targetName: "fixture",
    scannedFilesCount: 1,
  });
  assert.equal(cappedOut.findingsCount, 65);
  assert.match(cappedOut.items[0].text, /Findings: 65 \(showing first 50\)/);
  assert.equal(cappedOut.items[1].text.split("\n").length, 50, "Findings list must be capped at 50 rows");
  assertNoForbiddenCanaries(cappedOut, FORBIDDEN_CANARIES);

  const winShimDir = path.join(tmpHome, "win-oxlint-shim");
  fs.mkdirSync(path.join(winShimDir, "bin"), { recursive: true });
  const fakeJsEntry = path.join(winShimDir, "bin", "oxlint.cjs");
  fs.writeFileSync(fakeJsEntry, "console.log('Version: 1.100.0');\n", "utf8");
  const npmCmdShim = path.join(winShimDir, "oxlint.cmd");
  fs.writeFileSync(npmCmdShim, '@ECHO off\r\n"%_prog%" "%dp0%\\bin\\oxlint.cjs" %*\r\n', "utf8");
  const rawBatShim = path.join(winShimDir, "oxlint-raw.bat");
  fs.writeFileSync(rawBatShim, "@ECHO off\r\noxlint.exe %*\r\n", "utf8");
  const exeShim = path.join(winShimDir, "oxlint.exe");
  fs.writeFileSync(exeShim, "MZ", "utf8");

  const cmdSpec = oxlintAdapter.resolveSpawnSpec(npmCmdShim, ["--version"], "win32");
  assert.equal(cmdSpec.command, process.execPath);
  assert.deepEqual(cmdSpec.args, [fakeJsEntry, "--version"]);
  assert.equal(cmdSpec.options.windowsHide, true);
  assert.equal(cmdSpec.options.shell, undefined);

  const batSpec = oxlintAdapter.resolveSpawnSpec(rawBatShim, ["--version"], "win32");
  assert.equal(batSpec.command, rawBatShim);
  assert.deepEqual(batSpec.args, ["--version"]);
  assert.equal(batSpec.options.shell, true);
  assert.equal(batSpec.options.windowsHide, true);
  const spacedBat = path.join(winShimDir, "oxlint tool.bat");
  const spacedSpec = oxlintAdapter.resolveSpawnSpec(spacedBat, ["--", "my dir/index.ts"], "win32");
  assert.equal(spacedSpec.command, `"${spacedBat}"`);
  assert.deepEqual(spacedSpec.args, ["--", '"my dir/index.ts"']);
  assert.throws(
    () => oxlintAdapter.resolveSpawnSpec(rawBatShim, ["--format", "json", "& calc"], "win32"),
    /Unsafe shell metacharacter/,
  );

  const exeSpec = oxlintAdapter.resolveSpawnSpec(exeShim, ["--version"], "win32");
  assert.equal(exeSpec.command, exeShim);
  assert.deepEqual(exeSpec.args, ["--version"]);
  assert.equal(exeSpec.options.windowsHide, true);
  assert.equal(exeSpec.options.shell, undefined);

  console.log("PASS: oxlint read-only tool plugin isolated fake-CLI tests");
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const registry = JSON.parse(fs.readFileSync(path.join(rootDir, "registry.json"), "utf8"));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-oxlint-validate-"));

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
