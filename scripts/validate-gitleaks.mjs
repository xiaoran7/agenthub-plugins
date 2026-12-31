import assert from "node:assert/strict";
import { startAdapterSession } from "./adapter-rpc-client.mjs";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const EXPECTED_BOUNDED_FLAGS = [
  "--report-format",
  "json",
  "--report-path",
  "-",
  "--redact=100",
  "--exit-code",
  "0",
  "--no-banner",
  "--no-color",
  "--log-level",
  "error",
  "--max-target-megabytes",
  "1",
  "--max-archive-depth",
  "0",
  "--max-decode-depth",
  "0",
  ".",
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
  const entry = registry.plugins.find((p) => p.id === "gitleaks");
  assert.ok(entry, "registry.json must include gitleaks plugin");
  assert.equal(entry.category, "tool");
  assert.equal(entry.session_prefix, "gitleaks_");
  assert.equal(entry.min_runner_version, "2.8.0");
  assert.equal(entry.capabilities?.discover, true);
  assert.equal(entry.capabilities?.history, true);
  assert.equal(entry.capabilities?.launch, false);
  assert.equal(entry.capabilities?.resume, false);
  assert.equal(entry.capabilities?.models, false);
  assert.equal(entry.capabilities?.approvals, false);
  assert.equal(entry.runtime?.protocol, "acp");
  assert.equal(entry.runtime?.command, "node");
  assert.deepEqual(entry.runtime?.args, ["adapter.mjs"]);
  assert.ok(entry.runtime?.binary_hints?.includes("gitleaks"));

  const pluginDir = path.join(rootDir, "plugins/gitleaks");
  const wsRoot = path.join(tmpHome, "gitleaks-workspaces");
  const plainRepo = path.join(wsRoot, "plain-project");
  const gitRepo = path.join(wsRoot, "git-project");
  const outsideRepo = path.join(wsRoot, "outside-repo");
  fs.mkdirSync(path.join(plainRepo, "src"), { recursive: true });
  fs.mkdirSync(path.join(gitRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(gitRepo, "src"), { recursive: true });
  fs.mkdirSync(outsideRepo, { recursive: true });

  const realPlainRepo = fs.realpathSync(plainRepo);
  const realGitRepo = fs.realpathSync(gitRepo);

  const symlinkDir = path.join(wsRoot, "symlink-to-git");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(gitRepo, symlinkDir, "dir");
    symlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  // Build isolated fake gitleaks CLI
  const mockBinDir = path.join(tmpHome, "mock-gitleaks-bin");
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockJs = path.join(mockBinDir, "mock-gitleaks.cjs");
  const mockLog = path.join(tmpHome, "mock-gitleaks-calls.jsonl");

  const FORBIDDEN_CANARIES = [
    "RAW_SECRET_CANARY_ghp_1234567890abcdef1234",
    "RAW_MATCH_CANARY_TOKEN_VALUE",
    "RAW_LINE_CANARY_const_apiKey_secret",
    "private-author@example.invalid",
    "Private Author Canary",
    "RAW_STDERR_CANARY_ghp_9999999999abcdef9999",
  ];

  fs.writeFileSync(
    mockJs,
    `const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "version") {
  if (process.env.MOCK_GITLEAKS_PROBE_FAIL === "1") {
    process.stderr.write("fatal: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 permission denied\\n");
    process.exit(2);
  }
  process.stdout.write("8.30.1\\n");
  process.exit(0);
}
if (process.env.MOCK_GITLEAKS_LOG) {
  fs.appendFileSync(
    process.env.MOCK_GITLEAKS_LOG,
    JSON.stringify({ cwd: process.cwd(), args, noColor: process.env.NO_COLOR || null, gitDir: process.env.GIT_DIR, index: process.env.GIT_INDEX_FILE }) + "\\n",
  );
}
if (process.env.MOCK_GITLEAKS_PID_FILE) {
  fs.writeFileSync(process.env.MOCK_GITLEAKS_PID_FILE, String(process.pid), "utf8");
}
const mode = process.env.MOCK_GITLEAKS_MODE || "findings";
if (mode === "slow") {
  const ignoreTerm = process.env.MOCK_GITLEAKS_IGNORE_TERM === "1";
  if (ignoreTerm) {
    process.on("SIGTERM", () => {});
  }
  setTimeout(() => process.exit(0), 60000);
  return;
}
if (mode === "exit_error") {
  process.stderr.write("error: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 unknown flag --bad\\n");
  process.exit(2);
}
if (mode === "clean_array") {
  process.stdout.write("[]\\n");
  process.exit(0);
}
if (mode === "clean_null") {
  process.stdout.write("null\\n");
  process.exit(0);
}
if (mode === "malformed") {
  process.stdout.write("not-valid-json{\\n");
  process.exit(0);
}
if (mode === "drifted_object") {
  process.stdout.write(JSON.stringify({ unexpected: "shape" }) + "\\n");
  process.exit(0);
}
if (mode === "drifted_array") {
  process.stdout.write(JSON.stringify([{ unknownField: 123 }]) + "\\n");
  process.exit(0);
}
if (mode === "oversized") {
  const big = Array.from({ length: 40 }, (_, i) => ({
    RuleID: "generic-api-key-" + i,
    Description: "Generic API Key finding " + "x".repeat(60),
    File: "src/file_" + i + ".js",
    StartLine: i + 1,
    EndLine: i + 1,
    Secret: "RAW_SECRET_CANARY_ghp_1234567890abcdef1234",
    Match: "RAW_MATCH_CANARY_TOKEN_VALUE",
    Line: "RAW_LINE_CANARY_const_apiKey_secret",
    Email: "private-author@example.invalid",
    Author: "Private Author Canary",
    Commit: "abcdef1234567890abcdef1234567890abcdef12",
    Entropy: 4.52,
    Tags: ["key", "secret"],
  }));
  process.stdout.write(JSON.stringify(big) + "\\n");
  process.exit(0);
}
const isStaged = args[0] === "git" && args[1] === "--staged";
const findings = [
  {
    RuleID: isStaged ? "github-pat-staged" : "aws-access-token",
    Description: isStaged ? "Staged GitHub PAT" : "AWS Access Key ID",
    File: isStaged ? "src/staged.ts" : process.cwd() + "/src/config.js",
    StartLine: 12,
    EndLine: 14,
    Secret: "RAW_SECRET_CANARY_ghp_1234567890abcdef1234",
    Match: "RAW_MATCH_CANARY_TOKEN_VALUE",
    Line: "RAW_LINE_CANARY_const_apiKey_secret",
    Email: "private-author@example.invalid",
    Author: "Private Author Canary",
    Commit: isStaged ? "0123456789abcdef0123456789abcdef01234567" : "",
    Entropy: 4.8123,
    Tags: ["key", "credential"],
  },
];
process.stdout.write(JSON.stringify(findings) + "\\n");
`,
  );

  let mockBin;
  if (process.platform === "win32") {
    mockBin = path.join(mockBinDir, "gitleaks.cmd");
    fs.writeFileSync(mockBin, '@ECHO off\r\n"%_prog%" "%dp0%\\mock-gitleaks.cjs" %*\r\n');
  } else {
    mockBin = path.join(mockBinDir, "gitleaks");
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
      GITLEAKS_BINARY: path.join(tmpHome, "does-not-exist-gitleaks"),
      GITLEAKS_ALLOWED_DIRS: plainRepo,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/history", { cwd: plainRepo }],
      ["session/new", { cwd: plainRepo }],
      ["session/load", { sessionId: "gitleaks_dir_test_1234" }],
      ["session/prompt", { sessionId: "gitleaks_dir_test_1234", prompt: [{ text: "scan" }] }],
      ["agenthub/models", {}],
      ["session/cancel", { sessionId: "gitleaks_dir_test_1234" }],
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
  assert.match(rMissingProbe.result?.error || "", /gitleaks CLI not found/i);
  assert.match(rMissingProbe.result?.error || "", /Install/i);
  assert.equal(rMissingHist.error?.code, -32000);
  assert.match(rMissingHist.error?.message || "", /gitleaks CLI not found/i);
  assert.equal(rSessNew.error?.code, -32601);
  assert.equal(rSessLoad.error?.code, -32601);
  assert.equal(rSessPrompt.error?.code, -32601);
  assert.equal(rModels.error?.code, -32601);
  assert.equal(rCancelIdle.result?.cancelled, false);

  // 3. Allowlist, relative path, traversal, symlink, flag, and remote URL rejection (-32602, zero CLI spawns)
  const [rEmptyProbe, rEmptyDisc, rEmptyHist] = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GITLEAKS_BINARY: mockBin,
      GITLEAKS_ALLOWED_DIRS: "",
      MOCK_GITLEAKS_LOG: mockLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/history", { cwd: plainRepo }],
    ],
  );
  assert.equal(rEmptyProbe.result?.available, true);
  assert.equal(rEmptyProbe.result?.binary_path, mockBin);
  assert.equal(rEmptyProbe.result?.error, null);
  assert.equal(rEmptyProbe.result?.allowlist?.status, "unconfigured");
  assert.equal(rEmptyProbe.result?.allowlist?.source, "none");
  assert.equal(rEmptyProbe.result?.allowlist?.configured_count, 0);
  assert.equal(rEmptyProbe.result?.allowlist?.parse_error, null);
  assert.deepEqual(rEmptyProbe.result?.allowlist?.rejected_entries, []);
  assert.match(rEmptyProbe.result?.allowlist?.setup_hint || "", /GITLEAKS_ALLOWED_DIRS/);
  assert.match(rEmptyProbe.result?.allowlist?.setup_hint || "", /~\/\.agenthub\/gitleaks-dirs\.json/);
  assert.deepEqual(rEmptyDisc.result?.sessions, []);
  assert.deepEqual(rEmptyDisc.result?.allowlist, rEmptyProbe.result?.allowlist);
  assert.equal(rEmptyHist.error?.code, -32602);
  assert.ok(
    (rEmptyHist.error?.message || "").includes(rEmptyProbe.result.allowlist.setup_hint),
    "agenthub/history empty-allowlist error must reuse the same setup_hint",
  );

  // 3b. Malformed JSON (file & env) and rejected entry diagnostics with secret redaction (zero CLI spawns)
  const malformedFile = path.join(tmpHome, "malformed-gitleaks-dirs.json");
  const malformedSecretCanary = "ghp_malformedAllowlistSecret1234567890";
  const malformedPayload = `{"allowed_dirs": ["${malformedSecretCanary}"`;
  fs.writeFileSync(malformedFile, malformedPayload, "utf8");
  const [rBadFileProbe, rBadFileDisc] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GITLEAKS_BINARY: mockBin,
      GITLEAKS_ALLOWLIST_FILE: malformedFile,
      MOCK_GITLEAKS_LOG: mockLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(rBadFileProbe.available, true);
  assert.equal(rBadFileProbe.allowlist?.status, "invalid");
  assert.equal(rBadFileProbe.allowlist?.source, "file");
  assert.equal(rBadFileProbe.allowlist?.configured_count, 0);
  assert.match(rBadFileProbe.allowlist?.parse_error || "", /Malformed JSON/i);
  assert.deepEqual(rBadFileDisc.sessions, []);
  assert.deepEqual(rBadFileDisc.allowlist, rBadFileProbe.allowlist);
  assert.ok(!JSON.stringify([rBadFileProbe, rBadFileDisc]).includes(malformedSecretCanary));
  assert.ok(!JSON.stringify([rBadFileProbe, rBadFileDisc]).includes(malformedPayload));

  const [rBadEnvProbe, rBadEnvDisc] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GITLEAKS_BINARY: mockBin,
      GITLEAKS_ALLOWED_DIRS: `["${malformedSecretCanary}"`,
      MOCK_GITLEAKS_LOG: mockLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(rBadEnvProbe.available, true);
  assert.equal(rBadEnvProbe.allowlist?.status, "invalid");
  assert.equal(rBadEnvProbe.allowlist?.source, "env");
  assert.match(rBadEnvProbe.allowlist?.parse_error || "", /Malformed JSON/i);
  assert.deepEqual(rBadEnvDisc.sessions, []);
  assert.ok(!JSON.stringify([rBadEnvProbe, rBadEnvDisc]).includes(malformedSecretCanary));

  const regularFilePath = path.join(wsRoot, "not-a-directory.txt");
  fs.writeFileSync(regularFilePath, "hello\n", "utf8");
  const missingSecretPath = path.join(wsRoot, `missing-${malformedSecretCanary}`);
  const invalidOnlyFile = path.join(tmpHome, "invalid-only-gitleaks-dirs.json");
  fs.writeFileSync(
    invalidOnlyFile,
    JSON.stringify({
      allowed_dirs: [
        "./relative-entry",
        missingSecretPath,
        regularFilePath,
        ...(symlinkCreated ? [symlinkDir] : []),
      ],
    }),
    "utf8",
  );
  const [rInvalidOnlyProbe, rInvalidOnlyDisc] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GITLEAKS_BINARY: mockBin,
      GITLEAKS_ALLOWLIST_FILE: invalidOnlyFile,
      MOCK_GITLEAKS_LOG: mockLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(rInvalidOnlyProbe.available, true);
  assert.equal(rInvalidOnlyProbe.allowlist?.status, "invalid");
  assert.equal(rInvalidOnlyProbe.allowlist?.source, "file");
  assert.equal(rInvalidOnlyProbe.allowlist?.configured_count, 0);
  assert.equal(rInvalidOnlyProbe.allowlist?.parse_error, null);
  assert.deepEqual(rInvalidOnlyDisc.sessions, []);
  assert.deepEqual(rInvalidOnlyDisc.allowlist, rInvalidOnlyProbe.allowlist);
  const invalidReasons = rInvalidOnlyProbe.allowlist.rejected_entries.map((r) => r.reason);
  assert.ok(invalidReasons.includes("relative_path"));
  assert.ok(invalidReasons.includes("missing_path"));
  assert.ok(invalidReasons.includes("not_a_directory"));
  if (symlinkCreated) {
    assert.ok(invalidReasons.includes("symlink"));
  }
  assert.ok(!JSON.stringify([rInvalidOnlyProbe, rInvalidOnlyDisc]).includes(malformedSecretCanary));
  assert.equal(fs.existsSync(mockLog), false, "Mock gitleaks CLI must never be spawned during allowlist diagnostics");

  const secReqs = [
    ["agenthub/history", { cwd: outsideRepo }],
    ["agenthub/history", { cwd: "./plain-project" }],
    ["agenthub/history", { cwd: "plain-project" }],
    ["agenthub/history", { cwd: path.join(plainRepo, "..", "outside-repo") }],
    ["agenthub/history", { sessionId: "gitleaks_dir_../../../outside-repo" }],
    ["agenthub/history", { cwd: "https://github.com/gitleaks/gitleaks" }],
    ["agenthub/history", { cwd: "git@github.com:gitleaks/gitleaks.git" }],
    ["agenthub/history", { cwd: "--follow-symlinks" }],
    ["agenthub/history", { sessionId: "--redact=0" }],
    ["agenthub/history", { cwd: plainRepo, remote: "https://github.com/gitleaks/gitleaks" }],
    ["agenthub/history", { cwd: plainRepo, mode: "staged" }],
  ];
  if (symlinkCreated) {
    secReqs.push(["agenthub/history", { cwd: symlinkDir }]);
  }
  const secResps = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GITLEAKS_BINARY: mockBin,
      GITLEAKS_ALLOWED_DIRS: [
        plainRepo,
        "./relative-ignored",
        "https://github.com/gitleaks/gitleaks",
        "--follow-symlinks",
        ...(symlinkCreated ? [symlinkDir] : []),
      ].join(path.delimiter),
      MOCK_GITLEAKS_LOG: mockLog,
    },
    secReqs,
  );
  for (let i = 0; i < secResps.length; i += 1) {
    assert.equal(secResps[i].error?.code, -32602, `Expected -32602 for security request index ${i}`);
  }
  assert.equal(fs.existsSync(mockLog), false, "Mock gitleaks CLI must never be spawned for rejected inputs");

  // 4. Probe success & sanitized probe failure + Discover (dir vs staged, resumable: false, allowlist file)
  const allowlistFile = path.join(tmpHome, "custom-gitleaks-dirs.json");
  fs.writeFileSync(
    allowlistFile,
    JSON.stringify({
      allowed_dirs: [plainRepo, gitRepo, "./relative-entry", "--flag-entry"],
    }),
    "utf8",
  );

  const [rProbeOk, rDisc] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GITLEAKS_BINARY: mockBin,
      GITLEAKS_ALLOWLIST_FILE: allowlistFile,
      MOCK_GITLEAKS_LOG: mockLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(rProbeOk.available, true);
  assert.equal(rProbeOk.binary_path, mockBin);
  assert.equal(rProbeOk.version, "8.30.1");
  assert.equal(rProbeOk.error, null);
  assert.equal(rProbeOk.allowlist?.status, "configured");
  assert.equal(rProbeOk.allowlist?.source, "file");
  assert.equal(rProbeOk.allowlist?.configured_count, 2);
  assert.equal(rProbeOk.allowlist?.parse_error, null);
  assert.deepEqual(
    rProbeOk.allowlist?.rejected_entries?.map((r) => r.reason),
    ["relative_path", "remote_or_flag"],
  );
  assert.deepEqual(rDisc.allowlist, rProbeOk.allowlist);

  assert.equal(fs.existsSync(mockLog), false, "agenthub/discover must not spawn gitleaks");
  assert.equal(rDisc.sessions.length, 3, "Expected 1 dir view for plainRepo + 2 views (dir + staged) for gitRepo");
  for (const s of rDisc.sessions) {
    assert.equal(s.resumable, false, `resumable must be false for ${s.id}`);
  }
  const plainDirSession = rDisc.sessions.find((s) => s.cwd === realPlainRepo && s.id.startsWith("gitleaks_dir_"));
  const plainStagedSession = rDisc.sessions.find((s) => s.cwd === realPlainRepo && s.id.startsWith("gitleaks_staged_"));
  const gitDirSession = rDisc.sessions.find((s) => s.cwd === realGitRepo && s.id.startsWith("gitleaks_dir_"));
  const gitStagedSession = rDisc.sessions.find((s) => s.cwd === realGitRepo && s.id.startsWith("gitleaks_staged_"));
  assert.ok(plainDirSession, "plainRepo must emit gitleaks_dir_* view");
  assert.equal(plainStagedSession, undefined, "plainRepo without .git must not emit gitleaks_staged_* view");
  assert.ok(gitDirSession, "gitRepo must emit gitleaks_dir_* view");
  assert.ok(gitStagedSession, "gitRepo with .git must emit gitleaks_staged_* view");

  const [rProbeFail] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GITLEAKS_BINARY: mockBin,
      MOCK_GITLEAKS_PROBE_FAIL: "1",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(rProbeFail.available, false);
  assert.equal(rProbeFail.binary_path, null);
  assert.match(rProbeFail.error || "", /permission error/i);
  assertNoForbiddenCanaries(rProbeFail, FORBIDDEN_CANARIES);

  const rejected = await callAdapterRaw(
    pluginDir,
    { GITLEAKS_BINARY: mockBin, GITLEAKS_ALLOWLIST_FILE: allowlistFile, MOCK_GITLEAKS_LOG: mockLog },
    [
      ["agenthub/history", { sessionId: plainDirSession.id, mode: "staged" }],
      ["agenthub/history", { sessionId: gitStagedSession.id, mode: "dir" }],
      ["agenthub/history", { sessionId: "RAW_LINE_CANARY_const_apiKey_secret" }],
    ],
  );
  for (const response of rejected) assert.equal(response.error?.code, -32602);
  assertNoForbiddenCanaries(rejected, FORBIDDEN_CANARIES);
  assert.equal(fs.existsSync(mockLog), false);

  // 5. History success for dir and git --staged + exact flags + metadata-only redaction
  const [rDirHist, rStagedHist] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GITLEAKS_BINARY: path.relative(pluginDir, mockBin),
      GIT_DIR: outsideRepo,
      GIT_INDEX_FILE: path.join(outsideRepo, "other-index"),
      GITLEAKS_ALLOWLIST_FILE: allowlistFile,
      MOCK_GITLEAKS_LOG: mockLog,
    },
    [
      ["agenthub/history", { sessionId: plainDirSession.id }],
      ["agenthub/history", { sessionId: gitStagedSession.id }],
    ],
  );

  const dirText = rDirHist.items.map((i) => i.text).join("\n");
  assert.match(dirText, /Gitleaks Read-Only Secret Scan \(dir\)/);
  assert.match(dirText, /RuleID: aws-access-token/);
  assert.match(dirText, /Description: AWS Access Key ID/);
  assert.match(dirText, /File: src\/config\.js \(L12-L14\)/);
  assert.match(dirText, /Entropy: 4\.81/);
  assert.match(dirText, /Tags: key, credential/);
  assertNoForbiddenCanaries(rDirHist, FORBIDDEN_CANARIES);

  const stagedText = rStagedHist.items.map((i) => i.text).join("\n");
  assert.match(stagedText, /Gitleaks Read-Only Secret Scan \(git --staged\)/);
  assert.match(stagedText, /RuleID: github-pat-staged/);
  assert.match(stagedText, /Description: Staged GitHub PAT/);
  assert.match(stagedText, /File: src\/staged\.ts \(L12-L14\)/);
  assert.match(stagedText, /Commit: 0123456789ab/);
  assertNoForbiddenCanaries(rStagedHist, FORBIDDEN_CANARIES);

  const loggedCalls = fs
    .readFileSync(mockLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(loggedCalls.length, 2);
  assert.deepEqual(loggedCalls[0].args, ["dir", ...EXPECTED_BOUNDED_FLAGS]);
  assert.deepEqual(loggedCalls[1].args, ["git", "--staged", ...EXPECTED_BOUNDED_FLAGS]);
  for (const call of loggedCalls) {
    assert.equal(call.args.includes("--follow-symlinks"), false, "--follow-symlinks must never be passed");
    assert.equal(call.noColor, "1");
    assert.equal(call.gitDir, undefined);
    assert.equal(call.index, undefined);
  }

  // 6. Clean/empty findings ([] and null)
  for (const cleanMode of ["clean_array", "clean_null"]) {
    const [rClean] = await callAdapter(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        GITLEAKS_BINARY: mockBin,
        GITLEAKS_ALLOWLIST_FILE: allowlistFile,
        MOCK_GITLEAKS_MODE: cleanMode,
      },
      [["agenthub/history", { sessionId: plainDirSession.id }]],
    );
    assert.equal(rClean.items.length, 1);
    assert.match(rClean.items[0].text, /Findings: 0 \(clean/i);
  }

  // 7. Oversized/truncated, malformed, and schema-drifted JSON stdout (non-crashing diagnostics)
  const diagCases = [
    {
      name: "truncated",
      env: { MOCK_GITLEAKS_MODE: "oversized", GITLEAKS_MAX_STDOUT_BYTES: "160" },
      pattern: /stdout truncated/i,
    },
    {
      name: "malformed",
      env: { MOCK_GITLEAKS_MODE: "malformed" },
      pattern: /malformed JSON/i,
    },
    {
      name: "drifted_object",
      env: { MOCK_GITLEAKS_MODE: "drifted_object" },
      pattern: /schema drift/i,
    },
    {
      name: "drifted_array",
      env: { MOCK_GITLEAKS_MODE: "drifted_array" },
      pattern: /schema drift/i,
    },
  ];
  for (const dc of diagCases) {
    const [rDiag] = await callAdapter(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        GITLEAKS_BINARY: mockBin,
        GITLEAKS_ALLOWLIST_FILE: allowlistFile,
        ...dc.env,
      },
      [["agenthub/history", { sessionId: plainDirSession.id }]],
    );
    assert.equal(rDiag.items.length, 1, `Expected 1 diagnostic item for ${dc.name}`);
    assert.equal(rDiag.items[0].id, "gitleaks_diagnostic");
    assert.match(rDiag.items[0].text, dc.pattern);
    assertNoForbiddenCanaries(rDiag, FORBIDDEN_CANARIES);
  }

  // 8. Non-zero exit sanitized stderr (never echoes raw stderr or secret canaries)
  const [rExitErr] = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GITLEAKS_BINARY: mockBin,
      GITLEAKS_ALLOWLIST_FILE: allowlistFile,
      MOCK_GITLEAKS_MODE: "exit_error",
    },
    [["agenthub/history", { sessionId: plainDirSession.id }]],
  );
  assert.equal(rExitErr.error?.code, -32000);
  assert.match(rExitErr.error?.message || "", /unsupported CLI version or flag error/i);
  assertNoForbiddenCanaries(rExitErr, FORBIDDEN_CANARIES);

  // 9. session/cancel (notification and request) on slow fake CLI
  for (const cancelStyle of ["notification", "request", "eof"]) {
    const pidFile = path.join(tmpHome, `gitleaks-cancel-${cancelStyle}.pid`);
    fs.rmSync(pidFile, { force: true });
    const session = startAdapterSession(pluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GITLEAKS_BINARY: mockBin,
      GITLEAKS_ALLOWLIST_FILE: allowlistFile,
      MOCK_GITLEAKS_MODE: "slow",
      MOCK_GITLEAKS_IGNORE_TERM: "1",
      MOCK_GITLEAKS_PID_FILE: pidFile,
    });
    try {
      const startMs = Date.now();
      const params = { sessionId: plainDirSession.id };
      const histPromise = session.rpcRaw("agenthub/history", params);
      const started = await waitForFile(pidFile, 2500);
      assert.ok(started, `Expected slow fake gitleaks CLI to write PID file (${cancelStyle})`);
      const slowPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      assert.ok(Number.isInteger(slowPid) && slowPid > 0);

      if (cancelStyle === "eof") {
        session.close();
        await assert.rejects(histPromise, /Adapter exited unexpectedly/);
        assert.equal(await waitForPidExit(slowPid), true, "Host EOF must reap a scanner ignoring SIGTERM");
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
        assert.equal(exited, true, `Expected cancelled slow gitleaks process ${slowPid} to exit`);
      }
    } finally {
      session.close();
    }
  }

  // 10. Timeout enforcement even when child ignores SIGTERM
  const timeoutPidFile = path.join(tmpHome, "gitleaks-timeout.pid");
  fs.rmSync(timeoutPidFile, { force: true });
  const [rTimeout] = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GITLEAKS_BINARY: mockBin,
      GITLEAKS_ALLOWLIST_FILE: allowlistFile,
      GITLEAKS_TIMEOUT_MS: "200",
      MOCK_GITLEAKS_MODE: "slow",
      MOCK_GITLEAKS_IGNORE_TERM: "1",
      MOCK_GITLEAKS_PID_FILE: timeoutPidFile,
    },
    [["agenthub/history", { sessionId: plainDirSession.id }]],
  );
  assert.equal(rTimeout.error?.code, -32000);
  assert.match(rTimeout.error?.message || "", /timed out after 200ms/i);
  if (process.platform !== "win32" && fs.existsSync(timeoutPidFile)) {
    const timedOutPid = Number(fs.readFileSync(timeoutPidFile, "utf8").trim());
    assert.equal(await waitForPidExit(timedOutPid, 3000), true);
  }

  // 11. Windows .cmd, .bat, and .exe shim resolution via resolveSpawnSpec(..., "win32")
  const gitleaksAdapter = await import(pathToFileURL(path.join(pluginDir, "adapter.mjs")).href);
  const marker = "ghp_" + "x".repeat(50);
  const metadata = gitleaksAdapter.parseAndFormatGitleaksOutput({
    stdout: JSON.stringify([{ RuleID: "generic", File: "../outside-canary", Commit: "hidden-data", Tags: [marker] }]),
    mode: "dir",
    targetName: "fixture",
    targetRealPath: plainRepo,
  });
  assert.equal(metadata.findingsCount, 1);
  assertNoForbiddenCanaries(metadata, ["outside-canary", "hidden-data", marker.slice(0, 20)]);
  const winShimDir = path.join(tmpHome, "win-gitleaks-shim");
  fs.mkdirSync(path.join(winShimDir, "bin"), { recursive: true });
  const fakeJsEntry = path.join(winShimDir, "bin", "gitleaks.cjs");
  fs.writeFileSync(fakeJsEntry, "console.log('8.30.1');\n", "utf8");
  const npmCmdShim = path.join(winShimDir, "gitleaks.cmd");
  fs.writeFileSync(npmCmdShim, '@ECHO off\r\n"%_prog%" "%dp0%\\bin\\gitleaks.cjs" %*\r\n', "utf8");
  const rawBatShim = path.join(winShimDir, "gitleaks-raw.bat");
  fs.writeFileSync(rawBatShim, "@ECHO off\r\ngitleaks.exe %*\r\n", "utf8");
  const exeShim = path.join(winShimDir, "gitleaks.exe");
  fs.writeFileSync(exeShim, "MZ", "utf8");

  const cmdSpec = gitleaksAdapter.resolveSpawnSpec(npmCmdShim, ["version"], "win32");
  assert.equal(cmdSpec.command, process.execPath);
  assert.deepEqual(cmdSpec.args, [fakeJsEntry, "version"]);
  assert.equal(cmdSpec.options.windowsHide, true);
  assert.equal(cmdSpec.options.shell, undefined);

  const batSpec = gitleaksAdapter.resolveSpawnSpec(rawBatShim, ["version"], "win32");
  assert.equal(batSpec.command, rawBatShim);
  assert.deepEqual(batSpec.args, ["version"]);
  assert.equal(batSpec.options.shell, true);
  assert.equal(batSpec.options.windowsHide, true);

  assert.throws(
    () => gitleaksAdapter.resolveSpawnSpec(rawBatShim, ["dir", "& calc"], "win32"),
    /Unsafe shell metacharacter/,
  );

  const exeSpec = gitleaksAdapter.resolveSpawnSpec(exeShim, ["version"], "win32");
  assert.equal(exeSpec.command, exeShim);
  assert.deepEqual(exeSpec.args, ["version"]);
  assert.equal(exeSpec.options.windowsHide, true);
  assert.equal(exeSpec.options.shell, undefined);

  console.log("PASS: gitleaks read-only tool plugin isolated fake-CLI tests");
}
