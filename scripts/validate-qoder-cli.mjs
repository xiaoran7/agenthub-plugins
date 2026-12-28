import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

function startInteractiveQoderAdapter(pluginDir, env) {
  const proc = spawn(process.execPath, ["adapter.mjs"], {
    cwd: pluginDir,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const pending = new Map();
  const permRequests = [];
  const permWaiters = [];
  let nextId = 1;

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      p.resolve(msg);
      return;
    }
    if (msg.method === "session/request_permission") {
      permRequests.push(msg);
      for (let i = permWaiters.length - 1; i >= 0; i -= 1) {
        const waiter = permWaiters[i];
        if (waiter.predicate(msg)) {
          permWaiters.splice(i, 1);
          waiter.resolve(msg);
        }
      }
    }
  });

  const rpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, { resolve });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const notify = (method, params = {}) => {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };

  const replyPermission = (hostReqId, outcome) => {
    proc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: hostReqId, result: { outcome } }) + "\n",
    );
  };

  const waitForPermission = (predicate, timeoutMs = 4000) => {
    const existing = permRequests.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = permWaiters.indexOf(entry);
        if (idx >= 0) permWaiters.splice(idx, 1);
        reject(new Error("Timed out waiting for session/request_permission"));
      }, timeoutMs);
      const entry = {
        predicate,
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      };
      permWaiters.push(entry);
    });
  };

  return { rpc, notify, replyPermission, waitForPermission, close: () => proc.stdin.end() };
}

