import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { callAdapter, callAdapterRaw, startAdapterSession } from "./adapter-rpc-client.mjs";

const EXPECTED_BASE_FLAGS = [
  "-no-color",
  "-shellcheck",
  "",
  "-pyflakes",
  "",
  "-format",
  "{{json .}}",
];

const FORBIDDEN_FLAGS = [
  "-init-config",
  "-config-file",
  "-verbose",
  "-debug",
  "-color",
  "-stdin-filename",
  "-ignore",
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

export default async function validate({
  rootDir,
  registry,
  tmpHome,
  callAdapterRaw: callRaw = callAdapterRaw,
  callAdapter: callOk = callAdapter,
}) {
  // 1. Registry & manifest contract checks
  const entry = registry.plugins.find((p) => p.id === "actionlint");
  assert.ok(entry, "registry.json must include actionlint plugin");
  assert.equal(entry.category, "tool");
  assert.equal(entry.version, "1.0.0");
  assert.equal(entry.session_prefix, "actionlint_");
  assert.equal(entry.min_runner_version, "2.8.0");
  assert.ok(entry.aliases?.includes("actionlint-cli"));
  assert.equal(entry.capabilities?.discover, true);
  assert.equal(entry.capabilities?.history, true);
  assert.equal(entry.capabilities?.launch, false);
  assert.equal(entry.capabilities?.resume, false);
  assert.equal(entry.capabilities?.models, false);
  assert.equal(entry.capabilities?.approvals, false);
  assert.equal(entry.runtime?.protocol, "acp");
  assert.equal(entry.runtime?.command, "node");
  assert.deepEqual(entry.runtime?.args, ["adapter.mjs"]);
  assert.ok(entry.runtime?.binary_hints?.includes("actionlint"));

  const pluginDir = path.join(rootDir, "plugins/actionlint");
  const wsRoot = path.join(tmpHome, "actionlint-workspaces");
  const workflowsRepo = path.join(wsRoot, "workflows-project");
  const noWorkflowsDirRepo = path.join(wsRoot, "no-workflows-project");
  const emptyWorkflowsRepo = path.join(wsRoot, "empty-workflows-project");
  const outsideRepo = path.join(wsRoot, "outside-repo");
  const capRepo = path.join(wsRoot, "cap-project");
  const symlinkedWfDirRepo = path.join(wsRoot, "symlink-wf-dir-project");

  // Create a parent .git folder in wsRoot to prove parent-directory traversal is never triggered
  fs.mkdirSync(path.join(wsRoot, ".git"), { recursive: true });
  fs.mkdirSync(path.join(workflowsRepo, ".github", "workflows", "nested"), { recursive: true });
  fs.mkdirSync(noWorkflowsDirRepo, { recursive: true });
  fs.mkdirSync(path.join(emptyWorkflowsRepo, ".github", "workflows"), { recursive: true });
  fs.mkdirSync(outsideRepo, { recursive: true });
  fs.mkdirSync(path.join(capRepo, ".github", "workflows"), { recursive: true });
  fs.mkdirSync(path.join(symlinkedWfDirRepo, ".github"), { recursive: true });

  // Populate workflowsRepo with valid .yml/.yaml + excluded/oversized/nested files
  fs.writeFileSync(
    path.join(workflowsRepo, ".github", "workflows", "ci.yml"),
    "name: CI\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(workflowsRepo, ".github", "workflows", "release.yaml"),
    "name: Release\non: workflow_dispatch\njobs:\n  pub:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo release\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(workflowsRepo, ".github", "workflows", "README.md"),
    "# not a workflow\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(workflowsRepo, ".github", "workflows", "nested", "ignored.yml"),
    "name: Nested\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(workflowsRepo, ".github", "workflows", "oversized.yml"),
    "name: Huge\n" + "#".repeat(520 * 1024) + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(outsideRepo, "secret-outside.yml"),
    "name: Outside\n",
    "utf8",
  );

  // Populate emptyWorkflowsRepo with only non-workflow & oversized files
  fs.writeFileSync(
    path.join(emptyWorkflowsRepo, ".github", "workflows", "notes.txt"),
    "no yaml here\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(emptyWorkflowsRepo, ".github", "workflows", "too-big.yaml"),
    "name: Big\n" + "a".repeat(530 * 1024) + "\n",
    "utf8",
  );

  // Populate capRepo with 105 workflows to verify 100-file cap
  for (let i = 0; i < 105; i += 1) {
    const name = `wf_${String(i).padStart(3, "0")}.yml`;
    fs.writeFileSync(path.join(capRepo, ".github", "workflows", name), "name: W\n", "utf8");
  }

  const realWorkflowsRepo = fs.realpathSync(workflowsRepo);
  const realNoWorkflowsRepo = fs.realpathSync(noWorkflowsDirRepo);
  const realEmptyWorkflowsRepo = fs.realpathSync(emptyWorkflowsRepo);
  const realSymlinkedWfDirRepo = fs.realpathSync(symlinkedWfDirRepo);

  const symlinkDir = path.join(wsRoot, "symlink-to-workflows");
  const symlinkEscapeFile = path.join(workflowsRepo, ".github", "workflows", "escape-link.yml");
  const symlinkWfDir = path.join(symlinkedWfDirRepo, ".github", "workflows");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(workflowsRepo, symlinkDir, "dir");
    fs.symlinkSync(path.join(outsideRepo, "secret-outside.yml"), symlinkEscapeFile, "file");
    fs.symlinkSync(outsideRepo, symlinkWfDir, "dir");
    symlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  // Build isolated fake actionlint CLI
  const mockBinDir = path.join(tmpHome, "mock-actionlint-bin");
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockJs = path.join(mockBinDir, "mock-actionlint.cjs");
  const mockLog = path.join(tmpHome, "mock-actionlint-calls.jsonl");

  const FORBIDDEN_CANARIES = [
    "RAW_WORKFLOW_SNIPPET_CANARY_LINE",
    "ghp_1234567890abcdef1234567890",
    "SUPER_SECRET_TOKEN_CANARY",
    "RAW_STDERR_CANARY_ghp_9999999999abcdef9999",
    "/etc/secret-canary-workflow.yml",
    "../outside-escape-canary.yml",
  ];

  fs.writeFileSync(
    mockJs,
    `const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "-version") {
  if (process.env.MOCK_ACTIONLINT_PROBE_FAIL === "1") {
    process.stderr.write("fatal: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 permission denied\\n");
    process.exit(3);
  }
  process.stdout.write(
    "1.7.12\\ninstalled by building from source\\nbuilt with go1.24.0 compiler for linux/amd64\\n",
  );
  process.exit(0);
}
if (process.env.MOCK_ACTIONLINT_LOG) {
  fs.appendFileSync(
    process.env.MOCK_ACTIONLINT_LOG,
    JSON.stringify({
      cwd: process.cwd(),
      args,
      noColor: process.env.NO_COLOR || null,
    }) + "\\n",
  );
}
if (process.env.MOCK_ACTIONLINT_PID_FILE) {
  fs.writeFileSync(process.env.MOCK_ACTIONLINT_PID_FILE, String(process.pid), "utf8");
}
const mode = process.env.MOCK_ACTIONLINT_MODE || "findings";
if (mode === "slow") {
  if (process.env.MOCK_ACTIONLINT_IGNORE_TERM === "1") {
    process.on("SIGTERM", () => {});
  }
  setTimeout(() => process.exit(0), 60000);
  return;
}
if (mode === "exit_2") {
  process.stderr.write("flag provided but not defined: RAW_STDERR_CANARY_ghp_9999999999abcdef9999\\n");
  process.exit(2);
}
if (mode === "exit_3") {
  process.stderr.write("fatal error: RAW_STDERR_CANARY_ghp_9999999999abcdef9999 cannot read file\\n");
  process.exit(3);
}
if (mode === "clean_empty") {
  process.exit(0);
}
if (mode === "clean_array") {
  process.stdout.write("[]\\n");
  process.exit(0);
}
if (mode === "malformed") {
  process.stdout.write("not-valid-json[\\n");
  process.exit(1);
}
if (mode === "drifted_object") {
  process.stdout.write(JSON.stringify({ unexpected: "shape" }) + "\\n");
  process.exit(1);
}
if (mode === "drifted_entries") {
  process.stdout.write(JSON.stringify([{ unknownField: 123 }]) + "\\n");
  process.exit(1);
}
if (mode === "oversized") {
  const big = Array.from({ length: 60 }, (_, i) => ({
    message: "expression error " + "x".repeat(60),
    filepath: ".github/workflows/ci.yml",
    line: i + 1,
    column: 5,
    kind: "expression",
    snippet: "RAW_WORKFLOW_SNIPPET_CANARY_LINE",
    end_column: 20,
  }));
  process.stdout.write(JSON.stringify(big) + "\\n");
  process.exit(1);
}
if (mode === "non_security_only") {
  const findings = [
    {
      message: "label \\"ubuntu-99\\" is unknown",
      filepath: ".github/workflows/ci.yml",
      line: 5,
      column: 14,
      kind: "runner-label",
      snippet: "RAW_WORKFLOW_SNIPPET_CANARY_LINE",
      end_column: 23,
    },
  ];
  process.stdout.write(JSON.stringify(findings) + "\\n");
  process.exit(1);
}
const findings = [
  {
    message: "\\u001b[31mcredentials exposed near ghp_1234567890abcdef1234567890 and token=SUPER_SECRET_TOKEN_CANARY\\u001b[0m",
    filepath: ".github/workflows/ci.yml",
    line: 12,
    column: 7,
    kind: "credentials",
    snippet: "RAW_WORKFLOW_SNIPPET_CANARY_LINE",
    end_column: 35,
  },
  {
    message: "workflow permission write-all is overly broad",
    filepath: ".github/workflows/release.yaml",
    line: 4,
    column: 3,
    kind: "permissions",
    snippet: "RAW_WORKFLOW_SNIPPET_CANARY_LINE",
    end_column: 15,
  },
  {
    message: "untrusted input in expression github.event.issue.title",
    filepath: ".github/workflows/ci.yml",
    line: 20,
    column: 11,
    kind: "expression",
    snippet: "RAW_WORKFLOW_SNIPPET_CANARY_LINE",
    end_column: 40,
  },
  {
    message: "workflow command set-output is deprecated",
    filepath: "/etc/secret-canary-workflow.yml",
    line: 25,
    column: 1,
    kind: "deprecated-commands",
    snippet: "RAW_WORKFLOW_SNIPPET_CANARY_LINE",
    end_column: 18,
  },
  {
    message: "label \\"ubuntu-99\\" is unknown",
    filepath: "../outside-escape-canary.yml",
    line: 5,
    column: 14,
    kind: "runner-label",
    snippet: "RAW_WORKFLOW_SNIPPET_CANARY_LINE",
    end_column: 23,
  },
  {
    message: "syntax error in cron schedule",
    filepath: ".github/workflows/release.yaml",
    line: 2,
    column: 9,
    kind: "syntax-check",
    snippet: "RAW_WORKFLOW_SNIPPET_CANARY_LINE",
    end_column: 20,
  },
];
process.stdout.write(JSON.stringify(findings) + "\\n");
process.exit(1);
`,
  );

  let mockBin;
  if (process.platform === "win32") {
    mockBin = path.join(mockBinDir, "actionlint.cmd");
    fs.writeFileSync(mockBin, '@ECHO off\r\n"%_prog%" "%dp0%\\mock-actionlint.cjs" %*\r\n');
  } else {
    mockBin = path.join(mockBinDir, "actionlint");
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
  ] = await callRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_ACTIONLINT_BIN: path.join(tmpHome, "does-not-exist-actionlint"),
      AGENTHUB_ACTIONLINT_ALLOWED_DIRS: workflowsRepo,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/history", { cwd: workflowsRepo }],
      ["session/new", { cwd: workflowsRepo }],
      ["session/load", { sessionId: "actionlint_all_test_1234" }],
      ["session/prompt", { sessionId: "actionlint_all_test_1234", prompt: [{ text: "lint" }] }],
      ["agenthub/models", {}],
      ["session/cancel", { sessionId: "actionlint_all_test_1234" }],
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
  assert.match(rMissingProbe.result?.error || "", /actionlint CLI not found/i);
  assert.match(rMissingProbe.result?.error || "", /Install/i);
  assert.equal(rMissingHist.error?.code, -32000);
  assert.match(rMissingHist.error?.message || "", /actionlint CLI not found/i);
  assert.equal(rSessNew.error?.code, -32601);
  assert.equal(rSessLoad.error?.code, -32601);
  assert.equal(rSessPrompt.error?.code, -32601);
  assert.equal(rModels.error?.code, -32601);
  assert.equal(rCancelIdle.result?.cancelled, false);

  // 3. Empty allowlist, AGENTHUB_TOOL_ALLOWED_DIRS fallback, and security input rejection (-32602, zero CLI spawns)
  const [rEmptyDisc, rEmptyHist] = await callRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_ACTIONLINT_BIN: mockBin,
      AGENTHUB_ACTIONLINT_ALLOWED_DIRS: "",
      MOCK_ACTIONLINT_LOG: mockLog,
    },
    [
      ["agenthub/discover", {}],
      ["agenthub/history", { cwd: workflowsRepo }],
    ],
  );
  assert.deepEqual(rEmptyDisc.result?.sessions, []);
  assert.equal(rEmptyHist.error?.code, -32602);

  // Fallback to AGENTHUB_TOOL_ALLOWED_DIRS when AGENTHUB_ACTIONLINT_ALLOWED_DIRS is unset
  const [rToolFallbackDisc] = await callOk(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_ACTIONLINT_BIN: mockBin,
      AGENTHUB_TOOL_ALLOWED_DIRS: workflowsRepo,
      MOCK_ACTIONLINT_LOG: mockLog,
    },
    [["agenthub/discover", {}]],
  );
  assert.equal(rToolFallbackDisc.sessions.length, 2);
  assert.ok(rToolFallbackDisc.sessions.some((s) => s.id.startsWith("actionlint_all_")));
  assert.ok(rToolFallbackDisc.sessions.some((s) => s.id.startsWith("actionlint_security_")));

  const secReqs = [
    ["agenthub/history", { cwd: outsideRepo }],
    ["agenthub/history", { cwd: "./workflows-project" }],
    ["agenthub/history", { cwd: "workflows-project" }],
    ["agenthub/history", { cwd: path.join(workflowsRepo, "..", "outside-repo") }],
    ["agenthub/history", { sessionId: "actionlint_all_../../../outside-repo" }],
    ["agenthub/history", { cwd: "https://github.com/rhysd/actionlint" }],
    ["agenthub/history", { cwd: "git@github.com:rhysd/actionlint.git" }],
    ["agenthub/history", { cwd: "-init-config" }],
    ["agenthub/history", { sessionId: "-init-config" }],
    ["agenthub/history", { cwd: workflowsRepo, remote: "https://github.com/rhysd/actionlint" }],
    ["agenthub/history", { cwd: workflowsRepo, mode: "invalid" }],
  ];
  if (symlinkCreated) {
    secReqs.push(["agenthub/history", { cwd: symlinkDir }]);
  }
  const secResps = await callRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_ACTIONLINT_BIN: mockBin,
      AGENTHUB_ACTIONLINT_ALLOWED_DIRS: [
        workflowsRepo,
        "./relative-ignored",
        "https://github.com/rhysd/actionlint",
        "-init-config",
        ...(symlinkCreated ? [symlinkDir] : []),
      ].join(path.delimiter),
      MOCK_ACTIONLINT_LOG: mockLog,
    },
    secReqs,
  );
  for (let i = 0; i < secResps.length; i += 1) {
    assert.equal(secResps[i].error?.code, -32602, `Expected -32602 for security request index ${i}`);
  }
  assert.equal(fs.existsSync(mockLog), false, "Mock actionlint CLI must never be spawned for rejected inputs");

  // 4. Probe success & sanitized probe failure + Discover (all + security views, resumable: false, zero CLI spawns)
  const allowlistFile = path.join(tmpHome, "custom-actionlint-dirs.json");
  fs.writeFileSync(
    allowlistFile,
    JSON.stringify({
      allowed_dirs: [
        workflowsRepo,
        noWorkflowsDirRepo,
        emptyWorkflowsRepo,
        symlinkedWfDirRepo,
        "./relative-entry",
        "-init-config",
      ],
    }),
    "utf8",
  );

  const [rProbeOk, rDisc] = await callOk(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_ACTIONLINT_BIN: mockBin,
      ACTIONLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_ACTIONLINT_LOG: mockLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(rProbeOk.available, true);
  assert.equal(rProbeOk.binary_path, mockBin);
  assert.equal(rProbeOk.version, "1.7.12");
  assert.equal(rProbeOk.error, null);

  assert.equal(fs.existsSync(mockLog), false, "agenthub/discover must not spawn actionlint");
  assert.equal(rDisc.sessions.length, 8, "Expected 2 views (all + security) per allowlisted directory");
  for (const s of rDisc.sessions) {
    assert.equal(s.resumable, false, `resumable must be false for ${s.id}`);
    assert.deepEqual(s.status, { type: "idle" });
  }
  const wfAllSession = rDisc.sessions.find((s) => s.cwd === realWorkflowsRepo && s.id.startsWith("actionlint_all_"));
  const wfSecSession = rDisc.sessions.find((s) => s.cwd === realWorkflowsRepo && s.id.startsWith("actionlint_security_"));
  const noWfAllSession = rDisc.sessions.find((s) => s.cwd === realNoWorkflowsRepo && s.id.startsWith("actionlint_all_"));
  const emptyWfAllSession = rDisc.sessions.find((s) => s.cwd === realEmptyWorkflowsRepo && s.id.startsWith("actionlint_all_"));
  const symWfDirAllSession = rDisc.sessions.find((s) => s.cwd === realSymlinkedWfDirRepo && s.id.startsWith("actionlint_all_"));
  assert.ok(wfAllSession, "workflowsRepo must emit actionlint_all_* view");
  assert.ok(wfSecSession, "workflowsRepo must emit actionlint_security_* view");
  assert.ok(noWfAllSession, "noWorkflowsDirRepo must emit actionlint_all_* view");
  assert.ok(emptyWfAllSession, "emptyWorkflowsRepo must emit actionlint_all_* view");
  assert.ok(symWfDirAllSession, "symlinkedWfDirRepo must emit actionlint_all_* view");

  const [rProbeFail] = await callOk(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_ACTIONLINT_BIN: mockBin,
      MOCK_ACTIONLINT_PROBE_FAIL: "1",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(rProbeFail.available, false);
  assert.equal(rProbeFail.binary_path, null);
  assert.match(rProbeFail.error || "", /permission error/i);
  assertNoForbiddenCanaries(rProbeFail, FORBIDDEN_CANARIES);

  // Mode mismatch rejection
  const rejected = await callRaw(
    pluginDir,
    { AGENTHUB_ACTIONLINT_BIN: mockBin, ACTIONLINT_ALLOWLIST_FILE: allowlistFile, MOCK_ACTIONLINT_LOG: mockLog },
    [
      ["agenthub/history", { sessionId: wfAllSession.id, mode: "security" }],
      ["agenthub/history", { sessionId: wfSecSession.id, mode: "all" }],
    ],
  );
  for (const response of rejected) assert.equal(response.error?.code, -32602);
  assert.equal(fs.existsSync(mockLog), false);

  // 5. No .github/workflows, empty .github/workflows, and symlinked .github/workflows return clean zero-workflow summaries WITHOUT spawning actionlint
  const [rNoWf, rEmptyWf, rSymWfDir] = await callOk(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_ACTIONLINT_BIN: mockBin,
      ACTIONLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_ACTIONLINT_LOG: mockLog,
    },
    [
      ["agenthub/history", { sessionId: noWfAllSession.id }],
      ["agenthub/history", { sessionId: emptyWfAllSession.id }],
      ["agenthub/history", { sessionId: symWfDirAllSession.id }],
    ],
  );
  assert.equal(rNoWf.items.length, 1);
  assert.equal(rNoWf.items[0].id, "actionlint_summary");
  assert.match(rNoWf.items[0].text, /Scanned workflow files: 0/i);
  assert.match(rNoWf.items[0].text, /no \.github\/workflows directory found; actionlint not invoked/i);

  assert.equal(rEmptyWf.items.length, 1);
  assert.equal(rEmptyWf.items[0].id, "actionlint_summary");
  assert.match(rEmptyWf.items[0].text, /Scanned workflow files: 0 \(1 oversized >512 KiB skipped\)/i);
  assert.match(rEmptyWf.items[0].text, /no matching workflow files in \.github\/workflows; actionlint not invoked/i);

  if (symlinkCreated) {
    assert.equal(rSymWfDir.items.length, 1);
    assert.equal(rSymWfDir.items[0].id, "actionlint_summary");
    assert.match(rSymWfDir.items[0].text, /Scanned workflow files: 0 \(1 symlink\/escaping path\(s\) skipped\)/i);
  }
  assert.equal(fs.existsSync(mockLog), false, "Zero-workflow directories must not spawn actionlint");

  // 6. History success for all & security views (exit 1) + exact flags + snippet omission + redaction
  const [rAllHist, rSecHist] = await callOk(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_ACTIONLINT_BIN: path.relative(pluginDir, mockBin),
      ACTIONLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_ACTIONLINT_LOG: mockLog,
    },
    [
      ["agenthub/history", { sessionId: wfAllSession.id }],
      ["agenthub/history", { sessionId: wfSecSession.id }],
    ],
  );

  const allText = rAllHist.items.map((i) => i.text).join("\n");
  assert.match(allText, /actionlint Read-Only Workflow Analysis \(all built-in rules\)/);
  assert.match(allText, /Scanned workflow files: 2/);
  assert.match(allText, /1 oversized >512 KiB skipped/);
  if (symlinkCreated) {
    assert.match(allText, /1 symlink\/escaping path\(s\) skipped/);
  }
  assert.match(allText, /Findings: 6/);
  assert.match(allText, /\[credentials\] \| File: \.github\/workflows\/ci\.yml \(L12:C7-C35\)/);
  assert.match(allText, /\[permissions\] \| File: \.github\/workflows\/release\.yaml \(L4:C3-C15\)/);
  assert.match(allText, /\[runner-label\] \| File: \(unknown\)/);
  assert.match(allText, /\[syntax-check\] \| File: \.github\/workflows\/release\.yaml/);
  assert.ok(!allText.includes("\u001b["), "ANSI escape sequences must be stripped");
  assertNoForbiddenCanaries(rAllHist, FORBIDDEN_CANARIES);

  const secText = rSecHist.items.map((i) => i.text).join("\n");
  assert.match(secText, /actionlint Read-Only Workflow Analysis \(security rules/);
  assert.match(secText, /Findings: 4/);
  assert.match(secText, /Filtered out non-security findings: 2/);
  assert.match(secText, /\[credentials\]/);
  assert.match(secText, /\[permissions\]/);
  assert.match(secText, /\[expression\]/);
  assert.match(secText, /\[deprecated-commands\]/);
  assert.ok(!secText.includes("[runner-label]"), "Security view must filter out runner-label");
  assert.ok(!secText.includes("[syntax-check]"), "Security view must filter out syntax-check");
  assertNoForbiddenCanaries(rSecHist, FORBIDDEN_CANARIES);

  const loggedCalls = fs
    .readFileSync(mockLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(loggedCalls.length, 2);
  const expectedWorkflows = [".github/workflows/ci.yml", ".github/workflows/release.yaml"];
  for (const call of loggedCalls) {
    assert.equal(call.cwd, realWorkflowsRepo);
    assert.deepEqual(call.args, [...EXPECTED_BASE_FLAGS, "--", ...expectedWorkflows]);
    // Verify -shellcheck "" and -pyflakes "" enforcement
    const scIdx = call.args.indexOf("-shellcheck");
    const pfIdx = call.args.indexOf("-pyflakes");
    assert.ok(scIdx >= 0 && call.args[scIdx + 1] === "", "-shellcheck \"\" must be passed");
    assert.ok(pfIdx >= 0 && call.args[pfIdx + 1] === "", "-pyflakes \"\" must be passed");
    for (const forbidden of FORBIDDEN_FLAGS) {
      assert.equal(call.args.includes(forbidden), false, `Forbidden flag must never be passed: ${forbidden}`);
    }
    assert.equal(call.noColor, "1");
  }

  // 7. Clean runs (exit 0 with empty stdout and with []) + security view with only non-security findings
  const [rCleanEmpty] = await callOk(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_ACTIONLINT_BIN: mockBin,
      ACTIONLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_ACTIONLINT_MODE: "clean_empty",
    },
    [["agenthub/history", { sessionId: wfAllSession.id }]],
  );
  assert.equal(rCleanEmpty.items.length, 1);
  assert.equal(rCleanEmpty.items[0].id, "actionlint_summary");
  assert.match(rCleanEmpty.items[0].text, /Findings: 0 \(clean/i);

  const [rCleanArray] = await callOk(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_ACTIONLINT_BIN: mockBin,
      ACTIONLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_ACTIONLINT_MODE: "clean_array",
    },
    [["agenthub/history", { sessionId: wfAllSession.id }]],
  );
  assert.equal(rCleanArray.items.length, 1);
  assert.equal(rCleanArray.items[0].id, "actionlint_summary");
  assert.match(rCleanArray.items[0].text, /Findings: 0 \(clean/i);

  const [rSecClean] = await callOk(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_ACTIONLINT_BIN: mockBin,
      ACTIONLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_ACTIONLINT_MODE: "non_security_only",
    },
    [["agenthub/history", { sessionId: wfSecSession.id }]],
  );
  assert.equal(rSecClean.items.length, 1);
  assert.match(rSecClean.items[0].text, /Findings: 0 \(clean — no security workflow issues detected; 1 non-security finding\(s\) filtered out\)/);

  // 8. Oversized/truncated, malformed, and schema-drifted JSON stdout (non-crashing actionlint_diagnostic)
  const diagCases = [
    {
      name: "truncated",
      env: { MOCK_ACTIONLINT_MODE: "oversized", AGENTHUB_ACTIONLINT_MAX_STDOUT_BYTES: "160" },
      pattern: /stdout truncated/i,
    },
    {
      name: "malformed",
      env: { MOCK_ACTIONLINT_MODE: "malformed" },
      pattern: /malformed JSON/i,
    },
    {
      name: "drifted_object",
      env: { MOCK_ACTIONLINT_MODE: "drifted_object" },
      pattern: /schema drift/i,
    },
    {
      name: "drifted_entries",
      env: { MOCK_ACTIONLINT_MODE: "drifted_entries" },
      pattern: /schema drift/i,
    },
  ];
  for (const dc of diagCases) {
    const [rDiag] = await callOk(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        AGENTHUB_ACTIONLINT_BIN: mockBin,
        ACTIONLINT_ALLOWLIST_FILE: allowlistFile,
        ...dc.env,
      },
      [["agenthub/history", { sessionId: wfAllSession.id }]],
    );
    assert.equal(rDiag.items.length, 1, `Expected 1 diagnostic item for ${dc.name}`);
    assert.equal(rDiag.items[0].id, "actionlint_diagnostic");
    assert.match(rDiag.items[0].text, dc.pattern);
    assertNoForbiddenCanaries(rDiag, FORBIDDEN_CANARIES);
  }

  // 9. Exit codes 2 and 3 mapped to classified sanitized -32000 errors (no raw stderr)
  const exitCases = [
    { mode: "exit_2", pattern: /invalid CLI option/i },
    { mode: "exit_3", pattern: /fatal analysis error/i },
  ];
  for (const ec of exitCases) {
    const [rExitErr] = await callRaw(
      pluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        AGENTHUB_ACTIONLINT_BIN: mockBin,
        ACTIONLINT_ALLOWLIST_FILE: allowlistFile,
        MOCK_ACTIONLINT_MODE: ec.mode,
      },
      [["agenthub/history", { sessionId: wfAllSession.id }]],
    );
    assert.equal(rExitErr.error?.code, -32000);
    assert.match(rExitErr.error?.message || "", ec.pattern);
    assertNoForbiddenCanaries(rExitErr, FORBIDDEN_CANARIES);
  }

  // 10. session/cancel (notification, request, host EOF) on slow fake CLI ignoring SIGTERM
  for (const cancelStyle of ["notification", "request", "eof"]) {
    const pidFile = path.join(tmpHome, `actionlint-cancel-${cancelStyle}.pid`);
    fs.rmSync(pidFile, { force: true });
    const session = startAdapterSession(pluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_ACTIONLINT_BIN: mockBin,
      ACTIONLINT_ALLOWLIST_FILE: allowlistFile,
      MOCK_ACTIONLINT_MODE: "slow",
      MOCK_ACTIONLINT_IGNORE_TERM: "1",
      MOCK_ACTIONLINT_PID_FILE: pidFile,
    });
    try {
      const startMs = Date.now();
      const params = { sessionId: wfAllSession.id };
      const histPromise = session.rpcRaw("agenthub/history", params);
      const started = await waitForFile(pidFile, 2500);
      assert.ok(started, `Expected slow fake actionlint CLI to write PID file (${cancelStyle})`);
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
        assert.equal(exited, true, `Expected cancelled slow actionlint process ${slowPid} to exit`);
      }
    } finally {
      session.close();
    }
  }

  // 11. Timeout enforcement even when child ignores SIGTERM
  const timeoutPidFile = path.join(tmpHome, "actionlint-timeout.pid");
  fs.rmSync(timeoutPidFile, { force: true });
  const [rTimeout] = await callRaw(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_ACTIONLINT_BIN: mockBin,
      ACTIONLINT_ALLOWLIST_FILE: allowlistFile,
      AGENTHUB_ACTIONLINT_TIMEOUT_MS: "200",
      MOCK_ACTIONLINT_MODE: "slow",
      MOCK_ACTIONLINT_IGNORE_TERM: "1",
      MOCK_ACTIONLINT_PID_FILE: timeoutPidFile,
    },
    [["agenthub/history", { sessionId: wfAllSession.id }]],
  );
  assert.equal(rTimeout.error?.code, -32000);
  assert.match(rTimeout.error?.message || "", /timed out after 200ms/i);
  if (process.platform !== "win32" && fs.existsSync(timeoutPidFile)) {
    const timedOutPid = Number(fs.readFileSync(timeoutPidFile, "utf8").trim());
    assert.equal(await waitForPidExit(timedOutPid, 3000), true);
  }

  // 12. Direct unit checks: 100-file preflight cap, 50-row findings cap, forbidden flag guard, & Windows .exe/.cmd/.bat shim resolution
  const actionlintAdapter = await import(pathToFileURL(path.join(pluginDir, "adapter.mjs")).href);

  const capPreflight = actionlintAdapter.discoverWorkflowFiles(capRepo);
  assert.equal(capPreflight.files.length, 100, "Preflight discovery must cap at 100 files");
  assert.equal(capPreflight.truncatedByFileCap, true, "Preflight discovery must record truncation when >100 files");

  for (const forbidden of ["-init-config", "--init-config", "-config-file=/tmp/x.yaml", "-verbose", "-debug"]) {
    assert.throws(
      () => actionlintAdapter.validateCliFlags([forbidden]),
      /Forbidden actionlint CLI flag/,
      `validateCliFlags must reject ${forbidden}`,
    );
  }
  assert.throws(
    () => actionlintAdapter.buildActionlintArgs([]),
    /at least one bounded repo-relative workflow path/,
  );
  assert.throws(
    () => actionlintAdapter.buildActionlintArgs(["-init-config"]),
    /Invalid workflow path/,
  );

  const manyFindings = Array.from({ length: 65 }, (_, i) => ({
    filepath: ".github/workflows/ci.yml",
    line: i + 1,
    column: 1,
    end_column: 10,
    kind: "expression",
    message: `Issue ${i + 1}`,
    snippet: "RAW_WORKFLOW_SNIPPET_CANARY_LINE",
  }));
  const cappedOut = actionlintAdapter.parseAndFormatActionlintOutput({
    stdout: JSON.stringify(manyFindings),
    stdoutTruncated: false,
    exitCode: 1,
    mode: "all",
    targetName: "fixture",
    scannedFilesCount: 1,
  });
  assert.equal(cappedOut.findingsCount, 65);
  assert.match(cappedOut.items[0].text, /Findings: 65 \(showing first 50; 15 additional finding\(s\) truncated\)/);
  assert.equal(cappedOut.items[1].text.split("\n").length, 50, "Findings table must be capped at 50 rows");
  assertNoForbiddenCanaries(cappedOut, FORBIDDEN_CANARIES);

  const winShimDir = path.join(tmpHome, "win-actionlint-shim");
  fs.mkdirSync(path.join(winShimDir, "bin"), { recursive: true });
  const fakeJsEntry = path.join(winShimDir, "bin", "actionlint.cjs");
  fs.writeFileSync(fakeJsEntry, "console.log('1.7.12');\n", "utf8");
  const npmCmdShim = path.join(winShimDir, "actionlint.cmd");
  fs.writeFileSync(npmCmdShim, '@ECHO off\r\n"%_prog%" "%dp0%\\bin\\actionlint.cjs" %*\r\n', "utf8");
  const rawBatShim = path.join(winShimDir, "actionlint-raw.bat");
  fs.writeFileSync(rawBatShim, "@ECHO off\r\nactionlint.exe %*\r\n", "utf8");
  const exeShim = path.join(winShimDir, "actionlint.exe");
  fs.writeFileSync(exeShim, "MZ", "utf8");

  const cmdSpec = actionlintAdapter.resolveSpawnSpec(npmCmdShim, ["-version"], "win32");
  assert.equal(cmdSpec.command, process.execPath);
  assert.deepEqual(cmdSpec.args, [fakeJsEntry, "-version"]);
  assert.equal(cmdSpec.options.windowsHide, true);
  assert.equal(cmdSpec.options.shell, undefined);

  const batSpec = actionlintAdapter.resolveSpawnSpec(
    rawBatShim,
    ["-no-color", "-shellcheck", "", "-pyflakes", "", "-format", "{{json .}}", "--", ".github/workflows/ci.yml"],
    "win32",
  );
  assert.equal(batSpec.command, rawBatShim);
  assert.deepEqual(batSpec.args, [
    "-no-color",
    "-shellcheck",
    '""',
    "-pyflakes",
    '""',
    "-format",
    '"{{json .}}"',
    "--",
    ".github/workflows/ci.yml",
  ]);
  assert.equal(batSpec.options.shell, true);
  assert.equal(batSpec.options.windowsHide, true);

  assert.throws(
    () => actionlintAdapter.resolveSpawnSpec(rawBatShim, ["-no-color", "& calc"], "win32"),
    /Unsafe shell metacharacter/,
  );

  const exeSpec = actionlintAdapter.resolveSpawnSpec(exeShim, ["-version"], "win32");
  assert.equal(exeSpec.command, exeShim);
  assert.deepEqual(exeSpec.args, ["-version"]);
  assert.equal(exeSpec.options.windowsHide, true);
  assert.equal(exeSpec.options.shell, undefined);

  console.log("PASS: actionlint read-only tool plugin isolated fake-CLI tests");
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const registry = JSON.parse(fs.readFileSync(path.join(rootDir, "registry.json"), "utf8"));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-actionlint-test-"));
  try {
    await validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
