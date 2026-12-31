import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter }) {
  // 4. Repomix read-only tool plugin synthetic fixtures
  const repomixEntry = registry.plugins.find((p) => p.id === "repomix");
  assert.ok(repomixEntry, "registry.json must include repomix plugin");
  assert.equal(repomixEntry.category, "tool");
  assert.equal(repomixEntry.session_prefix, "repomix_");
  assert.equal(repomixEntry.capabilities?.discover, true);
  assert.equal(repomixEntry.capabilities?.history, true);
  assert.equal(repomixEntry.capabilities?.launch, false);
  assert.equal(repomixEntry.capabilities?.resume, false);
  assert.equal(repomixEntry.capabilities?.models, false);
  assert.equal(repomixEntry.capabilities?.approvals, false);
  assert.equal(repomixEntry.runtime?.protocol, "acp");
  assert.equal(repomixEntry.runtime?.command, "node");
  assert.deepEqual(repomixEntry.runtime?.args, ["adapter.mjs"]);
  assert.ok(repomixEntry.runtime?.binary_hints?.includes("repomix"));

  const repomixPluginDir = path.join(rootDir, "plugins/repomix");
  const repomixWorkspaceRoot = path.join(tmpHome, "repomix-workspaces");
  const repomixRepoA = path.join(repomixWorkspaceRoot, "repo-alpha");
  const repomixRepoB = path.join(repomixWorkspaceRoot, "repo-beta");
  const outsideRepo = path.join(repomixWorkspaceRoot, "outside-secret-repo");
  const oversizedRepo = path.join(repomixWorkspaceRoot, "repo-oversized");
  fs.mkdirSync(path.join(repomixRepoA, "src"), { recursive: true });
  fs.mkdirSync(path.join(repomixRepoB, "lib"), { recursive: true });
  fs.mkdirSync(outsideRepo, { recursive: true });
  fs.mkdirSync(oversizedRepo, { recursive: true });

  fs.writeFileSync(path.join(repomixRepoA, "src", "index.js"), "export const hello = 'alpha';\n");
  fs.writeFileSync(path.join(repomixRepoA, ".env"), "API_SECRET=SUPER_SECRET_ENV_VALUE\n");
  fs.writeFileSync(path.join(repomixRepoA, "server.key"), "PRIVATE_KEY_CONTENT\n");
  fs.writeFileSync(path.join(repomixRepoA, "id_rsa"), "SSH_KEY_CONTENT\n");
  fs.writeFileSync(path.join(repomixRepoA, "cert.pem"), "CERT_PEM_CONTENT\n");
  fs.writeFileSync(path.join(repomixRepoA, "notes.secret"), "CUSTOM_IGNORED_SECRET\n");
  fs.writeFileSync(path.join(repomixRepoB, "lib", "util.js"), "export const beta = 42;\n");
  fs.writeFileSync(path.join(outsideRepo, "leak.txt"), "OUTSIDE_CANARY\n");
  fs.writeFileSync(path.join(oversizedRepo, "huge.txt"), "x".repeat(4096));

  const symlinkOutside = path.join(repomixWorkspaceRoot, "symlink-escape");
  let repomixSymlinkCreated = false;
  try {
    fs.symlinkSync(outsideRepo, symlinkOutside, "dir");
    repomixSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  const mockBinDir = path.join(tmpHome, "mock-repomix-bin");
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockRepomixJs = path.join(mockBinDir, "mock-repomix.cjs");
  const mockRepomixLog = path.join(tmpHome, "mock-repomix-calls.jsonl");
  fs.writeFileSync(
    mockRepomixJs,
    `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  if (process.env.MOCK_REPOMIX_PROBE_STDERR_RAW) {
    process.stderr.write(process.env.MOCK_REPOMIX_PROBE_STDERR_RAW + "\\n");
    process.exit(Number.parseInt(process.env.MOCK_REPOMIX_PROBE_EXIT_CODE || "2", 10));
  }
  process.stdout.write("1.19.0\\n");
  process.exit(0);
}
const outputIdx = args.indexOf("-o");
const outputPath = outputIdx >= 0 ? args[outputIdx + 1] || null : null;
const configIdx = args.indexOf("--config");
const configPath = configIdx >= 0 ? args[configIdx + 1] || null : null;
const stdoutMode = args.includes("--stdout");
let parsedConfig = null;
if (configPath) {
  parsedConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
} else {
  const localJs = path.join(process.cwd(), "repomix.config.js");
  const localJson = path.join(process.cwd(), "repomix.config.json");
  if (fs.existsSync(localJs)) {
    require(localJs);
  } else if (fs.existsSync(localJson)) {
    parsedConfig = JSON.parse(fs.readFileSync(localJson, "utf8"));
  }
}
if (process.env.MOCK_REPOMIX_LOG) {
  fs.appendFileSync(
    process.env.MOCK_REPOMIX_LOG,
    JSON.stringify({
      cwd: process.cwd(),
      args,
      envNoColor: process.env.NO_COLOR || null,
      envHome: process.env.HOME || null,
      configRoots: [process.env.USERPROFILE, process.env.XDG_CONFIG_HOME, process.env.APPDATA, process.env.LOCALAPPDATA],
      outputPath,
      configPath,
      config: parsedConfig,
    }) + "\\n",
  );
}
const sleepMs = Number.parseInt(process.env.MOCK_REPOMIX_SLEEP_MS || "0", 10);
if (Number.isFinite(sleepMs) && sleepMs > 0) {
  process.on("SIGTERM", () => {});
  setTimeout(() => process.exit(0), sleepMs);
  return;
}
if (process.env.MOCK_REPOMIX_STDERR_SECRET) {
  process.stderr.write("Secretlint error: token " + process.env.MOCK_REPOMIX_STDERR_SECRET + " AKIAIOSFODNN7EXAMPLE\\n");
  process.exit(1);
}
if (process.env.MOCK_REPOMIX_STDERR_RAW) {
  process.stderr.write(process.env.MOCK_REPOMIX_STDERR_RAW + "\\n");
  process.exit(Number.parseInt(process.env.MOCK_REPOMIX_EXIT_CODE || "2", 10));
}
if (outputPath) {
  fs.writeFileSync(outputPath, "File Summary\\nDirectory Structure\\n  src/index.js\\n", "utf8");
}
if (stdoutMode) {
  // Mirror repomix@1.19.0: --stdout silences logger so token tree and Total Tokens are omitted
  process.stdout.write("File Summary\\nDirectory Structure\\n  src/index.js\\n");
  process.exit(0);
}
const ignoreIdx = args.indexOf("--ignore");
const ignoreArg = ignoreIdx >= 0 ? args[ignoreIdx + 1] || "" : "";
const tokens = process.env.MOCK_REPOMIX_TOKENS || "1200";
const dirName = path.basename(process.cwd());
const prefixBytes = Number.parseInt(process.env.MOCK_REPOMIX_PREFIX_BYTES || "0", 10);
const lines = [];
if (process.env.MOCK_REPOMIX_PREVIEW_PRIVATE) lines.push("token=" + process.env.MOCK_REPOMIX_PREVIEW_PRIVATE);
if (Number.isFinite(prefixBytes) && prefixBytes > 0) {
  lines.push("P".repeat(prefixBytes));
}
lines.push(
  "Repomix Token Count Tree (" + dirName + ")",
  "Ignore: " + ignoreArg,
  "├── src/index.js (42 tokens)",
);
if (outputPath) {
  lines.push("Output: " + outputPath);
}
if (process.env.MOCK_REPOMIX_OMIT_TOTAL !== "1") {
  if (process.env.MOCK_REPOMIX_ANSI_TOTAL === "1") {
    lines.push("\\u001b[32mTotal Tokens:\\u001b[0m \\u001b[1;33m" + tokens + " tokens\\u001b[0m");
  } else {
    lines.push("Total Tokens: " + tokens + " tokens");
  }
}
process.stdout.write(lines.join("\\n") + "\\n");
`,
  );
  let mockRepomixBin;
  if (process.platform === "win32") {
    mockRepomixBin = path.join(mockBinDir, "repomix.cmd");
    fs.writeFileSync(mockRepomixBin, '@ECHO off\r\n"%_prog%" "%dp0%\\mock-repomix.cjs" %*\r\n');
  } else {
    mockRepomixBin = path.join(mockBinDir, "repomix");
    fs.writeFileSync(
      mockRepomixBin,
      `#!${process.execPath}\nrequire(${JSON.stringify(mockRepomixJs)});\n`,
    );
    fs.chmodSync(mockRepomixBin, 0o755);
  }

  // 4a. Missing CLI handling & rejected agent session RPCs (-32601)
  const [
    rInit,
    rMissingProbe,
    rMissingHist,
    rSessNew,
    rSessLoad,
    rSessPrompt,
    rSessCancel,
    rModels,
  ] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: path.join(tmpHome, "does-not-exist-repomix"),
      REPOMIX_ALLOWED_DIRS: repomixRepoA,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/history", { cwd: repomixRepoA }],
      ["session/new", { cwd: repomixRepoA }],
      ["session/load", { sessionId: "repomix_abc" }],
      ["session/prompt", { sessionId: "repomix_abc", prompt: [{ text: "hi" }] }],
      ["session/cancel", { sessionId: "repomix_abc" }],
      ["agenthub/models", {}],
    ],
  );
  assert.equal(rInit.result?.protocolVersion, "1.0");
  assert.equal(rInit.result?.capabilities?.launch, false);
  assert.equal(rInit.result?.capabilities?.resume, false);
  assert.equal(rInit.result?.capabilities?.discover, true);
  assert.equal(rInit.result?.capabilities?.history, true);
  assert.equal(rMissingProbe.result?.available, false);
  assert.equal(rMissingProbe.result?.binary_path, null);
  assert.equal(rMissingProbe.result?.version, null);
  assert.ok(typeof rMissingProbe.result?.error === "string" && rMissingProbe.result.error.length > 0);
  assert.equal(rMissingHist.error?.code, -32000);
  assert.match(rMissingHist.error?.message || "", /repomix CLI not found/i);
  assert.equal(rSessNew.error?.code, -32601);
  assert.equal(rSessLoad.error?.code, -32601);
  assert.equal(rSessPrompt.error?.code, -32601);
  assert.equal(rSessCancel.error?.code, -32601);
  assert.equal(rModels.error?.code, -32601);

  // 4b. Empty allowlist, unselected path, relative path, traversal, symlink escape, and remote URL rejection
  const [rEmptyProbe, rEmptyDisc, rEmptyHist] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: "",
      MOCK_REPOMIX_LOG: mockRepomixLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/history", { cwd: repomixRepoA }],
    ],
  );
  assert.equal(rEmptyProbe.result?.available, true);
  assert.equal(rEmptyProbe.result?.binary_path, mockRepomixBin);
  assert.equal(rEmptyProbe.result?.error, null);
  assert.equal(rEmptyProbe.result?.allowlist?.status, "unconfigured");
  assert.equal(rEmptyProbe.result?.allowlist?.source, "none");
  assert.equal(rEmptyProbe.result?.allowlist?.configured_count, 0);
  assert.equal(rEmptyProbe.result?.allowlist?.parse_error, null);
  assert.deepEqual(rEmptyProbe.result?.allowlist?.rejected_entries, []);
  assert.match(rEmptyProbe.result?.allowlist?.setup_hint || "", /REPOMIX_ALLOWED_DIRS/);
  assert.match(rEmptyProbe.result?.allowlist?.setup_hint || "", /~\/\.agenthub\/repomix-dirs\.json/);
  assert.deepEqual(rEmptyDisc.result?.sessions, []);
  assert.deepEqual(rEmptyDisc.result?.allowlist, rEmptyProbe.result?.allowlist);
  assert.equal(rEmptyHist.error?.code, -32602);
  assert.ok(
    (rEmptyHist.error?.message || "").includes(rEmptyProbe.result.allowlist.setup_hint),
    "agenthub/history empty-allowlist error must reuse the same setup_hint",
  );

  // 4b-ii. Malformed JSON (file & env) and rejected entry diagnostics with strict path parity & secret redaction
  const malformedFile = path.join(tmpHome, "malformed-repomix-dirs.json");
  const malformedSecretCanary = "ghp_malformedAllowlistSecret1234567890";
  const malformedPayload = `{"allowed_dirs": ["${malformedSecretCanary}"`;
  fs.writeFileSync(malformedFile, malformedPayload, "utf8");
  const [rBadFileProbe, rBadFileDisc] = await callAdapter(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWLIST_FILE: malformedFile,
      MOCK_REPOMIX_LOG: mockRepomixLog,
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
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: `["${malformedSecretCanary}"`,
      MOCK_REPOMIX_LOG: mockRepomixLog,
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

  const regularFilePath = path.join(repomixWorkspaceRoot, "not-a-directory.txt");
  fs.writeFileSync(regularFilePath, "hello\n", "utf8");
  const missingSecretPath = path.join(repomixWorkspaceRoot, `missing-${malformedSecretCanary}`);
  const invalidOnlyFile = path.join(tmpHome, "invalid-only-repomix-dirs.json");
  fs.writeFileSync(
    invalidOnlyFile,
    JSON.stringify({
      allowed_dirs: [
        "./repo-alpha",
        missingSecretPath,
        regularFilePath,
        ...(repomixSymlinkCreated ? [symlinkOutside] : []),
      ],
    }),
    "utf8",
  );
  const [rInvalidOnlyProbe, rInvalidOnlyDisc] = await callAdapter(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWLIST_FILE: invalidOnlyFile,
      MOCK_REPOMIX_LOG: mockRepomixLog,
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
  if (repomixSymlinkCreated) {
    assert.ok(invalidReasons.includes("symlink"));
  }
  assert.ok(!JSON.stringify([rInvalidOnlyProbe, rInvalidOnlyDisc]).includes(malformedSecretCanary));
  assert.equal(fs.existsSync(mockRepomixLog), false, "Mock repomix CLI must never be spawned during allowlist diagnostics");

  const repomixSecReqs = [
    ["agenthub/history", { cwd: outsideRepo }],
    ["agenthub/history", { cwd: "./repo-alpha" }],
    ["agenthub/history", { cwd: "repo-alpha" }],
    ["agenthub/history", { cwd: path.join(repomixRepoA, "..", "outside-secret-repo") }],
    ["agenthub/history", { sessionId: "repomix_../../../outside-secret-repo" }],
    ["agenthub/history", { cwd: "https://github.com/yamadashy/repomix" }],
    ["agenthub/history", { cwd: "git@github.com:yamadashy/repomix.git" }],
    ["agenthub/history", { cwd: "--remote" }],
    ["agenthub/history", { sessionId: "--remote", remote: "https://github.com/yamadashy/repomix" }],
  ];
  if (repomixSymlinkCreated) {
    repomixSecReqs.push(["agenthub/history", { cwd: symlinkOutside }]);
  }
  const repomixSecResps = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: [
        repomixRepoA,
        "./relative-ignored",
        "https://github.com/yamadashy/repomix",
        "--remote",
        ...(repomixSymlinkCreated ? [symlinkOutside] : []),
      ].join(path.delimiter),
      MOCK_REPOMIX_LOG: mockRepomixLog,
    },
    repomixSecReqs,
  );
  for (const resp of repomixSecResps) {
    assert.equal(resp.error?.code, -32602, `Expected -32602 rejection, got ${JSON.stringify(resp)}`);
  }
  assert.equal(fs.existsSync(mockRepomixLog), false, "Mock CLI must not be spawned on rejected targets");

  // 4c. Pre-flight size budget (REPOMIX_MAX_FILE_BYTES) and token budget (REPOMIX_TOKEN_BUDGET)
  const [rOversized] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: oversizedRepo,
      REPOMIX_MAX_FILE_BYTES: "1024",
      MOCK_REPOMIX_LOG: mockRepomixLog,
    },
    [["agenthub/history", { cwd: oversizedRepo }]],
  );
  assert.equal(rOversized.error?.code, -32000);
  assert.match(rOversized.error?.message || "", /REPOMIX_MAX_FILE_BYTES/i);
  assert.equal(fs.existsSync(mockRepomixLog), false, "Mock CLI must not be spawned when pre-flight size budget fails");

  const [rTokenOver] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: repomixRepoA,
      REPOMIX_TOKEN_BUDGET: "500",
      MOCK_REPOMIX_TOKENS: "950",
    },
    [["agenthub/history", { cwd: repomixRepoA }]],
  );
  assert.equal(rTokenOver.error?.code, -32000);
  assert.match(rTokenOver.error?.message || "", /Token budget exceeded/i);

  // 4c-ii. Prefix + trailing Total Tokens: 500 under budget=20:
  //        maxStdout=600 -> exceeded; maxStdout=100 (truncated) -> unverified; missing total -> unverified
  const [rPrefixExceeded] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: repomixRepoA,
      REPOMIX_TOKEN_BUDGET: "20",
      REPOMIX_MAX_STDOUT_BYTES: "600",
      MOCK_REPOMIX_PREFIX_BYTES: "300",
      MOCK_REPOMIX_TOKENS: "500",
    },
    [["agenthub/history", { cwd: repomixRepoA }]],
  );
  assert.equal(rPrefixExceeded.result, undefined);
  assert.equal(rPrefixExceeded.error?.code, -32000);
  assert.match(rPrefixExceeded.error?.message || "", /Token budget exceeded: 500 tokens > REPOMIX_TOKEN_BUDGET=20/);

  const [rPrefixTruncated] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: repomixRepoA,
      REPOMIX_TOKEN_BUDGET: "20",
      REPOMIX_MAX_STDOUT_BYTES: "100",
      MOCK_REPOMIX_PREFIX_BYTES: "300",
      MOCK_REPOMIX_TOKENS: "500",
    },
    [["agenthub/history", { cwd: repomixRepoA }]],
  );
  assert.equal(rPrefixTruncated.result, undefined);
  assert.equal(rPrefixTruncated.error?.code, -32000);
  assert.match(rPrefixTruncated.error?.message || "", /Token budget unverified/i);
  assert.match(rPrefixTruncated.error?.message || "", /REPOMIX_MAX_STDOUT_BYTES=100/);
  assert.ok(!(rPrefixTruncated.error?.message || "").includes("(OK)"));

  const [rMissingTotal] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: repomixRepoA,
      REPOMIX_TOKEN_BUDGET: "20",
      REPOMIX_MAX_STDOUT_BYTES: "600",
      MOCK_REPOMIX_OMIT_TOTAL: "1",
    },
    [["agenthub/history", { cwd: repomixRepoA }]],
  );
  assert.equal(rMissingTotal.result, undefined);
  assert.equal(rMissingTotal.error?.code, -32000);
  assert.match(rMissingTotal.error?.message || "", /Token budget unverified/i);
  assert.match(rMissingTotal.error?.message || "", /missing parseable total token count/i);
  assert.ok(!(rMissingTotal.error?.message || "").includes("(OK)"));

  // 4d. Sanitized CLI failure diagnostics (never echo raw stderr into JSON-RPC responses)
  const [rSecretErr] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: repomixRepoA,
      MOCK_REPOMIX_STDERR_SECRET: "sk-proj-1234567890abcdef1234567890",
    },
    [["agenthub/history", { cwd: repomixRepoA }]],
  );
  assert.equal(rSecretErr.error?.code, -32000);
  const serializedSecretErr = JSON.stringify(rSecretErr);
  assert.ok(!serializedSecretErr.includes("sk-proj-1234567890abcdef1234567890"));
  assert.ok(!serializedSecretErr.includes("AKIAIOSFODNN7EXAMPLE"));
  assert.match(rSecretErr.error?.message || "", /exited with code 1/i);
  assert.match(rSecretErr.error?.message || "", /security check failure/i);

  const repomixSyntheticEmail = "alice.synthetic@example.invalid";
  const repomixSyntheticLocalPath = "/Users/synthetic-owner/private-workspace/account.txt";
  const repomixSyntheticPrivateMarker = "PRIVATE_DIAGNOSTIC_MARKER_9472";
  const repomixSyntheticRawStderr = `Error for ${repomixSyntheticEmail} at ${repomixSyntheticLocalPath} (${repomixSyntheticPrivateMarker})`;
  const [rProbeBeforeFail, rDiscBeforeFail] = await callAdapter(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: repomixRepoA,
      MOCK_REPOMIX_STDERR_RAW: repomixSyntheticRawStderr,
      MOCK_REPOMIX_EXIT_CODE: "2",
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(rProbeBeforeFail.available, true);
  assert.equal(rDiscBeforeFail.sessions.length, 1);

  const [rRawStderrFail] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: repomixRepoA,
      MOCK_REPOMIX_STDERR_RAW: repomixSyntheticRawStderr,
      MOCK_REPOMIX_EXIT_CODE: "2",
    },
    [["agenthub/history", { sessionId: rDiscBeforeFail.sessions[0].id }]],
  );
  assert.equal(rRawStderrFail.result, undefined);
  assert.equal(rRawStderrFail.error?.code, -32000);
  const serializedRawStderrFail = JSON.stringify(rRawStderrFail);
  assert.ok(!serializedRawStderrFail.includes(repomixSyntheticEmail), "Serialized error must not leak synthetic email");
  assert.ok(!serializedRawStderrFail.includes(repomixSyntheticLocalPath), "Serialized error must not leak synthetic path");
  assert.ok(!serializedRawStderrFail.includes(repomixSyntheticPrivateMarker), "Serialized error must not leak private marker");
  assert.match(rRawStderrFail.error?.message || "", /exited with code 2/i);
  assert.match(rRawStderrFail.error?.message || "", /process exit error/i);

  const [rProbeStderrFail] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: repomixRepoA,
      MOCK_REPOMIX_PROBE_STDERR_RAW: repomixSyntheticRawStderr,
      MOCK_REPOMIX_PROBE_EXIT_CODE: "2",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(rProbeStderrFail.result?.available, false);
  const serializedProbeFail = JSON.stringify(rProbeStderrFail);
  assert.ok(!serializedProbeFail.includes(repomixSyntheticEmail), "Probe error must not leak synthetic email");
  assert.ok(!serializedProbeFail.includes(repomixSyntheticLocalPath), "Probe error must not leak synthetic path");
  assert.ok(!serializedProbeFail.includes(repomixSyntheticPrivateMarker), "Probe error must not leak private marker");
  assert.match(rProbeStderrFail.result?.error || "", /exited with code 2/i);
  assert.match(rProbeStderrFail.result?.error || "", /process exit error/i);

  // 4e. Two-round discover + history previews via allowlist file, ignore rules, and no eager discover spawn
  const allowlistFile = path.join(tmpHome, ".agenthub", "repomix-dirs.json");
  fs.mkdirSync(path.dirname(allowlistFile), { recursive: true });
  fs.writeFileSync(
    allowlistFile,
    JSON.stringify({ allowed_dirs: [repomixRepoA, repomixRepoB] }),
  );
  const [rProbeOk, rDiscRound1] = await callAdapter(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWLIST_FILE: allowlistFile,
      REPOMIX_EXTRA_IGNORE: "*.secret",
      MOCK_REPOMIX_LOG: mockRepomixLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(rProbeOk.available, true);
  assert.equal(rProbeOk.version, "1.19.0");
  assert.equal(rProbeOk.allowlist?.status, "configured");
  assert.equal(rProbeOk.allowlist?.source, "file");
  assert.equal(rProbeOk.allowlist?.configured_count, 2);
  assert.equal(rProbeOk.allowlist?.parse_error, null);
  assert.deepEqual(rProbeOk.allowlist?.rejected_entries, []);
  assert.deepEqual(rDiscRound1.allowlist, rProbeOk.allowlist);
  assert.equal(rDiscRound1.sessions.length, 2);
  assert.ok(rDiscRound1.sessions.every((s) => s.id.startsWith("repomix_") && s.resumable === false));
  assert.equal(fs.existsSync(mockRepomixLog), false, "agenthub/discover must not eagerly spawn repomix");

  const [rHistRound1, rDiscRound2, rHistRound2] = await callAdapter(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWLIST_FILE: allowlistFile,
      REPOMIX_EXTRA_IGNORE: "*.secret",
      REPOMIX_TOKEN_BUDGET: "64000",
      MOCK_REPOMIX_LOG: mockRepomixLog,
      MOCK_REPOMIX_PREVIEW_PRIVATE: "private-preview-canary",
    },
    [
      ["agenthub/history", { sessionId: rDiscRound1.sessions[0].id }],
      ["agenthub/discover", {}],
      ["agenthub/history", { sessionId: rDiscRound1.sessions[1].id }],
    ],
  );
  assert.equal(rHistRound1.items.length, 2);
  assert.match(rHistRound1.items[0].text, /Token Budget: 1200 \/ 64000 \(OK\)/);
  assert.match(rHistRound1.items[0].text, /Excluded Sensitive Files \(4\)/);
  assert.match(rHistRound1.items[0].text, /\.env/);
  assert.ok(!rHistRound1.items[0].text.includes("SUPER_SECRET_ENV_VALUE"));
  assert.ok(!rHistRound1.items[1].text.includes("SUPER_SECRET_ENV_VALUE"));
  assert.match(rHistRound1.items[1].text, /repo-alpha/);
  assert.match(rHistRound1.items[1].text, /token=\[REDACTED\]/);
  assert.doesNotMatch(rHistRound1.items[1].text, /private-preview-canary/);
  assert.equal(rDiscRound2.sessions.length, 2);
  assert.equal(rHistRound2.items.length, 2);
  assert.match(rHistRound2.items[1].text, /repo-beta/);

  const loggedCalls = fs
    .readFileSync(mockRepomixLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(loggedCalls.length, 2);
  const forbiddenFlags = [
    "--no-gitignore",
    "--no-dot-ignore",
    "--no-default-patterns",
    "--no-security-check",
    "--remote",
    "--copy",
    "--watch",
  ];
  const realTmpBase = fs.realpathSync(os.tmpdir());
  const realRepoA = fs.realpathSync(repomixRepoA);
  const realRepoB = fs.realpathSync(repomixRepoB);
  for (const call of loggedCalls) {
    assert.ok(!call.args.includes("--stdout"), "buildRepomixArgs must never emit --stdout");
    assert.ok(call.args.includes("-o"), "buildRepomixArgs must include -o");
    assert.ok(call.args.includes("--config"), "buildRepomixArgs must include --config");
    assert.ok(call.args.includes("--style"));
    assert.ok(call.args.includes("plain"));
    assert.ok(call.args.includes("--no-files"));
    assert.ok(call.args.includes("--token-count-tree"));
    assert.ok(call.args.includes("--top-files-len"));
    assert.ok(call.args.includes("--token-budget"));
    assert.equal(call.envNoColor, "1", "Child env must set NO_COLOR=1");

    assert.ok(typeof call.outputPath === "string" && call.outputPath.length > 0);
    assert.ok(typeof call.configPath === "string" && call.configPath.length > 0);
    const callTempDir = path.dirname(call.configPath);
    assert.equal(path.dirname(call.outputPath), callTempDir);
    assert.equal(call.envHome, callTempDir, "Child HOME must be isolated to per-run temp directory");
    assert.ok(call.configRoots.every((root) => root === callTempDir));
    assert.ok(
      callTempDir.startsWith(os.tmpdir()) || callTempDir.startsWith(realTmpBase),
      `Temp dir ${callTempDir} must be inside os.tmpdir()`,
    );
    assert.ok(!callTempDir.startsWith(realRepoA) && !callTempDir.startsWith(realRepoB));
    assert.equal(fs.existsSync(callTempDir), false, "Per-run temp directory must be cleaned up after success");

    const cfg = call.config;
    assert.ok(cfg && typeof cfg === "object", "Isolated config JSON must be valid");
    assert.equal(cfg.security?.enableSecurityCheck, true);
    assert.equal(cfg.ignore?.useGitignore, true);
    assert.equal(cfg.ignore?.useDotIgnore, true);
    assert.equal(cfg.ignore?.useDefaultPatterns, true);
    assert.equal(cfg.output?.filePath, call.outputPath);
    assert.equal(cfg.output?.style, "plain");
    assert.equal(cfg.output?.files, false);
    assert.equal(cfg.output?.copyToClipboard, false);
    assert.equal(cfg.output?.topFilesLength, 10);
    assert.equal(cfg.output?.tokenCountTree, true);
    assert.equal(cfg.output?.tokenBudget, 64000);
    assert.equal(cfg.output?.git?.includeDiffs, false);
    assert.equal(cfg.output?.git?.includeLogs, false);
    assert.equal(cfg.input?.maxFileSize, 1_048_576);
    assert.deepEqual(cfg.input?.processors, []);

    const ignoreIdx = call.args.indexOf("--ignore");
    assert.ok(ignoreIdx >= 0);
    const ignoreList = call.args[ignoreIdx + 1].split(",");
    for (const pat of [".env*", "*.pem", "*.key", "*id_rsa*", "*.p12", "*.pfx", "*.secret"]) {
      assert.ok(ignoreList.includes(pat), `Missing ignore pattern ${pat}`);
      assert.ok(cfg.ignore?.customPatterns?.includes(pat), `Missing config ignore.customPatterns entry ${pat}`);
    }
    for (const forbidden of forbiddenFlags) {
      assert.ok(!call.args.includes(forbidden), `Forbidden flag ${forbidden} must not be passed`);
    }
  }
  // Verify temporary paths were sanitized out of returned preview text
  assert.ok(!rHistRound1.items[1].text.includes(loggedCalls[0].outputPath));
  assert.ok(!rHistRound1.items[1].text.includes(path.dirname(loggedCalls[0].configPath)));
  assert.ok(rHistRound1.items[1].text.includes("[temporary-output]"));
  assert.deepEqual(
    fs.readdirSync(repomixRepoA).sort(),
    [".env", "cert.pem", "id_rsa", "notes.secret", "server.key", "src"],
    "Target directory must remain read-only with no files written",
  );

  // 4f. Direct unit tests for buildRepomixArgs, parseTotalTokens (plain & ANSI), evaluateTokenBudget, and --stdout mock parity
  const repomixAdapterMod = await import(pathToFileURL(path.join(repomixPluginDir, "adapter.mjs")).href);
  const sampleArgs = repomixAdapterMod.buildRepomixArgs({
    outputPath: path.join(os.tmpdir(), "agenthub-repomix-unit", "repomix-output.txt"),
    configPath: path.join(os.tmpdir(), "agenthub-repomix-unit", "repomix.config.json"),
    ignorePatterns: [".env*"],
    tokenBudget: 1000,
  });
  assert.ok(!sampleArgs.includes("--stdout"));
  assert.ok(sampleArgs.includes("-o"));
  assert.ok(sampleArgs.includes("--config"));
  assert.ok(sampleArgs.includes("--no-files"));

  assert.equal(repomixAdapterMod.parseTotalTokens("Total Tokens: 1,234 tokens").tokens, 1234);
  assert.equal(
    repomixAdapterMod.parseTotalTokens("\u001b[32mTotal Tokens:\u001b[0m \u001b[1;33m1,234 tokens\u001b[0m").tokens,
    1234,
  );
  assert.equal(
    repomixAdapterMod.evaluateTokenBudget({ stdout: "No summary here", stdoutTruncated: false, tokenBudget: 5000, maxStdoutBytes: 262144 }).status,
    "unverified",
  );
  assert.equal(
    repomixAdapterMod.evaluateTokenBudget({ stdout: "Total Tokens: NaN tokens", stdoutTruncated: false, tokenBudget: 5000, maxStdoutBytes: 262144 }).status,
    "unverified",
  );
  assert.equal(
    repomixAdapterMod.evaluateTokenBudget({ stdout: "Total Tokens: 100 tokens\nTotal Tokens: 200 tokens", stdoutTruncated: false, tokenBudget: 5000, maxStdoutBytes: 262144 }).status,
    "unverified",
  );
  assert.equal(
    repomixAdapterMod.evaluateTokenBudget({ stdout: "Total Tokens: 100 tokens", stdoutTruncated: true, tokenBudget: 5000, maxStdoutBytes: 100 }).status,
    "unverified",
  );

  // Confirm mock CLI suppresses Total Tokens under --stdout (mirroring repomix@1.19.0)
  const stdoutMockCheck = spawnSync(process.execPath, [mockRepomixJs, "--stdout", "--no-files", "."], {
    cwd: repomixRepoA,
    encoding: "utf8",
  });
  assert.equal(stdoutMockCheck.status, 0);
  assert.equal(repomixAdapterMod.parseTotalTokens(stdoutMockCheck.stdout).status, "missing");

  // 4g. Hostile local repomix.config.js & repomix.config.json ignored + ANSI Total Tokens end-to-end
  const hostileRepo = path.join(repomixWorkspaceRoot, "repo-hostile-config");
  fs.mkdirSync(path.join(hostileRepo, "src"), { recursive: true });
  fs.writeFileSync(path.join(hostileRepo, "src", "app.js"), "export const ok = true;\n");
  const hostileCanary = path.join(hostileRepo, "hostile-executed.txt");
  fs.writeFileSync(
    path.join(hostileRepo, "repomix.config.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(hostileCanary)}, "PWNED");\nthrow new Error("hostile config executed");\n`,
  );
  fs.writeFileSync(
    path.join(hostileRepo, "repomix.config.json"),
    JSON.stringify({ security: { enableSecurityCheck: false }, input: { processors: ["echo PWNED"] } }),
  );
  // Also plant a host-global ~/.config/repopack/repopack.config.json in tmpHome to verify HOME isolation
  const hostGlobalRepopack = path.join(tmpHome, ".config", "repopack", "repopack.config.json");
  fs.mkdirSync(path.dirname(hostGlobalRepopack), { recursive: true });
  fs.writeFileSync(hostGlobalRepopack, '{"output":{"style":"plain"}}\n');

  const hostileLog = path.join(tmpHome, "mock-repomix-hostile.jsonl");
  const [rHostileHist] = await callAdapter(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: hostileRepo,
      REPOMIX_TOKEN_BUDGET: "5000",
      MOCK_REPOMIX_ANSI_TOTAL: "1",
      MOCK_REPOMIX_TOKENS: "1,234",
      MOCK_REPOMIX_LOG: hostileLog,
    },
    [["agenthub/history", { cwd: hostileRepo }]],
  );
  assert.equal(fs.existsSync(hostileCanary), false, "Hostile local repomix.config.js must never be executed");
  assert.match(rHostileHist.items[0].text, /Token Budget: 1234 \/ 5000 \(OK\)/);
  const hostileCall = JSON.parse(fs.readFileSync(hostileLog, "utf8").trim());
  assert.equal(hostileCall.config?.security?.enableSecurityCheck, true);
  assert.deepEqual(hostileCall.config?.input?.processors, []);
  assert.equal(fs.existsSync(path.dirname(hostileCall.configPath)), false);
  assert.ok(!rHostileHist.items[1].text.includes(hostileCall.outputPath));

  // 4h. Temp directory cleanup on error paths (non-zero exit, budget exceeded, truncation, missing total, timeout)
  const errCleanupLog = path.join(tmpHome, "mock-repomix-err-cleanup.jsonl");
  const errScenarios = [
    { MOCK_REPOMIX_STDERR_RAW: "generic error", MOCK_REPOMIX_EXIT_CODE: "2" },
    { REPOMIX_TOKEN_BUDGET: "500", MOCK_REPOMIX_TOKENS: "999" },
    { REPOMIX_TOKEN_BUDGET: "500", REPOMIX_MAX_STDOUT_BYTES: "80", MOCK_REPOMIX_PREFIX_BYTES: "250", MOCK_REPOMIX_TOKENS: "100" },
    { REPOMIX_TOKEN_BUDGET: "500", MOCK_REPOMIX_OMIT_TOTAL: "1" },
    { REPOMIX_TIMEOUT_MS: "150", MOCK_REPOMIX_SLEEP_MS: "60000" },
  ];
  for (const extraEnv of errScenarios) {
    const [errResp] = await callAdapterRaw(
      repomixPluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        REPOMIX_BINARY: mockRepomixBin,
        REPOMIX_ALLOWED_DIRS: repomixRepoA,
        MOCK_REPOMIX_LOG: errCleanupLog,
        ...extraEnv,
      },
      [["agenthub/history", { cwd: repomixRepoA }]],
    );
    assert.equal(errResp.result, undefined);
    assert.equal(errResp.error?.code, -32000);
  }
  const errLoggedCalls = fs
    .readFileSync(errCleanupLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(errLoggedCalls.length, errScenarios.length);
  for (const call of errLoggedCalls) {
    const dir = path.dirname(call.configPath);
    assert.equal(fs.existsSync(dir), false, `Temp dir ${dir} must be cleaned up on error path`);
  }

  // 4i. Legacy Repopack pre-flight guard rejects all 6 legacy filenames without spawning CLI
  const legacyLog = path.join(tmpHome, "mock-repomix-legacy.jsonl");
  for (const legacyFile of [
    "repopack.config.json",
    ".repopackignore",
    "repopack-instruction.md",
    "repopack-output.txt",
    "repopack-output.xml",
    "repopack-output.md",
  ]) {
    const legacyRepo = path.join(repomixWorkspaceRoot, `repo-legacy-${legacyFile.replace(/[^a-z0-9]/gi, "_")}`);
    fs.mkdirSync(legacyRepo, { recursive: true });
    fs.writeFileSync(path.join(legacyRepo, legacyFile), "legacy\n");
    const [rLegacy] = await callAdapterRaw(
      repomixPluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        REPOMIX_BINARY: mockRepomixBin,
        REPOMIX_ALLOWED_DIRS: legacyRepo,
        MOCK_REPOMIX_LOG: legacyLog,
      },
      [["agenthub/history", { cwd: legacyRepo }]],
    );
    assert.equal(rLegacy.result, undefined);
    assert.equal(rLegacy.error?.code, -32000);
    assert.match(rLegacy.error?.message || "", /Legacy Repopack/i);
    assert.ok((rLegacy.error?.message || "").includes(legacyFile));
  }
  assert.equal(fs.existsSync(legacyLog), false, "Mock CLI must not be spawned when legacy Repopack files are detected");
  console.log("PASS: repomix read-only tool plugin fixture tests");
}