export default async function validate({ rootDir, tmpHome, callAdapterRaw }) {
  const pluginDir = path.join(rootDir, "plugins/qoder-cli");
  const {
    discoverQoderBinary,
    inspectQoderBinary,
    probeQoderBinary,
    formatChildExitError,
    formatChildSpawnError,
  } = await import(pathToFileURL(path.join(pluginDir, "adapter.mjs")).href);

  const workDir = path.join(tmpHome, "qoder-hardening");
  const emptyHome = path.join(workDir, "empty-home");
  fs.mkdirSync(emptyHome, { recursive: true });

  // 1. Missing and directory QODER_BINARY overrides (no host path leak)
  const missingOverridePath = path.join(workDir, "missing-qoder-secret-host-path");
  const missingInspect = inspectQoderBinary(
    { HOME: emptyHome, USERPROFILE: emptyHome, PATH: "", QODER_BINARY: missingOverridePath },
    process.platform,
  );
  assert.equal(missingInspect.binary, null);
  assert.match(missingInspect.error || "", /QODER_BINARY/i);
  assert.match(missingInspect.error || "", /does not exist/i);
  assert.ok(
    !String(missingInspect.error || "").includes(missingOverridePath),
    "Missing QODER_BINARY error must not leak host path",
  );

  const dirOverridePath = path.join(workDir, "qoder-dir-override");
  fs.mkdirSync(dirOverridePath, { recursive: true });
  const dirInspect = inspectQoderBinary(
    { HOME: emptyHome, USERPROFILE: emptyHome, PATH: "", QODER_BINARY: dirOverridePath },
    process.platform,
  );
  assert.equal(dirInspect.binary, null);
  assert.match(dirInspect.error || "", /QODER_BINARY/i);
  assert.match(dirInspect.error || "", /directory/i);
  assert.ok(
    !String(dirInspect.error || "").includes(dirOverridePath),
    "Directory QODER_BINARY error must not leak host path",
  );

  const [missingProbeResp] = await callAdapterRaw(
    pluginDir,
    { HOME: emptyHome, USERPROFILE: emptyHome, PATH: "", QODER_BINARY: missingOverridePath },
    [["agenthub/probe", {}]],
  );
  assert.equal(missingProbeResp.result?.available, false);
  assert.equal(missingProbeResp.result?.binary_path, null);
  assert.match(String(missingProbeResp.result?.error || ""), /QODER_BINARY/);
  assert.ok(!String(missingProbeResp.result?.error || "").includes(missingOverridePath));

  const [dirProbeResp] = await callAdapterRaw(
    pluginDir,
    { HOME: emptyHome, USERPROFILE: emptyHome, PATH: "", QODER_BINARY: dirOverridePath },
    [["agenthub/probe", {}]],
  );
  assert.equal(dirProbeResp.result?.available, false);
  assert.equal(dirProbeResp.result?.binary_path, null);
  assert.match(String(dirProbeResp.result?.error || ""), /QODER_BINARY/);
  assert.match(String(dirProbeResp.result?.error || ""), /directory/i);
  assert.ok(!String(dirProbeResp.result?.error || "").includes(dirOverridePath));

  // 2. POSIX 0644 non-executable override + PATH X_OK check + offline package.json gating
  if (process.platform !== "win32") {
    const pkgDir = path.join(workDir, "pkg-with-0644");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@qoder-ai/qodercli", version: "9.9.9-should-not-bypass" }));
    const nonExecBin = path.join(pkgDir, "qodercli");
    fs.writeFileSync(nonExecBin, "#!/bin/sh\necho 1.2.6\n", { mode: 0o644 });
    fs.chmodSync(nonExecBin, 0o644);

    const nonExecInspect = inspectQoderBinary(
      { HOME: emptyHome, USERPROFILE: emptyHome, PATH: "", QODER_BINARY: nonExecBin },
      "linux",
    );
    assert.equal(nonExecInspect.binary, null);
    assert.match(nonExecInspect.error || "", /EACCES|non-executable/i);
    assert.ok(!String(nonExecInspect.error || "").includes(nonExecBin));

    const directProbe = probeQoderBinary(nonExecBin, process.env, "linux");
    assert.equal(directProbe.available, false);
    assert.equal(directProbe.binary_path, null);
    assert.equal(directProbe.version, null);
    assert.match(directProbe.error || "", /EACCES|permission error/i);

    const [nonExecProbeResp] = await callAdapterRaw(
      pluginDir,
      { HOME: emptyHome, USERPROFILE: emptyHome, PATH: "", QODER_BINARY: nonExecBin },
      [["agenthub/probe", {}]],
    );
    assert.equal(nonExecProbeResp.result?.available, false);
    assert.equal(nonExecProbeResp.result?.version, null);
    assert.match(String(nonExecProbeResp.result?.error || ""), /EACCES|non-executable/i);
    assert.ok(!String(nonExecProbeResp.result?.error || "").includes(nonExecBin));

    // PATH lookup must skip 0644 qodercli and fall back to executable qoder
    const pathFallbackDir = path.join(workDir, "path-xok-check");
    fs.mkdirSync(pathFallbackDir, { recursive: true });
    const nonExecQoderCli = path.join(pathFallbackDir, "qodercli");
    const execQoder = path.join(pathFallbackDir, "qoder");
    fs.writeFileSync(nonExecQoderCli, "#!/bin/sh\necho bad\n", { mode: 0o644 });
    fs.chmodSync(nonExecQoderCli, 0o644);
    fs.writeFileSync(execQoder, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    fs.chmodSync(execQoder, 0o755);
    assert.equal(
      discoverQoderBinary({ HOME: emptyHome, USERPROFILE: emptyHome, PATH: pathFallbackDir }, "linux"),
      execQoder,
    );
  }

  // 3. Offline package.json fast path for valid executable & broken .cmd shim fail-closed
  const offlinePkgDir = path.join(workDir, "offline-pkg");
  fs.mkdirSync(offlinePkgDir, { recursive: true });
  const offlineManifest = path.join(offlinePkgDir, "package.json");
  fs.writeFileSync(offlineManifest, JSON.stringify({ name: "@qoder-ai/qodercli", version: "1.2.6-offline" }));
  const offlineExecBin = path.join(offlinePkgDir, "qodercli");
  // If spawned, this script would exit 99; offline fast-path must read package.json without spawning
  fs.writeFileSync(offlineExecBin, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  if (process.platform !== "win32") fs.chmodSync(offlineExecBin, 0o755);
  const offlineProbe = probeQoderBinary(offlineExecBin, process.env, process.platform);
  assert.equal(offlineProbe.available, true);
  assert.equal(offlineProbe.version, "1.2.6-offline");
  assert.equal(offlineProbe.error, null);

  const brokenCmdShim = path.join(offlinePkgDir, "qodercli.cmd");
  fs.writeFileSync(brokenCmdShim, "@echo off\r\nunresolvable.exe %*\r\n");
  const brokenCmdProbe = probeQoderBinary(brokenCmdShim, process.env, "win32");
  assert.equal(brokenCmdProbe.available, false);
  assert.equal(brokenCmdProbe.binary_path, null);
  assert.equal(brokenCmdProbe.version, null);
  assert.match(brokenCmdProbe.error || "", /invalid executable specification/i);
  fs.writeFileSync(offlineManifest, JSON.stringify({ name: "unrelated-project", version: "9.9.9" }));
  assert.equal(probeQoderBinary(offlineExecBin).available, false);

  // 4. Exit-2, signal, and SIGTERM-ignoring timed-out probes
  const probeSecretCanary = "QODER_PROBE_SECRET_CANARY_77319";
  const noisyBin = path.join(workDir, "noisy-version.mjs");
  fs.writeFileSync(noisyBin, `#!${process.execPath}\nconsole.log("private=${probeSecretCanary}");\n`, { mode: 0o755 });
  const noisyProbe = probeQoderBinary(noisyBin);
  assert.equal(noisyProbe.version, null);
  assert.ok(!JSON.stringify(noisyProbe).includes(probeSecretCanary));
  const exit2Bin = path.join(workDir, "probe-exit2.mjs");
  fs.writeFileSync(
    exit2Bin,
    `#!${process.execPath}
process.stderr.write("unauthorized secret=${probeSecretCanary}\\n");
process.exit(2);
`,
    { mode: 0o755 },
  );
  const [exit2ProbeResp] = await callAdapterRaw(
    pluginDir,
    { HOME: emptyHome, USERPROFILE: emptyHome, PATH: "", QODER_BINARY: exit2Bin },
    [["agenthub/probe", {}]],
  );
  assert.equal(exit2ProbeResp.result?.available, false);
  assert.equal(exit2ProbeResp.result?.binary_path, null);
  assert.match(String(exit2ProbeResp.result?.error || ""), /exited with code 2/i);
  assert.match(String(exit2ProbeResp.result?.error || ""), /authentication error/i);
  assert.ok(!JSON.stringify(exit2ProbeResp).includes(probeSecretCanary));

  if (process.platform !== "win32") {
    const sigBin = path.join(workDir, "probe-signal.mjs");
    fs.writeFileSync(
      sigBin,
      `#!${process.execPath}
process.stderr.write("secret=${probeSecretCanary}\\n");
process.kill(process.pid, "SIGTERM");
`,
      { mode: 0o755 },
    );
    const [sigProbeResp] = await callAdapterRaw(
      pluginDir,
      { HOME: emptyHome, USERPROFILE: emptyHome, PATH: "", QODER_BINARY: sigBin },
      [["agenthub/probe", {}]],
    );
    assert.equal(sigProbeResp.result?.available, false);
    assert.equal(sigProbeResp.result?.binary_path, null);
    assert.match(String(sigProbeResp.result?.error || ""), /SIGTERM/);
    assert.match(String(sigProbeResp.result?.error || ""), /signal termination/i);
    assert.ok(!JSON.stringify(sigProbeResp).includes(probeSecretCanary));
  }

  const hungProbeBin = path.join(workDir, "probe-hung-sigkill.mjs");
  fs.writeFileSync(
    hungProbeBin,
    `#!${process.execPath}
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );
  const hungStart = Date.now();
  const [hungProbeResp] = await callAdapterRaw(
    pluginDir,
    {
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      PATH: "",
      QODER_BINARY: hungProbeBin,
      QODER_PROBE_TIMEOUT_MS: "200",
    },
    [["agenthub/probe", {}]],
  );
  const hungElapsedMs = Date.now() - hungStart;
  assert.equal(hungProbeResp.result?.available, false);
  assert.equal(hungProbeResp.result?.binary_path, null);
  assert.match(String(hungProbeResp.result?.error || ""), /timed out|SIGKILL/i);
  assert.ok(hungElapsedMs < 3500, `Timed-out probe should be reaped quickly via SIGKILL (took ${hungElapsedMs}ms)`);

  // 5. Sanitized auth exit & classifier checks with secret canary non-leak
  const authCanary = "QODER_AUTH_CANARY_SECRET_88421";
  const authExitBin = path.join(workDir, "auth-exit-qodercli.mjs");
  fs.writeFileSync(
    authExitBin,
    `#!${process.execPath}
process.stderr.write("HTTP 401 Unauthorized: token=${authCanary}\\n");
process.exit(1);
`,
    { mode: 0o755 },
  );
  const [authExitResp] = await callAdapterRaw(
    pluginDir,
    { HOME: emptyHome, USERPROFILE: emptyHome, PATH: "", QODER_BINARY: authExitBin },
    [["session/new", { cwd: emptyHome }]],
  );
  assert.equal(authExitResp.error?.code, -32000);
  assert.match(String(authExitResp.error?.message || ""), /authentication error/i);
  assert.ok(!String(authExitResp.error?.message || "").includes("qoder_acp_"));
  assert.ok(!JSON.stringify(authExitResp).includes(authCanary));

  // Verify classifier categories & no legacy qoder_acp_* codes
  const permErr = formatChildExitError(1, null, `EACCES permission denied secret=${authCanary}`);
  assert.match(permErr, /permission error/i);
  assert.ok(!permErr.includes(authCanary) && !permErr.includes("qoder_acp_"));
  const depErr = formatChildExitError(127, null, `Cannot find module secret=${authCanary}`);
  assert.match(depErr, /missing binary or dependency/i);
  assert.ok(!depErr.includes(authCanary) && !depErr.includes("qoder_acp_"));
  const netErr = formatChildExitError(1, null, `429 rate limit exceeded secret=${authCanary}`);
  assert.match(netErr, /network or rate-limit error/i);
  assert.ok(!netErr.includes(authCanary) && !netErr.includes("qoder_acp_"));
  const spawnEnoent = formatChildSpawnError({ code: "ENOENT" });
  const spawnEacces = formatChildSpawnError({ code: "EACCES" });
  const spawnEnoexec = formatChildSpawnError({ code: "ENOEXEC" });
  assert.ok(!spawnEnoent.includes("qoder_acp_") && /ENOENT/.test(spawnEnoent));
  assert.ok(!spawnEacces.includes("qoder_acp_") && /EACCES/.test(spawnEacces));
  assert.ok(!spawnEnoexec.includes("qoder_acp_") && /ENOEXEC/.test(spawnEnoexec));

  // 6. Control RPC timeout with forced termination & fresh-child recovery
  const ctrlAttemptFile = path.join(workDir, "ctrl-timeout-attempts.txt");
  const ctrlTimeoutBin = path.join(workDir, "ctrl-timeout-qodercli.mjs");
  fs.writeFileSync(
    ctrlTimeoutBin,
    `#!${process.execPath}
import fs from "node:fs";
import readline from "node:readline";

process.on("SIGTERM", () => {});
const attemptFile = process.env.QODER_CTRL_ATTEMPT_FILE;
const attempt = fs.existsSync(attemptFile) ? Number(fs.readFileSync(attemptFile, "utf8").trim()) + 1 : 1;
fs.writeFileSync(attemptFile, String(attempt));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    if (attempt === 1) {
      if (process.env.QODER_TEST_BAD_PROTOCOL) {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2 } });
      }
      // Hang indefinitely on first child
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "recovered_sess_" + attempt, cwd: msg.params?.cwd || "" } });
  }
});
`,
    { mode: 0o755 },
  );

  const ctrlEnv = {
    HOME: emptyHome,
    USERPROFILE: emptyHome,
    PATH: "",
    QODER_BINARY: ctrlTimeoutBin,
    QODER_CTRL_ATTEMPT_FILE: ctrlAttemptFile,
    QODER_REQUEST_TIMEOUT_MS: "250",
  };
  const ctrlAdapter = startInteractiveQoderAdapter(pluginDir, ctrlEnv);
  try {
    const firstNew = await ctrlAdapter.rpc("session/new", { cwd: emptyHome });
    assert.equal(firstNew.error?.code, -32000);
    assert.match(String(firstNew.error?.message || ""), /initialize.*timed out/i);

    const secondNew = await ctrlAdapter.rpc("session/new", { cwd: emptyHome });
    assert.equal(secondNew.error, undefined);
    assert.equal(secondNew.result?.sessionId, "qoder_recovered_sess_2");
  } finally {
    ctrlAdapter.close();
  }
  const protocolAdapter = startInteractiveQoderAdapter(pluginDir, {
    ...ctrlEnv,
    QODER_CTRL_ATTEMPT_FILE: path.join(workDir, "protocol-attempts.txt"),
    QODER_TEST_BAD_PROTOCOL: "1",
  });
  try {
    const rejected = await protocolAdapter.rpc("session/new", { cwd: emptyHome });
    assert.match(rejected.error?.message || "", /ACP protocol version 1/);
    const recovered = await protocolAdapter.rpc("session/new", { cwd: emptyHome });
    assert.equal(recovered.result?.sessionId, "qoder_recovered_sess_2");
  } finally {
    protocolAdapter.close();
  }

  // 7. Prompt timeout with native session/cancel & session-scoped permission cleanup
  const promptEventLog = path.join(workDir, "prompt-perm-events.jsonl");
  const promptTimeoutBin = path.join(workDir, "prompt-timeout-qodercli.mjs");
  fs.writeFileSync(
    promptTimeoutBin,
    `#!${process.execPath}
