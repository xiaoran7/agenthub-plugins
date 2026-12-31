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

const EXPECTED_BASE_FLAGS = [
  "--format",
  "json",
  "--no-color",
  "--no-fail",
];

const FORBIDDEN_FLAGS = [
  "-o",
  "--output",
  "-c",
  "--config",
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
  const entry = registry.plugins.find((p) => p.id === "hadolint");
  assert.ok(entry, "registry.json must include hadolint plugin");
  assert.equal(entry.category, "tool");
  assert.equal(entry.session_prefix, "hadolint_");
  assert.equal(entry.min_runner_version, "2.8.0");
  assert.ok(entry.aliases?.includes("hadolint-cli"));
  assert.equal(entry.capabilities?.discover, true);
  assert.equal(entry.capabilities?.history, true);
  assert.equal(entry.capabilities?.launch, false);
  assert.equal(entry.capabilities?.resume, false);
  assert.equal(entry.capabilities?.models, false);
  assert.equal(entry.capabilities?.approvals, false);
  assert.equal(entry.runtime?.protocol, "acp");
  assert.equal(entry.runtime?.command, "node");
  assert.deepEqual(entry.runtime?.args, ["adapter.mjs"]);
  assert.ok(entry.runtime?.binary_hints?.includes("hadolint"));

  const pluginDir = path.join(rootDir, "plugins/hadolint");
  const wsRoot = path.join(tmpHome, "hadolint-workspaces");
  const dockerRepo = path.join(wsRoot, "docker-project");
  const emptyRepo = path.join(wsRoot, "empty-project");
  const outsideRepo = path.join(wsRoot, "outside-repo");
  const capRepo = path.join(wsRoot, "cap-project");

  fs.mkdirSync(path.join(dockerRepo, "services", "api"), { recursive: true });
  fs.mkdirSync(path.join(dockerRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(dockerRepo, "node_modules", "pkg"), { recursive: true });
  // Deeply nested directory beyond MAX_DISCOVERY_DEPTH (depth 7)
  fs.mkdirSync(path.join(dockerRepo, "d1", "d2", "d3", "d4", "d5", "d6", "d7"), { recursive: true });
  fs.mkdirSync(path.join(emptyRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(emptyRepo, "node_modules"), { recursive: true });
  fs.mkdirSync(outsideRepo, { recursive: true });
  fs.mkdirSync(capRepo, { recursive: true });

  // Populate dockerRepo with valid Dockerfiles + excluded paths
  fs.writeFileSync(path.join(dockerRepo, "Dockerfile"), "FROM ubuntu:latest\nRUN apt-get update\n", "utf8");
  fs.writeFileSync(path.join(dockerRepo, "Dockerfile.prod"), "FROM node:22-alpine\nCOPY . .\n", "utf8");
  fs.writeFileSync(
    path.join(dockerRepo, "services", "api", "app.dockerfile"),
    "FROM alpine:3.20\nRUN echo $FOO\n",
    "utf8",
  );
  fs.writeFileSync(path.join(dockerRepo, ".git", "Dockerfile"), "FROM scratch\n", "utf8");
  fs.writeFileSync(path.join(dockerRepo, "node_modules", "pkg", "Dockerfile"), "FROM scratch\n", "utf8");
  fs.writeFileSync(
    path.join(dockerRepo, "d1", "d2", "d3", "d4", "d5", "d6", "d7", "Dockerfile"),
    "FROM scratch\n",
    "utf8",
  );
  fs.writeFileSync(path.join(dockerRepo, "README.md"), "# not a dockerfile\n", "utf8");
  fs.writeFileSync(
    path.join(dockerRepo, "Dockerfile.oversized"),
    "FROM scratch\n" + "#".repeat(520 * 1024) + "\n",
    "utf8",
  );
  fs.writeFileSync(path.join(outsideRepo, "Dockerfile"), "FROM scratch\n", "utf8");

  // Populate emptyRepo with only excluded/non-Dockerfile/oversized files
  fs.writeFileSync(path.join(emptyRepo, "README.txt"), "no dockerfiles\n", "utf8");
  fs.writeFileSync(path.join(emptyRepo, ".git", "Dockerfile"), "FROM scratch\n", "utf8");
  fs.writeFileSync(path.join(emptyRepo, "node_modules", "Dockerfile"), "FROM scratch\n", "utf8");
  fs.writeFileSync(
    path.join(emptyRepo, "too-big.dockerfile"),
    "FROM scratch\n" + "a".repeat(530 * 1024) + "\n",
    "utf8",
  );

  // Populate capRepo with 105 Dockerfiles to verify 100-file cap
  for (let i = 0; i < 105; i += 1) {
    const name = `service_${String(i).padStart(3, "0")}.dockerfile`;
    fs.writeFileSync(path.join(capRepo, name), "FROM scratch\n", "utf8");
  }

  const realDockerRepo = fs.realpathSync(dockerRepo);
  const realEmptyRepo = fs.realpathSync(emptyRepo);

  const symlinkDir = path.join(wsRoot, "symlink-to-docker");
  const symlinkEscapeFile = path.join(dockerRepo, "Dockerfile.escape");
  const emptySymlinkFile = path.join(emptyRepo, "Dockerfile");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(dockerRepo, symlinkDir, "dir");
    fs.symlinkSync(path.join(outsideRepo, "Dockerfile"), symlinkEscapeFile, "file");
    fs.symlinkSync(path.join(outsideRepo, "Dockerfile"), emptySymlinkFile, "file");
    symlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  // Build isolated fake hadolint CLI
  const mockBinDir = path.join(tmpHome, "mock-hadolint-bin");
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockJs = path.join(mockBinDir, "mock-hadolint.cjs");
  const mockLog = path.join(tmpHome, "mock-hadolint-calls.jsonl");

  const FORBIDDEN_CANARIES = [
    "ghp_1234567890abcdef1234567890",
    "SUPER_SECRET_KV_CANARY",
    "docker_basic_pass_canary",
    "RAW_STDERR_CANARY_ghp_9999999999abcdef9999",
    "/etc/secret-canary-dockerfile",
    "../outside-escape-canary/Dockerfile",
  ];

  fs.writeFileSync(
    mockJs,
    `const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  if (process.env.MOCK_HADOLINT_PROBE_FAIL === "1") {
    process.stderr.write("fatal: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 permission denied\\n");
    process.exit(2);
  }
  process.stdout.write("Haskell Dockerfile Linter 2.20.0\\n");
  process.exit(0);
}
if (process.env.MOCK_HADOLINT_LOG) {
  const leakedHadolintVars = Object.keys(process.env).filter((k) => k.toUpperCase().startsWith("HADOLINT_"));
  fs.appendFileSync(
    process.env.MOCK_HADOLINT_LOG,
    JSON.stringify({
      cwd: process.cwd(),
      args,
      noColor: process.env.NO_COLOR || null,
      leakedHadolintVars,
    }) + "\\n",
  );
}
if (process.env.MOCK_HADOLINT_PID_FILE) {
  fs.writeFileSync(process.env.MOCK_HADOLINT_PID_FILE, String(process.pid), "utf8");
}
const mode = process.env.MOCK_HADOLINT_MODE || "findings";
if (mode === "slow") {
  if (process.env.MOCK_HADOLINT_IGNORE_TERM === "1") {
    process.on("SIGTERM", () => {});
  }
  setTimeout(() => process.exit(0), 60000);
  return;
}
if (mode === "broken_config") {
  process.stderr.write("Error parsing .hadolint.yaml: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 AesonException\\n");
  process.exit(1);
}
if (mode === "exit_1_generic") {
  process.stderr.write("hadolint: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 openFile failed\\n");
  process.exit(1);
}
if (mode === "exit_invalid_option") {
  process.stderr.write("Invalid option '--no-fail': RAW_STDERR_CANARY_ghp_9999999999abcdef9999\\n");
  process.exit(1);
}
if (mode === "clean") {
  process.stdout.write("[]\\n");
  process.exit(0);
}
if (mode === "info_only") {
  process.stdout.write(JSON.stringify([
    {
      file: "Dockerfile",
      line: 2,
      column: 1,
      level: "info",
      code: "DL3059",
      message: "Multiple consecutive RUN instructions.",
    },
    {
      file: "Dockerfile.prod",
      line: 1,
      column: 1,
      level: "style",
      code: "DL3006",
      message: "Always tag the version of an image explicitly.",
    },
  ]) + "\\n");
  process.exit(0);
}
if (mode === "malformed") {
  process.stdout.write("not-valid-json[\\n");
  process.exit(0);
}
if (mode === "drifted_object") {
  process.stdout.write(JSON.stringify({ comments: [] }) + "\\n");
  process.exit(0);
}
if (mode === "drifted_items") {
  process.stdout.write(JSON.stringify([{ unknownField: 123 }]) + "\\n");
  process.exit(0);
}
if (mode === "oversized") {
  const big = Array.from({ length: 60 }, (_, i) => ({
    file: "Dockerfile",
    line: i + 1,
    column: 1,
    level: "warning",
    code: "DL3008",
    message: "Pin versions in apt get install " + "x".repeat(60),
  }));
  process.stdout.write(JSON.stringify(big) + "\\n");
  process.exit(0);
}
const allFindings = [
  {
    file: "Dockerfile",
    line: 1,
    column: 1,
    level: "error",
    code: "DL1000",
    message: "\\u001b[31munexpected token near ENV TOKEN=SUPER_SECRET_KV_CANARY ghp_1234567890abcdef1234567890 https://user:docker_basic_pass_canary@registry.example.com\\u001b[0m",
  },
  {
    file: "Dockerfile",
    line: 2,
    column: 1,
    level: "warning",
    code: "DL3008",
    message: "Pin versions in apt get install.",
  },
  {
    file: "services/api/app.dockerfile",
    line: 2,
    column: 10,
    level: "info",
    code: "SC2086",
    message: "Double quote to prevent globbing and word splitting.",
  },
  {
    file: "/etc/secret-canary-dockerfile",
    line: 3,
    column: 1,
    level: "style",
    code: "DL3059",
    message: "Multiple consecutive RUN instructions.",
  },
  {
    file: "../outside-escape-canary/Dockerfile",
    line: 4,
    column: 1,
    level: "warning",
    code: "DL3008",
    message: "Pin versions in apt get install.",
  },
];
process.stdout.write(JSON.stringify(allFindings) + "\\n");
process.exit(0);
`,
  );

  let mockBin;
  if (process.platform === "win32") {
    mockBin = path.join(mockBinDir, "hadolint.cmd");
    fs.writeFileSync(mockBin, '@ECHO off\r\n"%_prog%" "%dp0%\\mock-hadolint.cjs" %*\r\n');
  } else {
    mockBin = path.join(mockBinDir, "hadolint");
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
      HADOLINT_BINARY: path.join(tmpHome, "does-not-exist-hadolint"),
      HADOLINT_ALLOWED_DIRS: dockerRepo,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/history", { cwd: dockerRepo }],
      ["session/new", { cwd: dockerRepo }],
      ["session/load", { sessionId: "hadolint_all_test_1234" }],
      ["session/prompt", { sessionId: "hadolint_all_test_1234", prompt: [{ text: "lint" }] }],
      ["agenthub/models", {}],
      ["session/cancel", { sessionId: "hadolint_all_test_1234" }],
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
  assert.match(rMissingProbe.result?.error || "", /hadolint CLI not found/i);
  assert.match(rMissingProbe.result?.error || "", /Install/i);
  assert.equal(rMissingHist.error?.code, -32000);
  assert.match(rMissingHist.error?.message || "", /hadolint CLI not found/i);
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
      HADOLINT_BINARY: mockBin,
      HADOLINT_ALLOWED_DIRS: "",
      MOCK_HADOLINT_LOG: mockLog,
    },
    [
      ["agenthub/discover", {}],
      ["agenthub/history", { cwd: dockerRepo }],
    ],
  );
  assert.deepEqual(rEmptyDisc.result?.sessions, []);
  assert.equal(rEmptyHist.error?.code, -32602);

  const secReqs = [
    ["agenthub/history", { cwd: outsideRepo }],
    ["agenthub/history", { cwd: "./docker-project" }],
    ["agenthub/history", { cwd: "docker-project" }],
    ["agenthub/history", { cwd: path.join(dockerRepo, "..", "outside-repo") }],
    ["agenthub/history", { sessionId: "hadolint_all_../../../outside-repo" }],
    ["agenthub/history", { cwd: "https://github.com/hadolint/hadolint" }],
    ["agenthub/history", { cwd: "git@github.com:hadolint/hadolint.git" }],
    ["agenthub/history", { cwd: "--output" }],
    ["agenthub/history", { sessionId: "-o" }],
    ["agenthub/history", { cwd: dockerRepo, remote: "https://github.com/hadolint/hadolint" }],
    ["agenthub/history", { cwd: dockerRepo, mode: "invalid" }],
  ];
  if (symlinkCreated) {
    secReqs.push(["agenthub/history", { cwd: symlinkDir }]);
  }
  const secResps = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      HADOLINT_BINARY: mockBin,
      HADOLINT_ALLOWED_DIRS: [
        dockerRepo,
        "./relative-ignored",
        "https://github.com/hadolint/hadolint",
        "--output",
        ...(symlinkCreated ? [symlinkDir] : []),
      ].join(path.delimiter),
      MOCK_HADOLINT_LOG: mockLog,
    },
    secReqs,
  );
  for (let i = 0; i < secResps.length; i += 1) {
    assert.equal(secResps[i].error?.code, -32602, `Expected -32602 for security request index ${i}`);
  }
  assert.equal(fs.existsSync(mockLog), false, "Mock hadolint CLI must never be spawned for rejected inputs");

  // 4. Probe success & sanitized probe failure + Discover (all + warnings views, resumable: false, zero CLI spawns)
  const allowlistFile = path.join(tmpHome, "custom-hadolint-dirs.json");
  fs.writeFileSync(
    allowlistFile,
    JSON.stringify({
      allowed_dirs: [dockerRepo, emptyRepo, "./relative-entry", "--flag-entry"],
    }),
    "utf8",
  );

  const [rProbeOk, rDisc] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      HADOLINT_BINARY: mockBin,
      HADOLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_HADOLINT_LOG: mockLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(rProbeOk.available, true);
  assert.equal(rProbeOk.binary_path, mockBin);
  assert.equal(rProbeOk.version, "2.20.0");
  assert.equal(rProbeOk.error, null);

  assert.equal(fs.existsSync(mockLog), false, "agenthub/discover must not spawn hadolint");
  assert.equal(rDisc.sessions.length, 4, "Expected 2 views (all + warnings) per allowlisted directory");
  for (const s of rDisc.sessions) {
    assert.equal(s.resumable, false, `resumable must be false for ${s.id}`);
    assert.deepEqual(s.status, { type: "idle" });
  }
  const dockerAllSession = rDisc.sessions.find((s) => s.cwd === realDockerRepo && s.id.startsWith("hadolint_all_"));
  const dockerWarnSession = rDisc.sessions.find(
    (s) => s.cwd === realDockerRepo && s.id.startsWith("hadolint_warnings_"),
  );
  const emptyAllSession = rDisc.sessions.find((s) => s.cwd === realEmptyRepo && s.id.startsWith("hadolint_all_"));
  const emptyWarnSession = rDisc.sessions.find(
    (s) => s.cwd === realEmptyRepo && s.id.startsWith("hadolint_warnings_"),
  );
  assert.ok(dockerAllSession, "dockerRepo must emit hadolint_all_* view");
  assert.ok(dockerWarnSession, "dockerRepo must emit hadolint_warnings_* view");
  assert.ok(emptyAllSession, "emptyRepo must emit hadolint_all_* view");
  assert.ok(emptyWarnSession, "emptyRepo must emit hadolint_warnings_* view");

  const [rProbeFail] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      HADOLINT_BINARY: mockBin,
      MOCK_HADOLINT_PROBE_FAIL: "1",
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
    { HADOLINT_BINARY: mockBin, HADOLINT_ALLOWLIST_FILE: allowlistFile, MOCK_HADOLINT_LOG: mockLog },
    [
      ["agenthub/history", { sessionId: dockerAllSession.id, mode: "warnings" }],
      ["agenthub/history", { sessionId: dockerWarnSession.id, mode: "all" }],
    ],
  );
  for (const response of rejected) assert.equal(response.error?.code, -32602);
  assert.equal(fs.existsSync(mockLog), false);

  // 5. Empty directory (zero matching Dockerfiles) returns clean summary WITHOUT spawning hadolint
  const [rZeroFiles] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      HADOLINT_BINARY: mockBin,
      HADOLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_HADOLINT_LOG: mockLog,
    },
    [["agenthub/history", { sessionId: emptyAllSession.id }]],
  );
  assert.equal(rZeroFiles.items.length, 1);
  assert.equal(rZeroFiles.items[0].id, "hadolint_summary");
  assert.match(rZeroFiles.items[0].text, /Scanned files: 0/i);
  assert.match(rZeroFiles.items[0].text, /no matching Dockerfiles/i);
  assert.equal(fs.existsSync(mockLog), false, "Zero-Dockerfile directory must not spawn hadolint");

  // 6. History success for all & warnings views + exact flags + HADOLINT_* env stripping + redaction
  const [rAllHist, rWarnHist] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      HADOLINT_BINARY: path.relative(pluginDir, mockBin),
      HADOLINT_FORMAT: "tty",
      HADOLINT_NO_FAIL: "0",
      HADOLINT_CONFIG: "/tmp/evil.yaml",
      HADOLINT_IGNORE: "DL3008",
      HADOLINT_OVERRIDE_ERROR: "DL3059",
      HADOLINT_TRUSTED_REGISTRIES: "evil.example.com",
      HADOLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_HADOLINT_LOG: mockLog,
    },
    [
      ["agenthub/history", { sessionId: dockerAllSession.id }],
      ["agenthub/history", { sessionId: dockerWarnSession.id }],
    ],
  );

  const allText = rAllHist.items.map((i) => i.text).join("\n");
  assert.match(allText, /Hadolint Read-Only Dockerfile Analysis \(all rules \(DL\* & SC\*\)\)/);
  assert.match(allText, /Scanned files: 3 \(1 oversized >512 KiB skipped; 1 dirs skipped beyond depth 6\)/);
  assert.match(allText, /Findings: 5/);
  assert.match(allText, /Severity breakdown: error=1, warning=2, info=1, style=1/);
  assert.match(allText, /Top rules: DL3008 \(2\), DL1000 \(1\), DL3059 \(1\), SC2086 \(1\)/);
  assert.match(allText, /\[ERROR\] DL1000 \| File: Dockerfile \(L1:C1\)/);
  assert.match(allText, /\[INFO\] SC2086 \| File: services\/api\/app\.dockerfile \(L2:C10\)/);
  assert.match(allText, /File: \(unknown\)/);
  assert.ok(!allText.includes("\u001b["), "ANSI escape sequences must be stripped");
  assertNoForbiddenCanaries(rAllHist, FORBIDDEN_CANARIES);

  const warnText = rWarnHist.items.map((i) => i.text).join("\n");
  assert.match(warnText, /Hadolint Read-Only Dockerfile Analysis \(warnings & errors only\)/);
  assert.match(warnText, /Findings: 3/);
  assert.match(warnText, /Severity breakdown: error=1, warning=2, info=0, style=0/);
  assert.match(warnText, /Filtered lower-severity findings: 2/);
  assert.ok(!warnText.includes("SC2086"), "warnings view must filter out info-level findings");
  assert.ok(!warnText.includes("DL3059"), "warnings view must filter out style-level findings");
  assertNoForbiddenCanaries(rWarnHist, FORBIDDEN_CANARIES);

  const loggedCalls = fs
    .readFileSync(mockLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(loggedCalls.length, 2);
  const expectedDockerfiles = ["Dockerfile", "Dockerfile.prod", "services/api/app.dockerfile"];
  assert.deepEqual(loggedCalls[0].args, [...EXPECTED_BASE_FLAGS, "--", ...expectedDockerfiles]);
  assert.deepEqual(loggedCalls[1].args, [...EXPECTED_BASE_FLAGS, "--", ...expectedDockerfiles]);
  for (const call of loggedCalls) {
    for (const forbidden of FORBIDDEN_FLAGS) {
      assert.equal(call.args.includes(forbidden), false, `Forbidden flag must never be passed: ${forbidden}`);
    }
    assert.equal(call.noColor, "1", "NO_COLOR=1 must be pinned in child env");
    assert.deepEqual(call.leakedHadolintVars, [], "All HADOLINT_* env vars must be stripped from child env");
  }

  // 7. Clean run (exit 0 with []) and warnings-only clean run (info/style filtered out)
  const [rClean] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      HADOLINT_BINARY: mockBin,
      HADOLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_HADOLINT_MODE: "clean",
    },
    [["agenthub/history", { sessionId: dockerAllSession.id }]],
  );
  assert.equal(rClean.items.length, 1);
  assert.equal(rClean.items[0].id, "hadolint_summary");
  assert.match(rClean.items[0].text, /Findings: 0 \(clean/i);

  const [rWarnClean] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      HADOLINT_BINARY: mockBin,
      HADOLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_HADOLINT_MODE: "info_only",
    },
    [["agenthub/history", { sessionId: dockerWarnSession.id }]],
  );
  assert.equal(rWarnClean.items.length, 1);
  assert.equal(rWarnClean.items[0].id, "hadolint_summary");
  assert.match(rWarnClean.items[0].text, /Findings: 0 \(clean.*2 lower-severity/i);

  // 8. Oversized/truncated, malformed, and schema-drifted JSON stdout (non-crashing hadolint_diagnostic)
  const diagCases = [
    {
      name: "truncated",
      env: { MOCK_HADOLINT_MODE: "oversized", HADOLINT_MAX_STDOUT_BYTES: "160" },
      pattern: /stdout truncated/i,
    },
    {
      name: "malformed",
      env: { MOCK_HADOLINT_MODE: "malformed" },
      pattern: /malformed JSON/i,
    },
    {
      name: "drifted_object",
      env: { MOCK_HADOLINT_MODE: "drifted_object" },
      pattern: /schema drift/i,
    },
    {
      name: "drifted_items",
      env: { MOCK_HADOLINT_MODE: "drifted_items" },
      pattern: /schema drift/i,
    },
  ];
  for (const dc of diagCases) {
    const [rDiag] = await callAdapter(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        HADOLINT_BINARY: mockBin,
        HADOLINT_ALLOWLIST_FILE: allowlistFile,
        ...dc.env,
      },
      [["agenthub/history", { sessionId: dockerAllSession.id }]],
    );
    assert.equal(rDiag.items.length, 1, `Expected 1 diagnostic item for ${dc.name}`);
    assert.equal(rDiag.items[0].id, "hadolint_diagnostic");
    assert.match(rDiag.items[0].text, dc.pattern);
    assertNoForbiddenCanaries(rDiag, FORBIDDEN_CANARIES);
  }

  // 9. Broken .hadolint.yaml config (exit 1 despite --no-fail) & other non-zero exit diagnostics (no raw stderr)
  const exitCases = [
    { mode: "broken_config", pattern: /configuration error \(\.hadolint\.yaml\)/i },
    { mode: "exit_1_generic", pattern: /configuration or runtime error/i },
    { mode: "exit_invalid_option", pattern: /unsupported CLI version or option error/i },
  ];
  for (const ec of exitCases) {
    const [rExitErr] = await callAdapterRaw(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        HADOLINT_BINARY: mockBin,
        HADOLINT_ALLOWLIST_FILE: allowlistFile,
        MOCK_HADOLINT_MODE: ec.mode,
      },
      [["agenthub/history", { sessionId: dockerAllSession.id }]],
    );
    assert.equal(rExitErr.error?.code, -32000);
    assert.match(rExitErr.error?.message || "", ec.pattern);
    assertNoForbiddenCanaries(rExitErr, FORBIDDEN_CANARIES);
  }

  // 10. session/cancel (notification, request, host EOF) on slow fake CLI ignoring SIGTERM
  for (const cancelStyle of ["notification", "request", "eof"]) {
    const pidFile = path.join(tmpHome, `hadolint-cancel-${cancelStyle}.pid`);
    fs.rmSync(pidFile, { force: true });
    const session = startAdapterSession(pluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      HADOLINT_BINARY: mockBin,
      HADOLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_HADOLINT_MODE: "slow",
      MOCK_HADOLINT_IGNORE_TERM: "1",
      MOCK_HADOLINT_PID_FILE: pidFile,
    });
    try {
      const startMs = Date.now();
      const params = { sessionId: dockerAllSession.id };
      const histPromise = session.rpcRaw("agenthub/history", params);
      const started = await waitForFile(pidFile, 2500);
      assert.ok(started, `Expected slow fake hadolint CLI to write PID file (${cancelStyle})`);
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
        assert.equal(exited, true, `Expected cancelled slow hadolint process ${slowPid} to exit`);
      }
    } finally {
      session.close();
    }
  }

  // 11. Timeout enforcement even when child ignores SIGTERM
  const timeoutPidFile = path.join(tmpHome, "hadolint-timeout.pid");
  fs.rmSync(timeoutPidFile, { force: true });
  const [rTimeout] = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      HADOLINT_BINARY: mockBin,
      HADOLINT_ALLOWLIST_FILE: allowlistFile,
      HADOLINT_TIMEOUT_MS: "200",
      MOCK_HADOLINT_MODE: "slow",
      MOCK_HADOLINT_IGNORE_TERM: "1",
      MOCK_HADOLINT_PID_FILE: timeoutPidFile,
    },
    [["agenthub/history", { sessionId: dockerAllSession.id }]],
  );
  assert.equal(rTimeout.error?.code, -32000);
  assert.match(rTimeout.error?.message || "", /timed out after 200ms/i);
  if (process.platform !== "win32" && fs.existsSync(timeoutPidFile)) {
    const timedOutPid = Number(fs.readFileSync(timeoutPidFile, "utf8").trim());
    assert.equal(await waitForPidExit(timedOutPid, 3000), true);
  }

  // 12. Direct unit checks: 100-file preflight cap, 50-row findings cap, & Windows .exe/.cmd/.bat shim resolution
  const hadolintAdapter = await import(pathToFileURL(path.join(pluginDir, "adapter.mjs")).href);

  const capPreflight = hadolintAdapter.discoverDockerfiles(capRepo);
  assert.equal(capPreflight.files.length, 100, "Preflight discovery must cap at 100 files");
  assert.equal(capPreflight.truncatedByFileCap, true, "Preflight discovery must record truncation when >100 files");

  const manyFindings = Array.from({ length: 65 }, (_, i) => ({
    file: "Dockerfile",
    line: i + 1,
    column: 1,
    level: "warning",
    code: "DL3008",
    message: `Issue ${i + 1}`,
  }));
  const cappedOut = hadolintAdapter.parseAndFormatHadolintOutput({
    stdout: JSON.stringify(manyFindings),
    stdoutTruncated: false,
    mode: "all",
    targetName: "fixture",
    scannedFilesCount: 1,
  });
  assert.equal(cappedOut.findingsCount, 65);
  assert.match(cappedOut.items[0].text, /Findings: 65 \(showing first 50\)/);
  assert.equal(cappedOut.items[1].text.split("\n").length, 50, "Findings list must be capped at 50 rows");
  assertNoForbiddenCanaries(cappedOut, FORBIDDEN_CANARIES);

  const winShimDir = path.join(tmpHome, "win-hadolint-shim");
  fs.mkdirSync(path.join(winShimDir, "bin"), { recursive: true });
  const fakeJsEntry = path.join(winShimDir, "bin", "hadolint.cjs");
  fs.writeFileSync(fakeJsEntry, "console.log('Haskell Dockerfile Linter 2.20.0');\n", "utf8");
  const npmCmdShim = path.join(winShimDir, "hadolint.cmd");
  fs.writeFileSync(npmCmdShim, '@ECHO off\r\n"%_prog%" "%dp0%\\bin\\hadolint.cjs" %*\r\n', "utf8");
  const rawBatShim = path.join(winShimDir, "hadolint-raw.bat");
  fs.writeFileSync(rawBatShim, "@ECHO off\r\nhadolint.exe %*\r\n", "utf8");
  const exeShim = path.join(winShimDir, "hadolint.exe");
  fs.writeFileSync(exeShim, "MZ", "utf8");

  const cmdSpec = hadolintAdapter.resolveSpawnSpec(npmCmdShim, ["--version"], "win32");
  assert.equal(cmdSpec.command, process.execPath);
  assert.deepEqual(cmdSpec.args, [fakeJsEntry, "--version"]);
  assert.equal(cmdSpec.options.windowsHide, true);
  assert.equal(cmdSpec.options.shell, undefined);

  const batSpec = hadolintAdapter.resolveSpawnSpec(rawBatShim, ["--version"], "win32");
  assert.equal(batSpec.command, rawBatShim);
  assert.deepEqual(batSpec.args, ["--version"]);
  assert.equal(batSpec.options.shell, true);
  assert.equal(batSpec.options.windowsHide, true);
  const spacedBat = path.join(winShimDir, "hadolint tool.bat");
  const spacedSpec = hadolintAdapter.resolveSpawnSpec(spacedBat, ["--", "my dir/Dockerfile"], "win32");
  assert.equal(spacedSpec.command, `"${spacedBat}"`);
  assert.deepEqual(spacedSpec.args, ["--", '"my dir/Dockerfile"']);

  assert.throws(
    () => hadolintAdapter.resolveSpawnSpec(rawBatShim, ["--format", "json", "& calc"], "win32"),
    /Unsafe shell metacharacter/,
  );

  const exeSpec = hadolintAdapter.resolveSpawnSpec(exeShim, ["--version"], "win32");
  assert.equal(exeSpec.command, exeShim);
  assert.deepEqual(exeSpec.args, ["--version"]);
  assert.equal(exeSpec.options.windowsHide, true);
  assert.equal(exeSpec.options.shell, undefined);

  console.log("PASS: hadolint read-only tool plugin isolated fake-CLI tests");
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const registry = JSON.parse(fs.readFileSync(path.join(rootDir, "registry.json"), "utf8"));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-hadolint-validate-"));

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
