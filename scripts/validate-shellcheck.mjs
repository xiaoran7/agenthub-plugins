import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { startAdapterSession } from "./adapter-rpc-client.mjs";

const EXPECTED_BASE_FLAGS = [
  "--format=json1",
  "--norc",
  "--color=never",
];

const FORBIDDEN_FLAGS = [
  "-x",
  "--external-sources",
  "-a",
  "--check-sourced",
  "-P",
  "--source-path",
  "--rcfile",
  "--files-from",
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
  const entry = registry.plugins.find((p) => p.id === "shellcheck");
  assert.ok(entry, "registry.json must include shellcheck plugin");
  assert.equal(entry.category, "tool");
  assert.equal(entry.session_prefix, "shellcheck_");
  assert.equal(entry.min_runner_version, "2.8.0");
  assert.ok(entry.aliases?.includes("shellcheck-cli"));
  assert.equal(entry.capabilities?.discover, true);
  assert.equal(entry.capabilities?.history, true);
  assert.equal(entry.capabilities?.launch, false);
  assert.equal(entry.capabilities?.resume, false);
  assert.equal(entry.capabilities?.models, false);
  assert.equal(entry.capabilities?.approvals, false);
  assert.equal(entry.runtime?.protocol, "acp");
  assert.equal(entry.runtime?.command, "node");
  assert.deepEqual(entry.runtime?.args, ["adapter.mjs"]);
  assert.ok(entry.runtime?.binary_hints?.includes("shellcheck"));

  const pluginDir = path.join(rootDir, "plugins/shellcheck");
  const wsRoot = path.join(tmpHome, "shellcheck-workspaces");
  const scriptsRepo = path.join(wsRoot, "scripts-project");
  const emptyRepo = path.join(wsRoot, "empty-project");
  const outsideRepo = path.join(wsRoot, "outside-repo");
  const capRepo = path.join(wsRoot, "cap-project");

  fs.mkdirSync(path.join(scriptsRepo, "bin"), { recursive: true });
  fs.mkdirSync(path.join(scriptsRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(scriptsRepo, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(emptyRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(emptyRepo, "node_modules"), { recursive: true });
  fs.mkdirSync(outsideRepo, { recursive: true });
  fs.mkdirSync(capRepo, { recursive: true });

  // Populate scriptsRepo with valid scripts + excluded paths
  fs.writeFileSync(path.join(scriptsRepo, "deploy.sh"), "#!/bin/sh\necho $1\n", "utf8");
  fs.writeFileSync(path.join(scriptsRepo, "bin", "setup.bash"), "#!/usr/bin/env bash\nfoo=bar\n", "utf8");
  fs.writeFileSync(path.join(scriptsRepo, "bin", "helper.ksh"), "#!/bin/ksh\necho hi\n", "utf8");
  fs.writeFileSync(path.join(scriptsRepo, ".git", "hook.sh"), "#!/bin/sh\necho ignored\n", "utf8");
  fs.writeFileSync(path.join(scriptsRepo, "node_modules", "pkg", "dep.sh"), "#!/bin/sh\necho ignored\n", "utf8");
  fs.writeFileSync(path.join(scriptsRepo, "README.md"), "# not a script\n", "utf8");
  fs.writeFileSync(path.join(scriptsRepo, "oversized.sh"), "#!/bin/sh\n" + "#".repeat(520 * 1024) + "\n", "utf8");
  fs.writeFileSync(path.join(outsideRepo, "secret-outside.sh"), "#!/bin/sh\necho outside\n", "utf8");

  // Populate emptyRepo with only excluded/non-shell/oversized files
  fs.writeFileSync(path.join(emptyRepo, "README.txt"), "no shell scripts\n", "utf8");
  fs.writeFileSync(path.join(emptyRepo, ".git", "ignored.sh"), "#!/bin/sh\necho git\n", "utf8");
  fs.writeFileSync(path.join(emptyRepo, "node_modules", "ignored.sh"), "#!/bin/sh\necho nm\n", "utf8");
  fs.writeFileSync(path.join(emptyRepo, "too-big.sh"), "#!/bin/sh\n" + "a".repeat(530 * 1024) + "\n", "utf8");

  // Populate capRepo with 105 scripts to verify 100-file cap
  for (let i = 0; i < 105; i += 1) {
    const name = `script_${String(i).padStart(3, "0")}.sh`;
    fs.writeFileSync(path.join(capRepo, name), "#!/bin/sh\necho ok\n", "utf8");
  }

  const realScriptsRepo = fs.realpathSync(scriptsRepo);
  const realEmptyRepo = fs.realpathSync(emptyRepo);

  const symlinkDir = path.join(wsRoot, "symlink-to-scripts");
  const symlinkEscapeFile = path.join(scriptsRepo, "escape-link.sh");
  const emptySymlinkFile = path.join(emptyRepo, "linked.sh");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(scriptsRepo, symlinkDir, "dir");
    fs.symlinkSync(path.join(outsideRepo, "secret-outside.sh"), symlinkEscapeFile, "file");
    fs.symlinkSync(path.join(outsideRepo, "secret-outside.sh"), emptySymlinkFile, "file");
    symlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  // Build isolated fake shellcheck CLI
  const mockBinDir = path.join(tmpHome, "mock-shellcheck-bin");
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockJs = path.join(mockBinDir, "mock-shellcheck.cjs");
  const mockLog = path.join(tmpHome, "mock-shellcheck-calls.jsonl");

  const FORBIDDEN_CANARIES = [
    "RAW_FIX_REPLACEMENT_SNIPPET_CANARY",
    "ghp_1234567890abcdef1234567890",
    "SUPER_SECRET_KV_CANARY",
    "RAW_STDERR_CANARY_ghp_9999999999abcdef9999",
    "/etc/secret-canary-path.sh",
    "../outside-escape-canary.sh",
  ];

  fs.writeFileSync(
    mockJs,
    `const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  if (process.env.MOCK_SHELLCHECK_PROBE_FAIL === "1") {
    process.stderr.write("fatal: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 permission denied\\n");
    process.exit(2);
  }
  process.stdout.write(
    "ShellCheck - shell script analysis tool\\nversion: 0.12.0\\nlicense: GNU General Public License, version 3\\nwebsite: https://www.shellcheck.net\\n",
  );
  process.exit(0);
}
if (process.env.MOCK_SHELLCHECK_LOG) {
  fs.appendFileSync(
    process.env.MOCK_SHELLCHECK_LOG,
    JSON.stringify({
      cwd: process.cwd(),
      args,
      noColor: process.env.NO_COLOR || null,
      shellcheckOpts: process.env.SHELLCHECK_OPTS,
    }) + "\\n",
  );
}
if (process.env.MOCK_SHELLCHECK_PID_FILE) {
  fs.writeFileSync(process.env.MOCK_SHELLCHECK_PID_FILE, String(process.pid), "utf8");
}
const mode = process.env.MOCK_SHELLCHECK_MODE || "findings";
if (mode === "slow") {
  if (process.env.MOCK_SHELLCHECK_IGNORE_TERM === "1") {
    process.on("SIGTERM", () => {});
  }
  setTimeout(() => process.exit(0), 60000);
  return;
}
if (mode === "exit_2") {
  process.stderr.write("deploy.sh: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 openFile: does not exist\\n");
  process.exit(2);
}
if (mode === "exit_3") {
  process.stderr.write("shellcheck: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 bad syntax\\n");
  process.exit(3);
}
if (mode === "exit_4") {
  process.stderr.write("shellcheck: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 unrecognized option\\n");
  process.exit(4);
}
if (mode === "clean") {
  process.stdout.write(JSON.stringify({ comments: [] }) + "\\n");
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
if (mode === "drifted_comments") {
  process.stdout.write(JSON.stringify({ comments: [{ unknownField: 123 }] }) + "\\n");
  process.exit(1);
}
if (mode === "oversized") {
  const big = {
    comments: Array.from({ length: 60 }, (_, i) => ({
      file: "deploy.sh",
      line: i + 1,
      endLine: i + 1,
      column: 1,
      endColumn: 10,
      level: "warning",
      code: 2086,
      message: "Double quote to prevent globbing " + "x".repeat(60),
      fix: {
        replacements: [
          {
            line: i + 1,
            column: 1,
            endLine: i + 1,
            endColumn: 5,
            precedence: 1,
            insertionPoint: "afterEnd",
            replacement: "RAW_FIX_REPLACEMENT_SNIPPET_CANARY",
          },
        ],
      },
    })),
  };
  process.stdout.write(JSON.stringify(big) + "\\n");
  process.exit(1);
}
const isWarn = args.includes("--severity=warning");
const allComments = [
  {
    file: "deploy.sh",
    line: 2,
    endLine: 2,
    column: 6,
    endColumn: 8,
    level: "error",
    code: 1009,
    message: "\\u001b[31mFatal parse error near ghp_1234567890abcdef1234567890 and token=SUPER_SECRET_KV_CANARY\\u001b[0m",
    fix: null,
  },
  {
    file: "bin/setup.bash",
    line: 2,
    endLine: 3,
    column: 1,
    endColumn: 8,
    level: "warning",
    code: 2034,
    message: "foo appears unused. Verify use (or export if used externally).",
    fix: {
      replacements: [
        {
          line: 2,
          column: 1,
          endLine: 2,
          endColumn: 8,
          precedence: 1,
          insertionPoint: "afterEnd",
          replacement: "RAW_FIX_REPLACEMENT_SNIPPET_CANARY",
        },
      ],
    },
  },
  {
    file: "/etc/secret-canary-path.sh",
    line: 4,
    endLine: 4,
    column: 1,
    endColumn: 5,
    level: "info",
    code: 2086,
    message: "Double quote to prevent globbing and word splitting.",
    fix: {
      replacements: [
        {
          line: 4,
          column: 1,
          endLine: 4,
          endColumn: 5,
          precedence: 1,
          insertionPoint: "beforeStart",
          replacement: "RAW_FIX_REPLACEMENT_SNIPPET_CANARY",
        },
      ],
    },
  },
  {
    file: "../outside-escape-canary.sh",
    line: 5,
    endLine: 5,
    column: 1,
    endColumn: 5,
    level: "style",
    code: 2086,
    message: "Prefer modern syntax.",
    fix: null,
  },
];
const filtered = isWarn
  ? allComments.filter((c) => c.level === "error" || c.level === "warning")
  : allComments;
process.stdout.write(JSON.stringify({ comments: filtered }) + "\\n");
process.exit(filtered.length > 0 ? 1 : 0);
`,
  );

  let mockBin;
  if (process.platform === "win32") {
    mockBin = path.join(mockBinDir, "shellcheck.cmd");
    fs.writeFileSync(mockBin, '@ECHO off\r\n"%_prog%" "%dp0%\\mock-shellcheck.cjs" %*\r\n');
  } else {
    mockBin = path.join(mockBinDir, "shellcheck");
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
      SHELLCHECK_BINARY: path.join(tmpHome, "does-not-exist-shellcheck"),
      SHELLCHECK_ALLOWED_DIRS: scriptsRepo,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/history", { cwd: scriptsRepo }],
      ["session/new", { cwd: scriptsRepo }],
      ["session/load", { sessionId: "shellcheck_all_test_1234" }],
      ["session/prompt", { sessionId: "shellcheck_all_test_1234", prompt: [{ text: "lint" }] }],
      ["agenthub/models", {}],
      ["session/cancel", { sessionId: "shellcheck_all_test_1234" }],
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
  assert.match(rMissingProbe.result?.error || "", /shellcheck CLI not found/i);
  assert.match(rMissingProbe.result?.error || "", /Install/i);
  assert.equal(rMissingHist.error?.code, -32000);
  assert.match(rMissingHist.error?.message || "", /shellcheck CLI not found/i);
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
      SHELLCHECK_BINARY: mockBin,
      SHELLCHECK_ALLOWED_DIRS: "",
      MOCK_SHELLCHECK_LOG: mockLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/history", { cwd: scriptsRepo }],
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
  assert.match(rEmptyProbe.result?.allowlist?.setup_hint || "", /SHELLCHECK_ALLOWED_DIRS/);
  assert.match(rEmptyProbe.result?.allowlist?.setup_hint || "", /~\/\.agenthub\/shellcheck-dirs\.json/);
  assert.deepEqual(rEmptyDisc.result?.sessions, []);
  assert.deepEqual(rEmptyDisc.result?.allowlist, rEmptyProbe.result?.allowlist);
  assert.equal(rEmptyHist.error?.code, -32602);
  assert.ok(
    (rEmptyHist.error?.message || "").includes(rEmptyProbe.result.allowlist.setup_hint),
    "agenthub/history empty-allowlist error must reuse the same setup_hint",
  );

  // 3b. Malformed JSON (file & env) and rejected entry diagnostics with secret redaction (zero CLI spawns)
  const malformedFile = path.join(tmpHome, "malformed-shellcheck-dirs.json");
  const malformedSecretCanary = "ghp_malformedAllowlistSecret1234567890";
  const malformedPayload = `{"allowed_dirs": ["${malformedSecretCanary}"`;
  fs.writeFileSync(malformedFile, malformedPayload, "utf8");
  const [rBadFileProbe, rBadFileDisc] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SHELLCHECK_BINARY: mockBin,
      SHELLCHECK_ALLOWLIST_FILE: malformedFile,
      MOCK_SHELLCHECK_LOG: mockLog,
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
      SHELLCHECK_BINARY: mockBin,
      SHELLCHECK_ALLOWED_DIRS: `["${malformedSecretCanary}"`,
      MOCK_SHELLCHECK_LOG: mockLog,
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

  const regularFilePath = path.join(wsRoot, "not-a-directory.sh");
  fs.writeFileSync(regularFilePath, "#!/usr/bin/env sh\necho hi\n", "utf8");
  const missingSecretPath = path.join(wsRoot, `missing-${malformedSecretCanary}`);
  const invalidOnlyFile = path.join(tmpHome, "invalid-only-shellcheck-dirs.json");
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
      SHELLCHECK_BINARY: mockBin,
      SHELLCHECK_ALLOWLIST_FILE: invalidOnlyFile,
      MOCK_SHELLCHECK_LOG: mockLog,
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
  assert.equal(fs.existsSync(mockLog), false, "Mock shellcheck CLI must never be spawned during allowlist diagnostics");

  const secReqs = [
    ["agenthub/history", { cwd: outsideRepo }],
    ["agenthub/history", { cwd: "./scripts-project" }],
    ["agenthub/history", { cwd: "scripts-project" }],
    ["agenthub/history", { cwd: path.join(scriptsRepo, "..", "outside-repo") }],
    ["agenthub/history", { sessionId: "shellcheck_all_../../../outside-repo" }],
    ["agenthub/history", { cwd: "https://github.com/koalaman/shellcheck" }],
    ["agenthub/history", { cwd: "git@github.com:koalaman/shellcheck.git" }],
    ["agenthub/history", { cwd: "--external-sources" }],
    ["agenthub/history", { sessionId: "-x" }],
    ["agenthub/history", { cwd: scriptsRepo, remote: "https://github.com/koalaman/shellcheck" }],
    ["agenthub/history", { cwd: scriptsRepo, mode: "invalid" }],
  ];
  if (symlinkCreated) {
    secReqs.push(["agenthub/history", { cwd: symlinkDir }]);
  }
  const secResps = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SHELLCHECK_BINARY: mockBin,
      SHELLCHECK_ALLOWED_DIRS: [
        scriptsRepo,
        "./relative-ignored",
        "https://github.com/koalaman/shellcheck",
        "--external-sources",
        ...(symlinkCreated ? [symlinkDir] : []),
      ].join(path.delimiter),
      MOCK_SHELLCHECK_LOG: mockLog,
    },
    secReqs,
  );
  for (let i = 0; i < secResps.length; i += 1) {
    assert.equal(secResps[i].error?.code, -32602, `Expected -32602 for security request index ${i}`);
  }
  assert.equal(fs.existsSync(mockLog), false, "Mock shellcheck CLI must never be spawned for rejected inputs");

  // 4. Probe success & sanitized probe failure + Discover (all + warn views, resumable: false, zero CLI spawns)
  const allowlistFile = path.join(tmpHome, "custom-shellcheck-dirs.json");
  fs.writeFileSync(
    allowlistFile,
    JSON.stringify({
      allowed_dirs: [scriptsRepo, emptyRepo, "./relative-entry", "--flag-entry"],
    }),
    "utf8",
  );

  const [rProbeOk, rDisc] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SHELLCHECK_BINARY: mockBin,
      SHELLCHECK_ALLOWLIST_FILE: allowlistFile,
      MOCK_SHELLCHECK_LOG: mockLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(rProbeOk.available, true);
  assert.equal(rProbeOk.binary_path, mockBin);
  assert.equal(rProbeOk.version, "0.12.0");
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

  assert.equal(fs.existsSync(mockLog), false, "agenthub/discover must not spawn shellcheck");
  assert.equal(rDisc.sessions.length, 4, "Expected 2 views (all + warn) per allowlisted directory");
  for (const s of rDisc.sessions) {
    assert.equal(s.resumable, false, `resumable must be false for ${s.id}`);
    assert.deepEqual(s.status, { type: "idle" });
  }
  const scriptsAllSession = rDisc.sessions.find((s) => s.cwd === realScriptsRepo && s.id.startsWith("shellcheck_all_"));
  const scriptsWarnSession = rDisc.sessions.find((s) => s.cwd === realScriptsRepo && s.id.startsWith("shellcheck_warn_"));
  const emptyAllSession = rDisc.sessions.find((s) => s.cwd === realEmptyRepo && s.id.startsWith("shellcheck_all_"));
  const emptyWarnSession = rDisc.sessions.find((s) => s.cwd === realEmptyRepo && s.id.startsWith("shellcheck_warn_"));
  assert.ok(scriptsAllSession, "scriptsRepo must emit shellcheck_all_* view");
  assert.ok(scriptsWarnSession, "scriptsRepo must emit shellcheck_warn_* view");
  assert.ok(emptyAllSession, "emptyRepo must emit shellcheck_all_* view");
  assert.ok(emptyWarnSession, "emptyRepo must emit shellcheck_warn_* view");

  const [rProbeFail] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SHELLCHECK_BINARY: mockBin,
      MOCK_SHELLCHECK_PROBE_FAIL: "1",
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
    { SHELLCHECK_BINARY: mockBin, SHELLCHECK_ALLOWLIST_FILE: allowlistFile, MOCK_SHELLCHECK_LOG: mockLog },
    [
      ["agenthub/history", { sessionId: scriptsAllSession.id, mode: "warn" }],
      ["agenthub/history", { sessionId: scriptsWarnSession.id, mode: "all" }],
    ],
  );
  for (const response of rejected) assert.equal(response.error?.code, -32602);
  assert.equal(fs.existsSync(mockLog), false);

  // 5. Empty directory (zero matching scripts) returns clean summary WITHOUT spawning shellcheck
  const [rZeroScripts] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SHELLCHECK_BINARY: mockBin,
      SHELLCHECK_ALLOWLIST_FILE: allowlistFile,
      MOCK_SHELLCHECK_LOG: mockLog,
    },
    [["agenthub/history", { sessionId: emptyAllSession.id }]],
  );
  assert.equal(rZeroScripts.items.length, 1);
  assert.equal(rZeroScripts.items[0].id, "shellcheck_summary");
  assert.match(rZeroScripts.items[0].text, /Scanned files: 0/i);
  assert.match(rZeroScripts.items[0].text, /no matching shell scripts/i);
  assert.equal(fs.existsSync(mockLog), false, "Zero-script directory must not spawn shellcheck");

  // 6. History success for all & warn views (exit 1) + exact flags + SHELLCHECK_OPTS removal + redaction
  const [rAllHist, rWarnHist] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SHELLCHECK_BINARY: path.relative(pluginDir, mockBin),
      SHELLCHECK_OPTS: "-x --external-sources --rcfile=/tmp/evil",
      SHELLCHECK_ALLOWLIST_FILE: allowlistFile,
      MOCK_SHELLCHECK_LOG: mockLog,
    },
    [
      ["agenthub/history", { sessionId: scriptsAllSession.id }],
      ["agenthub/history", { sessionId: scriptsWarnSession.id }],
    ],
  );

  const allText = rAllHist.items.map((i) => i.text).join("\n");
  assert.match(allText, /ShellCheck Read-Only Static Analysis \(all severities\)/);
  assert.match(allText, /Scanned files: 3 \(1 oversized >512 KiB skipped\)/);
  assert.match(allText, /Findings: 4/);
  assert.match(allText, /Severity breakdown: error=1, warning=1, info=1, style=1/);
  assert.match(allText, /Top rules: SC2086 \(2\), SC1009 \(1\), SC2034 \(1\)/);
  assert.match(allText, /\[ERROR\] SC1009 \| File: deploy\.sh \(L2\)/);
  assert.match(allText, /\[WARNING\] SC2034 \| File: bin\/setup\.bash \(L2-L3\).*has_fix: true/);
  assert.match(allText, /File: \(unknown\)/);
  assert.ok(!allText.includes("\u001b["), "ANSI escape sequences must be stripped");
  assertNoForbiddenCanaries(rAllHist, FORBIDDEN_CANARIES);

  const warnText = rWarnHist.items.map((i) => i.text).join("\n");
  assert.match(warnText, /ShellCheck Read-Only Static Analysis \(warnings & errors \(--severity=warning\)\)/);
  assert.match(warnText, /Findings: 2/);
  assert.match(warnText, /Severity breakdown: error=1, warning=1, info=0, style=0/);
  assertNoForbiddenCanaries(rWarnHist, FORBIDDEN_CANARIES);

  const loggedCalls = fs
    .readFileSync(mockLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(loggedCalls.length, 2);
  const expectedScripts = ["bin/helper.ksh", "bin/setup.bash", "deploy.sh"];
  assert.deepEqual(loggedCalls[0].args, [...EXPECTED_BASE_FLAGS, "--", ...expectedScripts]);
  assert.deepEqual(loggedCalls[1].args, [...EXPECTED_BASE_FLAGS, "--severity=warning", "--", ...expectedScripts]);
  for (const call of loggedCalls) {
    for (const forbidden of FORBIDDEN_FLAGS) {
      assert.equal(call.args.includes(forbidden), false, `Forbidden flag must never be passed: ${forbidden}`);
    }
    assert.equal(call.noColor, "1");
    assert.equal(call.shellcheckOpts, undefined, "SHELLCHECK_OPTS must be deleted from child env");
  }

  // 7. Clean run (exit 0)
  const [rClean] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SHELLCHECK_BINARY: mockBin,
      SHELLCHECK_ALLOWLIST_FILE: allowlistFile,
      MOCK_SHELLCHECK_MODE: "clean",
    },
    [["agenthub/history", { sessionId: scriptsAllSession.id }]],
  );
  assert.equal(rClean.items.length, 1);
  assert.equal(rClean.items[0].id, "shellcheck_summary");
  assert.match(rClean.items[0].text, /Findings: 0 \(clean/i);

  // 8. Oversized/truncated, malformed, and schema-drifted JSON stdout (non-crashing shellcheck_diagnostic)
  const diagCases = [
    {
      name: "truncated",
      env: { MOCK_SHELLCHECK_MODE: "oversized", SHELLCHECK_MAX_STDOUT_BYTES: "160" },
      pattern: /stdout truncated/i,
    },
    {
      name: "malformed",
      env: { MOCK_SHELLCHECK_MODE: "malformed" },
      pattern: /malformed JSON/i,
    },
    {
      name: "drifted_object",
      env: { MOCK_SHELLCHECK_MODE: "drifted_object" },
      pattern: /schema drift/i,
    },
    {
      name: "drifted_comments",
      env: { MOCK_SHELLCHECK_MODE: "drifted_comments" },
      pattern: /schema drift/i,
    },
  ];
  for (const dc of diagCases) {
    const [rDiag] = await callAdapter(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        SHELLCHECK_BINARY: mockBin,
        SHELLCHECK_ALLOWLIST_FILE: allowlistFile,
        ...dc.env,
      },
      [["agenthub/history", { sessionId: scriptsAllSession.id }]],
    );
    assert.equal(rDiag.items.length, 1, `Expected 1 diagnostic item for ${dc.name}`);
    assert.equal(rDiag.items[0].id, "shellcheck_diagnostic");
    assert.match(rDiag.items[0].text, dc.pattern);
    assertNoForbiddenCanaries(rDiag, FORBIDDEN_CANARIES);
  }

  // 9. Exit codes 2, 3, and 4 mapped to classified sanitized -32000 errors (no raw stderr)
  const exitCases = [
    { mode: "exit_2", pattern: /file processing error/i },
    { mode: "exit_3", pattern: /CLI syntax error/i },
    { mode: "exit_4", pattern: /unsupported CLI version or option error/i },
  ];
  for (const ec of exitCases) {
    const [rExitErr] = await callAdapterRaw(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        SHELLCHECK_BINARY: mockBin,
        SHELLCHECK_ALLOWLIST_FILE: allowlistFile,
        MOCK_SHELLCHECK_MODE: ec.mode,
      },
      [["agenthub/history", { sessionId: scriptsAllSession.id }]],
    );
    assert.equal(rExitErr.error?.code, -32000);
    assert.match(rExitErr.error?.message || "", ec.pattern);
    assertNoForbiddenCanaries(rExitErr, FORBIDDEN_CANARIES);
  }

  // 10. session/cancel (notification, request, host EOF) on slow fake CLI ignoring SIGTERM
  for (const cancelStyle of ["notification", "request", "eof"]) {
    const pidFile = path.join(tmpHome, `shellcheck-cancel-${cancelStyle}.pid`);
    fs.rmSync(pidFile, { force: true });
    const session = startAdapterSession(pluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SHELLCHECK_BINARY: mockBin,
      SHELLCHECK_ALLOWLIST_FILE: allowlistFile,
      MOCK_SHELLCHECK_MODE: "slow",
      MOCK_SHELLCHECK_IGNORE_TERM: "1",
      MOCK_SHELLCHECK_PID_FILE: pidFile,
    });
    try {
      const startMs = Date.now();
      const params = { sessionId: scriptsAllSession.id };
      const histPromise = session.rpcRaw("agenthub/history", params);
      const started = await waitForFile(pidFile, 2500);
      assert.ok(started, `Expected slow fake shellcheck CLI to write PID file (${cancelStyle})`);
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
        assert.equal(exited, true, `Expected cancelled slow shellcheck process ${slowPid} to exit`);
      }
    } finally {
      session.close();
    }
  }

  // 11. Timeout enforcement even when child ignores SIGTERM
  const timeoutPidFile = path.join(tmpHome, "shellcheck-timeout.pid");
  fs.rmSync(timeoutPidFile, { force: true });
  const [rTimeout] = await callAdapterRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      SHELLCHECK_BINARY: mockBin,
      SHELLCHECK_ALLOWLIST_FILE: allowlistFile,
      SHELLCHECK_TIMEOUT_MS: "200",
      MOCK_SHELLCHECK_MODE: "slow",
      MOCK_SHELLCHECK_IGNORE_TERM: "1",
      MOCK_SHELLCHECK_PID_FILE: timeoutPidFile,
    },
    [["agenthub/history", { sessionId: scriptsAllSession.id }]],
  );
  assert.equal(rTimeout.error?.code, -32000);
  assert.match(rTimeout.error?.message || "", /timed out after 200ms/i);
  if (process.platform !== "win32" && fs.existsSync(timeoutPidFile)) {
    const timedOutPid = Number(fs.readFileSync(timeoutPidFile, "utf8").trim());
    assert.equal(await waitForPidExit(timedOutPid, 3000), true);
  }

  // 12. Direct unit checks: 100-file preflight cap, 50-row findings cap, & Windows .exe/.cmd/.bat shim resolution
  const shellcheckAdapter = await import(pathToFileURL(path.join(pluginDir, "adapter.mjs")).href);

  const capPreflight = shellcheckAdapter.discoverShellScripts(capRepo);
  assert.equal(capPreflight.files.length, 100, "Preflight discovery must cap at 100 files");
  assert.equal(capPreflight.truncatedByFileCap, true, "Preflight discovery must record truncation when >100 files");

  const manyComments = Array.from({ length: 65 }, (_, i) => ({
    file: "deploy.sh",
    line: i + 1,
    endLine: i + 1,
    column: 1,
    endColumn: 5,
    level: "warning",
    code: 2086,
    message: `Issue ${i + 1}`,
    fix: { replacements: [{ replacement: "RAW_FIX_REPLACEMENT_SNIPPET_CANARY" }] },
  }));
  const cappedOut = shellcheckAdapter.parseAndFormatShellcheckOutput({
    stdout: JSON.stringify({ comments: manyComments }),
    stdoutTruncated: false,
    mode: "all",
    targetName: "fixture",
    scannedFilesCount: 1,
  });
  assert.equal(cappedOut.findingsCount, 65);
  assert.match(cappedOut.items[0].text, /Findings: 65 \(showing first 50\)/);
  assert.equal(cappedOut.items[1].text.split("\n").length, 50, "Findings table must be capped at 50 rows");
  assertNoForbiddenCanaries(cappedOut, FORBIDDEN_CANARIES);

  const winShimDir = path.join(tmpHome, "win-shellcheck-shim");
  fs.mkdirSync(path.join(winShimDir, "bin"), { recursive: true });
  const fakeJsEntry = path.join(winShimDir, "bin", "shellcheck.cjs");
  fs.writeFileSync(fakeJsEntry, "console.log('version: 0.12.0');\n", "utf8");
  const npmCmdShim = path.join(winShimDir, "shellcheck.cmd");
  fs.writeFileSync(npmCmdShim, '@ECHO off\r\n"%_prog%" "%dp0%\\bin\\shellcheck.cjs" %*\r\n', "utf8");
  const rawBatShim = path.join(winShimDir, "shellcheck-raw.bat");
  fs.writeFileSync(rawBatShim, "@ECHO off\r\nshellcheck.exe %*\r\n", "utf8");
  const exeShim = path.join(winShimDir, "shellcheck.exe");
  fs.writeFileSync(exeShim, "MZ", "utf8");

  const cmdSpec = shellcheckAdapter.resolveSpawnSpec(npmCmdShim, ["--version"], "win32");
  assert.equal(cmdSpec.command, process.execPath);
  assert.deepEqual(cmdSpec.args, [fakeJsEntry, "--version"]);
  assert.equal(cmdSpec.options.windowsHide, true);
  assert.equal(cmdSpec.options.shell, undefined);

  const batSpec = shellcheckAdapter.resolveSpawnSpec(rawBatShim, ["--version"], "win32");
  assert.equal(batSpec.command, rawBatShim);
  assert.deepEqual(batSpec.args, ["--version"]);
  assert.equal(batSpec.options.shell, true);
  assert.equal(batSpec.options.windowsHide, true);
  const spacedBat = path.join(winShimDir, "shellcheck tool.bat");
  const spacedSpec = shellcheckAdapter.resolveSpawnSpec(spacedBat, ["--", "my scripts/one.sh"], "win32");
  assert.equal(spacedSpec.command, `"${spacedBat}"`);
  assert.deepEqual(spacedSpec.args, ["--", '"my scripts/one.sh"']);

  assert.throws(
    () => shellcheckAdapter.resolveSpawnSpec(rawBatShim, ["--format=json1", "& calc"], "win32"),
    /Unsafe shell metacharacter/,
  );

  const exeSpec = shellcheckAdapter.resolveSpawnSpec(exeShim, ["--version"], "win32");
  assert.equal(exeSpec.command, exeShim);
  assert.deepEqual(exeSpec.args, ["--version"]);
  assert.equal(exeSpec.options.windowsHide, true);
  assert.equal(exeSpec.options.shell, undefined);

  console.log("PASS: shellcheck read-only tool plugin isolated fake-CLI tests");
}