import fs from "node:fs";
import readline from "node:readline";

const logFile = process.env.QODER_EVENT_LOG;
const record = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const activePrompts = new Map();
let sessCounter = 0;

rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.id !== undefined && msg.method === undefined) {
    record({ type: "perm_reply", id: msg.id, result: msg.result || null });
    const entry = activePrompts.get(String(msg.id));
    if (entry) {
      activePrompts.delete(String(msg.id));
      send({ jsonrpc: "2.0", id: entry.promptReqId, result: { stopReason: "end_turn" } });
    }
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    sessCounter += 1;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_" + sessCounter, cwd: msg.params?.cwd || "" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const text = msg.params?.prompt?.[0]?.text || "";
    if (text === "quick") {
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    const permId = "child_perm_" + sid;
    activePrompts.set(permId, { promptReqId: msg.id, sessionId: sid });
    send({
      jsonrpc: "2.0",
      id: permId,
      method: "session/request_permission",
      params: { sessionId: sid, toolCall: { toolCallId: "tc_" + sid, title: "approve " + sid } },
    });
    if (text === "completed") send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "session/cancel") {
    record({ type: "cancel", sessionId: msg.params?.sessionId || null });
    for (const [permId, entry] of activePrompts.entries()) {
      if (entry.sessionId === msg.params?.sessionId) {
        activePrompts.delete(permId);
        send({ jsonrpc: "2.0", id: entry.promptReqId, result: { stopReason: "cancelled" } });
      }
    }
  }
});
`,
    { mode: 0o755 },
  );

  // 7a. Prompt timeout sends native session/cancel and clears pending permission for that session
  const ptAdapter = startInteractiveQoderAdapter(pluginDir, {
    HOME: emptyHome,
    USERPROFILE: emptyHome,
    PATH: "",
    QODER_BINARY: promptTimeoutBin,
    QODER_EVENT_LOG: promptEventLog,
    QODER_PROMPT_TIMEOUT_MS: "250",
  });
  try {
    const s1 = await ptAdapter.rpc("session/new", { cwd: emptyHome });
    assert.equal(s1.result?.sessionId, "qoder_sess_1");

    const timedOutPromptPromise = ptAdapter.rpc("session/prompt", {
      sessionId: "qoder_sess_1",
      prompt: [{ type: "text", text: "hang_and_timeout" }],
    });
    const permForTimeout = await ptAdapter.waitForPermission(
      (m) => m.params?.sessionId === "qoder_sess_1",
    );
    const timedOutResp = await timedOutPromptPromise;
    assert.equal(timedOutResp.error?.code, -32000);
    assert.match(String(timedOutResp.error?.message || ""), /session\/prompt.*timed out/i);

    // Send a stale permission reply for the timed-out session; it must be dropped
    ptAdapter.replyPermission(permForTimeout.id, { outcome: "selected", optionId: "allow_once" });
    const completed = await ptAdapter.rpc("session/prompt", {
      sessionId: "qoder_sess_1",
      prompt: [{ type: "text", text: "completed" }],
    });
    assert.equal(completed.result?.stopReason, "end_turn");
    const expired = await ptAdapter.waitForPermission((msg) => msg.id !== permForTimeout.id);
    ptAdapter.replyPermission(expired.id, { outcome: "selected", optionId: "allow_once" });

    // Run a quick prompt to flush child stdin/event log and verify child is still healthy
    const quickResp = await ptAdapter.rpc("session/prompt", {
      sessionId: "qoder_sess_1",
      prompt: [{ type: "text", text: "quick" }],
    });
    assert.equal(quickResp.result?.stopReason, "end_turn");

    const events = fs
      .readFileSync(promptEventLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(
      events.some((e) => e.type === "cancel" && e.sessionId === "sess_1"),
      "Prompt timeout must forward session/cancel with native sessionId",
    );
    assert.ok(
      !events.some((e) => e.type === "perm_reply" && e.id === "child_perm_sess_1"),
      "Stale permission reply after prompt timeout must be dropped",
    );
  } finally {
    ptAdapter.close();
  }

  // 7b. Session-scoped permission cleanup on session/cancel (cancelling sess_1 keeps sess_2 intact)
  const scopedEventLog = path.join(workDir, "scoped-perm-events.jsonl");
  const scopedAdapter = startInteractiveQoderAdapter(pluginDir, {
    HOME: emptyHome,
    USERPROFILE: emptyHome,
    PATH: "",
    QODER_BINARY: promptTimeoutBin,
    QODER_EVENT_LOG: scopedEventLog,
    QODER_PROMPT_TIMEOUT_MS: "10000",
  });
  try {
    const sa = await scopedAdapter.rpc("session/new", { cwd: emptyHome });
    const sb = await scopedAdapter.rpc("session/new", { cwd: emptyHome });
    assert.equal(sa.result?.sessionId, "qoder_sess_1");
    assert.equal(sb.result?.sessionId, "qoder_sess_2");

    const promptA = scopedAdapter.rpc("session/prompt", {
      sessionId: "qoder_sess_1",
      prompt: [{ type: "text", text: "wait_perm_a" }],
    });
    const permA = await scopedAdapter.waitForPermission((m) => m.params?.sessionId === "qoder_sess_1");

    const promptB = scopedAdapter.rpc("session/prompt", {
      sessionId: "qoder_sess_2",
      prompt: [{ type: "text", text: "wait_perm_b" }],
    });
    const permB = await scopedAdapter.waitForPermission((m) => m.params?.sessionId === "qoder_sess_2");

    // Cancel session A only
    scopedAdapter.notify("session/cancel", { sessionId: "qoder_sess_1" });
    const resA = await promptA;
    assert.equal(resA.result?.stopReason, "cancelled");

    // Send stale reply for A (must be dropped) and valid reply for B (must succeed)
    scopedAdapter.replyPermission(permA.id, { outcome: "selected", optionId: "allow_once" });
    scopedAdapter.replyPermission(permB.id, { outcome: "selected", optionId: "allow_once" });
    const resB = await promptB;
    assert.equal(resB.result?.stopReason, "end_turn");

    const scopedEvents = fs
      .readFileSync(scopedEventLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(
      !scopedEvents.some((e) => e.type === "perm_reply" && e.id === "child_perm_sess_1"),
      "Stale permission reply for cancelled session A must be dropped",
    );
    assert.ok(
      scopedEvents.some((e) => e.type === "perm_reply" && e.id === "child_perm_sess_2"),
      "Permission reply for unaffected session B must be forwarded",
    );
  } finally {
    scopedAdapter.close();
  }

  console.log("PASS: qoder_cli probe, stderr classification, RPC timeout & session-scoped permission hardening tests");
}
