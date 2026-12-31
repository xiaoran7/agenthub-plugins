import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { startAdapterSession } from "./adapter-rpc-client.mjs";

const EXPECTED_SUMMARY_FLAGS = [
  "--format",
  "json2",
  "--no-config",
  "--no-large",
  "--large-line-count",
  "40000",
  "--large-byte-count",
  "1000000",
  "--no-duplicates",
  "--sort",
  "code",
  ".",
];

const EXPECTED_HOTSPOTS_FLAGS = [
  "--format",
  "json2",
  "--by-file",
  "--no-config",
  "--no-large",
  "--large-line-count",
  "40000",
  "--large-byte-count",
  "1000000",
  "--no-duplicates",
  "--sort",
  "complexity",
  ".",
];

const EXPECTED_FORBIDDEN_FLAGS = [
  "-o",
  "--output",
  "--report",
  "--format-multi",
  "--mcp",
  "--config",
  "--include-symlinks",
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
  const entry = registry.plugins.find((p) => p.id === "scc");
  assert.ok(entry, "registry.json must include scc plugin");
  assert.equal(entry.category, "tool");
  assert.equal(entry.session_prefix, "scc_");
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
  assert.ok(entry.runtime?.binary_hints?.includes("scc"));

  const pluginDir = path.join(rootDir, "plugins/scc");
  const wsRoot = path.join(tmpHome, "scc-workspaces");
  const mainRepo = path.join(wsRoot, "metrics-repo");
  const emptyRepo = path.join(wsRoot, "empty-repo");
  const outsideRepo = path.join(wsRoot, "outside-repo");
  fs.mkdirSync(path.join(mainRepo, "src"), { recursive: true });
  fs.mkdirSync(emptyRepo, { recursive: true });
  fs.mkdirSync(outsideRepo, { recursive: true });

  const realMainRepo = fs.realpathSync(mainRepo);
  const realEmptyRepo = fs.realpathSync(emptyRepo);

  const symlinkDir = path.join(wsRoot, "symlink-to-main");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(mainRepo, symlinkDir, "dir");
    symlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  // Build isolated fake scc CLI
  const mockBinDir = path.join(tmpHome, "mock-scc-bin");
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockJs = path.join(mockBinDir, "mock-scc.cjs");
  const mockLog = path.join(tmpHome, "mock-scc-calls.jsonl");

  const FORBIDDEN_CANARIES = [
    "RAW_SOURCE_LINE_CANARY_const_secretToken",
    "RAW_STDERR_CANARY_ghp_9999999999abcdef9999",
    "RAW_SECRET_CANARY_ghp_1234567890abcdef1234",
  ];

  fs.writeFileSync(
    mockJs,
    `const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  if (process.env.MOCK_SCC_PROBE_FAIL === "1") {
    process.stderr.write("fatal: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 permission denied\\n");
    process.exit(2);
  }
  process.stdout.write("scc version 4.1.0\\n");
  process.exit(0);
}
if (process.env.MOCK_SCC_LOG) {
  fs.appendFileSync(
    process.env.MOCK_SCC_LOG,
    JSON.stringify({ cwd: process.cwd(), args, noColor: process.env.NO_COLOR || null }) + "\\n",
  );
}
if (process.env.MOCK_SCC_PID_FILE) {
  fs.writeFileSync(process.env.MOCK_SCC_PID_FILE, String(process.pid), "utf8");
}
const mode = process.env.MOCK_SCC_MODE || "normal";
if (mode === "slow") {
  if (process.env.MOCK_SCC_IGNORE_TERM === "1") {
    process.on("SIGTERM", () => {});
  }
  setTimeout(() => process.exit(0), 60000);
  return;
}
if (mode === "exit_error") {
  process.stderr.write("error: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 unknown flag --bad\\n");
  process.exit(2);
}
if (mode === "empty_stdout") {
  process.stdout.write("   \\n");
  process.exit(0);
}
if (mode === "empty_repo_array") {
  process.stdout.write(JSON.stringify({
    languageSummary: [],
    estimatedCost: 0,
    estimatedScheduleMonths: 0,
    estimatedPeople: 0,
  }) + "\\n");
  process.exit(0);
}
if (mode === "empty_repo_null") {
  process.stdout.write(JSON.stringify({
    languageSummary: null,
    estimatedCost: 0,
    estimatedScheduleMonths: 0,
    estimatedPeople: 0,
  }) + "\\n");
  process.exit(0);
}
if (mode === "malformed") {
  process.stdout.write("not-valid-json{\\n");
  process.exit(0);
}
if (mode === "drifted_array") {
  process.stdout.write(JSON.stringify([{ Name: "Go" }]) + "\\n");
  process.exit(0);
}
if (mode === "drifted_missing_summary") {
  process.stdout.write(JSON.stringify({ unexpected: "shape" }) + "\\n");
  process.exit(0);
}
if (mode === "drifted_entries") {
  process.stdout.write(JSON.stringify({ languageSummary: [{ unknownField: 123 }] }) + "\\n");
  process.exit(0);
}
if (mode === "drifted_hotspots_missing_files") {
  process.stdout.write(JSON.stringify({
    languageSummary: [{ Name: "TypeScript", Count: 2, Lines: 100, Code: 80, Comment: 10, Blank: 10, Complexity: 12 }],
    estimatedCost: 1000,
    estimatedScheduleMonths: 1,
    estimatedPeople: 1,
  }) + "\\n");
  process.exit(0);
}
if (mode === "oversized") {
  const files = Array.from({ length: 40 }, (_, i) => ({
    Language: "TypeScript",
    Filename: "module_" + i + ".ts",
    Location: "src/module_" + i + ".ts",
    Lines: 200 + i,
    Code: 160 + i,
    Comment: 20,
    Blank: 20,
    Complexity: 50 - i,
    Content: "RAW_SOURCE_LINE_CANARY_const_secretToken_" + "x".repeat(40),
  }));
  process.stdout.write(JSON.stringify({
    languageSummary: [{ Name: "TypeScript", Count: 40, Lines: 8800, Code: 7200, Comment: 800, Blank: 800, Complexity: 1200, Files: files }],
    estimatedCost: 54321,
    estimatedScheduleMonths: 4.5,
    estimatedPeople: 2.1,
  }) + "\\n");
  process.exit(0);
}
const isByFile = args.includes("--by-file");
const payload = {
  languageSummary: [
    {
      Name: "TypeScript",
      Bytes: 18400,
      CodeBytes: 15200,
      Lines: 520,
      Code: 410,
      Comment: 60,
      Blank: 50,
      Complexity: 48,
      Count: 3,
      Files: isByFile
        ? [
            {
              Language: "TypeScript",
              Filename: "engine.ts",
              Location: process.cwd() + "/src/core/engine.ts",
              Bytes: 9800,
              Lines: 280,
              Code: 220,
              Comment: 35,
              Blank: 25,
              Complexity: 31,
              Source: "RAW_SOURCE_LINE_CANARY_const_secretToken",
            },
            {
              Language: "TypeScript",
              Filename: "helper.ts",
              Location: "./src/utils/helper.ts",
              Bytes: 4200,
              Lines: 120,
              Code: 95,
              Comment: 15,
              Blank: 10,
              Complexity: 9,
              Source: "RAW_SOURCE_LINE_CANARY_const_secretToken",
            },
          ]
        : [],
    },
    {
      Name: "Rust",
      Bytes: 8200,
      CodeBytes: 6800,
      Lines: 240,
      Code: 190,
      Comment: 25,
      Blank: 25,
      Complexity: 22,
      Count: 2,
      Files: isByFile
        ? [
            {
              Language: "Rust",
              Filename: "parser.rs",
              Location: "crates/parser/src/parser.rs",
              Bytes: 6100,
              Lines: 175,
              Code: 140,
              Comment: 20,
              Blank: 15,
              Complexity: 18,
              Source: "RAW_SOURCE_LINE_CANARY_const_secretToken",
            },
          ]
        : [],
    },
  ],
  estimatedCost: 14250.4,
  estimatedScheduleMonths: 2.75,
  estimatedPeople: 1.45,
};
process.stdout.write(JSON.stringify(payload) + "\\n");
`,
  );

  let mockBin;
  if (process.platform === "win32") {
    mockBin = path.join(mockBinDir, "scc.cmd");
    fs.writeFileSync(mockBin, '@ECHO off\r\n"%_prog%" "%dp0%\\mock-scc.cjs" %*\r\n');
  } else {
    mockBin = path.join(mockBinDir, "scc");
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
      SCC_BINARY: path.join(tmpHome, "does-not-exist-scc"),
      SCC_ALLOWED_DIRS: mainRepo,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/history", { cwd: mainRepo }],
      ["session/new", { cwd: mainRepo }],
      ["session/load", { sessionId: "scc_summary_test_1234" }],
      ["session/prompt", { sessionId: "scc_summary_test_1234", prompt: [{ text: "scan" }] }],
      ["agenthub/models", {}],
      ["session/cancel", { sessionId: "scc_summary_test_1234" }],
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
  assert.match(rMissingProbe.result?.error || "", /scc CLI not found/i);
  assert.match(rMissingProbe.result?.error || "", /Install/i);
  assert.equal(rMissingHist.error?.code, -32000);
  assert.match(rMissingHist.error?.message || "", /scc CLI not found/i);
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
      SCC_BINARY: mockBin,
      SCC_ALLOWED_DIRS: "",
      MOCK_SCC_LOG: mockLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/history", { cwd: mainRepo }],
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
  assert.match(rEmptyProbe.result?.allowlist?.setup_hint || "", /SCC_ALLOWED_DIRS/);
  assert.match(rEmptyProbe.result?.allowlist?.setup_hint || "", /~\/\.agenthub\/scc-dirs\.json/);
  assert.deepEqual(rEmptyDisc.result?.sessions, []);
  assert.deepEqual(rEmptyDisc.result?.allowlist, rEmptyProbe.result?.allowlist);
  assert.equal(rEmptyHist.error?.code, -32602);
  assert.ok(
    (rEmptyHist.error?.message || "").includes(rEmptyProbe.result.allowlist.setup_hint),
    "agenthub/history empty-allowlist error must reuse the same setup_hint",
  );

  // 3b. Malformed JSON (file & env) and rejected entry diagnostics with secret redaction (zero CLI spawns)
  const malformedFile = path.join(tmpHome, "malformed-scc-dirs.json");
  const malformedSecretCanary = "ghp_malformedAllowlistSecret1234567890";
  const malformedPayload = `{"allowed_dirs": ["${malformedSecretCanary}"`;
  fs.writeFileSync(malformedFile, malformedPayload, "utf8");
  const [rBadFileProbe, rBadFileDisc] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SCC_BINARY: mockBin,
      SCC_ALLOWLIST_FILE: malformedFile,
      MOCK_SCC_LOG: mockLog,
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
      SCC_BINARY: mockBin,
      SCC_ALLOWED_DIRS: `["${malformedSecretCanary}"`,
      MOCK_SCC_LOG: mockLog,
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
  const invalidOnlyFile = path.join(tmpHome, "invalid-only-scc-dirs.json");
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
      SCC_BINARY: mockBin,
      SCC_ALLOWLIST_FILE: invalidOnlyFile,
      MOCK_SCC_LOG: mockLog,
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
  assert.equal(fs.existsSync(mockLog), false, "Mock scc CLI must never be spawned during allowlist diagnostics");

  const secReqs = [
    ["agenthub/history", { cwd: outsideRepo }],
    ["agenthub/history", { cwd: "./metrics-repo" }],
    ["agenthub/history", { cwd: "metrics-repo" }],
    ["agenthub/history", { cwd: path.join(mainRepo, "..", "outside-repo") }],
    ["agenthub/history", { sessionId: "scc_summary_../../../outside-repo" }],
    ["agenthub/history", { cwd: "https://github.com/boyter/scc" }],
    ["agenthub/history", { cwd: "git@github.com:boyter/scc.git" }],
    ["agenthub/history", { cwd: "--include-symlinks" }],
    ["agenthub/history", { sessionId: "--mcp" }],
    ["agenthub/history", { cwd: mainRepo, remote: "https://github.com/boyter/scc" }],
    ["agenthub/history", { cwd: mainRepo, url: "https://github.com/boyter/scc" }],
    ["agenthub/history", { cwd: mainRepo, mode: "raw" }],
  ];
  if (symlinkCreated) {
    secReqs.push(["agenthub/history", { cwd: symlinkDir }]);
  }
  const secResps = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SCC_BINARY: mockBin,
      SCC_ALLOWED_DIRS: [
        mainRepo,
        "./relative-ignored",
        "https://github.com/boyter/scc",
        "--include-symlinks",
        ...(symlinkCreated ? [symlinkDir] : []),
      ].join(path.delimiter),
      MOCK_SCC_LOG: mockLog,
    },
    secReqs,
  );
  for (let i = 0; i < secResps.length; i += 1) {
    assert.equal(secResps[i].error?.code, -32602, `Expected -32602 for security request index ${i}`);
  }
  assert.equal(fs.existsSync(mockLog), false, "Mock scc CLI must never be spawned for rejected inputs");

  // 4. Probe success & sanitized probe failure + Discover (summary & hotspots, resumable: false, allowlist file)
  const allowlistFile = path.join(tmpHome, "custom-scc-dirs.json");
  fs.writeFileSync(
    allowlistFile,
    JSON.stringify({
      allowed_dirs: [mainRepo, emptyRepo, "./relative-entry", "--flag-entry"],
    }),
    "utf8",
  );

  const [rProbeOk, rDisc] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SCC_BINARY: mockBin,
      SCC_ALLOWLIST_FILE: allowlistFile,
      MOCK_SCC_LOG: mockLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(rProbeOk.available, true);
  assert.equal(rProbeOk.binary_path, mockBin);
  assert.equal(rProbeOk.version, "scc version 4.1.0");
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

  assert.equal(fs.existsSync(mockLog), false, "agenthub/discover must not spawn scc");
  assert.equal(rDisc.sessions.length, 4, "Expected 2 views (summary + hotspots) per allowlisted directory");
  for (const s of rDisc.sessions) {
    assert.equal(s.resumable, false, `resumable must be false for ${s.id}`);
  }
  const mainSummarySession = rDisc.sessions.find((s) => s.cwd === realMainRepo && s.id.startsWith("scc_summary_"));
  const mainHotspotsSession = rDisc.sessions.find((s) => s.cwd === realMainRepo && s.id.startsWith("scc_hotspots_"));
  const emptySummarySession = rDisc.sessions.find((s) => s.cwd === realEmptyRepo && s.id.startsWith("scc_summary_"));
  const emptyHotspotsSession = rDisc.sessions.find((s) => s.cwd === realEmptyRepo && s.id.startsWith("scc_hotspots_"));
  assert.ok(mainSummarySession, "mainRepo must emit scc_summary_* view");
  assert.ok(mainHotspotsSession, "mainRepo must emit scc_hotspots_* view");
  assert.ok(emptySummarySession, "emptyRepo must emit scc_summary_* view");
  assert.ok(emptyHotspotsSession, "emptyRepo must emit scc_hotspots_* view");

  const [rProbeFail] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SCC_BINARY: mockBin,
      MOCK_SCC_PROBE_FAIL: "1",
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
    { SCC_BINARY: mockBin, SCC_ALLOWLIST_FILE: allowlistFile, MOCK_SCC_LOG: mockLog },
    [
      ["agenthub/history", { sessionId: mainSummarySession.id, mode: "hotspots" }],
      ["agenthub/history", { sessionId: mainHotspotsSession.id, mode: "summary" }],
      ["agenthub/history", { sessionId: "RAW_SECRET_CANARY_ghp_1234567890abcdef1234" }],
    ],
  );
  for (const response of rejected) assert.equal(response.error?.code, -32602);
  assertNoForbiddenCanaries(rejected, FORBIDDEN_CANARIES);
  assert.equal(fs.existsSync(mockLog), false);

  // 5. History success for summary and hotspots + exact flags + no raw source code leakage
  const [rSummaryHist, rHotspotsHist] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SCC_BINARY: path.relative(pluginDir, mockBin),
      SCC_ALLOWLIST_FILE: allowlistFile,
      MOCK_SCC_LOG: mockLog,
    },
    [
      ["agenthub/history", { sessionId: mainSummarySession.id }],
      ["agenthub/history", { sessionId: mainHotspotsSession.id }],
    ],
  );

  const summaryText = rSummaryHist.items.map((i) => i.text).join("\n");
  assert.match(summaryText, /SCC Read-Only Code Metrics \(summary\)/);
  assert.match(summaryText, /Languages: 2/);
  assert.match(summaryText, /Totals: Files 5 \| Lines 760 \| Code 600 \| Comments 85 \| Blank 75 \| Complexity 70/);
  assert.match(summaryText, /COCOMO Estimates: Cost \$14,250 \| Schedule 2\.75 months \| People 1\.45/);
  assert.match(summaryText, /1\. TypeScript \| Files: 3 \| Lines: 520 \| Code: 410/);
  assert.match(summaryText, /2\. Rust \| Files: 2 \| Lines: 240 \| Code: 190/);
  assertNoForbiddenCanaries(rSummaryHist, FORBIDDEN_CANARIES);

  const hotspotsText = rHotspotsHist.items.map((i) => i.text).join("\n");
  assert.match(hotspotsText, /SCC Read-Only Code Metrics \(hotspots\)/);
  assert.match(hotspotsText, /Files scanned: 3 \(showing top 3 by complexity\)/);
  assert.match(hotspotsText, /1\. src\/core\/engine\.ts \| Language: TypeScript \| Complexity: 31 \| Code: 220 \| Lines: 280/);
  assert.match(hotspotsText, /2\. crates\/parser\/src\/parser\.rs \| Language: Rust \| Complexity: 18 \| Code: 140 \| Lines: 175/);
  assert.match(hotspotsText, /3\. src\/utils\/helper\.ts \| Language: TypeScript \| Complexity: 9 \| Code: 95 \| Lines: 120/);
  assertNoForbiddenCanaries(rHotspotsHist, FORBIDDEN_CANARIES);

  const loggedCalls = fs
    .readFileSync(mockLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(loggedCalls.length, 2);
  assert.deepEqual(loggedCalls[0].args, EXPECTED_SUMMARY_FLAGS);
  assert.deepEqual(loggedCalls[1].args, EXPECTED_HOTSPOTS_FLAGS);
  for (const call of loggedCalls) {
    for (const forbidden of EXPECTED_FORBIDDEN_FLAGS) {
      assert.equal(call.args.includes(forbidden), false, `Forbidden flag ${forbidden} must never be passed`);
    }
    assert.equal(call.noColor, "1");
  }

  // 6. Empty repository (languageSummary: [] and null) in summary and hotspots modes
  for (const emptyMode of ["empty_repo_array", "empty_repo_null"]) {
    const [rEmptySum, rEmptyHot] = await callAdapter(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        SCC_BINARY: mockBin,
        SCC_ALLOWLIST_FILE: allowlistFile,
        MOCK_SCC_MODE: emptyMode,
      },
      [
        ["agenthub/history", { sessionId: emptySummarySession.id }],
        ["agenthub/history", { sessionId: emptyHotspotsSession.id }],
      ],
    );
    assert.equal(rEmptySum.items.length, 1);
    assert.match(rEmptySum.items[0].text, /Files: 0/i);
    assert.equal(rEmptyHot.items.length, 1);
    assert.match(rEmptyHot.items[0].text, /Files: 0/i);
  }

  // 7. Empty stdout, oversized/truncated stdout, malformed JSON, and schema drift (non-crashing diagnostics)
  const diagCases = [
    {
      name: "empty_stdout",
      sessionId: mainSummarySession.id,
      env: { MOCK_SCC_MODE: "empty_stdout" },
      pattern: /empty output/i,
    },
    {
      name: "truncated",
      sessionId: mainHotspotsSession.id,
      env: { MOCK_SCC_MODE: "oversized", SCC_MAX_STDOUT_BYTES: "200" },
      pattern: /stdout truncated/i,
    },
    {
      name: "malformed",
      sessionId: mainSummarySession.id,
      env: { MOCK_SCC_MODE: "malformed" },
      pattern: /malformed JSON/i,
    },
    {
      name: "drifted_array",
      sessionId: mainSummarySession.id,
      env: { MOCK_SCC_MODE: "drifted_array" },
      pattern: /schema drift/i,
    },
    {
      name: "drifted_missing_summary",
      sessionId: mainSummarySession.id,
      env: { MOCK_SCC_MODE: "drifted_missing_summary" },
      pattern: /schema drift/i,
    },
    {
      name: "drifted_entries",
      sessionId: mainSummarySession.id,
      env: { MOCK_SCC_MODE: "drifted_entries" },
      pattern: /schema drift/i,
    },
    {
      name: "drifted_hotspots_missing_files",
      sessionId: mainHotspotsSession.id,
      env: { MOCK_SCC_MODE: "drifted_hotspots_missing_files" },
      pattern: /schema drift/i,
    },
  ];
  for (const dc of diagCases) {
    const [rDiag] = await callAdapter(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        SCC_BINARY: mockBin,
        SCC_ALLOWLIST_FILE: allowlistFile,
        ...dc.env,
      },
      [["agenthub/history", { sessionId: dc.sessionId }]],
    );
    assert.equal(rDiag.items.length, 1, `Expected 1 diagnostic item for ${dc.name}`);
    assert.equal(rDiag.items[0].id, "scc_diagnostic");
    assert.match(rDiag.items[0].text, dc.pattern);
    assertNoForbiddenCanaries(rDiag, FORBIDDEN_CANARIES);
  }

  // 8. Non-zero exit sanitized stderr (never echoes raw stderr or secret canaries)
  const [rExitErr] = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SCC_BINARY: mockBin,
      SCC_ALLOWLIST_FILE: allowlistFile,
      MOCK_SCC_MODE: "exit_error",
    },
    [["agenthub/history", { sessionId: mainSummarySession.id }]],
  );
  assert.equal(rExitErr.error?.code, -32000);
  assert.match(rExitErr.error?.message || "", /unsupported CLI version or flag error/i);
  assertNoForbiddenCanaries(rExitErr, FORBIDDEN_CANARIES);

  // 9. session/cancel (notification, request) and host EOF on slow fake CLI ignoring SIGTERM
  for (const cancelStyle of ["notification", "request", "eof"]) {
    const pidFile = path.join(tmpHome, `scc-cancel-${cancelStyle}.pid`);
    fs.rmSync(pidFile, { force: true });
    const session = startAdapterSession(pluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SCC_BINARY: mockBin,
      SCC_ALLOWLIST_FILE: allowlistFile,
      MOCK_SCC_MODE: "slow",
      MOCK_SCC_IGNORE_TERM: "1",
      MOCK_SCC_PID_FILE: pidFile,
    });
    try {
      const startMs = Date.now();
      const params = { sessionId: mainSummarySession.id };
      const histPromise = session.rpcRaw("agenthub/history", params);
      const started = await waitForFile(pidFile, 2500);
      assert.ok(started, `Expected slow fake scc CLI to write PID file (${cancelStyle})`);
      const slowPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      assert.ok(Number.isInteger(slowPid) && slowPid > 0);

      if (cancelStyle === "eof") {
        session.close();
        await assert.rejects(histPromise, /Adapter exited unexpectedly/);
        if (process.platform !== "win32") {
          assert.equal(await waitForPidExit(slowPid), true, "Host EOF must reap an scc process ignoring SIGTERM");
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
        assert.equal(exited, true, `Expected cancelled slow scc process ${slowPid} to exit`);
      }
    } finally {
      session.close();
    }
  }

  // 10. Timeout enforcement even when child ignores SIGTERM
  const timeoutPidFile = path.join(tmpHome, "scc-timeout.pid");
  fs.rmSync(timeoutPidFile, { force: true });
  const [rTimeout] = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SCC_BINARY: mockBin,
      SCC_ALLOWLIST_FILE: allowlistFile,
      SCC_TIMEOUT_MS: "200",
      MOCK_SCC_MODE: "slow",
      MOCK_SCC_IGNORE_TERM: "1",
      MOCK_SCC_PID_FILE: timeoutPidFile,
    },
    [["agenthub/history", { sessionId: mainSummarySession.id }]],
  );
  assert.equal(rTimeout.error?.code, -32000);
  assert.match(rTimeout.error?.message || "", /timed out after 200ms/i);
  if (process.platform !== "win32" && fs.existsSync(timeoutPidFile)) {
    const timedOutPid = Number(fs.readFileSync(timeoutPidFile, "utf8").trim());
    assert.equal(await waitForPidExit(timedOutPid, 3000), true);
  }

  // 11. Unit checks: FORBIDDEN_CLI_FLAGS, path sanitization, and Windows .cmd/.bat/.exe shim resolution
  const sccAdapter = await import(pathToFileURL(path.join(pluginDir, "adapter.mjs")).href);
  assert.deepEqual([...sccAdapter.FORBIDDEN_CLI_FLAGS], EXPECTED_FORBIDDEN_FLAGS);
  for (const forbidden of EXPECTED_FORBIDDEN_FLAGS) {
    assert.throws(
      () => sccAdapter.assertNoForbiddenCliFlags(["--format", "json2", forbidden]),
      /Forbidden scc CLI flag/,
    );
  }
  assert.equal(sccAdapter.MAX_TIMEOUT_MS, 5500);
  assert.equal(sccAdapter.DEFAULT_TIMEOUT_MS, 4500);
  assert.equal(sccAdapter.DEFAULT_MAX_STDOUT_BYTES, 262144);

  const sanitizedHotspots = sccAdapter.parseAndFormatSccOutput({
    stdout: JSON.stringify({
      languageSummary: [
        {
          Name: "Go",
          Count: 1,
          Lines: 50,
          Code: 40,
          Comment: 5,
          Blank: 5,
          Complexity: 7,
          Files: [
            {
              Language: "Go",
              Location: "../outside-canary/secret.go",
              Lines: 50,
              Code: 40,
              Complexity: 7,
              Source: "RAW_SOURCE_LINE_CANARY_const_secretToken",
            },
          ],
        },
      ],
    }),
    mode: "hotspots",
    targetName: "fixture",
    targetRealPath: realMainRepo,
  });
  assert.equal(sanitizedHotspots.status, "ok");
  assertNoForbiddenCanaries(sanitizedHotspots, ["outside-canary", "RAW_SOURCE_LINE_CANARY_const_secretToken"]);

  const winShimDir = path.join(tmpHome, "win-scc-shim");
  fs.mkdirSync(path.join(winShimDir, "bin"), { recursive: true });
  const fakeJsEntry = path.join(winShimDir, "bin", "scc.cjs");
  fs.writeFileSync(fakeJsEntry, "console.log('scc version 4.1.0');\n", "utf8");
  const npmCmdShim = path.join(winShimDir, "scc.cmd");
  fs.writeFileSync(npmCmdShim, '@ECHO off\r\n"%_prog%" "%dp0%\\bin\\scc.cjs" %*\r\n', "utf8");
  const rawBatShim = path.join(winShimDir, "scc-raw.bat");
  fs.writeFileSync(rawBatShim, "@ECHO off\r\nscc.exe %*\r\n", "utf8");
  const exeShim = path.join(winShimDir, "scc.exe");
  fs.writeFileSync(exeShim, "MZ", "utf8");

  const cmdSpec = sccAdapter.resolveSpawnSpec(npmCmdShim, ["--version"], "win32");
  assert.equal(cmdSpec.command, process.execPath);
  assert.deepEqual(cmdSpec.args, [fakeJsEntry, "--version"]);
  assert.equal(cmdSpec.options.windowsHide, true);
  assert.equal(cmdSpec.options.shell, undefined);

  const batSpec = sccAdapter.resolveSpawnSpec(rawBatShim, ["--version"], "win32");
  assert.equal(batSpec.command, rawBatShim);
  assert.deepEqual(batSpec.args, ["--version"]);
  assert.equal(batSpec.options.shell, true);
  assert.equal(batSpec.options.windowsHide, true);

  assert.throws(
    () => sccAdapter.resolveSpawnSpec(rawBatShim, ["--format", "json2 & calc"], "win32"),
    /Unsafe shell metacharacter/,
  );

  const exeSpec = sccAdapter.resolveSpawnSpec(exeShim, ["--version"], "win32");
  assert.equal(exeSpec.command, exeShim);
  assert.deepEqual(exeSpec.args, ["--version"]);
  assert.equal(exeSpec.options.windowsHide, true);
  assert.equal(exeSpec.options.shell, undefined);

  console.log("PASS: scc read-only tool plugin isolated fake-CLI tests");
}
