import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { callAdapter, callAdapterRaw, startAdapterSession } from "./adapter-rpc-client.mjs";
import { validateMagpieUsageParity } from "./validate-magpie-usage.mjs";

import { buildRegistry } from "./build-registry.mjs";
import {
  FORBIDDEN_NODE_FLAG_PREFIXES,
  FORBIDDEN_NODE_FLAGS,
  FORBIDDEN_RUNTIME_ENV_KEYS,
  FORBIDDEN_RUNTIME_ENV_PREFIXES,
  MAX_PLUGIN_FILE_BYTES,
  MAX_PLUGIN_FILES,
  MAX_PLUGIN_TOTAL_BYTES,
  RESERVED_NATIVE_AGENT_IDS,
  validatePluginManifest,
  validateRegistryEntry,
  validateRuntimeSpec,
} from "./registry-contract.mjs";

function resolvePluginDir(repoRoot, plugin) {
  const manifestFile = plugin.files.find((file) => file?.path === "plugin.json");
  assert.ok(
    manifestFile && typeof manifestFile.url === "string" && manifestFile.url.trim().length > 0,
    `Plugin "${plugin.id}" is missing top-level "plugin.json" entry in files`,
  );
  return path.join(repoRoot, path.posix.dirname(manifestFile.url));
}

function validateRegistryOnDisk(repoRoot, { minPlugins = 1 } = {}) {
  const regPath = path.join(repoRoot, "registry.json");
  const regRaw = fs.readFileSync(regPath, "utf8");
  const reg = JSON.parse(regRaw);

  assert.equal(reg.schema_version, 1);
  assert.ok(Array.isArray(reg.plugins) && reg.plugins.length >= minPlugins);

  const seenPrefixes = new Map();
  for (const plugin of reg.plugins) {
    assert.match(plugin.id, /^[a-z][a-z0-9_-]{1,63}$/);
    assert.ok(plugin.session_prefix, `Missing session_prefix for ${plugin.id}`);
    assert.ok(Array.isArray(plugin.files) && plugin.files.length >= 2);
    const prefixes = [
      plugin.session_prefix,
      ...(Array.isArray(plugin.session_prefixes) ? plugin.session_prefixes : []),
    ].filter(Boolean);
    for (const prefix of new Set(prefixes)) {
      assert.ok(
        !seenPrefixes.has(prefix),
        `Duplicate session_prefix "${prefix}" shared by ${seenPrefixes.get(prefix)} and ${plugin.id}`,
      );
      seenPrefixes.set(prefix, plugin.id);
    }
    const pluginDir = resolvePluginDir(repoRoot, plugin);
    validateRegistryEntry(plugin, { pluginDir });
    for (const file of plugin.files) {
      const abs = path.join(repoRoot, file.url);
      assert.ok(fs.existsSync(abs), `Missing file ${abs}`);
      const bytes = fs.readFileSync(abs);
      const sha = crypto.createHash("sha256").update(bytes).digest("hex");
      assert.equal(sha, file.sha256, `SHA mismatch for ${file.url}`);
      assert.equal(bytes.length, file.size, `Size mismatch for ${file.url}`);
    }
  }

  const rebuilt = buildRegistry({ rootDir: repoRoot, write: false });
  assert.equal(
    regRaw,
    rebuilt.serialized,
    "On-disk registry.json does not match deterministic buildRegistry output byte-for-byte",
  );
  return reg;
}

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const registry = validateRegistryOnDisk(rootDir, { minPlugins: 4 });
console.log("PASS: registry.json SHA-256, contract & deterministic rebuild validation");

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-plugins-test-"));
try {
  const finalReply = startAdapterSession(tmpHome, {}, {
    args: ["-e", `process.stdin.once("data", () => {
      process.stderr.write("x".repeat(9000));
      console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "last reply" }));
    });`],
  });
  try {
    const [reply, unanswered] = finalReply.writeBatch([
      { request: true, method: "last" },
      { request: true, method: "unanswered" },
    ]);
    finalReply.child.stdin.end();
    const [received] = await Promise.all([reply, assert.rejects(unanswered, /Adapter exited unexpectedly/)]);
    assert.equal(received.result, "last reply");
    assert.equal(finalReply.getStderr().length, 4096);
  } finally {
    finalReply.close();
  }

  const lfFraming = startAdapterSession(tmpHome, {}, {
    args: ["-e", `process.stdin.once("data", () => {
      const payload = "line\\u2028sep\\u2029end";
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { text: payload } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: payload } }) + "\\r\\n");
    });`],
  });
  try {
    const lfReply = await lfFraming.rpc("echo", {});
    assert.equal(lfReply.text, "line\u2028sep\u2029end");
    assert.equal(lfFraming.notifications.length, 1);
    assert.equal(lfFraming.notifications[0].params.text, "line\u2028sep\u2029end");
    const exitCode = await lfFraming.closeGracefully();
    assert.equal(exitCode, 0);
  } finally {
    lfFraming.close();
  }

  // 1. ZCode synthetic SQLite + config fixture
  const zcodeDbDir = path.join(tmpHome, ".zcode", "cli", "db");
  const zcodeCfgDir = path.join(tmpHome, ".zcode", "v2");
  fs.mkdirSync(zcodeDbDir, { recursive: true });
  fs.mkdirSync(zcodeCfgDir, { recursive: true });
  const dbPath = path.join(zcodeDbDir, "db.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, sequence INTEGER, data TEXT);
    INSERT INTO session VALUES ('sess_001', NULL, 'Fix bug', '/tmp/proj', 1000, 2000);
    INSERT INTO message VALUES ('m1', 'sess_001', 1, 1000, '{"role":"user"}');
    INSERT INTO part VALUES ('p1', 'm1', 1, '{"type":"text","text":"hello zcode"}');
    INSERT INTO message VALUES ('m2', 'sess_001', 2, 1500, '{"role":"assistant","modelId":"glm-5","tokens":{"total":150,"input":100,"output":50,"cache":{"read":20}}}');
    INSERT INTO part VALUES ('p2', 'm2', 1, '{"type":"text","text":"done fixing"}');
    -- Child session under sess_001: tokens roll up to root, but child model must not overwrite root model
    INSERT INTO session VALUES ('sess_001_child', 'sess_001', 'Child task', '/tmp/proj', 1600, 1900);
    INSERT INTO message VALUES ('m2_child', 'sess_001_child', 1, 1900, '{"role":"assistant","modelId":"child-model","tokens":{"total":40,"input":30,"output":10,"cache":{"read":5}}}');
    -- Untitled session with out-of-order user messages/parts, non-text part first, and multi-turn model switch (modelId -> modelID -> model.id)
    INSERT INTO session VALUES ('sess_002', NULL, '   ', '/tmp/proj2', 2000, 3000);
    INSERT INTO message VALUES ('m2_u2', 'sess_002', 2, 2200, '{"role":"user"}');
    INSERT INTO part VALUES ('p2_u2_1', 'm2_u2', 1, '{"type":"text","text":"later user message"}');
    INSERT INTO message VALUES ('m2_u1', 'sess_002', 1, 2100, '{"role":"user"}');
    INSERT INTO part VALUES ('p2_u1_3', 'm2_u1', 3, '{"type":"text","text":"second text part on first message"}');
    INSERT INTO part VALUES ('p2_u1_1', 'm2_u1', 1, '{"type":"tool","text":"ignore non-text"}');
    INSERT INTO part VALUES ('p2_u1_2', 'm2_u1', 2, '{"type":"text","text":"  first user text part  "}');
    INSERT INTO message VALUES ('m2_a1', 'sess_002', 3, 2300, '{"role":"assistant","modelId":"old-model","tokens":{"total":30,"input":20,"output":10}}');
    INSERT INTO message VALUES ('m2_a2', 'sess_002', 4, 2500, '{"role":"assistant","modelID":"mid-model","tokens":{"total":45,"input":30,"output":15}}');
    INSERT INTO message VALUES ('m2_a3', 'sess_002', 5, 2900, '{"role":"assistant","model":{"id":"glm-5"},"tokens":{"total":60,"input":40,"output":20}}');
    -- Untitled session with NULL title and latest model via modelID
    INSERT INTO session VALUES ('sess_003', NULL, NULL, '/tmp/proj3', 3000, 4000);
    INSERT INTO message VALUES ('m3_u1', 'sess_003', 1, 3100, '{"role":"user"}');
    INSERT INTO part VALUES ('p3_u1_1', 'm3_u1', 1, '{"type":"text","text":"${"a".repeat(180)}"}');
    INSERT INTO message VALUES ('m3_a1', 'sess_003', 2, 3200, '{"role":"assistant","model":{"id":"earlier-nested"},"tokens":{"total":10,"input":6,"output":4}}');
    INSERT INTO message VALUES ('m3_a2', 'sess_003', 3, 3500, '{"role":"assistant","modelID":"latest-camel-id","tokens":{"total":20,"input":12,"output":8}}');
  `);

  // Regression check: EXPLAIN QUERY PLAN for all discovery queries must have zero CORRELATED SCALAR SUBQUERY steps
  const { DISCOVERY_SQL } = await import(
    pathToFileURL(path.join(rootDir, "plugins/zcode/adapter.mjs")).href
  );
  const planChecks = [
    ["parentSessions", DISCOVERY_SQL.parentSessions, []],
    ["assistantStatsAndLatestModel", DISCOVERY_SQL.assistantStatsAndLatestModel, []],
    ["rootSessions", DISCOVERY_SQL.rootSessions, []],
    ["fallbackTitles", DISCOVERY_SQL.fallbackTitles, [JSON.stringify(["sess_002", "sess_003"])]],
  ];
  for (const [name, sql, params] of planChecks) {
    const planRows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
    for (const row of planRows) {
      assert.ok(
        !/CORRELATED SCALAR SUBQUERY/i.test(String(row.detail || "")),
        `Query ${name} unexpectedly contains CORRELATED SCALAR SUBQUERY: ${row.detail}`,
      );
    }
  }
  console.log("PASS: zcode discovery EXPLAIN QUERY PLAN regression check");
  db.close();
  fs.writeFileSync(
    path.join(zcodeCfgDir, "config.json"),
    JSON.stringify({
      provider: {
        zhipu: {
          enabled: true,
          options: { baseURL: "https://api.example.com/v1" },
          models: { "glm-5": { limit: { context: 128000 } } },
        },
      },
    }),
  );

  const [zInit, zProbe, zDisc, zModels, zHist, zHistLegacy] = await callAdapter(
    path.join(rootDir, "plugins/zcode"),
    { HOME: tmpHome, USERPROFILE: tmpHome, ZCODE_DB: dbPath },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "zcode_sess_001" }],
      ["agenthub/history", { sessionId: "sess_001" }],
    ],
  );
  assert.equal(zInit.protocolVersion, "1.0");
  const zcodeManifest = JSON.parse(
    fs.readFileSync(path.join(rootDir, "plugins/zcode/plugin.json"), "utf8"),
  );
  assert.equal(zInit.agentInfo?.version, zcodeManifest.version);
  assert.equal(typeof zProbe.available, "boolean");
  assert.equal(zDisc.sessions.length, 3);
  assert.deepEqual(
    zDisc.sessions.map((s) => s.id),
    ["zcode_sess_003", "zcode_sess_002", "zcode_sess_001"],
  );
  const s1 = zDisc.sessions.find((s) => s.id === "zcode_sess_001");
  const s2 = zDisc.sessions.find((s) => s.id === "zcode_sess_002");
  const s3 = zDisc.sessions.find((s) => s.id === "zcode_sess_003");
  assert.equal(s1.title, "Fix bug");
  assert.equal(s1.model, "glm-5");
  assert.equal(s1.total_tokens, 190);
  assert.equal(s1.cache_read_tokens, 25);
  assert.equal(s1.context_window_tokens, 128000);
  assert.equal(s2.title, "first user text part");
  assert.equal(s2.model, "glm-5");
  assert.equal(s2.total_tokens, 135);
  assert.equal(s2.request_count, 3);
  assert.equal(s2.context_window_tokens, 128000);
  assert.equal(s3.title, "a".repeat(160));
  assert.equal(s3.model, "latest-camel-id");
  assert.equal(s3.total_tokens, 30);
  assert.equal(zModels.models[0].id, "glm-5");
  assert.equal(zHist.items.length, 2);
  assert.equal(zHist.items[0].text, "hello zcode");
  assert.equal(zHistLegacy.items.length, 2);
  assert.equal(zHistLegacy.items[0].text, "hello zcode");
  const zEntry = registry.plugins.find((p) => p.id === "zcode");
  assert.ok(zEntry?.session_prefixes?.includes("sess_"));
  assert.ok(!zEntry?.aliases?.includes("opencode"), "zcode must no longer claim opencode alias");
  assert.ok(zEntry?.aliases?.includes("z_code"));
  console.log("PASS: zcode ACP plugin fixture test");

  // 1b. ZCode protocol, probe, permission cleanup, timeout recovery, and child reaping tests
  {
    const zcodePluginDir = path.join(rootDir, "plugins/zcode");
    const zcodeHardeningDir = path.join(tmpHome, "zcode-hardening");
    fs.mkdirSync(zcodeHardeningDir, { recursive: true });
    const fakeZcodeScript = path.join(zcodeHardeningDir, "fake-zcode.cjs");
    fs.writeFileSync(
      fakeZcodeScript,
      `const fs = require("node:fs");
const readline = require("node:readline");

const logFile = process.env.FAKE_ZCODE_LOG || "";
const pidFile = process.env.FAKE_ZCODE_PID_FILE || "";
const spawnCountFile = process.env.FAKE_ZCODE_SPAWN_COUNT_FILE || "";
const ignoreSigterm = process.env.FAKE_ZCODE_IGNORE_SIGTERM === "1";
const hangFirstCreate = process.env.FAKE_ZCODE_HANG_FIRST_CREATE === "1";

if (ignoreSigterm) {
  process.on("SIGTERM", () => {});
}

let spawnIndex = 1;
if (spawnCountFile) {
  try {
    spawnIndex = Number(fs.readFileSync(spawnCountFile, "utf8").trim() || "0") + 1;
  } catch {
    spawnIndex = 1;
  }
  fs.writeFileSync(spawnCountFile, String(spawnIndex));
}
if (pidFile) {
  fs.appendFileSync(pidFile, String(process.pid) + "\\n");
}

function logEvent(evt) {
  if (!logFile) return;
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, spawnIndex, ...evt }) + "\\n");
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

logEvent({ type: "spawn" });

let sessionCounter = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.method === undefined && msg.id !== undefined) {
    logEvent({ type: "response", id: msg.id, result: msg.result });
    return;
  }
  logEvent({ type: "request", method: msg.method, id: msg.id, params: msg.params });
  if (msg.method === "session/create") {
    if (hangFirstCreate && spawnIndex === 1) {
      return;
    }
    sessionCounter += 1;
    send({
      id: msg.id,
      result: {
        session: {
          sessionId: "fake_sess_" + spawnIndex + "_" + sessionCounter,
          workspace: msg.params?.workspace || {},
        },
      },
    });
    return;
  }
  if (msg.method === "session/resume" || msg.method === "session/subscribe" || msg.method === "workspace/updateProviderRegistry") {
    send({ id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "session/send") {
    const sid = msg.params?.sessionId || "";
    const content = String(msg.params?.content || "");
    send({ id: msg.id, result: { ok: true } });
    if (content === "WAIT_PERMISSION") {
      send({
        id: "perm_cancel_1",
        method: "interaction/requestPermission",
        params: { sessionId: sid, toolName: "bash", reason: "Run command", input: { command: "echo hi" } },
      });
      return;
    }
    if (content === "TIMEOUT_WITH_PERM") {
      send({
        id: "perm_timeout_1",
        method: "interaction/requestPermission",
        params: { sessionId: sid, toolName: "bash", reason: "Slow command", input: { command: "sleep 10" } },
      });
      return;
    }
    send({
      method: "session/event",
      params: { sessionId: sid, type: "model.streaming", payload: { delta: "ok:" + content } },
    });
    send({
      method: "session/event",
      params: { sessionId: sid, type: "turn.completed", payload: {} },
    });
    return;
  }
  if (msg.method === "session/stop") {
    const sid = msg.params?.sessionId || "";
    send({ id: msg.id, result: { stopped: true } });
    setTimeout(() => {
      send({
        method: "session/event",
        params: { sessionId: sid, type: "model.streaming", payload: { delta: "late-after-stop-delta" } },
      });
      send({
        method: "session/event",
        params: {
          sessionId: sid,
          type: "tool.started",
          payload: { toolCallId: "late-tool-1", toolName: "late-tool" },
        },
      });
    }, 30);
    return;
  }
  send({ id: msg.id, result: {} });
});
`,
    );

    const readJsonl = (filePath) =>
      fs.existsSync(filePath)
        ? fs
            .readFileSync(filePath, "utf8")
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];

    const waitForPidGone = async (pid, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch (err) {
          if (err && err.code === "ESRCH") return true;
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      return false;
    };

    // Probe: valid script + healthy node -> available: true
    const [zProbeOk] = await callAdapter(
      zcodePluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, ZCODE_DB: dbPath, ZCODE_APP_SERVER_PATH: fakeZcodeScript },
      [["agenthub/probe", {}]],
    );
    assert.equal(zProbeOk.available, true);
    assert.equal(zProbeOk.binary_path, fakeZcodeScript);
    assert.equal(zProbeOk.version, "app-server");
    assert.equal(zProbeOk.error, null);

    // Probe: missing script -> binary_path: null even when ZCODE_DB exists
    const [zProbeNoScript] = await callAdapter(
      zcodePluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        ZCODE_DB: dbPath,
        ZCODE_APP_SERVER_PATH: path.join(zcodeHardeningDir, "does-not-exist.cjs"),
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(zProbeNoScript.available, false);
    assert.equal(zProbeNoScript.binary_path, null);
    assert.equal(zProbeNoScript.version, null);
    assert.ok(zProbeNoScript.error.includes("ZCODE_APP_SERVER_PATH"));

    // Probe: non-executable NODE_BINARY on POSIX -> available: false, binary_path: null, EACCES/permission denied
    if (process.platform !== "win32") {
      const nonExecNode = path.join(zcodeHardeningDir, "non-exec-node");
      fs.writeFileSync(nonExecNode, "#!/bin/sh\nexit 0\n");
      fs.chmodSync(nonExecNode, 0o644);
      const [zProbeNonExecNode] = await callAdapter(
        zcodePluginDir,
        {
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          ZCODE_DB: dbPath,
          ZCODE_APP_SERVER_PATH: fakeZcodeScript,
          NODE_BINARY: nonExecNode,
        },
        [["agenthub/probe", {}]],
      );
      assert.equal(zProbeNonExecNode.available, false);
      assert.equal(zProbeNonExecNode.binary_path, null);
      assert.equal(zProbeNonExecNode.version, null);
      assert.ok(zProbeNonExecNode.error.includes("NODE_BINARY"));
      assert.match(zProbeNonExecNode.error, /EACCES|permission denied/i);
    }

    // session/cancel validation (-32602), zero spawn on idle cancel, notification silence, and fail-closed permission decline
    const cancelLogFile = path.join(zcodeHardeningDir, "cancel-events.jsonl");
    const cancelRawMessages = [];
    const cancelSession = startAdapterSession(
      zcodePluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        ZCODE_DB: dbPath,
        ZCODE_APP_SERVER_PATH: fakeZcodeScript,
        FAKE_ZCODE_LOG: cancelLogFile,
      },
      { onRawMessage: (m) => cancelRawMessages.push(m) },
    );
    try {
      const missingSidCancel = await cancelSession.rpcRaw("session/cancel", {});
      assert.equal(missingSidCancel.error?.code, -32602);
      const nonStringSidCancel = await cancelSession.rpcRaw("session/cancel", { sessionId: 12345 });
      assert.equal(nonStringSidCancel.error?.code, -32602);

      const idleCancel = await cancelSession.rpcRaw("session/cancel", { sessionId: "zcode_idle_sess" });
      assert.deepEqual(idleCancel.result, { cancelled: false });
      assert.equal(fs.existsSync(cancelLogFile), false, "Idle session/cancel must not spawn zcode.cjs");

      // Notification without id must not emit a response or spawn a child
      const countBeforeNotify = cancelRawMessages.length;
      cancelSession.notify("session/cancel", { sessionId: "zcode_idle_notify" });
      const initAfterNotify = await cancelSession.rpcRaw("initialize", { protocolVersion: "1.0" });
      assert.equal(initAfterNotify.result?.agentInfo?.version, zcodeManifest.version);
      assert.equal(
        cancelRawMessages.length,
        countBeforeNotify + 1,
        "Notification-only session/cancel must not emit any JSON-RPC response",
      );
      assert.equal(fs.existsSync(cancelLogFile), false, "Idle notification cancel must not spawn zcode.cjs");

      // Active turn with pending permission -> cancel declines permission, sends session/stop, suppresses late chunks
      const created = await cancelSession.rpc("session/new", { cwd: tmpHome });
      assert.ok(created.sessionId.startsWith("zcode_fake_sess_"));
      const promptPromise = cancelSession.rpc("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "WAIT_PERMISSION" }],
      });
      const permReq = await cancelSession.waitForRequest(
        (m) => m.method === "session/request_permission",
        3000,
      );
      assert.equal(permReq.params?.sessionId, created.sessionId);

      const cancelActive = await cancelSession.rpc("session/cancel", { sessionId: created.sessionId });
      assert.deepEqual(cancelActive, { cancelled: true });
      const promptOutcome = await promptPromise;
      assert.deepEqual(promptOutcome, { stopReason: "cancelled" });

      // Give fake child time to process decline, session/stop, and emit late chunks
      await new Promise((resolve) => setTimeout(resolve, 120));
      const cancelEvents = readJsonl(cancelLogFile);
      assert.ok(
        cancelEvents.some(
          (e) => e.type === "response" && e.id === "perm_cancel_1" && e.result?.decision === "decline",
        ),
        "session/cancel must fail-closed decline pending session permissions",
      );
      assert.ok(
        cancelEvents.some((e) => e.type === "request" && e.method === "session/stop"),
        "session/cancel must send session/stop to running child",
      );
      assert.doesNotMatch(
        JSON.stringify(cancelSession.notifications),
        /late-after-stop-delta|late-tool/,
        "Late session/event updates after cancel must be suppressed",
      );
    } finally {
      await cancelSession.closeGracefully(2000);
    }

    // Prompt timeout: declines pending permissions, sends session/stop, suppresses late session/event updates
    const promptTimeoutLogFile = path.join(zcodeHardeningDir, "prompt-timeout.jsonl");
    const promptTimeoutSession = startAdapterSession(zcodePluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      ZCODE_DB: dbPath,
      ZCODE_APP_SERVER_PATH: fakeZcodeScript,
      ZCODE_PROMPT_TIMEOUT_MS: "220",
      FAKE_ZCODE_LOG: promptTimeoutLogFile,
    });
    try {
      const created = await promptTimeoutSession.rpc("session/new", { cwd: tmpHome });
      const timedOutResp = await promptTimeoutSession.rpcRaw("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "TIMEOUT_WITH_PERM" }],
      });
      assert.equal(timedOutResp.error?.code, -32000);
      assert.match(timedOutResp.error?.message || "", /timed out/i);

      await new Promise((resolve) => setTimeout(resolve, 150));
      const timeoutEvents = readJsonl(promptTimeoutLogFile);
      assert.ok(
        timeoutEvents.some(
          (e) => e.type === "response" && e.id === "perm_timeout_1" && e.result?.decision === "decline",
        ),
        "session/prompt timeout must decline pending session permissions",
      );
      assert.ok(
        timeoutEvents.some((e) => e.type === "request" && e.method === "session/stop"),
        "session/prompt timeout must send session/stop to running child",
      );
      assert.doesNotMatch(
        JSON.stringify(promptTimeoutSession.notifications),
        /late-after-stop-delta|late-tool/,
        "Late session/event updates after prompt timeout must be suppressed",
      );
    } finally {
      await promptTimeoutSession.closeGracefully(2000);
    }

    // Control timeout recovery: wedged child is terminated and subsequent session/new spawns a fresh process
    const controlTimeoutPidFile = path.join(zcodeHardeningDir, "control-timeout.pids");
    const controlTimeoutSpawnFile = path.join(zcodeHardeningDir, "control-timeout.spawns");
    const controlTimeoutSession = startAdapterSession(zcodePluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      ZCODE_DB: dbPath,
      ZCODE_APP_SERVER_PATH: fakeZcodeScript,
      ZCODE_REQUEST_TIMEOUT_MS: "200",
      ZCODE_SHUTDOWN_GRACE_MS: "120",
      FAKE_ZCODE_IGNORE_SIGTERM: "1",
      FAKE_ZCODE_HANG_FIRST_CREATE: "1",
      FAKE_ZCODE_PID_FILE: controlTimeoutPidFile,
      FAKE_ZCODE_SPAWN_COUNT_FILE: controlTimeoutSpawnFile,
    });
    try {
      const firstNew = await controlTimeoutSession.rpcRaw("session/new", { cwd: tmpHome });
      assert.equal(firstNew.error?.code, -32000);
      assert.match(firstNew.error?.message || "", /timed out/i);

      const secondNew = await controlTimeoutSession.rpc("session/new", { cwd: tmpHome });
      assert.ok(secondNew.sessionId.startsWith("zcode_fake_sess_2_"));

      const pids = fs
        .readFileSync(controlTimeoutPidFile, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map(Number);
      assert.equal(pids.length, 2);
      assert.notEqual(pids[0], pids[1]);
      if (process.platform !== "win32") {
        assert.equal(
          await waitForPidGone(pids[0], 3000),
          true,
          "Wedged zcode child after control timeout must be reaped",
        );
      }
    } finally {
      await controlTimeoutSession.closeGracefully(2000);
    }

    // Host stdin EOF reaping of a SIGTERM-ignoring child via SIGKILL escalation
    const eofPidFile = path.join(zcodeHardeningDir, "eof-reap.pids");
    const eofSession = startAdapterSession(zcodePluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      ZCODE_DB: dbPath,
      ZCODE_APP_SERVER_PATH: fakeZcodeScript,
      ZCODE_SHUTDOWN_GRACE_MS: "120",
      FAKE_ZCODE_IGNORE_SIGTERM: "1",
      FAKE_ZCODE_PID_FILE: eofPidFile,
    });
    try {
      const created = await eofSession.rpc("session/new", { cwd: tmpHome });
      assert.ok(created.sessionId.startsWith("zcode_fake_sess_"));
      const exitCode = await eofSession.closeGracefully(3000);
      assert.equal(exitCode, 0);
      const pids = fs
        .readFileSync(eofPidFile, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map(Number);
      assert.equal(pids.length, 1);
      if (process.platform !== "win32") {
        assert.equal(
          await waitForPidGone(pids[0], 3000),
          true,
          "SIGTERM-ignoring zcode child must be reaped on host stdin EOF",
        );
      }
    } finally {
      eofSession.close();
    }

    console.log("PASS: zcode protocol, probe, timeout recovery, and child reaping tests");
  }

  // 2. Grok Build synthetic fixture
  const grokSessDir = path.join(tmpHome, ".grok", "sessions", "grp1", "s_grok_1");
  fs.mkdirSync(grokSessDir, { recursive: true });
  fs.writeFileSync(
    path.join(grokSessDir, "summary.json"),
    JSON.stringify({
      info: { id: "s_grok_1", cwd: "/tmp/grokproj" },
      generated_title: "Grok Task",
      current_model_id: "grok-3-developer",
      last_active_at: "2026-11-20T00:00:00.000Z",
    }),
  );
  fs.writeFileSync(
    path.join(grokSessDir, "updates.jsonl"),
    [
      JSON.stringify({ type: "user", text: "hi grok" }),
      JSON.stringify({ type: "text", data: "hello from grok" }),
      JSON.stringify({ type: "end" }),
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(tmpHome, ".grok", "config.json"),
    JSON.stringify({ default_model: "grok-3-developer" }),
  );
  const [gInit, gProbe, gDisc, gModels, gHist] = await callAdapter(
    path.join(rootDir, "plugins/grok-build"),
    { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: path.join(tmpHome, ".grok") },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "grok_s_grok_1" }],
    ],
  );
  assert.equal(gInit.protocolVersion, "1.0");
  assert.equal(typeof gProbe.available, "boolean");
  assert.equal(gDisc.sessions.length, 1);
  assert.equal(gDisc.sessions[0].id, "grok_s_grok_1");
  assert.equal(gModels.models[0].id, "grok-3-developer");
  assert.equal(gHist.items.length, 2);

  // 2b. Grok Build sessionId validation & path traversal regression tests
  const outsideTargetDir = path.join(tmpHome, "outside-target");
  fs.mkdirSync(outsideTargetDir, { recursive: true });
  fs.writeFileSync(
    path.join(outsideTargetDir, "summary.json"),
    JSON.stringify({ info: { id: "outside", cwd: "/canary/outside/cwd" } }),
  );
  fs.writeFileSync(
    path.join(outsideTargetDir, "updates.jsonl"),
    JSON.stringify({ type: "user", text: "CANARY_HISTORY_TRAVERSAL_MARKER" }) + "\n",
  );
  const symlinkSessDir = path.join(tmpHome, ".grok", "sessions", "grp1", "sym_escape");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideTargetDir, symlinkSessDir, "dir");
    symlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  const grokSecRequests = [
    ["agenthub/history", { sessionId: "grok_../../../outside-target" }],
    ["agenthub/history", { sessionId: "../outside-target" }],
    ["agenthub/history", { sessionId: "grok_-flag" }],
    ["agenthub/history", { sessionId: "grok_nonexistent_1" }],
    ["agenthub/history", { sessionId: "s_grok_1" }],
    ["session/load", { sessionId: "grok_../../../outside-target" }],
    ["session/load", { sessionId: "../outside-target" }],
    ["session/load", { sessionId: "-flag" }],
    ["session/load", { sessionId: "grok_s_grok_1" }],
    ["session/load", { sessionId: "s_grok_1" }],
    ["session/prompt", { sessionId: "grok_../../../outside-target", prompt: [{ text: "hi" }] }],
    ["session/prompt", { sessionId: "grok_-flag", prompt: [{ text: "hi" }] }],
  ];
  if (symlinkCreated) {
    grokSecRequests.push(
      ["agenthub/history", { sessionId: "grok_sym_escape" }],
      ["session/load", { sessionId: "grok_sym_escape" }],
    );
  }
  const grokSecResps = await callAdapterRaw(
    path.join(rootDir, "plugins/grok-build"),
    { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: path.join(tmpHome, ".grok") },
    grokSecRequests,
  );
  const [
    gHistTravPrefixed,
    gHistTravRaw,
    gHistDash,
    gHistMissing,
    gHistUnprefixed,
    gLoadTravPrefixed,
    gLoadTravRaw,
    gLoadDash,
    gLoadValidPrefixed,
    gLoadValidUnprefixed,
    gPromptTrav,
    gPromptDash,
    gHistSymlink,
    gLoadSymlink,
  ] = grokSecResps;
  assert.deepEqual(gHistTravPrefixed.result?.items, []);
  assert.deepEqual(gHistTravRaw.result?.items, []);
  assert.deepEqual(gHistDash.result?.items, []);
  assert.deepEqual(gHistMissing.result?.items, []);
  assert.equal(gHistUnprefixed.result?.items?.length, 2);
  assert.equal(gLoadTravPrefixed.error?.code, -32602);
  assert.equal(gLoadTravRaw.error?.code, -32602);
  assert.equal(gLoadDash.error?.code, -32602);
  assert.equal(gLoadValidPrefixed.result?.cwd, "/tmp/grokproj");
  assert.equal(gLoadValidUnprefixed.result?.cwd, "/tmp/grokproj");
  assert.equal(gPromptTrav.error?.code, -32602);
  assert.equal(gPromptDash.error?.code, -32602);
  if (symlinkCreated) {
    assert.deepEqual(gHistSymlink.result?.items, []);
    assert.notEqual(gLoadSymlink.result?.cwd, "/canary/outside/cwd");
  }
  console.log("PASS: grok_build ACP plugin fixture test");

  // 2c. Grok Build async tail history regression tests
  const { readTailLines } = await import(
    pathToFileURL(path.join(rootDir, "plugins/grok-build/adapter.mjs")).href
  );
  const fullFileTail = (filePath, maxLines = 600) =>
    fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean).slice(-maxLines);

  const tailGrokHome = path.join(tmpHome, ".grok-tail-test");
  const createGrokSession = (sessionId, updatesContent) => {
    const sessDir = path.join(tailGrokHome, "sessions", "grp1", sessionId);
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessDir, "summary.json"),
      JSON.stringify({
        info: { id: sessionId, cwd: "/tmp/grokproj" },
        generated_title: sessionId,
        current_model_id: "grok-3-developer",
        last_active_at: "2026-11-20T00:00:00.000Z",
      }),
    );
    const updatesPath = path.join(sessDir, "updates.jsonl");
    fs.writeFileSync(updatesPath, updatesContent);
    return updatesPath;
  };

  // Empty (0-byte) and blank-only files
  const emptyUpdates = createGrokSession("s_tail_empty", "");
  const blankUpdates = createGrokSession("s_tail_blank", "\n\n\r\n\r\n\n");
  assert.deepEqual(await readTailLines(emptyUpdates, 600), []);
  assert.deepEqual(await readTailLines(blankUpdates, 600), []);

  // Under 600 lines without trailing newline (offset-0 first line intact across multiple chunks)
  const underLines = [
    JSON.stringify({ type: "user", text: "first line at offset zero" }),
    JSON.stringify({ type: "text", data: "part 1 " }),
    JSON.stringify({ type: "text", data: "part 2" }),
    JSON.stringify({ type: "end" }),
  ];
  const underUpdates = createGrokSession("s_tail_under", underLines.join("\n"));
  assert.deepEqual(await readTailLines(underUpdates, 600), fullFileTail(underUpdates, 600));
  assert.deepEqual(await readTailLines(underUpdates, 600, 16), fullFileTail(underUpdates, 600));

  // Over 600 lines with mixed CRLF endings and blank lines
  const overRawParts = [];
  for (let i = 1; i <= 750; i += 1) {
    const sep = i % 2 === 0 ? "\r\n" : "\n";
    if (i % 5 === 0) overRawParts.push(sep);
    if (i % 3 === 1) {
      overRawParts.push(JSON.stringify({ type: "user", text: `u_${i}` }) + sep);
    } else if (i % 3 === 2) {
      overRawParts.push(JSON.stringify({ type: "text", data: `a_${i}` }) + sep);
    } else {
      overRawParts.push(JSON.stringify({ type: "end" }) + sep);
    }
  }
  const overUpdates = createGrokSession("s_tail_over", overRawParts.join(""));
  const overTail = await readTailLines(overUpdates, 600);
  const overExpected = fullFileTail(overUpdates, 600);
  assert.equal(overTail.length, 600);
  assert.deepEqual(overTail, overExpected);

  // Single line exceeding 64 KiB
  const hugePayload = "L".repeat(90 * 1024);
  const hugeUpdates = createGrokSession(
    "s_tail_huge_line",
    [
      JSON.stringify({ type: "user", text: "before huge" }),
      JSON.stringify({ type: "user", text: hugePayload }),
      JSON.stringify({ type: "text", data: "after huge" }),
      JSON.stringify({ type: "end" }),
    ].join("\n") + "\n",
  );
  assert.deepEqual(await readTailLines(hugeUpdates, 600), fullFileTail(hugeUpdates, 600));

  // Multi-byte UTF-8 characters spanning a 64 KiB chunk boundary
  const chunkBytes = 64 * 1024;
  const tailAfterBoundary = JSON.stringify({ type: "text", data: "tail-end" }) + "\n" + JSON.stringify({ type: "end" }) + "\n";
  const tailAfterBytes = Buffer.byteLength(tailAfterBoundary, "utf8");
  const utf8Marker = "边界测试🚀中文";
  const utf8LinePrefix = '{"type":"user","text":"';
  const utf8LineSuffix = '"}\n';
  // Place the 4-byte emoji / 3-byte CJK bytes directly across fileSize - 65536
  const fillerAfterMarkerLen = chunkBytes - tailAfterBytes - Buffer.byteLength(utf8LineSuffix, "utf8") - 5;
  assert.ok(fillerAfterMarkerLen > 0);
  const utf8Line = `${utf8LinePrefix}${"p".repeat(1024)}${utf8Marker}${"q".repeat(fillerAfterMarkerLen)}${utf8LineSuffix}`;
  const utf8PrefixLine = JSON.stringify({ type: "user", text: "prefix-before-utf8" }) + "\n";
  const utf8Updates = createGrokSession("s_tail_utf8", utf8PrefixLine + utf8Line + tailAfterBoundary);
  const utf8FileSize = fs.statSync(utf8Updates).size;
  const utf8BoundaryOffset = utf8FileSize - chunkBytes;
  const utf8FullBuf = fs.readFileSync(utf8Updates);
  const markerOffset = utf8FullBuf.indexOf(Buffer.from(utf8Marker, "utf8"));
  assert.ok(
    utf8BoundaryOffset > markerOffset && utf8BoundaryOffset < markerOffset + Buffer.byteLength(utf8Marker, "utf8"),
    "UTF-8 marker must straddle the 64 KiB chunk boundary",
  );
  const utf8Tail = await readTailLines(utf8Updates, 600);
  assert.deepEqual(utf8Tail, fullFileTail(utf8Updates, 600));
  assert.ok(utf8Tail.some((l) => l.includes(utf8Marker)));
  assert.ok(!utf8Tail.some((l) => l.includes("\uFFFD")));

  // End-to-end agenthub/history parity checks
  const [histEmpty, histBlank, histUnder, histOver, histHuge, histUtf8] = await callAdapter(
    path.join(rootDir, "plugins/grok-build"),
    { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: tailGrokHome },
    [
      ["agenthub/history", { sessionId: "grok_s_tail_empty" }],
      ["agenthub/history", { sessionId: "grok_s_tail_blank" }],
      ["agenthub/history", { sessionId: "grok_s_tail_under" }],
      ["agenthub/history", { sessionId: "grok_s_tail_over" }],
      ["agenthub/history", { sessionId: "grok_s_tail_huge_line" }],
      ["agenthub/history", { sessionId: "grok_s_tail_utf8" }],
    ],
  );
  assert.deepEqual(histEmpty.items, []);
  assert.deepEqual(histBlank.items, []);
  assert.deepEqual(histUnder.items, [
    { id: "grok_hist_1", type: "userMessage", text: "first line at offset zero" },
    { id: "grok_hist_2", type: "agentMessage", text: "part 1 part 2" },
  ]);
  assert.equal(histOver.items.length, 400);
  assert.equal(histOver.items[0].id, "grok_hist_1");
  assert.equal(histOver.items[0].text, "u_151");
  assert.equal(histOver.items[histOver.items.length - 1].id, "grok_hist_400");
  assert.equal(histOver.items[histOver.items.length - 1].text, "a_749");
  assert.equal(histHuge.items.length, 3);
  assert.equal(histHuge.items[1].text, hugePayload);
  assert.equal(histUtf8.items.length, 3);
  assert.ok(histUtf8.items[1].text.includes(utf8Marker));
  assert.ok(!histUtf8.items[1].text.includes("\uFFFD"));

  // Bounded tail read, handle close in finally, and bytesRead === 0 truncation handling
  const largeLines = [];
  for (let i = 1; i <= 40000; i += 1) {
    largeLines.push(JSON.stringify({ type: "text", data: `line-${i}-${"z".repeat(70)}` }));
  }
  const largeUpdates = createGrokSession("s_tail_large", largeLines.join("\n") + "\n");
  const largeSize = fs.statSync(largeUpdates).size;
  assert.ok(largeSize > 3 * 1024 * 1024);

  const origOpen = fsp.open;
  let totalBytesRead = 0;
  let closedHandles = 0;
  fsp.open = async (...args) => {
    const handle = await origOpen.apply(fsp, args);
    const origRead = handle.read.bind(handle);
    const origClose = handle.close.bind(handle);
    handle.read = async (...readArgs) => {
      const res = await origRead(...readArgs);
      totalBytesRead += res.bytesRead;
      return res;
    };
    handle.close = async () => {
      closedHandles += 1;
      return origClose();
    };
    return handle;
  };
  try {
    const largeTail = await readTailLines(largeUpdates, 600);
    assert.equal(largeTail.length, 600);
    assert.deepEqual(largeTail, fullFileTail(largeUpdates, 600));
    assert.ok(
      totalBytesRead <= 256 * 1024,
      `Expected bounded tail read (<= 256 KiB), but read ${totalBytesRead} bytes of ${largeSize}`,
    );
    assert.equal(closedHandles, 1);
  } finally {
    fsp.open = origOpen;
  }

  // Simulated concurrent truncation (bytesRead === 0)
  let truncClosed = false;
  fsp.open = async (...args) => {
    const handle = await origOpen.apply(fsp, args);
    const origClose = handle.close.bind(handle);
    handle.read = async (buf) => ({ bytesRead: 0, buffer: buf });
    handle.close = async () => {
      truncClosed = true;
      return origClose();
    };
    return handle;
  };
  try {
    const truncTail = await readTailLines(underUpdates, 600);
    assert.deepEqual(truncTail, []);
    assert.equal(truncClosed, true);
  } finally {
    fsp.open = origOpen;
  }

  // Non-zero short reads (max 33 bytes per read, chunkSize = 64) with UTF-8 spanning chunk & short-read boundaries
  const shortReadChunkSize = 64;
  const shortReadMaxBytes = 33;
  const shortReadLines = [
    JSON.stringify({ type: "user", text: "short-read-01-中文边界🚀第一条消息" }),
    JSON.stringify({ type: "text", data: "short-read-02-跨块解码测试🌟第二段内容" }),
    JSON.stringify({ type: "end" }),
    JSON.stringify({ type: "user", text: "short-read-04-多字节汉字🎉第三条记录" }),
    JSON.stringify({ type: "text", data: "short-read-05-完整保留历史🔥第四段回复" }),
    JSON.stringify({ type: "end" }),
    JSON.stringify({ type: "user", text: "short-read-07-尾部对齐校验🧪第五条提问" }),
    JSON.stringify({ type: "text", data: "short-read-08-最终收尾确认✅第六段总结" }),
  ];
  const shortReadUpdates = createGrokSession("s_tail_short_read", shortReadLines.join("\n") + "\n");
  const shortReadFullBuf = fs.readFileSync(shortReadUpdates);
  const shortReadSize = shortReadFullBuf.length;
  // Verify multi-byte UTF-8 sequences actually straddle at least one 64-byte chunk boundary
  // and at least one 33-byte short-read boundary inside a chunk.
  let crossesChunkBoundary = false;
  let crossesShortReadBoundary = false;
  for (let pos = shortReadSize; pos > 0; ) {
    const step = Math.min(shortReadChunkSize, pos);
    pos -= step;
    if (pos > 0 && (shortReadFullBuf[pos] & 0xc0) === 0x80) {
      crossesChunkBoundary = true;
    }
    const mid = pos + shortReadMaxBytes;
    if (step > shortReadMaxBytes && (shortReadFullBuf[mid] & 0xc0) === 0x80) {
      crossesShortReadBoundary = true;
    }
  }
  assert.ok(crossesChunkBoundary, "Short-read fixture must have UTF-8 spanning a 64-byte chunk boundary");
  assert.ok(crossesShortReadBoundary, "Short-read fixture must have UTF-8 spanning a 33-byte short-read boundary");

  let shortReadCalls = 0;
  let shortReadClosed = 0;
  fsp.open = async (...args) => {
    const handle = await origOpen.apply(fsp, args);
    const origRead = handle.read.bind(handle);
    const origClose = handle.close.bind(handle);
    handle.read = async (buf, offset, length, position) => {
      shortReadCalls += 1;
      const capped = Math.min(length, shortReadMaxBytes);
      return origRead(buf, offset, capped, position);
    };
    handle.close = async () => {
      shortReadClosed += 1;
      return origClose();
    };
    return handle;
  };
  try {
    const shortAll = await readTailLines(shortReadUpdates, 600, shortReadChunkSize);
    const expectedAll = fullFileTail(shortReadUpdates, 600);
    assert.equal(shortAll.length, expectedAll.length);
    for (let i = 0; i < expectedAll.length; i += 1) {
      assert.equal(shortAll[i], expectedAll[i], `Short-read line ${i} mismatch`);
      assert.ok(!shortAll[i].includes("\uFFFD"), `Short-read line ${i} contains replacement char`);
      assert.doesNotThrow(() => JSON.parse(shortAll[i]), `Short-read line ${i} must remain valid JSON`);
    }

    const shortLast5 = await readTailLines(shortReadUpdates, 5, shortReadChunkSize);
    const expectedLast5 = fullFileTail(shortReadUpdates, 5);
    assert.deepEqual(shortLast5, expectedLast5);
    assert.ok(
      shortReadCalls > Math.ceil(shortReadSize / shortReadChunkSize),
      "Expected multiple short read() calls per chunk",
    );
    assert.equal(shortReadClosed, 2);
  } finally {
    fsp.open = origOpen;
  }

  // Simulated mid-chunk concurrent truncation after a tail chunk was already collected:
  // must not concatenate across the missing byte gap.
  let midTruncClosed = false;
  let midTruncCalls = 0;
  fsp.open = async (...args) => {
    const handle = await origOpen.apply(fsp, args);
    const origRead = handle.read.bind(handle);
    const origClose = handle.close.bind(handle);
    handle.read = async (buf, offset, length, position) => {
      midTruncCalls += 1;
      if (midTruncCalls === 1) {
        return origRead(buf, offset, length, position);
      }
      if (midTruncCalls === 2) {
        return origRead(buf, offset, Math.min(length, 20), position);
      }
      return { bytesRead: 0, buffer: buf };
    };
    handle.close = async () => {
      midTruncClosed = true;
      return origClose();
    };
    return handle;
  };
  try {
    const midTruncTail = await readTailLines(shortReadUpdates, 600, shortReadChunkSize);
    const expectedFirstChunkOnly = shortReadFullBuf
      .subarray(shortReadSize - shortReadChunkSize)
      .toString("utf8")
      .split(/\r?\n/)
      .filter(Boolean);
    assert.deepEqual(midTruncTail, expectedFirstChunkOnly);
    assert.equal(midTruncClosed, true);
  } finally {
    fsp.open = origOpen;
  }
  console.log("PASS: grok_build async tail history regression tests");

  // 3. Gemini CLI synthetic fixture
  const gemProjDir = path.join(tmpHome, ".gemini", "tmp", "hash1");
  const gemChatsDir = path.join(gemProjDir, "chats");
  fs.mkdirSync(gemChatsDir, { recursive: true });
  fs.writeFileSync(path.join(gemProjDir, ".project_root"), "/tmp/gemproj");
  fs.writeFileSync(
    path.join(gemChatsDir, "session-001.json"),
    JSON.stringify({
      sessionId: "gem_abc",
      messages: [
        { type: "user", timestamp: "2026-11-20T00:00:00Z", content: "explain acp" },
        {
          type: "gemini",
          timestamp: "2026-11-20T00:00:02Z",
          model: "gemini-2.5-pro",
          content: "ACP stands for Agent Client Protocol.",
          tokens: { input: 120, cached: 20, output: 40, thoughts: 10 },
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(tmpHome, ".gemini", "settings.json"),
    JSON.stringify({ model: "gemini-2.5-pro" }),
  );
  const [mInit, mProbe, mDisc, mModels, mHist] = await callAdapter(
    path.join(rootDir, "plugins/gemini-cli"),
    { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "gemini_gem_abc" }],
    ],
  );
  assert.equal(mInit.protocolVersion, "1.0");
  assert.equal(typeof mProbe.available, "boolean");
  assert.equal(mDisc.sessions.length, 1);
  assert.equal(mDisc.sessions[0].id, "gemini_gem_abc");
  assert.equal(mDisc.sessions[0].cwd, "/tmp/gemproj");
  assert.equal(mDisc.sessions[0].prompt_tokens, 100);
  assert.equal(mDisc.sessions[0].completion_tokens, 50);
  assert.equal(mModels.models[0].id, "gemini-2.5-pro");
  assert.equal(mHist.items.length, 2);
  console.log("PASS: gemini_cli ACP plugin fixture test");

  await (await import("./validate-opencode.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-ccusage.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-pi-coding-agent.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-kimi-cli.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-hermes-agent.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-repomix.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-mistral-vibe.mjs")).default({ rootDir, tmpHome, callAdapter });
  await (await import("./validate-openhands.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-kiro-cli.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-factory-droid.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw });
  await (await import("./validate-qwen-code.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  // 3b. Gemini CLI async cache, invalidation, history fallback, and concurrent initialize tests
  const gemProj2Dir = path.join(tmpHome, ".gemini", "tmp", "hash2");
  const gemChats2Dir = path.join(gemProj2Dir, "chats");
  fs.mkdirSync(gemChats2Dir, { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, ".gemini", "projects.json"),
    JSON.stringify({ projects: { "/tmp/gemproj2": "hash2" } }),
  );
  const gemSess2Path = path.join(gemChats2Dir, "session-002.json");
  fs.writeFileSync(
    gemSess2Path,
    JSON.stringify({
      sessionId: "gem_def",
      messages: [
        { type: "user", timestamp: "2026-11-20T00:00:05Z", content: "second session" },
        {
          type: "gemini",
          timestamp: "2026-11-20T00:00:06Z",
          model: "gemini-2.5-pro",
          content: "second reply",
          tokens: { input: 80, cached: 10, output: 20, thoughts: 0 },
        },
      ],
    }),
  );
  // Malformed transcript must be safely ignored without failing discovery or history
  fs.writeFileSync(path.join(gemChatsDir, "session-corrupt.json"), "{not valid json");

  const gemEnv = { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome };
  const gemSession = startAdapterSession(path.join(rootDir, "plugins/gemini-cli"), gemEnv);
  try {
    const d1 = await gemSession.rpc("agenthub/discover", {});
    assert.deepEqual(
      d1.sessions.map((s) => s.id),
      ["gemini_gem_def", "gemini_gem_abc"],
    );
    assert.equal(d1.sessions[0].cwd, "/tmp/gemproj2");
    assert.equal(d1.sessions[1].cwd, "/tmp/gemproj");

    // Repeat discover cache hit must still compute fresh cwd from .project_root and projects.json
    fs.writeFileSync(path.join(gemProjDir, ".project_root"), "/tmp/gemproj-updated");
    fs.writeFileSync(
      path.join(tmpHome, ".gemini", "projects.json"),
      JSON.stringify({ projects: { "/tmp/gemproj2-updated": "hash2" } }),
    );
    const d2 = await gemSession.rpc("agenthub/discover", {});
    assert.deepEqual(
      d2.sessions.map((s) => s.id),
      ["gemini_gem_def", "gemini_gem_abc"],
    );
    assert.equal(d2.sessions[0].cwd, "/tmp/gemproj2-updated");
    assert.equal(d2.sessions[1].cwd, "/tmp/gemproj-updated");
    assert.equal(d2.sessions[1].prompt_tokens, 100);
    assert.equal(d2.sessions[1].completion_tokens, 50);

    // Transcript update must invalidate cached summary and update sort order + tokens
    const gemSess1Path = path.join(gemChatsDir, "session-001.json");
    fs.writeFileSync(
      gemSess1Path,
      JSON.stringify({
        sessionId: "gem_abc",
        messages: [
          { type: "user", timestamp: "2026-11-20T00:00:00Z", content: "explain acp" },
          {
            type: "gemini",
            timestamp: "2026-11-20T00:00:02Z",
            model: "gemini-2.5-pro",
            content: "ACP stands for Agent Client Protocol.",
            tokens: { input: 120, cached: 20, output: 40, thoughts: 10 },
          },
          {
            type: "gemini",
            timestamp: "2026-11-20T00:01:00Z",
            model: "gemini-2.5-flash",
            content: "Follow-up turn.",
            tokens: { input: 60, cached: 10, output: 30, thoughts: 5 },
          },
        ],
      }),
    );
    const futureTime = new Date(Date.now() + 2000);
    fs.utimesSync(gemSess1Path, futureTime, futureTime);

    const d3 = await gemSession.rpc("agenthub/discover", {});
    assert.deepEqual(
      d3.sessions.map((s) => s.id),
      ["gemini_gem_abc", "gemini_gem_def"],
    );
    assert.equal(d3.sessions[0].model, "gemini-2.5-flash");
    assert.equal(d3.sessions[0].prompt_tokens, 150);
    assert.equal(d3.sessions[0].completion_tokens, 85);
    assert.equal(d3.sessions[0].request_count, 2);

    // Indexed history hit (prefixed and unprefixed) reflects latest transcript
    const hIndexed = await gemSession.rpc("agenthub/history", { sessionId: "gemini_gem_abc" });
    assert.equal(hIndexed.items.length, 3);
    assert.equal(hIndexed.items[2].text, "Follow-up turn.");
    const hUnprefixed = await gemSession.rpc("agenthub/history", { sessionId: "gem_abc" });
    assert.equal(hUnprefixed.items.length, 3);

    // Moved transcript after discovery: stale index falls back to async scan and finds moved file
    const gemSess2MovedPath = path.join(gemChats2Dir, "session-002-moved.json");
    fs.renameSync(gemSess2Path, gemSess2MovedPath);
    const hMoved = await gemSession.rpc("agenthub/history", { sessionId: "gemini_gem_def" });
    assert.equal(hMoved.items.length, 2);
    assert.equal(hMoved.items[0].text, "second session");

    // Deleted transcript: history returns empty and next discover prunes deleted session
    fs.unlinkSync(gemSess2MovedPath);
    const hDeleted = await gemSession.rpc("agenthub/history", { sessionId: "gemini_gem_def" });
    assert.deepEqual(hDeleted.items, []);
    const d4 = await gemSession.rpc("agenthub/discover", {});
    assert.deepEqual(
      d4.sessions.map((s) => s.id),
      ["gemini_gem_abc"],
    );
    const hMissing = await gemSession.rpc("agenthub/history", { sessionId: "gemini_does_not_exist" });
    assert.deepEqual(hMissing.items, []);
  } finally {
    gemSession.close();
  }

  // Cold history lookup before any discover on a fresh adapter process
  const [coldHist] = await callAdapter(
    path.join(rootDir, "plugins/gemini-cli"),
    gemEnv,
    [["agenthub/history", { sessionId: "gemini_gem_abc" }]],
  );
  assert.equal(coldHist.items.length, 3);

  // Cold history lookup for a valid session must not fail when an unrelated transcript has non-object messages
  const corruptHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-gem-corrupt-"));
  try {
    const corruptChatsDir = path.join(corruptHome, ".gemini", "tmp", "proj_mix", "chats");
    fs.mkdirSync(corruptChatsDir, { recursive: true });
    fs.writeFileSync(
      path.join(corruptChatsDir, "session-001-bad.json"),
      JSON.stringify({ sessionId: "bad", messages: [null] }),
    );
    fs.writeFileSync(
      path.join(corruptChatsDir, "session-002-good.json"),
      JSON.stringify({ sessionId: "good", messages: [{ type: "user", content: "ok" }] }),
    );
    const corruptEnv = { HOME: corruptHome, USERPROFILE: corruptHome, GEMINI_CLI_HOME: corruptHome };
    const [goodColdHist, corruptDisc] = await callAdapter(
      path.join(rootDir, "plugins/gemini-cli"),
      corruptEnv,
      [
        ["agenthub/history", { sessionId: "gemini_good" }],
        ["agenthub/discover", {}],
      ],
    );
    assert.deepEqual(goodColdHist.items, [{ id: "gem_hist_1", type: "userMessage", text: "ok" }]);
    assert.ok(corruptDisc.sessions.some((s) => s.id === "gemini_good"));
  } finally {
    fs.rmSync(corruptHome, { recursive: true, force: true });
  }

  // Duplicate sessionId transcripts: missing-ID query after touching older duplicate must not revert history to older file
  const dupHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-gem-dup-"));
  try {
    const dupChatsDir = path.join(dupHome, ".gemini", "tmp", "proj_dup", "chats");
    fs.mkdirSync(dupChatsDir, { recursive: true });
    const dupOldPath = path.join(dupChatsDir, "session-001-old.json");
    const dupNewPath = path.join(dupChatsDir, "session-002-new.json");
    fs.writeFileSync(
      dupOldPath,
      JSON.stringify({
        sessionId: "dup_sess",
        messages: [{ type: "user", content: "old duplicate body" }],
      }),
    );
    fs.writeFileSync(
      dupNewPath,
      JSON.stringify({
        sessionId: "dup_sess",
        messages: [{ type: "user", content: "new duplicate body" }],
      }),
    );
    fs.utimesSync(dupNewPath, new Date(5000), new Date(5000));
    fs.utimesSync(dupOldPath, new Date(3000), new Date(3000));

    const dupEnv = { HOME: dupHome, USERPROFILE: dupHome, GEMINI_CLI_HOME: dupHome };

    // Cold history lookup before discover must also pick the newer duplicate matching discover's selection rule
    const [coldDupHist] = await callAdapter(
      path.join(rootDir, "plugins/gemini-cli"),
      dupEnv,
      [["agenthub/history", { sessionId: "gemini_dup_sess" }]],
    );
    assert.deepEqual(coldDupHist.items, [{ id: "gem_hist_1", type: "userMessage", text: "new duplicate body" }]);

    // Warm session: discover + history hit new file, touch old file (3000 -> 3001), query missing ID, history must stay consistent
    const dupSession = startAdapterSession(path.join(rootDir, "plugins/gemini-cli"), dupEnv);
    try {
      const dupDiscBefore = await dupSession.rpc("agenthub/discover", {});
      assert.equal(dupDiscBefore.sessions.length, 1);
      assert.equal(dupDiscBefore.sessions[0].id, "gemini_dup_sess");
      assert.equal(dupDiscBefore.sessions[0].title, "new duplicate body");

      const dupHistBefore = await dupSession.rpc("agenthub/history", { sessionId: "gemini_dup_sess" });
      assert.deepEqual(dupHistBefore.items, [{ id: "gem_hist_1", type: "userMessage", text: "new duplicate body" }]);

      fs.utimesSync(dupOldPath, new Date(3001), new Date(3001));
      if (fs.statSync(dupOldPath).mtimeMs === 3000) {
        fs.utimesSync(dupOldPath, new Date(4000), new Date(4000));
      }

      const dupMissing = await dupSession.rpc("agenthub/history", { sessionId: "gemini_missing_unrelated" });
      assert.deepEqual(dupMissing.items, []);

      const dupHistAfter = await dupSession.rpc("agenthub/history", { sessionId: "gemini_dup_sess" });
      assert.deepEqual(dupHistAfter.items, dupHistBefore.items);

      const dupDiscAfter = await dupSession.rpc("agenthub/discover", {});
      assert.equal(dupDiscAfter.sessions.length, 1);
      assert.equal(dupDiscAfter.sessions[0].title, "new duplicate body");
    } finally {
      dupSession.close();
    }
  } finally {
    fs.rmSync(dupHome, { recursive: true, force: true });
  }

  // Concurrent initialize must not stall behind a multi-transcript cold discover
  const concHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-gem-conc-"));
  try {
    const padding = "p".repeat(3000);
    for (let p = 0; p < 4; p += 1) {
      const chatsDir = path.join(concHome, ".gemini", "tmp", `proj_${p}`, "chats");
      fs.mkdirSync(chatsDir, { recursive: true });
      fs.writeFileSync(path.join(concHome, ".gemini", "tmp", `proj_${p}`, ".project_root"), `/tmp/conc_${p}`);
      for (let i = 0; i < 20; i += 1) {
        const idx = p * 20 + i;
        const messages = Array.from({ length: 12 }, (_, t) => [
          { type: "user", timestamp: "2026-11-20T00:00:00Z", content: `q${idx}-${t} ${padding}` },
          {
            type: "gemini",
            timestamp: "2026-11-20T00:00:01Z",
            model: "gemini-2.5-pro",
            content: `a${idx}-${t} ${padding}`,
            tokens: { input: 100, cached: 10, output: 50, thoughts: 5 },
          },
        ]).flat();
        fs.writeFileSync(
          path.join(chatsDir, `session-${String(idx).padStart(3, "0")}.json`),
          JSON.stringify({ sessionId: `conc_${idx}`, messages }),
        );
      }
    }
    const concSession = startAdapterSession(path.join(rootDir, "plugins/gemini-cli"), {
      HOME: concHome,
      USERPROFILE: concHome,
      GEMINI_CLI_HOME: concHome,
    });
    try {
      await concSession.rpc("initialize", { protocolVersion: "1.0" });
      const completionOrder = [];
      const discP = concSession.rpc("agenthub/discover", {}).then((res) => {
        completionOrder.push("discover");
        return res;
      });
      const initP = concSession.rpc("initialize", { protocolVersion: "1.0" }).then((res) => {
        completionOrder.push("initialize");
        return res;
      });
      const [concDisc, concInit] = await Promise.all([discP, initP]);
      assert.equal(concDisc.sessions.length, 80);
      assert.equal(concInit.protocolVersion, "1.0");
      assert.equal(
        completionOrder[0],
        "initialize",
        `Expected concurrent initialize to complete before cold discover, got order: ${completionOrder.join(" -> ")}`,
      );
    } finally {
      concSession.close();
    }
  } finally {
    fs.rmSync(concHome, { recursive: true, force: true });
  }
  // Transient readFile EIO must not cache null summaries for unchanged mtime/size files
  const retryHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-gem-retry-"));
  const prevGeminiHome = process.env.GEMINI_CLI_HOME;
  const origReadFile = fs.promises.readFile;
  const origStat = fs.promises.stat;
  try {
    const retryChatsDir = path.join(retryHome, ".gemini", "tmp", "proj_retry", "chats");
    fs.mkdirSync(retryChatsDir, { recursive: true });
    const retryDiscoverFile = path.join(retryChatsDir, "session-retry-discover.json");
    const retryHistoryFile = path.join(retryChatsDir, "session-retry-history.json");
    fs.writeFileSync(
      retryDiscoverFile,
      JSON.stringify({
        sessionId: "retry_disc",
        messages: [{ type: "user", timestamp: "2026-11-20T00:00:00Z", content: "recovered discover" }],
      }),
    );
    fs.writeFileSync(
      retryHistoryFile,
      JSON.stringify({
        sessionId: "retry_hist",
        messages: [{ type: "user", timestamp: "2026-11-20T00:00:01Z", content: "recovered history" }],
      }),
    );

    const { discoverSessions: gemDiscoverSessions, loadHistory: gemLoadHistory } = await import(
      pathToFileURL(path.join(rootDir, "plugins/gemini-cli/adapter.mjs")).href
    );
    process.env.GEMINI_CLI_HOME = retryHome;

    // Reset any cached entries from prior imports
    await gemDiscoverSessions();

    const readCounts = new Map();
    const failOnce = new Set([retryDiscoverFile, retryHistoryFile]);
    const failStatOnce = new Set();
    fs.promises.readFile = async function patchedReadFile(filePath, ...rest) {
      const key = String(filePath);
      readCounts.set(key, (readCounts.get(key) || 0) + 1);
      if (failOnce.has(key)) {
        failOnce.delete(key);
        const err = new Error("transient read failure");
        err.code = "EIO";
        throw err;
      }
      return origReadFile.call(this, filePath, ...rest);
    };
    fs.promises.stat = async function patchedStat(filePath, ...rest) {
      const key = String(filePath);
      if (failStatOnce.has(key)) {
        failStatOnce.delete(key);
        const err = new Error("transient stat failure");
        err.code = "EIO";
        throw err;
      }
      return origStat.call(this, filePath, ...rest);
    };

    // 1) Transient EIO during indexed loadHistory must not poison cache for subsequent discover/history
    const histAfterIndexedEio = await gemLoadHistory("gemini_retry_hist");
    assert.deepEqual(histAfterIndexedEio, []);
    const histRecovered = await gemLoadHistory("gemini_retry_hist");
    assert.deepEqual(histRecovered, [{ id: "gem_hist_1", type: "userMessage", text: "recovered history" }]);
    assert.equal(readCounts.get(retryHistoryFile), 2);

    // 2) Transient EIO during discoverSessions (after clearing cache via missing dir) must retry on next call
    const emptyHome = path.join(retryHome, "nonexistent");
    process.env.GEMINI_CLI_HOME = emptyHome;
    assert.deepEqual(await gemDiscoverSessions(), []);
    process.env.GEMINI_CLI_HOME = retryHome;
    readCounts.clear();
    failOnce.add(retryDiscoverFile);

    const firstDisc = await gemDiscoverSessions();
    assert.ok(!firstDisc.some((s) => s.id === "gemini_retry_disc"));
    assert.equal(readCounts.get(retryDiscoverFile), 1);

    const secondDisc = await gemDiscoverSessions();
    assert.ok(secondDisc.some((s) => s.id === "gemini_retry_disc" && s.title === "recovered discover"));
    assert.equal(readCounts.get(retryDiscoverFile), 2);

    // 3) Once validly parsed, unchanged file hits summary cache without re-reading
    const thirdDisc = await gemDiscoverSessions();
    assert.ok(thirdDisc.some((s) => s.id === "gemini_retry_disc"));
    assert.equal(readCounts.get(retryDiscoverFile), 2);

    // 4) Cold loadHistory fallback scan transient EIO must not poison cache
    process.env.GEMINI_CLI_HOME = emptyHome;
    assert.deepEqual(await gemDiscoverSessions(), []);
    process.env.GEMINI_CLI_HOME = retryHome;
    readCounts.clear();
    failOnce.add(retryHistoryFile);

    const coldEioHist = await gemLoadHistory("gemini_retry_hist");
    assert.deepEqual(coldEioHist, []);
    assert.equal(readCounts.get(retryHistoryFile), 1);

    const coldRetryHist = await gemLoadHistory("gemini_retry_hist");
    assert.deepEqual(coldRetryHist, [{ id: "gem_hist_1", type: "userMessage", text: "recovered history" }]);
    assert.equal(readCounts.get(retryHistoryFile), 2);

    // 5) Duplicate sessionId hot-cache update without intervening discover, plus single transient EIO recovery
    const dupRetryChatsDir = path.join(retryHome, ".gemini", "tmp", "proj_dup_retry", "chats");
    fs.mkdirSync(dupRetryChatsDir, { recursive: true });
    const dupA = path.join(dupRetryChatsDir, "session-001-a.json");
    const dupB = path.join(dupRetryChatsDir, "session-002-b.json");
    const uniqueFile = path.join(dupRetryChatsDir, "session-003-unique.json");
    fs.writeFileSync(
      dupA,
      JSON.stringify({
        sessionId: "dup_hot",
        messages: [{ type: "user", content: "dup body A v1" }],
      }),
    );
    fs.writeFileSync(
      dupB,
      JSON.stringify({
        sessionId: "dup_hot",
        messages: [{ type: "user", content: "dup body B" }],
      }),
    );
    fs.writeFileSync(
      uniqueFile,
      JSON.stringify({
        sessionId: "unique_fast",
        messages: [{ type: "user", content: "unique fast body" }],
      }),
    );
    fs.utimesSync(dupA, new Date(30_000), new Date(30_000));
    fs.utimesSync(dupB, new Date(50_000), new Date(50_000));
    fs.utimesSync(uniqueFile, new Date(40_000), new Date(40_000));

    process.env.GEMINI_CLI_HOME = emptyHome;
    assert.deepEqual(await gemDiscoverSessions(), []);
    process.env.GEMINI_CLI_HOME = retryHome;
    readCounts.clear();
    failOnce.clear();

    const dupHotDisc = await gemDiscoverSessions();
    const dupHotEntry = dupHotDisc.find((s) => s.id === "gemini_dup_hot");
    assert.equal(dupHotEntry?.title, "dup body B");
    assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
      { id: "gem_hist_1", type: "userMessage", text: "dup body B" },
    ]);

    // Update only A (mtime 30s -> 60s) without calling discover; history must immediately switch to A
    fs.writeFileSync(
      dupA,
      JSON.stringify({
        sessionId: "dup_hot",
        messages: [{ type: "user", content: "dup body A v2" }],
      }),
    );
    fs.utimesSync(dupA, new Date(60_000), new Date(60_000));
    assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
      { id: "gem_hist_1", type: "userMessage", text: "dup body A v2" },
    ]);

    // Inject a single transient EIO on A (both readFile and stat paths):
    // must follow new -> old -> new -> new -> (after discover) new
    for (const faultTarget of ["readFile", "stat"]) {
      assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
        { id: "gem_hist_1", type: "userMessage", text: "dup body A v2" },
      ]);
      if (faultTarget === "readFile") {
        failOnce.add(dupA);
      } else {
        failStatOnce.add(dupA);
      }
      assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
        { id: "gem_hist_1", type: "userMessage", text: "dup body B" },
      ]);
      assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
        { id: "gem_hist_1", type: "userMessage", text: "dup body A v2" },
      ]);
      assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
        { id: "gem_hist_1", type: "userMessage", text: "dup body A v2" },
      ]);
      const redisp = await gemDiscoverSessions();
      assert.equal(redisp.find((s) => s.id === "gemini_dup_hot")?.title, "dup body A v2");
      assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
        { id: "gem_hist_1", type: "userMessage", text: "dup body A v2" },
      ]);
    }

    // Unique sessionId retains O(1) fast path: reads only its own file without re-reading other transcripts
    readCounts.clear();
    assert.deepEqual(await gemLoadHistory("gemini_unique_fast"), [
      { id: "gem_hist_1", type: "userMessage", text: "unique fast body" },
    ]);
    assert.equal(readCounts.get(uniqueFile), 1);
    assert.equal(readCounts.size, 1);
  } finally {
    fs.promises.readFile = origReadFile;
    fs.promises.stat = origStat;
    if (prevGeminiHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = prevGeminiHome;
    fs.rmSync(retryHome, { recursive: true, force: true });
  }

  console.log("PASS: gemini_cli async cache, history fallback & concurrent initialize tests");

  // 3c. Gemini CLI isolated fake-CLI ACP lifecycle, probe, shim, permission, cancel, init dedupe & reaping tests
  const gemShimDir = path.join(tmpHome, "gem-win-shims");
  const gemShimDistDir = path.join(gemShimDir, "node_modules", "@google", "gemini-cli", "dist");
  fs.mkdirSync(gemShimDistDir, { recursive: true });
  const gemShimJs = path.join(gemShimDistDir, "index.js");
  fs.writeFileSync(gemShimJs, "console.log('0.14.2');\n");
  const gemQuotedTildeShim = path.join(gemShimDir, "gemini-quoted.cmd");
  fs.writeFileSync(
    gemQuotedTildeShim,
    '@ECHO off\r\n"%_prog%" "%~dp0\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*\r\n',
  );
  const gemUnquotedTildeShim = path.join(gemShimDir, "gemini-unquoted.cmd");
  fs.writeFileSync(
    gemUnquotedTildeShim,
    "@ECHO off\r\nnode %~dp0\\node_modules\\@google\\gemini-cli\\dist\\index.js %*\r\n",
  );
  const gemFallbackShim = path.join(gemShimDir, "gemini-fallback.cmd");
  fs.writeFileSync(gemFallbackShim, "@ECHO off\r\necho fallback\r\n");

  const { resolveSpawnSpec: resolveGeminiShimSpec } = await import(
    pathToFileURL(path.join(rootDir, "plugins/gemini-cli/adapter.mjs")).href
  );
  const quotedSpec = resolveGeminiShimSpec(gemQuotedTildeShim, ["--experimental-acp"], "win32");
  assert.equal(quotedSpec.command, process.execPath);
  assert.deepEqual(quotedSpec.args, [gemShimJs, "--experimental-acp"]);
  assert.equal(quotedSpec.options.shell, undefined);
  assert.equal(quotedSpec.options.windowsHide, true);

  const unquotedSpec = resolveGeminiShimSpec(gemUnquotedTildeShim, ["--version"], "win32");
  assert.equal(unquotedSpec.command, process.execPath);
  assert.deepEqual(unquotedSpec.args, [gemShimJs, "--version"]);
  assert.equal(unquotedSpec.options.shell, undefined);

  assert.throws(
    () => resolveGeminiShimSpec(path.join(gemShimDir, "bad&calc.cmd"), ["--version"], "win32"),
    /Unsafe shell metacharacter in Windows command path/,
  );
  assert.throws(
    () => resolveGeminiShimSpec(gemFallbackShim, ["--version", "a&b"], "win32"),
    /Unsafe shell metacharacter in Windows command argument/,
  );

  if (process.platform !== "win32") {
    const gemIsoDir = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-gem-fakecli-"));
    try {
      const gemIsoHome = path.join(gemIsoDir, "home");
      fs.mkdirSync(gemIsoHome, { recursive: true });
      const gemPluginDir = path.join(rootDir, "plugins/gemini-cli");
      const gemBaseEnv = { HOME: gemIsoHome, USERPROFILE: gemIsoHome, GEMINI_CLI_HOME: gemIsoHome, PATH: "" };

      // Missing binary probe
      const [gemMissingProbe] = await callAdapter(gemPluginDir, gemBaseEnv, [["agenthub/probe", {}]]);
      assert.equal(gemMissingProbe.available, false);
      assert.equal(gemMissingProbe.binary_path, null);
      assert.equal(gemMissingProbe.version, null);
      assert.ok(gemMissingProbe.error);

      // Non-executable 0644 file in first PATH dir must be skipped in favor of executable in second PATH dir
      const shadowDir1 = path.join(gemIsoDir, "path-shadow-1");
      const shadowDir2 = path.join(gemIsoDir, "path-shadow-2");
      fs.mkdirSync(shadowDir1, { recursive: true });
      fs.mkdirSync(shadowDir2, { recursive: true });
      const nonExecShadow = path.join(shadowDir1, "gemini");
      fs.writeFileSync(nonExecShadow, "#!/bin/sh\necho 9.9.9\n");
      fs.chmodSync(nonExecShadow, 0o644);
      const execReal = path.join(shadowDir2, "gemini");
      fs.writeFileSync(
        execReal,
        `#!${process.execPath}\nprocess.stdout.write("Warning: experimental\\nAccount: secret@example.invalid\\ngemini-cli v0.14.2-beta.1\\n");\n`,
      );
      fs.chmodSync(execReal, 0o755);

      const [gemShadowProbe] = await callAdapter(
        gemPluginDir,
        { ...gemBaseEnv, PATH: `${shadowDir1}${path.delimiter}${shadowDir2}` },
        [["agenthub/probe", {}]],
      );
      assert.equal(gemShadowProbe.available, true);
      assert.equal(gemShadowProbe.binary_path, execReal);
      assert.equal(gemShadowProbe.version, "0.14.2-beta.1");
      assert.equal(gemShadowProbe.error, null);
      assert.ok(!JSON.stringify(gemShadowProbe).includes("secret@example.invalid"));

      // Probe with non-version noisy stdout must return version: null without leaking raw stdout
      const noisyNoVerBin = path.join(gemIsoDir, "gemini-noisy-nover");
      fs.writeFileSync(
        noisyNoVerBin,
        `#!${process.execPath}\nprocess.stdout.write("Welcome!\\nAccount: secret2@example.invalid\\n");\n`,
      );
      fs.chmodSync(noisyNoVerBin, 0o755);
      const [gemNoVerProbe] = await callAdapter(
        gemPluginDir,
        { ...gemBaseEnv, GEMINI_BINARY: noisyNoVerBin },
        [["agenthub/probe", {}]],
      );
      assert.equal(gemNoVerProbe.available, true);
      assert.equal(gemNoVerProbe.binary_path, noisyNoVerBin);
      assert.equal(gemNoVerProbe.version, null);
      assert.ok(!JSON.stringify(gemNoVerProbe).includes("secret2@example.invalid"));

      // Probe timeout against a SIGTERM-ignoring binary must SIGKILL and return binary_path: null
      const ignoreTermProbeBin = path.join(gemIsoDir, "gemini-probe-ignore-term");
      fs.writeFileSync(
        ignoreTermProbeBin,
        `#!${process.execPath}\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 60000);\n`,
      );
      fs.chmodSync(ignoreTermProbeBin, 0o755);
      const [gemSigkillProbe] = await callAdapter(
        gemPluginDir,
        { ...gemBaseEnv, GEMINI_BINARY: ignoreTermProbeBin, GEMINI_PROBE_TIMEOUT_MS: "150" },
        [["agenthub/probe", {}]],
      );
      assert.equal(gemSigkillProbe.available, false);
      assert.equal(gemSigkillProbe.binary_path, null);
      assert.equal(gemSigkillProbe.version, null);
      assert.match(gemSigkillProbe.error || "", /timed out|probe timeout/i);

      // Isolated fake Gemini CLI supporting ACP lifecycle, streaming, load, cancel, permissions, init dedupe, and reaping
      const fakeGemLog = path.join(gemIsoDir, "fake-cli-log.jsonl");
      const fakeGemPidFile = path.join(gemIsoDir, "fake-cli.pid");
      const fakeGemFailFlag = path.join(gemIsoDir, "fail-first-init.flag");
      const fakeGemCli = path.join(gemIsoDir, "fake-gemini-cli.mjs");
      fs.writeFileSync(
        fakeGemCli,
        `#!${process.execPath}
import fs from "node:fs";
import readline from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write("gemini-cli 0.14.2\\n");
  process.exit(0);
}

const logPath = process.env.FAKE_GEMINI_LOG;
const pidPath = process.env.FAKE_GEMINI_PID_FILE;
const failFirstInitPath = process.env.FAKE_GEMINI_FAIL_FIRST_INIT;
if (process.env.FAKE_GEMINI_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {});
}
if (pidPath) {
  fs.writeFileSync(pidPath, String(process.pid));
}

const appendLog = (entry) => {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n");
};
const writeMsg = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

let nextSess = 1;
const turnsBySess = new Map();
const pendingPermResolvers = new Map();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  appendLog({ dir: "in", msg });

  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingPermResolvers.get(String(msg.id));
    if (resolver) {
      pendingPermResolvers.delete(String(msg.id));
      resolver(msg);
    }
    return;
  }

  if (msg.method === "initialize") {
    if (failFirstInitPath && fs.existsSync(failFirstInitPath)) {
      fs.unlinkSync(failFirstInitPath);
      if (process.env.FAKE_GEMINI_STALL_FIRST_INIT === "1") return;
      process.stderr.write("transient startup failure\\n");
      process.exit(1);
    }
    setTimeout(() => {
      writeMsg({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-gemini", version: "0.14.2" } } });
    }, 60);
    return;
  }

  if (msg.method === "session/new") {
    const sid = "native_s" + nextSess++;
    turnsBySess.set(sid, []);
    writeMsg({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }

  if (msg.method === "session/load") {
    const sid = String(msg.params?.sessionId || "");
    if (!turnsBySess.has(sid)) turnsBySess.set(sid, []);
    writeMsg({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, loaded: true } });
    return;
  }

  if (msg.method === "session/cancel") {
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = String(msg.params?.sessionId || "");
    const text = String(msg.params?.prompt?.[0]?.text || "");
    const turns = turnsBySess.get(sid) || [];
    turns.push(text);
    turnsBySess.set(sid, turns);

    if (text.startsWith("perm:")) {
      const mode = text.slice(5);
      const permId = mode === "allow_zero" ? 0 : mode === "deny" ? 11 : mode === "error" ? 12 : 13;
      pendingPermResolvers.set(String(permId), (reply) => {
        writeMsg({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn", permMode: mode, receivedReply: reply },
        });
      });
      writeMsg({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { title: "run_shell", toolCallId: "tc_" + mode },
          options: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject once" },
          ],
        },
      });
      return;
    }

    writeMsg({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo:" + text } },
      },
    });
    writeMsg({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", turnCount: turns.length },
    });
  }
});
`,
      );
      fs.chmodSync(fakeGemCli, 0o755);

      // 1) Concurrent ensureChildInit deduplication + streaming + two-turn + session/load + session/cancel + permissions
      const acpSession = startAdapterSession(gemPluginDir, {
        ...gemBaseEnv,
        GEMINI_BINARY: fakeGemCli,
        FAKE_GEMINI_LOG: fakeGemLog,
      });
      try {
        const initRes = await acpSession.rpc("initialize", { protocolVersion: "1.0" });
        assert.equal(initRes.agentInfo?.version, "1.0.2");

        // Concurrent session/new must share one initialize call
        const [newA, newB] = await Promise.all([
          acpSession.rpc("session/new", { cwd: gemIsoHome }),
          acpSession.rpc("session/new", { cwd: gemIsoHome }),
        ]);
        assert.ok(newA.sessionId.startsWith("gemini_native_s"));
        assert.ok(newB.sessionId.startsWith("gemini_native_s"));
        assert.notEqual(newA.sessionId, newB.sessionId);

        const logAfterInit = fs
          .readFileSync(fakeGemLog, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        const initCount = logAfterInit.filter((e) => e.msg?.method === "initialize").length;
        assert.equal(initCount, 1, `Expected exactly 1 child initialize under concurrency, got ${initCount}`);

        // Two-turn conversation with streaming session/update prefix rewriting
        const turn1 = await acpSession.rpc("session/prompt", {
          sessionId: newA.sessionId,
          prompt: [{ text: "hello turn 1" }],
        });
        assert.equal(turn1.stopReason, "end_turn");
        assert.equal(turn1.turnCount, 1);

        const turn2 = await acpSession.rpc("session/prompt", {
          sessionId: newA.sessionId,
          prompt: [{ text: "hello turn 2" }],
        });
        assert.equal(turn2.stopReason, "end_turn");
        assert.equal(turn2.turnCount, 2);

        const streamedUpdates = acpSession.notifications.filter((n) => n.method === "session/update");
        assert.ok(streamedUpdates.length >= 2);
        assert.ok(streamedUpdates.every((u) => u.params?.sessionId === newA.sessionId));

        // session/load resume
        const loaded = await acpSession.rpc("session/load", { sessionId: newA.sessionId, cwd: gemIsoHome });
        assert.equal(loaded.sessionId, newA.sessionId);
        const turn3 = await acpSession.rpc("session/prompt", {
          sessionId: loaded.sessionId,
          prompt: [{ text: "resumed turn 3" }],
        });
        assert.equal(turn3.turnCount, 3);

        // session/cancel as JSON-RPC request (must reply { cancelled: true }) and as notification (silent)
        const cancelReqRes = await acpSession.rpc("session/cancel", { sessionId: newA.sessionId });
        assert.deepEqual(cancelReqRes, { cancelled: true });
        acpSession.notify("session/cancel", { sessionId: newB.sessionId });

        // Permission allow (with childReqId === 0), deny, error forwarding (no auto-approve), and undefined result -> null
        const runPermCase = async (mode, responder) => {
          const seenBefore = acpSession.incomingRequests.length;
          const promptPromise = acpSession.rpc("session/prompt", {
            sessionId: newA.sessionId,
            prompt: [{ text: `perm:${mode}` }],
          });
          const req = await acpSession.waitForRequest(
            (m) => m.method === "session/request_permission" && acpSession.incomingRequests.indexOf(m) >= seenBefore,
          );
          assert.equal(req.params?.sessionId, newA.sessionId);
          responder(req);
          return promptPromise;
        };

        const allowZeroRes = await runPermCase("allow_zero", (req) => {
          acpSession.respond(req.id, { outcome: { outcome: "selected", optionId: "allow_once" } });
        });
        assert.equal(allowZeroRes.receivedReply.id, 0);
        assert.deepEqual(allowZeroRes.receivedReply.result, {
          outcome: { outcome: "selected", optionId: "allow_once" },
        });

        const denyRes = await runPermCase("deny", (req) => {
          acpSession.respond(req.id, { outcome: { outcome: "cancelled" } });
        });
        assert.equal(denyRes.receivedReply.id, 11);
        assert.deepEqual(denyRes.receivedReply.result, { outcome: { outcome: "cancelled" } });

        const errRes = await runPermCase("error", (req) => {
          acpSession.respondRaw(req.id, { error: { code: -32001, message: "host denied permission" } });
        });
        assert.equal(errRes.receivedReply.id, 12);
        assert.deepEqual(errRes.receivedReply.error, { code: -32001, message: "host denied permission" });
        assert.equal("result" in errRes.receivedReply, false);

        const undefRes = await runPermCase("undef", (req) => {
          acpSession.respondRaw(req.id, {});
        });
        assert.equal(undefRes.receivedReply.id, 13);
        assert.equal("result" in undefRes.receivedReply, true);
        assert.equal(undefRes.receivedReply.result, null);

        const finalLog = fs
          .readFileSync(fakeGemLog, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        const cancelLogs = finalLog.filter((e) => e.msg?.method === "session/cancel");
        assert.equal(cancelLogs.length, 2);
        assert.equal(cancelLogs[0].msg.params?.sessionId, newA.sessionId.slice("gemini_".length));
        assert.equal(cancelLogs[1].msg.params?.sessionId, newB.sessionId.slice("gemini_".length));
      } finally {
        acpSession.close();
      }

      // 2) Child crash during in-flight ensureChildInit must clear childInitPromise and allow clean respawn
      fs.writeFileSync(fakeGemFailFlag, "1");
      const recoverSession = startAdapterSession(gemPluginDir, {
        ...gemBaseEnv,
        GEMINI_BINARY: fakeGemCli,
        FAKE_GEMINI_FAIL_FIRST_INIT: fakeGemFailFlag,
      });
      try {
        const [r1, r2] = await Promise.all([
          recoverSession.rpcRaw("session/new", { cwd: gemIsoHome }),
          recoverSession.rpcRaw("session/new", { cwd: gemIsoHome }),
        ]);
        assert.equal(r1.error?.code, -32000);
        assert.equal(r2.error?.code, -32000);

        const recovered = await recoverSession.rpc("session/new", { cwd: gemIsoHome });
        assert.ok(recovered.sessionId.startsWith("gemini_native_s"));
      } finally {
        recoverSession.close();
      }

      const assertReaped = async (pid) => {
        assert.ok(Number.isInteger(pid) && pid > 0);
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          try {
            process.kill(pid, 0);
          } catch (err) {
            if (err.code === "ESRCH") return;
            throw err;
          }
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        assert.fail("Gemini child still alive after termination deadline");
      };
      fs.writeFileSync(fakeGemFailFlag, "1");
      const retrySession = startAdapterSession(gemPluginDir, {
        ...gemBaseEnv,
        GEMINI_BINARY: fakeGemCli,
        GEMINI_ACP_REQUEST_TIMEOUT_MS: "1500",
        FAKE_GEMINI_PID_FILE: fakeGemPidFile,
        FAKE_GEMINI_FAIL_FIRST_INIT: fakeGemFailFlag,
        FAKE_GEMINI_STALL_FIRST_INIT: "1",
        FAKE_GEMINI_IGNORE_SIGTERM: "1",
      });
      try {
        await assert.rejects(retrySession.rpc("session/new", { cwd: gemIsoHome }), /timed out/);
        const stalledPid = Number(fs.readFileSync(fakeGemPidFile, "utf8"));
        await assertReaped(stalledPid);
        const retried = await retrySession.rpc("session/new", { cwd: gemIsoHome });
        assert.ok(retried.sessionId.startsWith("gemini_native_s"));
      } finally {
        retrySession.close();
      }

      // 3) SIGTERM-ignoring child must be reaped via SIGKILL on stdin EOF
      const reapSession = startAdapterSession(gemPluginDir, {
        ...gemBaseEnv,
        GEMINI_BINARY: fakeGemCli,
        FAKE_GEMINI_PID_FILE: fakeGemPidFile,
        FAKE_GEMINI_IGNORE_SIGTERM: "1",
        GEMINI_SHUTDOWN_GRACE_MS: "150",
      });
      let childPid = null;
      try {
        const created = await reapSession.rpc("session/new", { cwd: gemIsoHome });
        assert.ok(created.sessionId.startsWith("gemini_native_s"));
        childPid = Number(fs.readFileSync(fakeGemPidFile, "utf8").trim());
        assert.ok(Number.isInteger(childPid) && childPid > 0);
      } finally {
        reapSession.close();
      }
      await assertReaped(childPid);
    } finally {
      fs.rmSync(gemIsoDir, { recursive: true, force: true });
    }
  }
  console.log("PASS: gemini_cli isolated fake-CLI protocol, probe, shim, concurrency & reaping tests");

  // 4. Version bump and Windows npm .cmd shim resolution checks
  const gemEntry = registry.plugins.find((p) => p.id === "gemini_cli");
  const grokEntry = registry.plugins.find((p) => p.id === "grok_build");
  const vibeEntry = registry.plugins.find((p) => p.id === "mistral_vibe");
  assert.equal(gemEntry?.version, "1.0.2");
  assert.equal(grokEntry?.version, "1.0.2");
  assert.equal(vibeEntry?.version, "1.0.0");
  assert.equal(vibeEntry?.session_prefix, "vibe_");

  const shimDir = path.join(tmpHome, "npm-shims");
  const targetScriptDir = path.join(shimDir, "node_modules", "@acme", "cli", "dist");
  fs.mkdirSync(targetScriptDir, { recursive: true });
  const jsTarget = path.join(targetScriptDir, "index.js");
  fs.writeFileSync(jsTarget, "console.log('1.0.1');\n");
  const cmdShim = path.join(shimDir, "tool.cmd");
  fs.writeFileSync(
    cmdShim,
    '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@acme\\cli\\dist\\index.js" %*\r\n',
  );
  const repomixBinDir = path.join(shimDir, "node_modules", "repomix", "bin");
  fs.mkdirSync(repomixBinDir, { recursive: true });
  const repomixCjsTarget = path.join(repomixBinDir, "repomix.cjs");
  fs.writeFileSync(repomixCjsTarget, "console.log('1.19.0');\n");
  const repomixCmdShim = path.join(shimDir, "repomix.cmd");
  fs.writeFileSync(
    repomixCmdShim,
    '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\repomix\\bin\\repomix.cjs" %*\r\n',
  );
  const { resolveSpawnSpec: resolveGemSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/gemini-cli/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveGrokSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/grok-build/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveOpencodeSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/opencode/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveCcusageSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/ccusage/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolvePiSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/pi-coding-agent/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveKimiSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/kimi-cli/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveHermesSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/hermes-agent/adapter.mjs")).href
  );
  const {
    resolveSpawnSpec: resolveRepomixSpawn,
    evaluateTokenBudget: evaluateRepomixBudget,
    formatRepomixExitError,
  } = await import(
    pathToFileURL(path.join(rootDir, "plugins/repomix/adapter.mjs")).href
  );
  const signalExitErr = formatRepomixExitError(null, "SIGTERM", "PRIVATE_SIGNAL_MARKER_8811");
  assert.ok(!signalExitErr.message.includes("PRIVATE_SIGNAL_MARKER_8811"));
  assert.match(signalExitErr.message, /terminated by signal SIGTERM/i);
  assert.match(signalExitErr.message, /signal termination/i);
  assert.equal(
    evaluateRepomixBudget({
      stdout: "Total Tokens: 15\n",
      stdoutTruncated: false,
      tokenBudget: 20,
      maxStdoutBytes: 600,
    }).status,
    "verified",
  );
  assert.equal(
    evaluateRepomixBudget({
      stdout: "Total Tokens: 500\n",
      stdoutTruncated: false,
      tokenBudget: 20,
      maxStdoutBytes: 600,
    }).status,
    "exceeded",
  );
  assert.equal(
    evaluateRepomixBudget({
      stdout: "Total Tokens: 5",
      stdoutTruncated: true,
      tokenBudget: 20,
      maxStdoutBytes: 100,
    }).status,
    "unverified",
  );
  assert.equal(
    evaluateRepomixBudget({
      stdout: "Repomix Token Count Tree\n├── src/index.js (10 tokens)\n",
      stdoutTruncated: false,
      tokenBudget: 20,
      maxStdoutBytes: 600,
    }).status,
    "unverified",
  );
  const spoofedThenOver = evaluateRepomixBudget({
    stdout: "src/Total Tokens: 2.txt\nTotal Tokens: 500\n",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(spoofedThenOver.status, "exceeded");
  assert.equal(spoofedThenOver.tokens, 500);

  const spoofedOnly = evaluateRepomixBudget({
    stdout: "src/Token count: 2.txt",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(spoofedOnly.status, "unverified");
  assert.equal(spoofedOnly.tokens, null);

  const suffixedCount = evaluateRepomixBudget({
    stdout: "Total Tokens: 5k",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(suffixedCount.status, "unverified");
  assert.equal(suffixedCount.tokens, null);

  const malformedComma = evaluateRepomixBudget({
    stdout: "Total Tokens: 1,23\n",
    stdoutTruncated: false,
    tokenBudget: 2000,
    maxStdoutBytes: 600,
  });
  assert.equal(malformedComma.status, "unverified");
  assert.equal(malformedComma.tokens, null);

  const conflictingTotals = evaluateRepomixBudget({
    stdout: "Total Tokens: 10\nTotal Tokens: 500\n",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(conflictingTotals.status, "unverified");
  assert.equal(conflictingTotals.tokens, null);
  assert.match(conflictingTotals.reason || "", /conflicting total token counts/i);

  const conflictingLabels = evaluateRepomixBudget({
    stdout: "Total Tokens: 10\nToken count: 500\n",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(conflictingLabels.status, "unverified");
  assert.equal(conflictingLabels.tokens, null);

  const validAndMalformed = evaluateRepomixBudget({
    stdout: "Total Tokens: 10\nTotal Tokens: 5k\n",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(validAndMalformed.status, "unverified");
  assert.equal(validAndMalformed.tokens, null);

  const thousandsOk = evaluateRepomixBudget({
    stdout: "Total Tokens: 1,234\n",
    stdoutTruncated: false,
    tokenBudget: 2000,
    maxStdoutBytes: 600,
  });
  assert.equal(thousandsOk.status, "verified");
  assert.equal(thousandsOk.tokens, 1234);

  const thousandsOver = evaluateRepomixBudget({
    stdout: "  Total Tokens: 1,234,567 tokens\n",
    stdoutTruncated: false,
    tokenBudget: 2000,
    maxStdoutBytes: 600,
  });
  assert.equal(thousandsOver.status, "exceeded");
  assert.equal(thousandsOver.tokens, 1234567);

  const agreeingDuplicates = evaluateRepomixBudget({
    stdout: "Total Tokens: 15\nTotal token count: 15\n",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(agreeingDuplicates.status, "verified");
  assert.equal(agreeingDuplicates.tokens, 15);
  const {
    resolveSpawnSpec: resolveDroidSpawn,
    mapPermissionModeToAutonomyLevel,
    mapExitCodeToError,
  } = await import(
    pathToFileURL(path.join(rootDir, "plugins/factory-droid/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveQwenSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/qwen-code/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveCcsSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/ccs/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveCopilotSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/copilot-cli/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveDshSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/dsh-acp/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveOhSpawn } = await import("../plugins/openhands/adapter.mjs");
  const { resolveSpawnSpec: resolveKiroSpawn } = await import("../plugins/kiro-cli/adapter.mjs");
  const { resolveSpawnSpec: resolveClineSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/cline-cli/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveAugmentSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/augment-code/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveOpenClawSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/openclaw/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveGooseSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/goose/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveFastAgentSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/fast-agent/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveVibeSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/mistral-vibe/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveMcpInspectorSpawn, discoverInspectorBinary } = await import(
    pathToFileURL(path.join(rootDir, "plugins/mcp-inspector/adapter.mjs")).href
  );
  const fallbackBinDir = path.join(tmpHome, "mcp-fallback-bin");
  fs.mkdirSync(fallbackBinDir, { recursive: true });
  const fallbackInspectorBin = path.join(fallbackBinDir, "inspector");
  fs.writeFileSync(fallbackInspectorBin, "#!/bin/sh\necho 2.21.0\n", "utf8");
  assert.equal(
    discoverInspectorBinary({ HOME: tmpHome, USERPROFILE: tmpHome, PATH: fallbackBinDir }, "linux"),
    fallbackInspectorBin,
  );
  assert.equal(mapPermissionModeToAutonomyLevel(undefined), "off");
  assert.equal(mapPermissionModeToAutonomyLevel("readOnly"), "off");
  assert.equal(mapPermissionModeToAutonomyLevel("acceptEdits"), "low");
  assert.equal(mapPermissionModeToAutonomyLevel("bypassPermissions"), "medium");
  assert.equal(mapPermissionModeToAutonomyLevel("high"), "high");

  const droidSyntheticEmail = "exit-test@example.invalid";
  const droidSyntheticPrivateNote = "PRIVATE_EXIT_DETAIL";
  for (const [code, signal, expectedRpcCode, expectedCategory] of [
    [1, null, -32000, "runtime_error"],
    [2, null, -32602, "invalid_arguments"],
    [129, "SIGHUP", -32800, "signal_terminated"],
    [130, "SIGINT", -32800, "signal_terminated"],
    [143, "SIGTERM", -32800, "signal_terminated"],
    [42, null, -32000, "process_exit"],
  ]) {
    const mapped = mapExitCodeToError(code, signal, `${droidSyntheticEmail} ${droidSyntheticPrivateNote}`);
    assert.equal(mapped.code, expectedRpcCode);
    assert.equal(mapped.data?.category, expectedCategory);
    assert.equal(mapped.data?.exitCode, code);
    assert.ok(!mapped.message.includes(droidSyntheticEmail));
    assert.ok(!mapped.message.includes(droidSyntheticPrivateNote));
  }

  for (const resolver of [
    resolveGemSpawn,
    resolveGrokSpawn,
    resolveOpencodeSpawn,
    resolveCcusageSpawn,
    resolvePiSpawn,
    resolveKimiSpawn,
    resolveHermesSpawn,
    resolveDroidSpawn,
    resolveQwenSpawn,
    resolveCcsSpawn,
    resolveAugmentSpawn,
    resolveCopilotSpawn,
    resolveOhSpawn,
    resolveKiroSpawn,
    resolveDshSpawn,
    resolveOpenClawSpawn,
    resolveGooseSpawn,
    resolveRepomixSpawn,
    resolveVibeSpawn,
    resolveClineSpawn,
    resolveMcpInspectorSpawn,
  ]) {
    const resolved = resolver(cmdShim, ["--version"], "win32");
    assert.equal(resolved.command, process.execPath);
    assert.deepEqual(resolved.args, [jsTarget, "--version"]);
    assert.equal(resolved.options.shell, undefined);
    const plainCmd = path.join(shimDir, "plain.cmd");
    fs.writeFileSync(plainCmd, "@echo off\r\nmybin.exe %*\r\n");
    const fallback = resolver(plainCmd, ["--version"], "win32");
    assert.equal(fallback.command, plainCmd);
    assert.equal(fallback.options.shell, true);
    assert.equal(fallback.options.windowsHide, true);
    assert.throws(() => resolver(plainCmd, ["--version&calc"], "win32"));
  }
  const fastAgentShimResolved = resolveFastAgentSpawn(cmdShim, ["--version"], "win32");
  assert.equal(fastAgentShimResolved.command, process.execPath);
  assert.deepEqual(fastAgentShimResolved.args, [jsTarget, "--version"]);
  assert.equal(fastAgentShimResolved.options.shell, undefined);
  assert.equal(fastAgentShimResolved.options.windowsHide, true);
  const fastAgentPlainCmd = path.join(shimDir, "fast-agent-plain.cmd");
  fs.writeFileSync(fastAgentPlainCmd, "@echo off\r\nfast-agent.exe %*\r\n");
  const fastAgentFallback = resolveFastAgentSpawn(fastAgentPlainCmd, ["--version"], "win32");
  assert.equal(fastAgentFallback.command, "cmd.exe");
  assert.deepEqual(fastAgentFallback.args, ["/d", "/s", "/c", fastAgentPlainCmd, "--version"]);
  assert.equal(fastAgentFallback.options.shell, undefined);
  assert.equal(fastAgentFallback.options.windowsHide, true);
  assert.throws(() => resolveFastAgentSpawn(fastAgentPlainCmd, ["--version&calc"], "win32"));
  const resolvedRepomix = resolveRepomixSpawn(repomixCmdShim, ["--version"], "win32");
  assert.equal(resolvedRepomix.command, process.execPath);
  assert.deepEqual(resolvedRepomix.args, [repomixCjsTarget, "--version"]);
  assert.equal(resolvedRepomix.options.shell, undefined);
  assert.equal(resolvedRepomix.options.windowsHide, true);
  const vibeExe = resolveVibeSpawn("C:\\Users\\dev\\.local\\bin\\vibe-acp.exe", ["--version"], "win32");
  assert.equal(vibeExe.command, "C:\\Users\\dev\\.local\\bin\\vibe-acp.exe");
  assert.deepEqual(vibeExe.args, ["--version"]);
  assert.equal(vibeExe.options.shell, undefined);
  assert.equal(vibeExe.options.windowsHide, true);
  // Cline-specific extensionless npm bin shim: node_modules/cline/bin/cline
  const clineBinDir = path.join(shimDir, "node_modules", "cline", "bin");
  fs.mkdirSync(clineBinDir, { recursive: true });
  const clineBinTarget = path.join(clineBinDir, "cline");
  fs.writeFileSync(clineBinTarget, "#!/usr/bin/env node\nconsole.log('3.0.77');\n");
  const clineCmdShim = path.join(shimDir, "cline.cmd");
  fs.writeFileSync(
    clineCmdShim,
    '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\cline\\bin\\cline" %*\r\n',
  );
  const resolvedCline = resolveClineSpawn(clineCmdShim, ["--acp"], "win32");
  assert.equal(resolvedCline.command, process.execPath);
  assert.deepEqual(resolvedCline.args, [clineBinTarget, "--acp"]);
  assert.equal(resolvedCline.options.shell, undefined);
  assert.equal(resolvedCline.options.windowsHide, true);

  // 4b. Copilot CLI npm-loader.js .cmd shim and native executable resolution
  const copilotLoaderDir = path.join(shimDir, "node_modules", "@github", "copilot");
  fs.mkdirSync(copilotLoaderDir, { recursive: true });
  const copilotLoaderJs = path.join(copilotLoaderDir, "npm-loader.js");
  fs.writeFileSync(copilotLoaderJs, "console.log('1.0.129');\n");
  const copilotCmd = path.join(shimDir, "copilot.cmd");
  fs.writeFileSync(
    copilotCmd,
    '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@github\\copilot\\npm-loader.js" %*\r\n',
  );
  const copilotShimResolved = resolveCopilotSpawn(copilotCmd, ["--acp", "--stdio"], "win32");
  assert.equal(copilotShimResolved.command, process.execPath);
  assert.deepEqual(copilotShimResolved.args, [copilotLoaderJs, "--acp", "--stdio"]);
  assert.equal(copilotShimResolved.options.shell, undefined);
  assert.equal(copilotShimResolved.options.windowsHide, true);
  const copilotExeResolved = resolveCopilotSpawn("C:\\Program Files\\Copilot\\copilot.exe", ["--acp", "--stdio"], "win32");
  assert.equal(copilotExeResolved.command, "C:\\Program Files\\Copilot\\copilot.exe");
  assert.deepEqual(copilotExeResolved.args, ["--acp", "--stdio"]);
  assert.equal(copilotExeResolved.options.shell, undefined);
  const copilotPosixResolved = resolveCopilotSpawn("/usr/local/bin/copilot", ["--acp", "--stdio"], "linux");
  assert.equal(copilotPosixResolved.command, "/usr/local/bin/copilot");
  assert.deepEqual(copilotPosixResolved.args, ["--acp", "--stdio"]);
  assert.equal(copilotPosixResolved.options.shell, undefined);
  console.log("PASS: Windows .cmd npm shim resolver tests");

  // 5. Magpie gateway plugin & isolated local HTTP security harness
  const magpieDir = path.join(rootDir, "plugins/magpie");
  const magpieManifest = JSON.parse(fs.readFileSync(path.join(magpieDir, "plugin.json"), "utf8"));
  assert.equal(magpieManifest.schema_version, 1);
  assert.equal(magpieManifest.id, "magpie");
  assert.equal(magpieManifest.category, "gateway");
  assert.deepEqual(magpieManifest.capabilities, {
    discover: false,
    launch: false,
    resume: false,
    models: true,
    history: false,
    approvals: false,
  });
  assert.equal("permissions" in magpieManifest, false, "Speculative A3 permissions key must not exist");
  const magpieEntry = registry.plugins.find((p) => p.id === "magpie");
  assert.ok(magpieEntry, "magpie must be registered in registry.json");
  assert.equal(magpieEntry.category, "gateway");

  const startLocalServer = (handler, host = "127.0.0.1") =>
    new Promise((resolve, reject) => {
      const server = http.createServer(handler);
      server.once("error", reject);
      server.listen(0, host, () => {
        const addr = server.address();
        const originHost = host.includes(":") ? `[${host}]` : host;
        resolve({
          server,
          origin: `http://${originHost}:${addr.port}`,
          close: () =>
            new Promise((done) => {
              server.closeAllConnections?.();
              server.close(() => done());
            }),
        });
      });
    });

  let primaryHits = 0;
  let redirectTrapHits = 0;
  let flip403Count = 0;
  const primaryAuthHeaders = [];
  const crossOriginAuthHeaders = [];
  const ipv6AuthHeaders = [];

  const primaryServer = await startLocalServer((req, res) => {
    primaryHits += 1;
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    primaryAuthHeaders.push({
      path: reqUrl.pathname,
      authorization: req.headers.authorization,
      apiKey: req.headers["x-api-key"],
    });

    if (reqUrl.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", version: "2.1.0" }));
      return;
    }
    if (reqUrl.pathname === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "claude-opus-4-6",
              display_name: "Claude Opus 4.6",
              context_length: 200000,
              max_output_tokens: 32000,
              owned_by: "anthropic",
            },
            {
              id: "gpt-4o-mini",
              display_name: "GPT-4o Mini",
              context_length: 128000,
              owned_by: "openai",
            },
            {
              id: "text-embedding-3-large",
              owned_by: "openai",
            },
          ],
        }),
      );
      return;
    }
    if (reqUrl.pathname === "/forbidden") {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden" }));
      return;
    }
    if (reqUrl.pathname === "/flaky-403-then-ok") {
      flip403Count += 1;
      if (flip403Count === 1) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "forbidden" }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", version: "2.1.0" }));
      }
      return;
    }
    if (reqUrl.pathname === "/stall") {
      // Intentionally leave connection open to verify timeout abort.
      return;
    }
    if (reqUrl.pathname === "/redirect") {
      res.writeHead(302, { Location: `${primaryServer.origin}/redirect-trap` });
      res.end();
      return;
    }
    if (reqUrl.pathname === "/redirect-trap") {
      redirectTrapHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "trapped" }));
      return;
    }
    if (reqUrl.pathname === "/oversized") {
      // Stream > 512 KiB without Content-Length to verify streaming byte cap.
      res.writeHead(200, { "Content-Type": "application/json" });
      const chunk = Buffer.alloc(64 * 1024, "a");
      for (let i = 0; i < 10; i += 1) {
        res.write(chunk);
      }
      res.end();
      return;
    }
    if (reqUrl.pathname === "/drop-before-headers") {
      req.socket.destroy();
      return;
    }
    if (reqUrl.pathname === "/drop-mid-body") {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "1024" });
      res.write('{"status":"partial"');
      req.socket.destroy();
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  const crossOriginServer = await startLocalServer((req, res) => {
    crossOriginAuthHeaders.push({
      path: req.url,
      authorization: req.headers.authorization,
      apiKey: req.headers["x-api-key"],
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        data: [
          {
            id: "claude-sonnet-4-6",
            display_name: "Claude Sonnet 4.6",
            context_length: 200000,
          },
        ],
      }),
    );
  });

  const ipv6LoopbackServer = await startLocalServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://[::1]");
    ipv6AuthHeaders.push({
      path: reqUrl.pathname,
      authorization: req.headers.authorization,
      apiKey: req.headers["x-api-key"],
    });
    if (reqUrl.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", version: "2.1.0-ipv6" }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  }, "::1");

  try {
    const cleanMagpieEnv = {
      MAGPIE_ENABLED: "",
      MAGPIE_BASE_URL: "",
      MAGPIE_ENDPOINT: "",
      MAGPIE_HEALTH_URL: "",
      MAGPIE_MODELS_URL: "",
      MAGPIE_API_KEY: "",
      MAGPIE_AUTH_TOKEN: "",
      MAGPIE_CREDENTIAL_ORIGIN: "",
      MAGPIE_TIMEOUT_MS: "",
      MAGPIE_MAX_BODY_BYTES: "",
    };

    // 5a. Disabled & unconfigured states must issue ZERO outbound HTTP requests
    primaryHits = 0;
    const [disProbe, disModels] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_ENABLED: "false",
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_API_KEY: "magpie-test-token",
      },
      [
        ["agenthub/probe", {}],
        ["agenthub/models", {}],
      ],
    );
    assert.equal(disProbe.available, false);
    assert.equal(disProbe.code, "disabled");
    assert.deepEqual(disModels.models, []);
    assert.equal(disModels.code, "disabled");
    assert.equal(primaryHits, 0, "Disabled plugin must issue zero outbound HTTP requests");

    const [uncProbe, uncModels] = await callAdapter(magpieDir, cleanMagpieEnv, [
      ["agenthub/probe", {}],
      ["agenthub/models", {}],
    ]);
    assert.equal(uncProbe.available, false);
    assert.equal(uncProbe.code, "not_configured");
    assert.match(uncProbe.error || "", /MAGPIE_BASE_URL/);
    assert.match(uncProbe.error || "", /MAGPIE_ENDPOINT/);
    assert.deepEqual(uncModels.models, []);
    assert.equal(uncModels.code, "not_configured");
    assert.match(uncModels.error || "", /MAGPIE_BASE_URL/);
    assert.match(uncModels.error || "", /MAGPIE_ENDPOINT/);
    assert.equal(primaryHits, 0, "Unconfigured plugin must issue zero outbound HTTP requests");

    // 5b. Happy-path initialize, probe, models (capability tiering + route metadata), and session rejection
    const happyResps = await callAdapterRaw(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_ENABLED: "true",
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_API_KEY: "magpie-test-token",
        MAGPIE_ROUTE_ID: "magpie-local-fixture",
      },
      [
        ["initialize", { protocolVersion: "1.0" }],
        ["agenthub/probe", {}],
        ["agenthub/models", {}],
        ["session/new", { cwd: "/tmp" }],
        ["session/load", { sessionId: "magpie_1" }],
        ["session/prompt", { sessionId: "magpie_1", prompt: [{ text: "hi" }] }],
      ],
    );
    const [mInitResp, mProbeResp, mModelsResp, mSessNew, mSessLoad, mSessPrompt] = happyResps;
    assert.equal(mInitResp.result?.protocolVersion, "1.0");
    assert.deepEqual(mInitResp.result?.capabilities, magpieManifest.capabilities);
    assert.equal(mProbeResp.result?.available, true);
    assert.equal(mProbeResp.result?.version, "2.1.0");
    assert.equal(mProbeResp.result?.route?.route_id, "magpie-local-fixture");
    assert.equal(mProbeResp.result?.route?.read_only, true);
    assert.equal(mProbeResp.result?.route?.origin, primaryServer.origin);

    const models = mModelsResp.result?.models || [];
    assert.equal(models.length, 2, "Non-chat embedding model must be filtered out");
    const opus = models.find((m) => m.id === "claude-opus-4-6");
    const mini = models.find((m) => m.id === "gpt-4o-mini");
    assert.ok(opus && mini);
    assert.equal(opus.tier, "flagship");
    assert.equal(opus.context_length, 200000);
    assert.equal(opus.context_window_str, "200K");
    assert.equal(opus.max_output_tokens, 32000);
    assert.equal(opus.supports_reasoning, true);
    assert.equal(opus.supports_tools, true);
    assert.equal(opus.supports_vision, true);
    assert.deepEqual(opus.input_modalities, ["text", "image"]);
    assert.deepEqual(opus.output_modalities, ["text"]);
    assert.equal(opus.route?.route_id, "magpie-local-fixture");
    assert.equal(mini.tier, "fast");

    // Same-origin requests must carry configured credentials
    const healthAuth = primaryAuthHeaders.find((h) => h.path === "/health");
    assert.equal(healthAuth?.authorization, "Bearer magpie-test-token");
    assert.equal(healthAuth?.apiKey, "magpie-test-token");

    // Session lifecycle RPCs must be rejected with -32601
    assert.equal(mSessNew.error?.code, -32601);
    assert.equal(mSessLoad.error?.code, -32601);
    assert.equal(mSessPrompt.error?.code, -32601);

    // 5c. HTTP 403 fail-closed & non-cached verification
    const [forbidProbe, forbidModels] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_HEALTH_URL: `${primaryServer.origin}/forbidden`,
        MAGPIE_MODELS_URL: `${primaryServer.origin}/forbidden`,
        MAGPIE_API_KEY: "magpie-test-token",
      },
      [
        ["agenthub/probe", {}],
        ["agenthub/models", {}],
      ],
    );
    assert.equal(forbidProbe.available, false);
    assert.equal(forbidProbe.code, "forbidden");
    assert.equal(forbidProbe.status, 403);
    assert.deepEqual(forbidModels.models, []);
    assert.equal(forbidModels.code, "forbidden");
    assert.equal(forbidModels.status, 403);

    const [flaky1, flaky2] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_HEALTH_URL: `${primaryServer.origin}/flaky-403-then-ok`,
      },
      [
        ["agenthub/probe", {}],
        ["agenthub/probe", {}],
      ],
    );
    assert.equal(flaky1.available, false);
    assert.equal(flaky1.status, 403);
    assert.equal(flaky2.available, true, "HTTP 403 must not be cached across requests");

    // 5d. Timeout abort on stalled responses
    const [timeoutProbe] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_HEALTH_URL: `${primaryServer.origin}/stall`,
        MAGPIE_TIMEOUT_MS: "150",
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(timeoutProbe.available, false);
    assert.equal(timeoutProbe.code, "timeout");

    // 5e. HTTP 3xx redirect rejection (never followed)
    redirectTrapHits = 0;
    const [redirProbe] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_HEALTH_URL: `${primaryServer.origin}/redirect`,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(redirProbe.available, false);
    assert.equal(redirProbe.code, "redirect_rejected");
    assert.equal(redirProbe.status, 302);
    assert.equal(redirectTrapHits, 0, "HTTP 3xx redirect target must never be contacted");

    // 5f. Cross-origin credential stripping
    const [crossModels] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_MODELS_URL: `${crossOriginServer.origin}/v1/models`,
        MAGPIE_API_KEY: "magpie-test-token",
      },
      [["agenthub/models", {}]],
    );
    assert.equal(crossModels.models.length, 1);
    assert.equal(crossOriginAuthHeaders.length, 1);
    assert.equal(crossOriginAuthHeaders[0].authorization, undefined);
    assert.equal(crossOriginAuthHeaders[0].apiKey, undefined);

    // 5g. Response size cap enforcement (> 512 KiB default cap)
    const [oversizedModels] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_MODELS_URL: `${primaryServer.origin}/oversized`,
      },
      [["agenthub/models", {}]],
    );
    assert.deepEqual(oversizedModels.models, []);
    assert.equal(oversizedModels.code, "response_too_large");

    // 5h. Cleartext public WAN HTTP must be rejected fail-closed without network traffic
    const [insecureProbe] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: "http://example.com",
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(insecureProbe.available, false);
    assert.equal(insecureProbe.code, "insecure_url");

    // 5i. MAGPIE_CREDENTIAL_ORIGIN scoping: unset vs valid different origin vs invalid non-empty
    const {
      loadMagpieConfig,
      createReadOnlyHttpClient,
      isSecureOrPrivateGatewayUrl,
    } = await import(pathToFileURL(path.join(magpieDir, "adapter.mjs")).href);
    const synthKey = "magpie-synthetic-credential-key";

    // Group 1: MAGPIE_CREDENTIAL_ORIGIN omitted -> inherits base origin and sends credentials
    const unsetCredCfg = loadMagpieConfig({
      ...cleanMagpieEnv,
      MAGPIE_BASE_URL: primaryServer.origin,
      MAGPIE_API_KEY: synthKey,
    });
    assert.equal(unsetCredCfg.configError, null);
    assert.equal(unsetCredCfg.credentialOrigin, primaryServer.origin);
    primaryAuthHeaders.length = 0;
    const unsetCredRes = await createReadOnlyHttpClient(unsetCredCfg).getJson(
      unsetCredCfg.healthUrl,
    );
    assert.equal(unsetCredRes.ok, true);
    assert.equal(unsetCredRes.credentialsStripped, false);
    assert.equal(primaryAuthHeaders.length, 1);
    assert.equal(primaryAuthHeaders[0].authorization, `Bearer ${synthKey}`);
    assert.equal(primaryAuthHeaders[0].apiKey, synthKey);

    // Group 2: Explicit valid different origin -> strips Authorization and x-api-key
    const otherOriginCfg = loadMagpieConfig({
      ...cleanMagpieEnv,
      MAGPIE_BASE_URL: primaryServer.origin,
      MAGPIE_CREDENTIAL_ORIGIN: crossOriginServer.origin,
      MAGPIE_API_KEY: synthKey,
    });
    assert.equal(otherOriginCfg.configError, null);
    assert.equal(otherOriginCfg.credentialOrigin, crossOriginServer.origin);
    primaryAuthHeaders.length = 0;
    const otherOriginRes = await createReadOnlyHttpClient(otherOriginCfg).getJson(
      otherOriginCfg.healthUrl,
    );
    assert.equal(otherOriginRes.ok, true);
    assert.equal(otherOriginRes.credentialsStripped, true);
    assert.equal(primaryAuthHeaders.length, 1);
    assert.equal(primaryAuthHeaders[0].authorization, undefined);
    assert.equal(primaryAuthHeaders[0].apiKey, undefined);

    // Group 3: Explicit non-empty invalid origin -> never falls back to base origin, strips credentials, and RPCs fail closed with invalid_config
    const badOriginCfg = loadMagpieConfig({
      ...cleanMagpieEnv,
      MAGPIE_BASE_URL: primaryServer.origin,
      MAGPIE_CREDENTIAL_ORIGIN: "bad-origin",
      MAGPIE_API_KEY: synthKey,
    });
    assert.ok(
      badOriginCfg.configError,
      "Invalid MAGPIE_CREDENTIAL_ORIGIN must report configError",
    );
    assert.equal(
      badOriginCfg.credentialOrigin,
      "",
      "Invalid MAGPIE_CREDENTIAL_ORIGIN must never fall back to base origin",
    );
    primaryAuthHeaders.length = 0;
    const badOriginRes = await createReadOnlyHttpClient(badOriginCfg).getJson(
      badOriginCfg.healthUrl,
    );
    assert.equal(badOriginRes.ok, true);
    assert.equal(badOriginRes.credentialsStripped, true);
    assert.equal(primaryAuthHeaders.length, 1);
    assert.equal(primaryAuthHeaders[0].authorization, undefined);
    assert.equal(primaryAuthHeaders[0].apiKey, undefined);

    const hitsBeforeBadOriginRpc = primaryHits;
    const [badOriginProbe, badOriginModels] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_CREDENTIAL_ORIGIN: "bad-origin",
        MAGPIE_API_KEY: synthKey,
      },
      [
        ["agenthub/probe", {}],
        ["agenthub/models", {}],
      ],
    );
    assert.equal(badOriginProbe.available, false);
    assert.equal(badOriginProbe.code, "invalid_config");
    assert.ok(badOriginProbe.error);
    assert.deepEqual(badOriginModels.models, []);
    assert.equal(badOriginModels.code, "invalid_config");
    assert.ok(badOriginModels.error);
    assert.equal(
      primaryHits,
      hitsBeforeBadOriginRpc,
      "Invalid MAGPIE_CREDENTIAL_ORIGIN RPCs must issue zero outbound HTTP requests",
    );

    // 5j. IPv6 loopback (http://[::1]:<port>) request & credential origin semantics
    const ipv6HealthUrl = `${ipv6LoopbackServer.origin}/health`;
    assert.equal(
      isSecureOrPrivateGatewayUrl(ipv6HealthUrl),
      true,
      "IPv6 loopback URL must pass gateway URL check",
    );
    const ipv6SameOriginCfg = loadMagpieConfig({
      ...cleanMagpieEnv,
      MAGPIE_BASE_URL: ipv6LoopbackServer.origin,
      MAGPIE_API_KEY: synthKey,
    });
    assert.equal(ipv6SameOriginCfg.configError, null);
    assert.equal(ipv6SameOriginCfg.credentialOrigin, ipv6LoopbackServer.origin);
    ipv6AuthHeaders.length = 0;
    const ipv6SameOriginRes = await createReadOnlyHttpClient(ipv6SameOriginCfg).getJson(
      ipv6SameOriginCfg.healthUrl,
    );
    assert.equal(ipv6SameOriginRes.ok, true, `IPv6 loopback getJson failed: ${ipv6SameOriginRes.error}`);
    assert.equal(ipv6SameOriginRes.status, 200);
    assert.equal(ipv6SameOriginRes.credentialsStripped, false);
    assert.equal(ipv6SameOriginRes.data?.status, "ok");
    assert.equal(ipv6SameOriginRes.data?.version, "2.1.0-ipv6");
    assert.equal(ipv6AuthHeaders.length, 1);
    assert.equal(ipv6AuthHeaders[0].authorization, `Bearer ${synthKey}`);
    assert.equal(ipv6AuthHeaders[0].apiKey, synthKey);

    const ipv6CrossOriginCfg = loadMagpieConfig({
      ...cleanMagpieEnv,
      MAGPIE_BASE_URL: ipv6LoopbackServer.origin,
      MAGPIE_CREDENTIAL_ORIGIN: primaryServer.origin,
      MAGPIE_API_KEY: synthKey,
    });
    ipv6AuthHeaders.length = 0;
    const ipv6CrossOriginRes = await createReadOnlyHttpClient(ipv6CrossOriginCfg).getJson(
      ipv6CrossOriginCfg.healthUrl,
    );
    assert.equal(ipv6CrossOriginRes.ok, true);
    assert.equal(ipv6CrossOriginRes.credentialsStripped, true);
    assert.equal(ipv6AuthHeaders.length, 1);
    assert.equal(ipv6AuthHeaders[0].authorization, undefined);
    assert.equal(ipv6AuthHeaders[0].apiKey, undefined);

    const [ipv6Probe] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: ipv6LoopbackServer.origin,
        MAGPIE_API_KEY: synthKey,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(ipv6Probe.available, true);
    assert.equal(ipv6Probe.version, "2.1.0-ipv6");
    assert.equal(ipv6Probe.route?.origin, ipv6LoopbackServer.origin);
    assert.equal(ipv6Probe.route?.locality, "loopback");

    // 5k. Local disconnect tests: closed loopback port (ECONNREFUSED), pre-header destroy, mid-body destroy
    const {
      ALLOWED_NETWORK_ERROR_SUMMARIES,
      classifyNetworkError,
    } = await import(pathToFileURL(path.join(magpieDir, "http-client.mjs")).href);

    const ephemeralServer = await startLocalServer((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    const closedOrigin = ephemeralServer.origin;
    const closedPort = String(ephemeralServer.server.address().port);
    await ephemeralServer.close();

    const primaryPort = String(primaryServer.server.address().port);
    const assertSanitizedNetworkError = (errMsg, expectedSummary, forbiddenPort, label) => {
      assert.equal(errMsg, expectedSummary, `${label}: expected sanitized summary`);
      assert.equal(errMsg.includes("127.0.0.1"), false, `${label}: error must not leak loopback IP`);
      assert.equal(errMsg.includes(forbiddenPort), false, `${label}: error must not leak port`);
    };

    const [refusedProbe, refusedModels] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: closedOrigin,
      },
      [
        ["agenthub/probe", {}],
        ["agenthub/models", {}],
      ],
    );
    assert.equal(refusedProbe.available, false);
    assert.equal(refusedProbe.code, "network_error");
    assertSanitizedNetworkError(
      refusedProbe.error,
      ALLOWED_NETWORK_ERROR_SUMMARIES.ECONNREFUSED,
      closedPort,
      "closed-port probe",
    );
    assert.deepEqual(refusedModels.models, []);
    assert.equal(refusedModels.code, "network_error");
    assertSanitizedNetworkError(
      refusedModels.error,
      ALLOWED_NETWORK_ERROR_SUMMARIES.ECONNREFUSED,
      closedPort,
      "closed-port models",
    );

    const directRefused = await createReadOnlyHttpClient().getJson(`${closedOrigin}/health`);
    assert.equal(directRefused.ok, false);
    assert.equal(directRefused.code, "network_error");
    assert.equal(directRefused.networkCode, "ECONNREFUSED");
    assertSanitizedNetworkError(
      directRefused.error,
      ALLOWED_NETWORK_ERROR_SUMMARIES.ECONNREFUSED,
      closedPort,
      "closed-port direct client",
    );

    const [preHeaderProbe, preHeaderModels] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_HEALTH_URL: `${primaryServer.origin}/drop-before-headers`,
        MAGPIE_MODELS_URL: `${primaryServer.origin}/drop-before-headers`,
      },
      [
        ["agenthub/probe", {}],
        ["agenthub/models", {}],
      ],
    );
    assert.equal(preHeaderProbe.available, false);
    assert.equal(preHeaderProbe.code, "network_error");
    assertSanitizedNetworkError(
      preHeaderProbe.error,
      ALLOWED_NETWORK_ERROR_SUMMARIES.ECONNRESET,
      primaryPort,
      "pre-header drop probe",
    );
    assert.deepEqual(preHeaderModels.models, []);
    assert.equal(preHeaderModels.code, "network_error");
    assertSanitizedNetworkError(
      preHeaderModels.error,
      ALLOWED_NETWORK_ERROR_SUMMARIES.ECONNRESET,
      primaryPort,
      "pre-header drop models",
    );

    const directPreHeader = await createReadOnlyHttpClient().getJson(
      `${primaryServer.origin}/drop-before-headers`,
    );
    assert.equal(directPreHeader.ok, false);
    assert.equal(directPreHeader.code, "network_error");
    assert.equal(directPreHeader.networkCode, "ECONNRESET");
    assertSanitizedNetworkError(
      directPreHeader.error,
      ALLOWED_NETWORK_ERROR_SUMMARIES.ECONNRESET,
      primaryPort,
      "pre-header drop direct client",
    );

    const [midBodyProbe, midBodyModels] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_HEALTH_URL: `${primaryServer.origin}/drop-mid-body`,
        MAGPIE_MODELS_URL: `${primaryServer.origin}/drop-mid-body`,
      },
      [
        ["agenthub/probe", {}],
        ["agenthub/models", {}],
      ],
    );
    assert.equal(midBodyProbe.available, false);
    assert.equal(midBodyProbe.code, "network_error");
    assertSanitizedNetworkError(
      midBodyProbe.error,
      ALLOWED_NETWORK_ERROR_SUMMARIES.ECONNRESET,
      primaryPort,
      "mid-body drop probe",
    );
    assert.deepEqual(midBodyModels.models, []);
    assert.equal(midBodyModels.code, "network_error");
    assertSanitizedNetworkError(
      midBodyModels.error,
      ALLOWED_NETWORK_ERROR_SUMMARIES.ECONNRESET,
      primaryPort,
      "mid-body drop models",
    );

    const directMidBody = await createReadOnlyHttpClient().getJson(
      `${primaryServer.origin}/drop-mid-body`,
    );
    assert.equal(directMidBody.ok, false);
    assert.equal(directMidBody.code, "network_error");
    assert.equal(directMidBody.networkCode, "ECONNRESET");
    assertSanitizedNetworkError(
      directMidBody.error,
      ALLOWED_NETWORK_ERROR_SUMMARIES.ECONNRESET,
      primaryPort,
      "mid-body drop direct client",
    );

    // AggregateError child extraction and unknown-code fallback
    const aggErr = new AggregateError(
      [
        Object.assign(new Error("connect ECONNREFUSED ::1:9999"), { code: "ECONNREFUSED" }),
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9999"), { code: "ECONNREFUSED" }),
      ],
      "dual-stack connect failure",
    );
    assert.deepEqual(classifyNetworkError(aggErr), {
      networkCode: "ECONNREFUSED",
      error: ALLOWED_NETWORK_ERROR_SUMMARIES.ECONNREFUSED,
    });
    const unknownErr = Object.assign(new Error("raw socket leak 10.0.0.8:443"), { code: "EPIPE" });
    const unknownClassified = classifyNetworkError(unknownErr);
    assert.equal(unknownClassified.networkCode, null);
    assert.equal(unknownClassified.error.includes("10.0.0.8"), false);
    assert.equal(unknownClassified.error.includes("443"), false);

    console.log("PASS: magpie gateway plugin & local HTTP security harness tests");
  } finally {
    await primaryServer.close();
    await crossOriginServer.close();
    await ipv6LoopbackServer.close();
  }

  // 5b. GitHub Copilot CLI isolated fake-CLI tests (no real tokens or paid backend calls)
  const copilotEntry = registry.plugins.find((p) => p.id === "copilot_cli");
  assert.ok(copilotEntry, "copilot_cli must be registered in registry.json");
  assert.equal(copilotEntry.session_prefix, "copilot_");
  assert.equal(copilotEntry.capabilities.launch, true);
  assert.equal(copilotEntry.capabilities.approvals, true);
  assert.equal(copilotEntry.capabilities.discover, false);
  assert.equal(copilotEntry.capabilities.resume, false);
  assert.equal(copilotEntry.capabilities.history, false);
  assert.equal(copilotEntry.capabilities.models, false);

  const copilotPluginDir = path.join(rootDir, "plugins/copilot-cli");
  const copilotHome = path.join(tmpHome, "copilot-home");
  const copilotXdgConfig = path.join(copilotHome, ".config");
  const copilotXdgCache = path.join(copilotHome, ".cache");
  const copilotXdgData = path.join(copilotHome, ".local", "share");
  fs.mkdirSync(copilotXdgConfig, { recursive: true });
  fs.mkdirSync(copilotXdgCache, { recursive: true });
  fs.mkdirSync(copilotXdgData, { recursive: true });

  const isolatedCopilotEnv = (extra = {}) => ({
    HOME: copilotHome,
    USERPROFILE: copilotHome,
    XDG_CONFIG_HOME: copilotXdgConfig,
    XDG_CACHE_HOME: copilotXdgCache,
    XDG_DATA_HOME: copilotXdgData,
    COPILOT_AUTO_UPDATE: "false",
    ...extra,
  });

  function writeFakeCopilotCli(name, scriptBody) {
    const jsPath = path.join(copilotHome, `${name}.mjs`);
    fs.writeFileSync(jsPath, `#!/usr/bin/env node\n${scriptBody}`, "utf8");
    if (process.platform === "win32") {
      const cmdPath = path.join(copilotHome, `${name}.cmd`);
      fs.writeFileSync(cmdPath, `@ECHO off\r\n"%_prog%" "%dp0%\\${name}.mjs" %*\r\n`, "utf8");
      return cmdPath;
    }
    fs.chmodSync(jsPath, 0o755);
    return jsPath;
  }

  function startInteractiveAdapter(pluginDir, envOverrides) {
    const session = startAdapterSession(pluginDir, envOverrides);
    const rpcRawAndNotifyInBatch = (method, params, notifyMethod, notifyParams) =>
      session.writeBatch([
        { request: true, method, params },
        { method: notifyMethod, params: notifyParams },
      ])[0];
    return {
      rpcRaw: session.rpcRaw,
      notify: session.notify,
      rpcRawAndNotifyInBatch,
      respond: session.respond,
      notifications: session.notifications,
      incomingRequests: session.incomingRequests,
      waitForNotification: (predicate, timeoutMs = 4000) =>
        session.waitForNotification(predicate, timeoutMs),
      waitForRequest: (predicate, timeoutMs = 4000) =>
        session.waitForRequest(predicate, timeoutMs),
      close: session.close,
    };
  }

  // 5a. Missing binary probe
  const [cMissingProbe] = await callAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({
      COPILOT_CLI_BIN: path.join(copilotHome, "nonexistent-copilot"),
      PATH: "",
    }),
    [["agenthub/probe", {}]],
  );
  assert.equal(cMissingProbe.available, false);
  assert.equal(cMissingProbe.binary_path, null);
  assert.match(String(cMissingProbe.error || ""), /copilot/i);
  assert.match(String(cMissingProbe.error || ""), /copilot login/i);

  // 5b. Unauthenticated -32000 diagnostic
  const fakeUnauthBin = writeFakeCopilotCli(
    "fake-copilot-unauth",
    `
import readline from "node:readline";
const args = process.argv.slice(2);
if (process.env.COPILOT_AUTO_UPDATE !== "false") {
  process.stderr.write("Expected COPILOT_AUTO_UPDATE=false\\n");
  process.exit(2);
}
if (args.includes("--version")) {
  process.stdout.write("GitHub Copilot CLI 1.0.129\\n");
  process.exit(0);
}
if (!args.includes("--acp") || !args.includes("--stdio")) {
  process.stderr.write("Unexpected args: " + args.join(" ") + "\\n");
  process.exit(2);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    if (msg.params?.protocolVersion !== 1) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Expected integer protocolVersion 1" } }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "copilot-cli", version: "1.0.129" } } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required: user-private-canary" } }) + "\\n");
  }
});
`,
  );
  const [cInitRaw, cProbeRaw, cUnauthNewRaw] = await callAdapterRaw(
    copilotPluginDir,
    isolatedCopilotEnv({ COPILOT_CLI_BIN: fakeUnauthBin }),
    [
      ["initialize", { protocolVersion: 1 }],
      ["agenthub/probe", {}],
      ["session/new", { cwd: copilotHome, mcpServers: [] }],
    ],
  );
  assert.equal(cInitRaw.result?.protocolVersion, 1);
  assert.equal(cProbeRaw.result?.available, true);
  assert.match(String(cProbeRaw.result?.version || ""), /1\.0\.129/);
  assert.equal(cUnauthNewRaw.error?.code, -32000);
  assert.match(String(cUnauthNewRaw.error?.message || ""), /copilot login/i);
  assert.ok(!JSON.stringify(cUnauthNewRaw).includes("user-private-canary"));

  // 5c. Two-turn session/new + session/prompt streaming + session/cancel
  const fakeCancelBin = writeFakeCopilotCli(
    "fake-copilot-cancel",
    `
import readline from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("GitHub Copilot CLI 1.0.129\\n");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let activePrompt = null;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "native_cancel_1" } }) + "\\n");
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text || "";
    if (text === "long-running") {
      activePrompt = { id: msg.id, sessionId: msg.params.sessionId };
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } } },
      }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn 2 ok" } } },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }
    return;
  }
  if (msg.method === "session/cancel" && activePrompt && msg.params?.sessionId === activePrompt.sessionId) {
    const p = activePrompt;
    activePrompt = null;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: p.id, result: { stopReason: "cancelled" } }) + "\\n");
  }
});
`,
  );
  const cancelSession = startInteractiveAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({ COPILOT_CLI_BIN: fakeCancelBin }),
  );
  try {
    const newRes = await cancelSession.rpcRaw("session/new", { cwd: copilotHome, mcpServers: [] });
    assert.equal(newRes.result?.sessionId, "copilot_native_cancel_1");

    const turn1Promise = cancelSession.rpcRaw("session/prompt", {
      sessionId: "copilot_native_cancel_1",
      prompt: [{ type: "text", text: "long-running" }],
    });
    const chunk1 = await cancelSession.waitForNotification(
      (n) => n.method === "session/update" && n.params?.update?.content?.text === "working...",
    );
    assert.equal(chunk1.params.sessionId, "copilot_native_cancel_1");

    cancelSession.notify("session/cancel", { sessionId: "copilot_native_cancel_1" });
    const turn1Res = await turn1Promise;
    assert.equal(turn1Res.result?.stopReason, "cancelled");

    const turn2Res = await cancelSession.rpcRaw("session/prompt", {
      sessionId: "copilot_native_cancel_1",
      prompt: [{ type: "text", text: "follow-up" }],
    });
    assert.equal(turn2Res.result?.stopReason, "end_turn");
    const chunk2 = await cancelSession.waitForNotification(
      (n) => n.method === "session/update" && n.params?.update?.content?.text === "turn 2 ok",
    );
    assert.equal(chunk2.params.sessionId, "copilot_native_cancel_1");
  } finally {
    cancelSession.close();
  }

  // 5d. session/request_permission with numeric id: 0 refusal followed by turn 2 in same session & PID
  const fakePermBin = writeFakeCopilotCli(
    "fake-copilot-perm",
    `
import readline from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("GitHub Copilot CLI 1.0.129\\n");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let pendingTurn1 = null;
let refusedOption = null;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "native_perm_1" } }) + "\\n");
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text || "";
    if (text === "run-tool") {
      pendingTurn1 = { id: msg.id, sessionId: msg.params.sessionId };
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: "tc_1", title: "Run shell command" },
          options: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject once" },
          ],
        },
      }) + "\\n");
    } else if (text === "after-refusal") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "turn2:" + process.pid + ":" + String(refusedOption) },
          },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", pid: process.pid } }) + "\\n");
    }
    return;
  }
  if (msg.id === 0 && msg.method === undefined && pendingTurn1) {
    refusedOption = msg.result?.outcome?.optionId || msg.result?.outcome?.outcome || "unknown";
    const t1 = pendingTurn1;
    pendingTurn1 = null;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: t1.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "refused:" + refusedOption },
        },
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: t1.id, result: { stopReason: "end_turn", pid: process.pid } }) + "\\n");
  }
});
`,
  );
  const permSession = startInteractiveAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({ COPILOT_CLI_BIN: fakePermBin }),
  );
  try {
    const newRes = await permSession.rpcRaw("session/new", { cwd: copilotHome, mcpServers: [] });
    assert.equal(newRes.result?.sessionId, "copilot_native_perm_1");

    const turn1Promise = permSession.rpcRaw("session/prompt", {
      sessionId: "copilot_native_perm_1",
      prompt: [{ type: "text", text: "run-tool" }],
    });

    const permReq = await permSession.waitForRequest((r) => r.method === "session/request_permission");
    assert.equal(permReq.params?.sessionId, "copilot_native_perm_1");
    permSession.respond(permReq.id, {
      outcome: { outcome: "selected", optionId: "reject_once" },
    });

    const turn1Res = await turn1Promise;
    assert.equal(turn1Res.result?.stopReason, "end_turn");
    const refusedChunk = await permSession.waitForNotification(
      (n) => n.method === "session/update" && n.params?.update?.content?.text === "refused:reject_once",
    );
    assert.equal(refusedChunk.params.sessionId, "copilot_native_perm_1");

    const turn2Res = await permSession.rpcRaw("session/prompt", {
      sessionId: "copilot_native_perm_1",
      prompt: [{ type: "text", text: "after-refusal" }],
    });
    assert.equal(turn2Res.result?.stopReason, "end_turn");
    assert.equal(turn2Res.result?.pid, turn1Res.result?.pid);
    const turn2Chunk = await permSession.waitForNotification(
      (n) =>
        n.method === "session/update" &&
        n.params?.update?.content?.text === `turn2:${turn1Res.result.pid}:reject_once`,
    );
    assert.equal(turn2Chunk.params.sessionId, "copilot_native_perm_1");
  } finally {
    permSession.close();
  }

  // 5e. Older CLI rejecting --stdio falls back cleanly to --acp
  const fakeLegacyStdioBin = writeFakeCopilotCli(
    "fake-copilot-legacy-stdio",
    `
import readline from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("GitHub Copilot CLI 1.0.100\\n");
  process.exit(0);
}
if (args.includes("--stdio")) {
  process.stderr.write("error: unknown option '--stdio'\\n");
  process.exit(1);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  }
});
`,
  );
  const [cLegacyProbe] = await callAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({ COPILOT_CLI_BIN: fakeLegacyStdioBin }),
    [["agenthub/probe", {}]],
  );
  assert.equal(cLegacyProbe.available, true);
  assert.deepEqual(cLegacyProbe.acp_args, ["--acp"]);

  // 5f. Concurrent cold-start session/new calls share one initialization and get distinct sessionIds
  const fakeConcurrentInitBin = writeFakeCopilotCli(
    "fake-copilot-concurrent-init",
    `
import readline from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("GitHub Copilot CLI 1.0.129\\n");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let seq = 0;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    }, 150);
    return;
  }
  if (msg.method === "session/new") {
    seq += 1;
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: "native_conc_" + seq, pid: process.pid },
      }) + "\\n",
    );
  }
});
`,
  );
  const concurrentSession = startInteractiveAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({ COPILOT_CLI_BIN: fakeConcurrentInitBin }),
  );
  try {
    const [concRes1, concRes2] = await Promise.all([
      concurrentSession.rpcRaw("session/new", { cwd: copilotHome, mcpServers: [] }),
      concurrentSession.rpcRaw("session/new", { cwd: copilotHome, mcpServers: [] }),
    ]);
    assert.equal(concRes1.error, undefined);
    assert.equal(concRes2.error, undefined);
    assert.match(String(concRes1.result?.sessionId || ""), /^copilot_native_conc_/);
    assert.match(String(concRes2.result?.sessionId || ""), /^copilot_native_conc_/);
    assert.notEqual(concRes1.result.sessionId, concRes2.result.sessionId);
    assert.equal(concRes1.result.pid, concRes2.result.pid);
  } finally {
    concurrentSession.close();
  }

  // 5g. First-round initialization failure cleans up initPromise so subsequent retry succeeds
  const retryAttemptFile = path.join(copilotHome, "retry-attempt-count.txt");
  const fakeRetryInitBin = writeFakeCopilotCli(
    "fake-copilot-retry-init",
    `
import fs from "node:fs";
import readline from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("GitHub Copilot CLI 1.0.129\\n");
  process.exit(0);
}
const stateFile = ${JSON.stringify(retryAttemptFile)};
const attempt = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, "utf8")) + 1 : 1;
fs.writeFileSync(stateFile, String(attempt), "utf8");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    if (attempt === 1) {
      setTimeout(() => {
        process.stdout.write(
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "transient startup failure" } }) + "\\n",
        );
      }, 60);
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: "native_retry_ok", attempt, pid: process.pid },
      }) + "\\n",
    );
  }
});
`,
  );
  const retrySession = startInteractiveAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({ COPILOT_CLI_BIN: fakeRetryInitBin }),
  );
  try {
    const [fail1, fail2] = await Promise.all([
      retrySession.rpcRaw("session/new", { cwd: copilotHome, mcpServers: [] }),
      retrySession.rpcRaw("session/new", { cwd: copilotHome, mcpServers: [] }),
    ]);
    assert.equal(fail1.error?.code, -32000);
    assert.match(String(fail1.error?.message || ""), /transient startup failure/i);
    assert.equal(fail2.error?.code, -32000);
    assert.match(String(fail2.error?.message || ""), /transient startup failure/i);

    const retryOk = await retrySession.rpcRaw("session/new", { cwd: copilotHome, mcpServers: [] });
    assert.equal(retryOk.error, undefined);
    assert.equal(retryOk.result?.sessionId, "copilot_native_retry_ok");
    assert.equal(retryOk.result?.attempt, 2);
  } finally {
    retrySession.close();
  }

  // 5h. Late exit from an older child process does not disrupt the active replacement child
  const lateExitMarkerFile = path.join(copilotHome, "late-exit-marker.txt");
  const fakeLateExitBin = writeFakeCopilotCli(
    "fake-copilot-late-exit",
    `
import fs from "node:fs";
import readline from "node:readline";
const args = process.argv.slice(2);
const markerFile = ${JSON.stringify(lateExitMarkerFile)};
if (args.includes("--version")) {
  process.stdout.write("GitHub Copilot CLI 1.0.129\\n");
  process.exit(0);
}
if (args.includes("--stdio")) {
  process.on("SIGTERM", () => {
    setTimeout(() => {
      fs.writeFileSync(markerFile, "exited", "utf8");
      process.exit(1);
    }, 180);
  });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stderr.write("error: unknown option '--stdio'\\n");
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "unknown option '--stdio'" } }) + "\\n",
      );
    }
  });
} else {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
      }, 40);
      return;
    }
    if (msg.method === "session/new") {
      setTimeout(() => {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "native_late_exit_1", pid: process.pid },
          }) + "\\n",
        );
      }, 260);
      return;
    }
    if (msg.method === "session/prompt") {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn", pid: process.pid },
        }) + "\\n",
      );
    }
  });
}
`,
  );
  const lateExitSession = startInteractiveAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({ COPILOT_CLI_BIN: fakeLateExitBin }),
  );
  try {
    const [lateNew1, lateNew2] = await Promise.all([
      lateExitSession.rpcRaw("session/new", { cwd: copilotHome, mcpServers: [] }),
      lateExitSession.rpcRaw("session/new", { cwd: copilotHome, mcpServers: [] }),
    ]);
    assert.equal(lateNew1.error, undefined);
    assert.equal(lateNew2.error, undefined);
    assert.equal(lateNew1.result?.sessionId, "copilot_native_late_exit_1");
    assert.equal(lateNew2.result?.sessionId, "copilot_native_late_exit_1");
    assert.equal(lateNew1.result?.pid, lateNew2.result?.pid);
    if (process.platform !== "win32") {
      assert.equal(fs.existsSync(lateExitMarkerFile), true);
    }
    const latePrompt = await lateExitSession.rpcRaw("session/prompt", {
      sessionId: "copilot_native_late_exit_1",
      prompt: [{ type: "text", text: "after-old-exit" }],
    });
    assert.equal(latePrompt.error, undefined);
    assert.equal(latePrompt.result?.stopReason, "end_turn");
    assert.equal(latePrompt.result?.pid, lateNew1.result?.pid);
  } finally {
    lateExitSession.close();
  }

  // 5i. Same-batch immediate session/cancel settles as cancelled without dispatching to CLI,
  // while in-flight cancel forwards to CLI and the next turn still succeeds
  const immediateCancelTraceFile = path.join(copilotHome, "immediate-cancel-trace.ndjson");
  const fakeImmediateCancelBin = writeFakeCopilotCli(
    "fake-copilot-immediate-cancel",
    `
import fs from "node:fs";
import readline from "node:readline";
const args = process.argv.slice(2);
const traceFile = ${JSON.stringify(immediateCancelTraceFile)};
const record = (entry) => {
  fs.appendFileSync(traceFile, JSON.stringify(entry) + "\\n", "utf8");
};
if (args.includes("--version")) {
  process.stdout.write("GitHub Copilot CLI 1.0.129\\n");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let activePrompt = null;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "native_imm_cancel_1" } }) + "\\n");
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text || "";
    record({ method: "session/prompt", sessionId: msg.params?.sessionId, text });
    if (text === "in-flight-cancel") {
      activePrompt = { id: msg.id, sessionId: msg.params.sessionId };
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "in-flight-started" } },
          },
        }) + "\\n",
      );
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    return;
  }
  if (msg.method === "session/cancel") {
    record({ method: "session/cancel", sessionId: msg.params?.sessionId });
    if (activePrompt && msg.params?.sessionId === activePrompt.sessionId) {
      const p = activePrompt;
      activePrompt = null;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: p.id, result: { stopReason: "cancelled" } }) + "\\n");
    }
  }
});
`,
  );
  const immCancelSession = startInteractiveAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({ COPILOT_CLI_BIN: fakeImmediateCancelBin }),
  );
  try {
    const immNew = await immCancelSession.rpcRaw("session/new", { cwd: copilotHome, mcpServers: [] });
    assert.equal(immNew.error, undefined);
    assert.equal(immNew.result?.sessionId, "copilot_native_imm_cancel_1");

    // Same-batch two lines in a single stdin.write: session/prompt + session/cancel notification
    const sameBatchRes = await immCancelSession.rpcRawAndNotifyInBatch(
      "session/prompt",
      {
        sessionId: "copilot_native_imm_cancel_1",
        prompt: [{ type: "text", text: "same-batch-cancel" }],
      },
      "session/cancel",
      { sessionId: "copilot_native_imm_cancel_1" },
    );
    assert.equal(sameBatchRes.error, undefined);
    assert.equal(sameBatchRes.result?.stopReason, "cancelled");

    // In-flight cancel: wait until prompt is dispatched and running, then cancel
    const inFlightPromise = immCancelSession.rpcRaw("session/prompt", {
      sessionId: "copilot_native_imm_cancel_1",
      prompt: [{ type: "text", text: "in-flight-cancel" }],
    });
    const startedChunk = await immCancelSession.waitForNotification(
      (n) => n.method === "session/update" && n.params?.update?.content?.text === "in-flight-started",
    );
    assert.equal(startedChunk.params.sessionId, "copilot_native_imm_cancel_1");
    immCancelSession.notify("session/cancel", { sessionId: "copilot_native_imm_cancel_1" });
    const inFlightRes = await inFlightPromise;
    assert.equal(inFlightRes.error, undefined);
    assert.equal(inFlightRes.result?.stopReason, "cancelled");

    // Next turn on the same session executes normally
    const nextTurnRes = await immCancelSession.rpcRaw("session/prompt", {
      sessionId: "copilot_native_imm_cancel_1",
      prompt: [{ type: "text", text: "next-turn-ok" }],
    });
    assert.equal(nextTurnRes.error, undefined);
    assert.equal(nextTurnRes.result?.stopReason, "end_turn");

    const traceEvents = fs
      .readFileSync(immediateCancelTraceFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(traceEvents, [
      { method: "session/prompt", sessionId: "native_imm_cancel_1", text: "in-flight-cancel" },
      { method: "session/cancel", sessionId: "native_imm_cancel_1" },
      { method: "session/prompt", sessionId: "native_imm_cancel_1", text: "next-turn-ok" },
    ]);
  } finally {
    immCancelSession.close();
  }

  // 5j. Explicit COPILOT_CLI_BIN override diagnostics (missing path, directory, and 0644 EACCES)
  const copilotMissingOverridePath = path.join(copilotHome, "missing-copilot-bin");
  const [cMissingOverrideProbe] = await callAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({ COPILOT_CLI_BIN: copilotMissingOverridePath, PATH: "" }),
    [["agenthub/probe", {}]],
  );
  assert.equal(cMissingOverrideProbe.available, false);
  assert.equal(cMissingOverrideProbe.binary_path, null);
  assert.match(String(cMissingOverrideProbe.error || ""), /COPILOT_CLI_BIN/);
  assert.match(String(cMissingOverrideProbe.error || ""), /does not exist/i);

  const [cDirOverrideProbe] = await callAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({ COPILOT_CLI_BIN: copilotHome, PATH: "" }),
    [["agenthub/probe", {}]],
  );
  assert.equal(cDirOverrideProbe.available, false);
  assert.equal(cDirOverrideProbe.binary_path, null);
  assert.match(String(cDirOverrideProbe.error || ""), /COPILOT_CLI_BIN/);
  assert.match(String(cDirOverrideProbe.error || ""), /directory/i);

  if (process.platform !== "win32") {
    const nonExecCopilot = path.join(copilotHome, "copilot-nonexec-0644");
    fs.writeFileSync(nonExecCopilot, "#!/bin/sh\necho 1.0.129\n", "utf8");
    fs.chmodSync(nonExecCopilot, 0o644);
    const [cNonExecProbe] = await callAdapter(
      copilotPluginDir,
      isolatedCopilotEnv({ COPILOT_CLI_BIN: nonExecCopilot, PATH: "" }),
      [["agenthub/probe", {}]],
    );
    assert.equal(cNonExecProbe.available, false);
    assert.equal(cNonExecProbe.binary_path, null);
    assert.match(String(cNonExecProbe.error || ""), /COPILOT_CLI_BIN/);
    assert.match(String(cNonExecProbe.error || ""), /EACCES|non-executable/i);
  }

  // 5k. Raw stderr secret redaction on --version probe, --acp probe, and child exit
  const secretVersionToken = "ghp_SECRET_VERSION_PROBE_TOKEN_999";
  const fakeSecretVersionBin = writeFakeCopilotCli(
    "fake-copilot-secret-version",
    `
process.stderr.write("fatal: token=${secretVersionToken}\\n");
process.exit(1);
`,
  );
  const [cSecretVersionProbe] = await callAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({ COPILOT_CLI_BIN: fakeSecretVersionBin }),
    [["agenthub/probe", {}]],
  );
  assert.equal(cSecretVersionProbe.available, false);
  assert.match(String(cSecretVersionProbe.error || ""), /process exit error/i);
  assert.equal(String(cSecretVersionProbe.error || "").includes(secretVersionToken), false);

  const secretAcpProbeToken = "ghp_SECRET_ACP_PROBE_TOKEN_888";
  const fakeSecretAcpProbeBin = writeFakeCopilotCli(
    "fake-copilot-secret-acp-probe",
    `
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("GitHub Copilot CLI 1.0.129\\n");
  process.exit(0);
}
process.stderr.write("Unauthorized: token=${secretAcpProbeToken}\\n");
process.exit(1);
`,
  );
  const [cSecretAcpProbe] = await callAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({ COPILOT_CLI_BIN: fakeSecretAcpProbeBin }),
    [["agenthub/probe", {}]],
  );
  assert.equal(cSecretAcpProbe.available, false);
  assert.equal(cSecretAcpProbe.authenticated, false);
  assert.match(String(cSecretAcpProbe.error || ""), /copilot login/i);
  assert.equal(String(cSecretAcpProbe.error || "").includes(secretAcpProbeToken), false);

  const rejectedAcp = writeFakeCopilotCli(
    "fake-copilot-invalid-initialize",
    `
import readline from "node:readline";
if (process.argv.includes("--version")) {
  process.stdout.write("workspace=private-version-canary\\n");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const request = JSON.parse(line);
  const reply = process.env.INVALID_PROTOCOL
    ? { result: { protocolVersion: 2 } }
    : { error: { code: -32603, message: "private-rpc-canary" } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply }) + "\\n");
});
`,
  );
  for (const invalid of ["", "1"]) {
    const [failure] = await callAdapter(
      copilotPluginDir,
      isolatedCopilotEnv({ COPILOT_CLI_BIN: rejectedAcp, INVALID_PROTOCOL: invalid }),
      [["agenthub/probe", {}]],
    );
    assert.equal(failure.available, false);
    assert.equal(failure.version, null);
    assert.match(failure.error, invalid ? /protocol version 1/i : /rejected ACP initialization/i);
    assert.doesNotMatch(JSON.stringify(failure), /private-(version|rpc)-canary/);
  }

  const secretChildExitToken = "ghp_SECRET_CHILD_EXIT_TOKEN_777";
  const fakeSecretChildExitBin = writeFakeCopilotCli(
    "fake-copilot-secret-child-exit",
    `
import readline from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("GitHub Copilot CLI 1.0.129\\n");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stderr.write("crash dump secret=${secretChildExitToken}\\n");
    process.exit(2);
  }
});
`,
  );
  const [cSecretExitNewRaw] = await callAdapterRaw(
    copilotPluginDir,
    isolatedCopilotEnv({ COPILOT_CLI_BIN: fakeSecretChildExitBin }),
    [["session/new", { cwd: copilotHome, mcpServers: [] }]],
  );
  assert.equal(cSecretExitNewRaw.error?.code, -32000);
  assert.match(String(cSecretExitNewRaw.error?.message || ""), /process exit error/i);
  assert.equal(String(cSecretExitNewRaw.error?.message || "").includes(secretChildExitToken), false);

  // 5l. SIGTERM-ignoring probe is force-killed with SIGKILL on COPILOT_PROBE_TIMEOUT_MS
  const hangProbePidFile = path.join(copilotHome, "hang-probe-pid.txt");
  const fakeHangProbeBin = writeFakeCopilotCli(
    "fake-copilot-hang-probe",
    `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("GitHub Copilot CLI 1.0.129\\n");
  process.exit(0);
}
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(hangProbePidFile)}, String(process.pid), "utf8");
setInterval(() => {}, 1000);
`,
  );
  const [cHangProbe] = await callAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({
      COPILOT_CLI_BIN: fakeHangProbeBin,
      COPILOT_PROBE_TIMEOUT_MS: "200",
    }),
    [["agenthub/probe", {}]],
  );
  assert.equal(cHangProbe.available, false);
  assert.match(String(cHangProbe.error || ""), /timed out/i);
  if (process.platform !== "win32" && fs.existsSync(hangProbePidFile)) {
    const hangPid = Number(fs.readFileSync(hangProbePidFile, "utf8").trim());
    assert.ok(Number.isInteger(hangPid) && hangPid > 0);
    let alive = true;
    for (let i = 0; i < 10; i += 1) {
      try {
        process.kill(hangPid, 0);
        await new Promise((r) => setTimeout(r, 30));
      } catch (err) {
        if (err && err.code === "ESRCH") {
          alive = false;
          break;
        }
      }
    }
    assert.equal(alive, false, "Timed-out SIGTERM-ignoring probe process must be reaped via SIGKILL");
  }

  // 5m. COPILOT_REQUEST_TIMEOUT_MS recycles stalled child with SIGKILL and next session/new spawns cleanly
  const reqTimeoutAttemptFile = path.join(copilotHome, "req-timeout-attempt.txt");
  const reqTimeoutStallPidFile = path.join(copilotHome, "req-timeout-stall-pid.txt");
  const fakeReqTimeoutBin = writeFakeCopilotCli(
    "fake-copilot-req-timeout",
    `
import fs from "node:fs";
import readline from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("GitHub Copilot CLI 1.0.129\\n");
  process.exit(0);
}
const attemptFile = ${JSON.stringify(reqTimeoutAttemptFile)};
const stallPidFile = ${JSON.stringify(reqTimeoutStallPidFile)};
const attempt = fs.existsSync(attemptFile) ? Number(fs.readFileSync(attemptFile, "utf8")) + 1 : 1;
fs.writeFileSync(attemptFile, String(attempt), "utf8");
if (attempt === 1) {
  process.on("SIGTERM", () => {});
  fs.writeFileSync(stallPidFile, String(process.pid), "utf8");
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    if (attempt === 1) {
      // Stall indefinitely on first attempt
      return;
    }
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: "native_recovered_" + attempt, attempt, pid: process.pid },
      }) + "\\n",
    );
  }
});
`,
  );
  const reqTimeoutSession = startInteractiveAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({
      COPILOT_CLI_BIN: fakeReqTimeoutBin,
      COPILOT_REQUEST_TIMEOUT_MS: "250",
    }),
  );
  try {
    const stalledRes = await reqTimeoutSession.rpcRaw("session/new", { cwd: copilotHome, mcpServers: [] });
    assert.equal(stalledRes.error?.code, -32000);
    assert.match(String(stalledRes.error?.message || ""), /timed out.*session\/new/i);

    if (process.platform !== "win32" && fs.existsSync(reqTimeoutStallPidFile)) {
      const stalledPid = Number(fs.readFileSync(reqTimeoutStallPidFile, "utf8").trim());
      let stalledAlive = true;
      for (let i = 0; i < 10; i += 1) {
        try {
          process.kill(stalledPid, 0);
          await new Promise((r) => setTimeout(r, 30));
        } catch (err) {
          if (err && err.code === "ESRCH") {
            stalledAlive = false;
            break;
          }
        }
      }
      assert.equal(stalledAlive, false, "Stalled child must be reaped via SIGKILL after request timeout");
    }

    const recoveredRes = await reqTimeoutSession.rpcRaw("session/new", { cwd: copilotHome, mcpServers: [] });
    assert.equal(recoveredRes.error, undefined);
    assert.equal(recoveredRes.result?.sessionId, "copilot_native_recovered_2");
    assert.equal(recoveredRes.result?.attempt, 2);
  } finally {
    reqTimeoutSession.close();
  }

  // 5n. COPILOT_PROMPT_TIMEOUT_MS sends native session/cancel, clears session-scoped permissions, and recovers
  const promptTimeoutTraceFile = path.join(copilotHome, "prompt-timeout-trace.ndjson");
  const fakePromptTimeoutBin = writeFakeCopilotCli(
    "fake-copilot-prompt-timeout",
    `
import fs from "node:fs";
import readline from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("GitHub Copilot CLI 1.0.129\\n");
  process.exit(0);
}
const traceFile = ${JSON.stringify(promptTimeoutTraceFile)};
const record = (entry) => fs.appendFileSync(traceFile, JSON.stringify(entry) + "\\n", "utf8");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "native_pt_1" } }) + "\\n");
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text || "";
    record({ method: "session/prompt", sessionId: msg.params?.sessionId, text });
    if (text === "hang-with-perm") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 42,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: "tc_hang", title: "Stalled tool" },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
        },
      }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    return;
  }
  if (msg.method === "session/cancel") {
    record({ method: "session/cancel", sessionId: msg.params?.sessionId });
    return;
  }
  if (msg.id === 42 && msg.method === undefined) {
    record({ method: "stale_perm_reply", id: msg.id });
  }
});
`,
  );
  const promptTimeoutSession = startInteractiveAdapter(
    copilotPluginDir,
    isolatedCopilotEnv({
      COPILOT_CLI_BIN: fakePromptTimeoutBin,
      COPILOT_PROMPT_TIMEOUT_MS: "250",
    }),
  );
  try {
    const ptNew = await promptTimeoutSession.rpcRaw("session/new", { cwd: copilotHome, mcpServers: [] });
    assert.equal(ptNew.result?.sessionId, "copilot_native_pt_1");

    const stalledPromptPromise = promptTimeoutSession.rpcRaw("session/prompt", {
      sessionId: "copilot_native_pt_1",
      prompt: [{ type: "text", text: "hang-with-perm" }],
    });
    const stalledPermReq = await promptTimeoutSession.waitForRequest(
      (r) => r.method === "session/request_permission" && r.params?.sessionId === "copilot_native_pt_1",
    );
    const stalledPromptRes = await stalledPromptPromise;
    assert.equal(stalledPromptRes.error?.code, -32000);
    assert.match(String(stalledPromptRes.error?.message || ""), /timed out.*session\/prompt/i);

    // Late permission response for the timed-out session must be ignored (already cleared)
    promptTimeoutSession.respond(stalledPermReq.id, {
      outcome: { outcome: "selected", optionId: "allow_once" },
    });

    const recoveredPromptRes = await promptTimeoutSession.rpcRaw("session/prompt", {
      sessionId: "copilot_native_pt_1",
      prompt: [{ type: "text", text: "after-timeout" }],
    });
    assert.equal(recoveredPromptRes.error, undefined);
    assert.equal(recoveredPromptRes.result?.stopReason, "end_turn");

    const ptTrace = fs
      .readFileSync(promptTimeoutTraceFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(ptTrace, [
      { method: "session/prompt", sessionId: "native_pt_1", text: "hang-with-perm" },
      { method: "session/cancel", sessionId: "native_pt_1" },
      { method: "session/prompt", sessionId: "native_pt_1", text: "after-timeout" },
    ]);
  } finally {
    promptTimeoutSession.close();
  }
  console.log("PASS: copilot_cli ACP plugin isolated fake-CLI tests");

  // 6. Qoder CLI plugin tests (isolated fake CLI, missing CLI, offline history, security, Windows shim)
  const qoderEntry = registry.plugins.find((p) => p.id === "qoder_cli");
  assert.ok(qoderEntry, "qoder_cli must be registered in registry.json");
  assert.equal(qoderEntry.session_prefix, "qoder_");
  assert.equal(qoderEntry.capabilities?.discover, true);
  assert.equal(qoderEntry.capabilities?.history, true);
  assert.equal(qoderEntry.capabilities?.launch, true);
  assert.equal(qoderEntry.capabilities?.resume, true);
  assert.equal(qoderEntry.capabilities?.approvals, true);
  assert.equal(qoderEntry.capabilities?.models, false);
  const allPrefixes = registry.plugins.map((p) => p.session_prefix);
  assert.equal(new Set(allPrefixes).size, allPrefixes.length, "session_prefix values must be unique");

  const {
    discoverQoderBinary,
    resolveQoderConfigDir,
    resolveSpawnSpec: resolveQoderSpawn,
  } = await import(pathToFileURL(path.join(rootDir, "plugins/qoder-cli/adapter.mjs")).href);

  // 5a. Config root precedence & binary preference (qodercli > qoder)
  assert.equal(
    resolveQoderConfigDir({ QODER_CONFIG_DIR: "/custom/qoder", QODER_CLI_HOME: "/cli-home", HOME: "/home/u" }),
    path.resolve("/custom/qoder"),
  );
  assert.equal(
    resolveQoderConfigDir({ QODER_CLI_HOME: "/cli-home", HOME: "/home/u" }),
    path.join(path.resolve("/cli-home"), ".qoder"),
  );
  assert.equal(
    resolveQoderConfigDir({ HOME: "/home/u" }),
    path.join("/home/u", ".qoder"),
  );

  const binPrefDir = path.join(tmpHome, "qoder-bin-pref");
  fs.mkdirSync(binPrefDir, { recursive: true });
  const qoderFallbackBin = path.join(binPrefDir, "qoder");
  const qoderCliPreferredBin = path.join(binPrefDir, "qodercli");
  fs.writeFileSync(qoderFallbackBin, "#!/bin/sh\necho fallback\n", { mode: 0o755 });
  if (process.platform !== "win32") fs.chmodSync(qoderFallbackBin, 0o755);
  assert.equal(
    discoverQoderBinary({ HOME: tmpHome, USERPROFILE: tmpHome, PATH: binPrefDir }, "linux"),
    qoderFallbackBin,
  );
  fs.writeFileSync(qoderCliPreferredBin, "#!/bin/sh\necho preferred\n", { mode: 0o755 });
  if (process.platform !== "win32") fs.chmodSync(qoderCliPreferredBin, 0o755);
  assert.equal(
    discoverQoderBinary({ HOME: tmpHome, USERPROFILE: tmpHome, PATH: binPrefDir }, "linux"),
    qoderCliPreferredBin,
  );

  // 5b. Missing CLI probe & session/new error handling
  const emptyHome = path.join(tmpHome, "qoder-empty-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  const missingCliResps = await callAdapterRaw(
    path.join(rootDir, "plugins/qoder-cli"),
    { HOME: emptyHome, USERPROFILE: emptyHome, PATH: "", QODER_BINARY: "" },
    [
      ["initialize", { protocolVersion: 1 }],
      ["agenthub/probe", {}],
      ["session/new", { cwd: emptyHome }],
    ],
  );
  assert.equal(missingCliResps[0].result?.protocolVersion, 1);
  assert.equal(missingCliResps[1].result?.available, false);
  assert.equal(missingCliResps[1].result?.binary_path, null);
  assert.match(String(missingCliResps[1].result?.error || ""), /@qoder-ai\/qodercli/);
  assert.equal(missingCliResps[2].error?.code, -32000);
  assert.match(String(missingCliResps[2].error?.message || ""), /@qoder-ai\/qodercli/);

  // 5c. Offline discover & history with space-and-CJK cwd, title precedence, and traversal rejection
  const qoderConfigDir = path.join(tmpHome, "qoder-cfg");
  const cjkWorkspace = path.join(tmpHome, "测试 项目", "my workspace");
  fs.mkdirSync(cjkWorkspace, { recursive: true });
  const qoderProjDir = path.join(qoderConfigDir, "projects", "-tmp-------my-workspace");
  fs.mkdirSync(qoderProjDir, { recursive: true });

  fs.writeFileSync(
    path.join(qoderProjDir, "qsess_custom.jsonl"),
    [
      JSON.stringify({
        type: "user",
        sessionId: "qsess_custom",
        cwd: cjkWorkspace,
        timestamp: "2026-12-26T10:00:00.000Z",
        message: { role: "user", content: "first user prompt" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "qsess_custom",
        cwd: cjkWorkspace,
        timestamp: "2026-12-26T10:00:05.000Z",
        message: {
          role: "assistant",
          model: "qoder-pro",
          usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 10 },
          content: [
            { type: "thinking", thinking: "checking files" },
            { type: "tool_use", id: "tu_1", name: "read_file", input: { path: "README.md" } },
            { type: "text", text: "Done inspecting." },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "qsess_custom",
        cwd: cjkWorkspace,
        timestamp: "2026-12-26T10:00:06.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_1", content: "file content ok" }],
        },
      }),
      JSON.stringify({ type: "summary", summary: "Summary Title" }),
      JSON.stringify({ type: "last-prompt", lastPrompt: "Last Prompt Title" }),
      JSON.stringify({ type: "ai-title", aiTitle: "AI Title" }),
      JSON.stringify({ type: "custom-title", customTitle: "Custom Title" }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(qoderProjDir, "qsess_ai.jsonl"),
    [
      JSON.stringify({ type: "user", cwd: cjkWorkspace, timestamp: "2026-12-26T09:00:00.000Z", content: "u2" }),
      JSON.stringify({ summary: "Summary 2", lastPrompt: "Last 2", aiTitle: "AI 2" }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(qoderProjDir, "qsess_last.jsonl"),
    [
      JSON.stringify({ type: "user", cwd: cjkWorkspace, timestamp: "2026-12-26T08:00:00.000Z", content: "u3" }),
      JSON.stringify({ summary: "Summary 3", lastPrompt: "Last 3" }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(qoderProjDir, "qsess_summary.jsonl"),
    [
      JSON.stringify({ type: "user", cwd: cjkWorkspace, timestamp: "2026-12-26T07:00:00.000Z", content: "u4" }),
      JSON.stringify({ summary: "Summary 4" }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(qoderProjDir, "qsess_first.jsonl"),
    JSON.stringify({ type: "user", cwd: cjkWorkspace, timestamp: "2026-12-26T06:00:00.000Z", content: "First User Fallback" }) + "\n",
  );

  // Outside canary file + symlink escape attempt
  const qoderOutsideFile = path.join(tmpHome, "outside-qoder.jsonl");
  fs.writeFileSync(
    qoderOutsideFile,
    JSON.stringify({ type: "user", cwd: "/canary/outside", content: "CANARY_QODER_ESCAPE" }) + "\n",
  );
  const qoderSymlinkFile = path.join(qoderProjDir, "sym_escape.jsonl");
  let qoderSymlinkCreated = false;
  try {
    fs.symlinkSync(qoderOutsideFile, qoderSymlinkFile);
    qoderSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  const qoderOfflineReqs = [
    ["agenthub/discover", {}],
    ["agenthub/history", { sessionId: "qoder_qsess_custom" }],
    ["agenthub/history", { sessionId: "qoder_../../../outside-qoder" }],
    ["agenthub/history", { sessionId: "../outside-qoder" }],
    ["agenthub/history", { sessionId: "qoder_-flag" }],
    ["session/load", { sessionId: "qoder_../../../outside-qoder" }],
    ["session/prompt", { sessionId: "qoder_-flag", prompt: [{ type: "text", text: "hi" }] }],
  ];
  if (qoderSymlinkCreated) {
    qoderOfflineReqs.push(["agenthub/history", { sessionId: "qoder_sym_escape" }]);
  }
  const qoderOfflineResps = await callAdapterRaw(
    path.join(rootDir, "plugins/qoder-cli"),
    { HOME: emptyHome, USERPROFILE: emptyHome, PATH: "", QODER_CONFIG_DIR: qoderConfigDir },
    qoderOfflineReqs,
  );
  const qDiscSessions = qoderOfflineResps[0].result?.sessions || [];
  assert.equal(qDiscSessions.length, 5);
  assert.equal(qDiscSessions.some((s) => s.id === "qoder_sym_escape"), false);
  const byId = new Map(qDiscSessions.map((s) => [s.id, s]));
  assert.equal(byId.get("qoder_qsess_custom")?.cwd, cjkWorkspace);
  assert.equal(byId.get("qoder_qsess_custom")?.title, "Custom Title");
  assert.equal(byId.get("qoder_qsess_custom")?.model, "qoder-pro");
  assert.equal(byId.get("qoder_qsess_custom")?.total_tokens, 140);
  assert.equal(byId.get("qoder_qsess_ai")?.title, "AI 2");
  assert.equal(byId.get("qoder_qsess_last")?.title, "Last 3");
  assert.equal(byId.get("qoder_qsess_summary")?.title, "Summary 4");
  assert.equal(byId.get("qoder_qsess_first")?.title, "First User Fallback");

  const qHistItems = qoderOfflineResps[1].result?.items || [];
  assert.deepEqual(
    qHistItems.map((i) => i.type),
    ["userMessage", "thinking", "commandExecution", "agentMessage"],
  );
  assert.equal(qHistItems[0].text, "first user prompt");
  assert.equal(qHistItems[1].text, "checking files");
  assert.equal(qHistItems[2].command, "read_file");
  assert.equal(qHistItems[2].output, "file content ok");
  assert.equal(qHistItems[3].text, "Done inspecting.");
  assert.deepEqual(qoderOfflineResps[2].result?.items, []);
  assert.deepEqual(qoderOfflineResps[3].result?.items, []);
  assert.deepEqual(qoderOfflineResps[4].result?.items, []);
  assert.equal(qoderOfflineResps[5].error?.code, -32602);
  assert.equal(qoderOfflineResps[6].error?.code, -32602);
  if (qoderSymlinkCreated) {
    assert.deepEqual(qoderOfflineResps[7].result?.items, []);
  }

  // 5d. Isolated fake CLI ACP lifecycle: integer protocolVersion 1, two-turn streaming, approvals, resume, cancel
  const fakeQoderBin = path.join(tmpHome, "fake-qodercli.mjs");
  fs.writeFileSync(
    fakeQoderBin,
    `#!/usr/bin/env node
import readline from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write("1.2.6-fake\\n");
  process.exit(0);
}
if (!process.argv.includes("--acp")) {
  process.stderr.write("expected --acp\\n");
  process.exit(2);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let initialized = false;
let turnCount = 0;
let pendingPerm = null;
let pendingCancelPrompt = null;

rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.id !== undefined && msg.method === undefined) {
    if (pendingPerm && msg.id === pendingPerm.permId) {
      const done = pendingPerm;
      pendingPerm = null;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: done.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "turn1 approved:" + String(msg.result?.outcome?.outcome || "ok") },
          },
        },
      });
      send({ jsonrpc: "2.0", id: done.promptReqId, result: { stopReason: "end_turn" } });
    }
    return;
  }

  if (msg.method === "initialize") {
    if (typeof msg.params?.protocolVersion !== "number" || !Number.isInteger(msg.params.protocolVersion) || msg.params.protocolVersion !== 1) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "protocolVersion must be integer 1" } });
      return;
    }
    initialized = true;
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }

  if (!initialized) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "not initialized" } });
    return;
  }

  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "native_sess_1", cwd: msg.params?.cwd || "" } });
    return;
  }

  if (msg.method === "session/load") {
    if (String(msg.params?.sessionId || "").startsWith("qoder_")) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "expected unprefixed native sessionId" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId, cwd: msg.params.cwd } });
    return;
  }

  if (msg.method === "session/prompt") {
    if (String(msg.params?.sessionId || "").startsWith("qoder_")) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "expected unprefixed native sessionId" } });
      return;
    }
    turnCount += 1;
    const sid = msg.params.sessionId;
    if (turnCount === 1) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking turn 1" } } },
      });
      pendingPerm = { permId: "child_perm_1", promptReqId: msg.id, sessionId: sid };
      send({
        jsonrpc: "2.0",
        id: "child_perm_1",
        method: "session/request_permission",
        params: { sessionId: sid, toolCall: { toolCallId: "tc1", title: "run check" } },
      });
      return;
    }
    if (turnCount === 2) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn2 streamed reply" } } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    pendingCancelPrompt = { promptReqId: msg.id, sessionId: sid };
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "turn3_waiting_cancel" } } },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    if (pendingCancelPrompt && msg.params?.sessionId === pendingCancelPrompt.sessionId) {
      const done = pendingCancelPrompt;
      pendingCancelPrompt = null;
      send({ jsonrpc: "2.0", id: done.promptReqId, result: { stopReason: "cancelled" } });
    }
    return;
  }
});
`,
    { mode: 0o755 },
  );

  // Interactive client for fake Qoder CLI lifecycle verification
  const qUpdates = [];
  const qPermRequests = [];
  let onTurn3Started = null;
  const qSession = startAdapterSession(
    path.join(rootDir, "plugins/qoder-cli"),
    { HOME: emptyHome, USERPROFILE: emptyHome, QODER_BINARY: fakeQoderBin },
    {
      args: ["adapter.mjs"],
      onNotification: (msg) => {
        if (msg.method === "session/update") {
          qUpdates.push(msg.params);
          if (msg.params?.update?.content?.text === "turn3_waiting_cancel" && onTurn3Started) {
            const cb = onTurn3Started;
            onTurn3Started = null;
            cb();
          }
        }
      },
      onRequest: (msg) => {
        if (msg.method === "session/request_permission") {
          qPermRequests.push(msg);
          qSession.respond(msg.id, { outcome: { outcome: "selected", optionId: "allow_once" } });
        }
      },
    },
  );
  try {
    const qRpc = (method, params = {}) => qSession.rpcRaw(method, params);

    const qProbeResp = await qRpc("agenthub/probe", {});
    assert.equal(qProbeResp.result?.available, true);
    assert.equal(qProbeResp.result?.version, "1.2.6-fake");

    const qNewResp = await qRpc("session/new", { cwd: cjkWorkspace });
    assert.equal(qNewResp.result?.sessionId, "qoder_native_sess_1");
    assert.equal(qNewResp.result?.cwd, cjkWorkspace);

    const qTurn1 = await qRpc("session/prompt", {
      sessionId: "qoder_native_sess_1",
      prompt: [{ type: "text", text: "hello turn 1" }],
    });
    assert.equal(qTurn1.result?.stopReason, "end_turn");
    assert.equal(qPermRequests.length, 1);
    assert.equal(qPermRequests[0].params?.sessionId, "qoder_native_sess_1");

    const qTurn2 = await qRpc("session/prompt", {
      sessionId: "qoder_native_sess_1",
      prompt: [{ type: "text", text: "hello turn 2" }],
    });
    assert.equal(qTurn2.result?.stopReason, "end_turn");
    assert.ok(qUpdates.some((u) => u.sessionId === "qoder_native_sess_1" && u.update?.content?.text === "turn1 approved:selected"));
    assert.ok(qUpdates.some((u) => u.sessionId === "qoder_native_sess_1" && u.update?.content?.text === "turn2 streamed reply"));

    const qLoadResp = await qRpc("session/load", { sessionId: "qoder_native_sess_1", cwd: cjkWorkspace });
    assert.equal(qLoadResp.result?.sessionId, "qoder_native_sess_1");

    const turn3StartedPromise = new Promise((resolve) => {
      onTurn3Started = resolve;
    });
    const turn3Promise = qRpc("session/prompt", {
      sessionId: "qoder_native_sess_1",
      prompt: [{ type: "text", text: "long running turn 3" }],
    });
    await turn3StartedPromise;
    qSession.notify("session/cancel", { sessionId: "qoder_native_sess_1" });
    const qTurn3 = await turn3Promise;
    assert.equal(qTurn3.result?.stopReason, "cancelled");
  } finally {
    qSession.close();
  }

  // 5e. Windows .cmd npm shim resolution & execution in a space-and-CJK path (without shell: true)
  const cjkShimDir = path.join(tmpHome, "测试 目录", "npm shims");
  const qoderShimTargetDir = path.join(cjkShimDir, "node_modules", "@qoder-ai", "qodercli", "bundle");
  fs.mkdirSync(qoderShimTargetDir, { recursive: true });
  const qoderJsTarget = path.join(qoderShimTargetDir, "qodercli.js");
  fs.writeFileSync(
    qoderJsTarget,
    'process.stdout.write(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + "\\n");\n',
  );
  const qoderCmdShim = path.join(cjkShimDir, "qodercli.cmd");
  fs.writeFileSync(
    qoderCmdShim,
    '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@qoder-ai\\qodercli\\bundle\\qodercli.js" %*\r\n',
  );
  const resolvedQoder = resolveQoderSpawn(qoderCmdShim, ["--acp", "参数 空格"], "win32");
  assert.equal(resolvedQoder.command, process.execPath);
  assert.deepEqual(resolvedQoder.args, [qoderJsTarget, "--acp", "参数 空格"]);
  assert.equal(resolvedQoder.options.windowsHide, true);
  assert.equal(resolvedQoder.options.shell, undefined);

  const shimExec = spawnSync(resolvedQoder.command, resolvedQoder.args, {
    cwd: cjkWorkspace,
    encoding: "utf8",
    ...resolvedQoder.options,
  });
  assert.equal(shimExec.status, 0);
  const shimOut = JSON.parse(shimExec.stdout.trim());
  assert.equal(fs.realpathSync(shimOut.cwd), fs.realpathSync(cjkWorkspace));
  assert.deepEqual(shimOut.args, ["--acp", "参数 空格"]);

  const unresolvableCmd = path.join(cjkShimDir, "plain.cmd");
  fs.writeFileSync(unresolvableCmd, "@echo off\r\nmybin.exe %*\r\n");
  assert.throws(() => resolveQoderSpawn(unresolvableCmd, ["--acp"], "win32"));

  // 5f. Child stderr redaction & exit-reason differentiation regression test
  const syntheticEmail = "synthetic.user@example.invalid";
  const syntheticNote = "PRIVATE_LOCAL_NOTE_94821";
  const crashCounterFile = path.join(tmpHome, "qoder-crash-count.txt");
  const crashingQoderBin = path.join(tmpHome, "crashing-qodercli.mjs");
  fs.writeFileSync(
    crashingQoderBin,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    const countFile = process.env.QODER_CRASH_COUNTER;
    const attempt = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim()) + 1 : 1;
    fs.writeFileSync(countFile, String(attempt));
    process.stderr.write("diag email=${syntheticEmail} note=${syntheticNote}\\n");
    if (attempt === 1) {
      process.exit(1);
    }
    if (attempt === 2) {
      process.exit(0);
    }
    process.kill(process.pid, "SIGTERM");
  }
});
`,
    { mode: 0o755 },
  );

  const crashSession = startAdapterSession(
    path.join(rootDir, "plugins/qoder-cli"),
    {
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      QODER_BINARY: crashingQoderBin,
      QODER_CRASH_COUNTER: crashCounterFile,
    },
    { args: ["adapter.mjs"] },
  );
  try {
    const exit1Resp = await crashSession.rpcRaw("session/new", { cwd: cjkWorkspace });
    assert.equal(exit1Resp.error?.code, -32000);
    assert.match(exit1Resp.error?.message || "", /exited with code 1 \(process exit error\)/i);
    assert.match(exit1Resp.error?.message || "", /qodercli --acp/i);
    assert.ok(!String(exit1Resp.error?.message || "").includes("qoder_acp_"));
    assert.ok(!JSON.stringify(exit1Resp).includes(syntheticEmail), "stderr synthetic email must not leak into JSON-RPC error");
    assert.ok(!JSON.stringify(exit1Resp).includes(syntheticNote), "stderr synthetic private note must not leak into JSON-RPC error");

    const exit0Resp = await crashSession.rpcRaw("session/new", { cwd: cjkWorkspace });
    assert.equal(exit0Resp.error?.code, -32000);
    assert.match(exit0Resp.error?.message || "", /closed unexpectedly \(code=0/i);
    assert.ok(!String(exit0Resp.error?.message || "").includes("qoder_acp_"));
    assert.notEqual(exit0Resp.error?.message, exit1Resp.error?.message);
    assert.ok(!JSON.stringify(exit0Resp).includes(syntheticEmail));
    assert.ok(!JSON.stringify(exit0Resp).includes(syntheticNote));

    if (process.platform !== "win32") {
      const sigTermResp = await crashSession.rpcRaw("session/new", { cwd: cjkWorkspace });
      assert.equal(sigTermResp.error?.code, -32000);
      assert.match(sigTermResp.error?.message || "", /terminated by signal SIGTERM \(signal termination\)/i);
      assert.ok(!String(sigTermResp.error?.message || "").includes("qoder_acp_"));
      assert.notEqual(sigTermResp.error?.message, exit1Resp.error?.message);
      assert.notEqual(sigTermResp.error?.message, exit0Resp.error?.message);
      assert.ok(!JSON.stringify(sigTermResp).includes(syntheticEmail));
      assert.ok(!JSON.stringify(sigTermResp).includes(syntheticNote));
    }
  } finally {
    crashSession.close();
  }

  // 5g. Immediate same-batch cancel, in-flight cancel, and next-turn recovery regression test
  const cancelEventLog = path.join(tmpHome, "qoder-cancel-events.jsonl");
  const cancelFakeBin = path.join(tmpHome, "cancel-qodercli.mjs");
  fs.writeFileSync(
    cancelFakeBin,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const logFile = process.env.QODER_CANCEL_LOG;
const record = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let activePrompt = null;

rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cancel_sess_1", cwd: msg.params?.cwd || "" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text || "";
    record({ method: "session/prompt", sessionId: msg.params?.sessionId || "", text });
    if (text === "inflight_cancelled_prompt") {
      activePrompt = { id: msg.id, sessionId: msg.params.sessionId };
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "inflight_started" } },
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply:" + text } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "session/cancel") {
    record({ method: "session/cancel", sessionId: msg.params?.sessionId || "" });
    if (activePrompt && msg.params?.sessionId === activePrompt.sessionId) {
      const done = activePrompt;
      activePrompt = null;
      send({ jsonrpc: "2.0", id: done.id, result: { stopReason: "cancelled" } });
    }
  }
});
`,
    { mode: 0o755 },
  );

  const kUpdates = [];
  let onInflightStarted = null;
  const qoderCancelSession = startAdapterSession(
    path.join(rootDir, "plugins/qoder-cli"),
    {
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      QODER_BINARY: cancelFakeBin,
      QODER_CANCEL_LOG: cancelEventLog,
    },
    {
      args: ["adapter.mjs"],
      onNotification: (msg) => {
        if (msg.method === "session/update") {
          kUpdates.push(msg.params);
          if (msg.params?.update?.content?.text === "inflight_started" && onInflightStarted) {
            const cb = onInflightStarted;
            onInflightStarted = null;
            cb();
          }
        }
      },
    },
  );
  try {
    const kRpc = (method, params = {}) => qoderCancelSession.rpcRaw(method, params);

    const readCancelLog = () => {
      if (!fs.existsSync(cancelEventLog)) return [];
      return fs
        .readFileSync(cancelEventLog, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    };

    const kNew = await kRpc("session/new", { cwd: cjkWorkspace });
    assert.equal(kNew.result?.sessionId, "qoder_cancel_sess_1");

    // 1) Same-batch two-line write: session/prompt request + session/cancel notification (no id)
    const [batchPromptPromise] = qoderCancelSession.writeBatch([
      {
        request: true,
        method: "session/prompt",
        params: {
          sessionId: "qoder_cancel_sess_1",
          prompt: [{ type: "text", text: "batch_cancelled_prompt" }],
        },
      },
      {
        method: "session/cancel",
        params: { sessionId: "qoder_cancel_sess_1" },
      },
    ]);
    const batchResp = await batchPromptPromise;
    assert.equal(batchResp.result?.stopReason, "cancelled");
    assert.deepEqual(
      readCancelLog(),
      [],
      "same-batch cancelled prompt must not dispatch session/prompt or session/cancel to child CLI",
    );

    // 2) In-flight cancel: prompt is dispatched to child CLI, then cancelled while running
    const inflightStarted = new Promise((resolve) => {
      onInflightStarted = resolve;
    });
    const inflightPromise = kRpc("session/prompt", {
      sessionId: "qoder_cancel_sess_1",
      prompt: [{ type: "text", text: "inflight_cancelled_prompt" }],
    });
    await inflightStarted;
    qoderCancelSession.notify("session/cancel", { sessionId: "qoder_cancel_sess_1" });
    const inflightResp = await inflightPromise;
    assert.equal(inflightResp.result?.stopReason, "cancelled");

    // 3) Next turn after both cancellations executes normally
    const nextTurnResp = await kRpc("session/prompt", {
      sessionId: "qoder_cancel_sess_1",
      prompt: [{ type: "text", text: "followup_normal_prompt" }],
    });
    assert.equal(nextTurnResp.result?.stopReason, "end_turn");
    assert.ok(
      kUpdates.some(
        (u) => u.sessionId === "qoder_cancel_sess_1" && u.update?.content?.text === "reply:followup_normal_prompt",
      ),
    );

    const finalEvents = readCancelLog();
    assert.deepEqual(finalEvents, [
      { method: "session/prompt", sessionId: "cancel_sess_1", text: "inflight_cancelled_prompt" },
      { method: "session/cancel", sessionId: "cancel_sess_1" },
      { method: "session/prompt", sessionId: "cancel_sess_1", text: "followup_normal_prompt" },
    ]);
  } finally {
    qoderCancelSession.close();
  }

  // 5h. Async transcript cache reuse, invalidation, indexed move fallback, containment, EIO, and concurrent RPC responsiveness
  const qCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-qoder-cache-"));
  const qOtherConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-qoder-other-"));
  const prevQoderConfigDir = process.env.QODER_CONFIG_DIR;
  const origQoderReadFile = fs.promises.readFile;
  try {
    const projA = path.join(qCacheRoot, "projects", "proj-a");
    const projB = path.join(qCacheRoot, "projects", "proj-b");
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    fs.mkdirSync(path.join(qOtherConfigDir, "projects"), { recursive: true });

    const qFile1 = path.join(projA, "qcache_1.jsonl");
    const qFile2 = path.join(projA, "qcache_2.jsonl");
    const qFile1Moved = path.join(projB, "qcache_1.jsonl");
    const qOutsideCanary = path.join(qOtherConfigDir, "outside-canary.jsonl");

    fs.writeFileSync(
      qFile1,
      [
        JSON.stringify({
          type: "user",
          sessionId: "qcache_1",
          cwd: "/workspace/alpha",
          timestamp: "2026-12-26T12:00:00.000Z",
          message: { role: "user", content: "initial prompt 1" },
        }),
        JSON.stringify({ customTitle: "Cache Title V1" }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      qFile2,
      JSON.stringify({
        type: "user",
        sessionId: "qcache_2",
        cwd: "/workspace/beta",
        timestamp: "2026-12-26T11:00:00.000Z",
        message: { role: "user", content: "initial prompt 2" },
      }) + "\n",
    );
    fs.writeFileSync(
      qOutsideCanary,
      JSON.stringify({
        type: "user",
        sessionId: "qcache_2",
        cwd: "/canary/escaped",
        timestamp: "2026-12-26T13:00:00.000Z",
        message: { role: "user", content: "ESCAPED_CANARY_HISTORY" },
      }) + "\n",
    );

    const {
      discoverSessions: qoderDiscoverSessions,
      loadHistory: qoderLoadHistory,
      findSessionCwd: qoderFindSessionCwd,
    } = await import(pathToFileURL(path.join(rootDir, "plugins/qoder-cli/adapter.mjs")).href);

    process.env.QODER_CONFIG_DIR = qCacheRoot;
    const realQFile1 = fs.realpathSync(qFile1);
    const realQFile2 = fs.realpathSync(qFile2);

    const qReadCounts = new Map();
    const qFailOnce = new Set();
    fs.promises.readFile = async function patchedQoderReadFile(filePath, ...rest) {
      const key = String(filePath);
      qReadCounts.set(key, (qReadCounts.get(key) || 0) + 1);
      if (qFailOnce.has(key)) {
        qFailOnce.delete(key);
        const err = new Error("transient qoder read failure");
        err.code = "EIO";
        throw err;
      }
      return origQoderReadFile.call(this, filePath, ...rest);
    };

    // Cold discover reads both files once
    const baselineTime = new Date("2026-12-26T10:00:00Z");
    fs.utimesSync(qFile1, baselineTime, baselineTime);
    fs.utimesSync(qFile2, baselineTime, baselineTime);
    const disc1 = await qoderDiscoverSessions();
    assert.equal(disc1.length, 2);
    assert.equal(disc1[0].id, "qoder_qcache_1");
    assert.equal(disc1[0].title, "Cache Title V1");
    assert.equal(qReadCounts.get(realQFile1), 1);
    assert.equal(qReadCounts.get(realQFile2), 1);

    // Warm discover hits metadata cache with 0 additional reads
    const disc2 = await qoderDiscoverSessions();
    assert.equal(disc2.length, 2);
    assert.equal(qReadCounts.get(realQFile1), 1);
    assert.equal(qReadCounts.get(realQFile2), 1);

    // findSessionCwd uses sessionPathIndex + transcriptSummaryCache without re-reading
    assert.equal(await qoderFindSessionCwd("qcache_1"), "/workspace/alpha");
    assert.equal(qReadCounts.get(realQFile1), 1);

    // Config-dir switch containment: indexed path from qCacheRoot must NOT be returned under qOtherConfigDir
    process.env.QODER_CONFIG_DIR = qOtherConfigDir;
    assert.deepEqual(await qoderLoadHistory("qoder_qcache_1"), []);
    assert.equal(await qoderFindSessionCwd("qcache_1"), null);
    process.env.QODER_CONFIG_DIR = qCacheRoot;
    await qoderDiscoverSessions();

    // Modifying qFile1 invalidates only qFile1 in cache
    fs.writeFileSync(
      qFile1,
      [
        JSON.stringify({
          type: "user",
          sessionId: "qcache_1",
          cwd: "/workspace/alpha-updated",
          timestamp: "2026-12-26T12:05:00.000Z",
          message: { role: "user", content: "updated prompt 1" },
        }),
        JSON.stringify({ customTitle: "Cache Title V2 Updated" }),
      ].join("\n") + "\n",
    );
    const disc3 = await qoderDiscoverSessions();
    assert.equal(disc3.find((s) => s.id === "qoder_qcache_1")?.title, "Cache Title V2 Updated");
    assert.equal(qReadCounts.get(realQFile1), 2);
    assert.equal(qReadCounts.get(realQFile2), 1);
    assert.equal(await qoderFindSessionCwd("qcache_1"), "/workspace/alpha-updated");
    assert.equal(qReadCounts.get(realQFile1), 2);

    // Moving qFile1 from proj-a to proj-b: indexed loadHistory evicts stale path and falls back to scan
    fs.renameSync(qFile1, qFile1Moved);
    const movedHist = await qoderLoadHistory("qoder_qcache_1");
    assert.deepEqual(movedHist, [{ id: "qoder_hist_1", type: "userMessage", text: "updated prompt 1" }]);
    assert.equal(await qoderFindSessionCwd("qcache_1"), "/workspace/alpha-updated");

    // Replacing previously indexed qFile2 with an outside symlink must be rejected by containment check
    fs.unlinkSync(qFile2);
    let qReplaceSymCreated = false;
    try {
      fs.symlinkSync(qOutsideCanary, qFile2);
      qReplaceSymCreated = true;
    } catch {
      // Symlinks may require elevated privileges on Windows
    }
    if (qReplaceSymCreated) {
      assert.deepEqual(await qoderLoadHistory("qoder_qcache_2"), []);
      assert.equal(await qoderFindSessionCwd("qcache_2"), null);
      const discAfterSym = await qoderDiscoverSessions();
      assert.equal(discAfterSym.some((s) => s.id === "qoder_qcache_2"), false);
    }

    // Deleting moved qFile1 prunes it from discovery and returns empty history
    fs.unlinkSync(qFile1Moved);
    const discAfterDel = await qoderDiscoverSessions();
    assert.equal(discAfterDel.length, 0);
    assert.deepEqual(await qoderLoadHistory("qoder_qcache_1"), []);

    // Transient EIO during discoverSessions must not poison transcriptSummaryCache
    const qRetryFile = path.join(projB, "qcache_retry.jsonl");
    fs.writeFileSync(
      qRetryFile,
      JSON.stringify({
        type: "user",
        sessionId: "qcache_retry",
        cwd: "/workspace/retry",
        timestamp: "2026-12-26T12:10:00.000Z",
        message: { role: "user", content: "recovered after EIO" },
      }) + "\n",
    );
    const realQRetryFile = fs.realpathSync(qRetryFile);
    qReadCounts.clear();
    qFailOnce.add(realQRetryFile);

    const discEio = await qoderDiscoverSessions();
    assert.equal(discEio.some((s) => s.id === "qoder_qcache_retry"), false);
    assert.equal(qReadCounts.get(realQRetryFile), 1);

    const discRecovered = await qoderDiscoverSessions();
    assert.equal(
      discRecovered.find((s) => s.id === "qoder_qcache_retry")?.title,
      "recovered after EIO",
    );
    assert.equal(qReadCounts.get(realQRetryFile), 2);

    // Subsequent discover hits cache
    const discCachedAfterRecovery = await qoderDiscoverSessions();
    assert.equal(discCachedAfterRecovery.length, 1);
    assert.equal(qReadCounts.get(realQRetryFile), 2);
    fs.writeFileSync(qRetryFile, JSON.stringify({
      type: "user", sessionId: "replacement", cwd: "/workspace/other", text: "other session",
    }) + "\n");
    assert.deepEqual(await qoderLoadHistory("qoder_qcache_retry"), []);
    assert.equal(await qoderFindSessionCwd("qcache_retry"), null);
    assert.equal((await qoderDiscoverSessions())[0]?.id, "qoder_replacement");
    assert.equal(await qoderFindSessionCwd("replacement"), "/workspace/other");
  } finally {
    fs.promises.readFile = origQoderReadFile;
    if (prevQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
    else process.env.QODER_CONFIG_DIR = prevQoderConfigDir;
    fs.rmSync(qCacheRoot, { recursive: true, force: true });
    fs.rmSync(qOtherConfigDir, { recursive: true, force: true });
  }

  // Concurrent RPC responsiveness: agenthub/models must not stall behind a multi-transcript cold agenthub/discover
  const qConcRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-qoder-conc-"));
  try {
    const qPad = "q".repeat(3000);
    for (let p = 0; p < 5; p += 1) {
      const pDir = path.join(qConcRoot, "projects", `proj_${p}`);
      fs.mkdirSync(pDir, { recursive: true });
      for (let i = 0; i < 10; i += 1) {
        const idx = p * 10 + i;
        const lines = Array.from({ length: 12 }, (_, t) => [
          JSON.stringify({
            type: "user",
            sessionId: `qconc_${idx}`,
            cwd: `/tmp/qconc_${p}`,
            timestamp: "2026-12-26T10:00:00.000Z",
            message: { role: "user", content: `prompt ${idx}-${t} ${qPad}` },
          }),
          JSON.stringify({
            type: "assistant",
            sessionId: `qconc_${idx}`,
            cwd: `/tmp/qconc_${p}`,
            timestamp: "2026-12-26T10:00:01.000Z",
            message: {
              role: "assistant",
              model: "qoder-pro",
              usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 5 },
              content: [{ type: "text", text: `reply ${idx}-${t} ${qPad}` }],
            },
          }),
        ]).flat();
        fs.writeFileSync(path.join(pDir, `qconc_${idx}.jsonl`), lines.join("\n") + "\n");
      }
    }

    const qConcSession = startAdapterSession(path.join(rootDir, "plugins/qoder-cli"), {
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      PATH: "",
      QODER_CONFIG_DIR: qConcRoot,
    });
    try {
      await qConcSession.rpc("initialize", { protocolVersion: 1 });
      const completionOrder = [];
      const discP = qConcSession.rpc("agenthub/discover", {}).then((res) => {
        completionOrder.push("discover");
        return res;
      });
      const modelsP = qConcSession.rpc("agenthub/models", {}).then((res) => {
        completionOrder.push("models");
        return res;
      });
      const [concDisc, concModels] = await Promise.all([discP, modelsP]);
      assert.equal(concDisc.sessions.length, 50);
      assert.deepEqual(concModels.models, []);
      assert.equal(
        completionOrder[0],
        "models",
        `Expected concurrent agenthub/models to complete before cold discover, got order: ${completionOrder.join(" -> ")}`,
      );
    } finally {
      qConcSession.close();
    }
  } finally {
    fs.rmSync(qConcRoot, { recursive: true, force: true });
  }
  await (await import("./validate-qoder-cli.mjs")).default({
    rootDir,
    tmpHome,
    callAdapterRaw,
  });

  console.log("PASS: qoder_cli ACP plugin fixture, lifecycle & Windows shim tests");

  // 7. DSH ACP (dsh_acp) isolated fake-CLI tests
  const dshEntry = registry.plugins.find((p) => p.id === "dsh_acp");
  assert.ok(dshEntry, "Missing dsh_acp entry in registry.json");
  assert.equal(dshEntry.session_prefix, "dshacp_");
  assert.deepEqual(dshEntry.aliases, ["dsh_acp", "deepseek_dsh"]);
  assert.deepEqual(dshEntry.capabilities, {
    discover: true,
    launch: true,
    resume: true,
    models: true,
    history: false,
    approvals: true,
  });

  function createInteractiveAdapter(pluginDir, envOverrides, onServerRequest) {
    const session = startAdapterSession(pluginDir, envOverrides, {
      onRequest: (msg) => {
        if (onServerRequest) {
          onServerRequest(msg, (responsePayload) => {
            session.respondRaw(msg.id, responsePayload);
          });
        }
      },
    });
    return {
      notifications: session.notifications,
      rpc: session.rpcRaw,
      notify: session.notify,
      waitForNotification: session.waitForNotification,
      close: session.close,
    };
  }

  const fakeDshDir = path.join(tmpHome, "fake-dsh");
  const fakeDshHome = path.join(tmpHome, "dsh-home");
  const fakeDshPatch = path.join(fakeDshDir, "patch.json");
  const fakeDshLog = path.join(fakeDshDir, "events.jsonl");
  fs.mkdirSync(fakeDshDir, { recursive: true });
  fs.mkdirSync(fakeDshHome, { recursive: true });
  fs.writeFileSync(fakeDshPatch, JSON.stringify({ permissions: "ask" }) + "\n");

  const fakeDshScript = path.join(fakeDshDir, "fake-dsh.mjs");
  fs.writeFileSync(
    fakeDshScript,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'const argv = process.argv.slice(2);',
      'if (argv.includes("--version")) {',
      '  process.stdout.write("dsh 0.4.0-rc.1\\n");',
      '  process.exit(0);',
      '}',
      'const logFile = process.env.FAKE_DSH_LOG;',
      'function logEvent(evt) {',
      '  if (logFile) fs.appendFileSync(logFile, JSON.stringify(evt) + "\\n");',
      '}',
      'logEvent({ type: "spawn", argv, dshHome: process.env.DSH_HOME || null });',
      'const configOptions = [',
      '  { id: "model", category: "model", currentValue: "deepseek-chat", options: [',
      '    { value: "deepseek-chat", name: "DeepSeek Chat" },',
      '    { value: "deepseek-reasoner", name: "DeepSeek Reasoner" }',
      '  ] },',
      '  { id: "reasoning_effort", category: "thought_level", currentValue: "medium", options: [',
      '    { value: "low", name: "Low" },',
      '    { value: "medium", name: "Medium" },',
      '    { value: "high", name: "High" }',
      '  ] }',
      '];',
      'function write(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }',
      'const pendingCancel = new Map();',
      'const pendingPerms = new Map();',
      'let srvReqId = 100;',
      'const initDelayMs = Number(process.env.FAKE_DSH_INIT_DELAY_MS || "0");',
      'const rejectDupInit = process.env.FAKE_DSH_REJECT_DUPLICATE_INIT === "1";',
      'const failFirstInit = process.env.FAKE_DSH_FAIL_FIRST_INIT === "1";',
      'const holdConfigUntilCancel = process.env.FAKE_DSH_HOLD_CONFIG_UNTIL_CANCEL === "1";',
      'const heldConfigReplies = [];',
      'let heldConfigReleased = false;',
      'let initAttempt = 0;',
      'let initAccepted = 0;',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  const trimmed = line.trim();',
      '  if (!trimmed.startsWith("{")) return;',
      '  const msg = JSON.parse(trimmed);',
      '  if (msg.id !== undefined && msg.method === undefined) {',
      '    const cb = pendingPerms.get(String(msg.id));',
      '    if (cb) { pendingPerms.delete(String(msg.id)); cb(msg.result); }',
      '    return;',
      '  }',
      '  if (msg.method === "session/cancel") {',
      '    const sid = msg.params?.sessionId;',
      '    logEvent({ type: "cancel", sessionId: sid });',
      '    if (heldConfigReplies.length > 0) {',
      '      heldConfigReleased = true;',
      '      while (heldConfigReplies.length > 0) {',
      '        const reply = heldConfigReplies.shift();',
      '        reply();',
      '      }',
      '    }',
      '    const waiter = pendingCancel.get(sid);',
      '    if (waiter) {',
      '      pendingCancel.delete(sid);',
      '      write({ jsonrpc: "2.0", id: waiter.id, result: { stopReason: "cancelled" } });',
      '    }',
      '    return;',
      '  }',
      '  const { id, method, params = {} } = msg;',
      '  if (method === "initialize") {',
      '    initAttempt += 1;',
      '    logEvent({ type: "initialize", attempt: initAttempt });',
      '    if (failFirstInit && initAttempt === 1) {',
      '      const failInit = () => write({ jsonrpc: "2.0", id, error: { code: -32000, message: "transient initialize failure" } });',
      '      if (initDelayMs > 0) setTimeout(failInit, initDelayMs); else failInit();',
      '    } else if (rejectDupInit && initAccepted >= 1) {',
      '      write({ jsonrpc: "2.0", id, error: { code: -32000, message: "duplicate initialize" } });',
      '    } else {',
      '      initAccepted += 1;',
      '      const okInit = () => write({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentInfo: { name: "dsh-acp", version: "0.4.0-rc.1" }, configOptions } });',
      '      if (initDelayMs > 0) setTimeout(okInit, initDelayMs); else okInit();',
      '    }',
      '  } else if (method === "session/list") {',
      '    if (!params.cursor) {',
      '      write({ jsonrpc: "2.0", id, result: { sessions: [{ sessionId: "sess_dsh_1", cwd: "/tmp/dsh-proj-1", title: "First DSH", updatedAt: "2026-12-20T10:00:00Z" }], nextCursor: "page2" } });',
      '    } else if (params.cursor === "page2") {',
      '      write({ jsonrpc: "2.0", id, result: { sessions: [{ sessionId: "sess_dsh_2", cwd: "/tmp/dsh-proj-2", title: "Second DSH", updatedAt: "2026-12-21T10:00:00Z" }], nextCursor: null } });',
      '    } else {',
      '      write({ jsonrpc: "2.0", id, result: { sessions: [], nextCursor: null } });',
      '    }',
      '  } else if (method === "session/new") {',
      '    logEvent({ type: "new", params });',
      '    write({ jsonrpc: "2.0", id, result: { sessionId: "sess_new_1", configOptions } });',
      '  } else if (method === "session/load") {',
      '    write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: session/load" } });',
      '  } else if (method === "session/resume") {',
      '    logEvent({ type: "resume", params });',
      '    write({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, configOptions } });',
      '  } else if (method === "session/set_config_option") {',
      '    logEvent({ type: "set_config_option", params });',
      '    const sendReply = () => write({ jsonrpc: "2.0", id, result: { configOptions } });',
      '    if (holdConfigUntilCancel && !heldConfigReleased) {',
      '      heldConfigReplies.push(sendReply);',
      '    } else {',
      '      sendReply();',
      '    }',
      '  } else if (method === "session/prompt") {',
      '    const sid = params.sessionId;',
      '    const text = Array.isArray(params.prompt) ? (params.prompt[0]?.text || "") : "";',
      '    logEvent({ type: "prompt", sessionId: sid, text });',
      '    if (text === "cancel-me") {',
      '      pendingCancel.set(sid, { id });',
      '      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } } } });',
      '      return;',
      '    }',
      '    if (text.startsWith("need-permission:")) {',
      '      const tcId = `tc_${text.slice(16)}`;',
      '      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: tcId, title: "Run shell command", kind: "execute", rawInput: { command: "echo hello-dsh" } } } });',
      '      const reqId = srvReqId++;',
      '      pendingPerms.set(String(reqId), (permResult) => {',
      '        logEvent({ type: "permission_result", tcId, permResult });',
      '        write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", permissionResult: permResult } });',
      '      });',
      '      write({ jsonrpc: "2.0", id: reqId, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: tcId }, options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow once" }, { optionId: "reject-once", kind: "reject_once", name: "Reject once" }] } });',
      '      return;',
      '    }',
      '    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `thinking:${text}` } } } });',
      '    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc_1", title: "Read file", kind: "read", rawInput: { path: "README.md" } } } });',
      '    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: "completed" } } });',
      '    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `reply:${text}` } } } });',
      '    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 256, size: 128000 } } });',
      '    write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });',
      '  } else {',
      '    write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } });',
      '  }',
      '});',
      '',
    ].join("\n"),
  );

  let fakeDshBin;
  if (process.platform === "win32") {
    fakeDshBin = path.join(fakeDshDir, "dsh.cmd");
    fs.writeFileSync(fakeDshBin, `@ECHO off\r\n"${process.execPath}" "${fakeDshScript}" %*\r\n`);
  } else {
    fakeDshBin = path.join(fakeDshDir, "dsh");
    fs.writeFileSync(fakeDshBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeDshScript}" "$@"\n`);
    fs.chmodSync(fakeDshBin, 0o755);
  }

  const dshPluginDir = path.join(rootDir, "plugins/dsh-acp");
  const dshBaseEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    DSH_BINARY: fakeDshBin,
    DSH_PROFILE: "custom-acp-profile",
    DSH_PATCH: fakeDshPatch,
    DSH_HOME: fakeDshHome,
    FAKE_DSH_LOG: fakeDshLog,
  };

  // 5a. Probe, launch, multi-turn streaming, discover, models, session/load -> session/resume
  const dshClient1 = createInteractiveAdapter(dshPluginDir, dshBaseEnv);
  try {
    const initResp = await dshClient1.rpc("initialize", { protocolVersion: 1 });
    assert.equal(initResp.result.capabilities.history, false);
    assert.equal(initResp.result.capabilities.approvals, true);
    assert.equal(initResp.result.capabilities.discover, true);
    assert.equal(initResp.result.capabilities.resume, true);

    const probeResp = await dshClient1.rpc("agenthub/probe", {});
    assert.equal(probeResp.result.available, true);
    assert.equal(probeResp.result.binary_path, fakeDshBin);
    assert.equal(probeResp.result.version, "dsh 0.4.0-rc.1");

    const discResp = await dshClient1.rpc("agenthub/discover", {});
    assert.equal(discResp.result.sessions.length, 2);
    assert.deepEqual(
      discResp.result.sessions.map((s) => s.id),
      ["dshacp_sess_dsh_2", "dshacp_sess_dsh_1"],
    );

    const modelsResp = await dshClient1.rpc("agenthub/models", {});
    assert.ok(modelsResp.result.models.some((m) => m.id === "deepseek-chat"));
    assert.ok(modelsResp.result.models.some((m) => m.id === "deepseek-reasoner"));

    const histResp = await dshClient1.rpc("agenthub/history", { sessionId: "dshacp_sess_dsh_1" });
    assert.deepEqual(histResp.result.items, []);

    const newResp = await dshClient1.rpc("session/new", {
      cwd: "/tmp/dsh-workspace",
      mcpServers: [],
      _meta: { model: "deepseek-reasoner", effort: "high" },
    });
    assert.equal(newResp.result.sessionId, "dshacp_sess_new_1");

    const turn1 = await dshClient1.rpc("session/prompt", {
      sessionId: "dshacp_sess_new_1",
      prompt: [{ type: "text", text: "turn 1" }],
    });
    assert.equal(turn1.result.stopReason, "end_turn");

    const turn2 = await dshClient1.rpc("session/prompt", {
      sessionId: "dshacp_sess_new_1",
      prompt: [{ type: "text", text: "turn 2" }],
      _meta: { model: "deepseek-chat", effort: "low" },
    });
    assert.equal(turn2.result.stopReason, "end_turn");

    const updateTypes = new Set(
      dshClient1.notifications
        .filter((n) => n.method === "session/update")
        .map((n) => n.params?.update?.sessionUpdate),
    );
    for (const expectedType of [
      "agent_thought_chunk",
      "tool_call",
      "tool_call_update",
      "agent_message_chunk",
      "usage_update",
    ]) {
      assert.ok(updateTypes.has(expectedType), `Missing update type: ${expectedType}`);
    }
    for (const n of dshClient1.notifications.filter((x) => x.method === "session/update")) {
      assert.equal(n.params.sessionId, "dshacp_sess_new_1");
    }

    // Active session load should succeed without calling upstream session/resume
    const activeLoad = await dshClient1.rpc("session/load", {
      sessionId: "dshacp_sess_new_1",
      cwd: "/tmp/dsh-workspace",
    });
    assert.equal(activeLoad.result.sessionId, "dshacp_sess_new_1");

    // Validation checks: invalid session ID and non-absolute cwd
    const badIdLoad = await dshClient1.rpc("session/load", {
      sessionId: "dshacp_../escape",
      cwd: "/tmp/dsh-workspace",
    });
    assert.equal(badIdLoad.error?.code, -32602);
    const badCwdLoad = await dshClient1.rpc("session/load", {
      sessionId: "dshacp_sess_dsh_1",
      cwd: "relative/path",
    });
    assert.equal(badCwdLoad.error?.code, -32602);
  } finally {
    dshClient1.close();
  }

  // Fresh adapter instance translating session/load -> upstream session/resume
  const dshClientResume = createInteractiveAdapter(dshPluginDir, dshBaseEnv);
  try {
    const resumed = await dshClientResume.rpc("session/load", {
      sessionId: "dshacp_sess_dsh_2",
      cwd: "/tmp/dsh-proj-2",
      mcpServers: [],
    });
    assert.equal(resumed.result.sessionId, "dshacp_sess_dsh_2");
  } finally {
    dshClientResume.close();
  }

  const dshEvents = fs
    .readFileSync(fakeDshLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const spawnEvt = dshEvents.find((e) => e.type === "spawn");
  assert.deepEqual(spawnEvt.argv, [
    "--profile",
    "custom-acp-profile",
    "--from-default-profile",
    "acp",
    "--patch",
    fakeDshPatch,
  ]);
  assert.equal(spawnEvt.dshHome, fakeDshHome);
  const configOpts = dshEvents.filter((e) => e.type === "set_config_option");
  assert.ok(configOpts.some((e) => e.params.configId === "model" && e.params.value === "deepseek-reasoner"));
  assert.ok(configOpts.some((e) => e.params.configId === "reasoning_effort" && e.params.value === "high"));
  assert.ok(configOpts.some((e) => e.params.configId === "model" && e.params.value === "deepseek-chat"));
  assert.ok(configOpts.some((e) => e.params.configId === "reasoning_effort" && e.params.value === "low"));
  const resumeEvts = dshEvents.filter((e) => e.type === "resume");
  assert.equal(resumeEvts.length, 1);
  assert.equal(resumeEvts[0].params.sessionId, "sess_dsh_2");
  assert.equal(resumeEvts[0].params.cwd, "/tmp/dsh-proj-2");
  console.log("PASS: dsh_acp probe, multi-turn streaming, discover, models & session/load->resume test");

  // 5b. Missing dsh binary handling
  const [dshMissingProbe, dshMissingDisc, dshMissingNew] = await callAdapterRaw(
    dshPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      DSH_BINARY: path.join(tmpHome, "does-not-exist", "dsh"),
      PATH: "",
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["session/new", { cwd: "/tmp/dsh-workspace", mcpServers: [] }],
    ],
  );
  assert.equal(dshMissingProbe.result.available, false);
  assert.equal(dshMissingProbe.result.binary_path, null);
  assert.ok(dshMissingProbe.result.error);
  assert.deepEqual(dshMissingDisc.result.sessions, []);
  assert.ok(dshMissingNew.error);
  console.log("PASS: dsh_acp missing binary test");

  // 5c. session/cancel returning stopReason: "cancelled"
  const dshCancelClient = createInteractiveAdapter(dshPluginDir, dshBaseEnv);
  try {
    const newSess = await dshCancelClient.rpc("session/new", {
      cwd: "/tmp/dsh-workspace",
      mcpServers: [],
    });
    const promptPromise = dshCancelClient.rpc("session/prompt", {
      sessionId: newSess.result.sessionId,
      prompt: [{ type: "text", text: "cancel-me" }],
    });
    await dshCancelClient.waitForNotification(
      (n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "agent_message_chunk",
    );
    dshCancelClient.notify("session/cancel", { sessionId: newSess.result.sessionId });
    const cancelledResp = await promptPromise;
    assert.equal(cancelledResp.result.stopReason, "cancelled");
  } finally {
    dshCancelClient.close();
  }
  console.log("PASS: dsh_acp session/cancel test");

  // 5d. session/request_permission metadata enrichment + allow-once, reject-once, fail-closed cancel/invalid
  const permDecisions = [
    { result: { outcome: { outcome: "selected", optionId: "allow-once" } } },
    { result: { outcome: { outcome: "selected", optionId: "reject-once" } } },
    { result: { outcome: { outcome: "cancelled" } } },
    { result: { outcome: { outcome: "selected", optionId: "allow-always-invalid" } } },
  ];
  const seenPermRequests = [];
  let permIdx = 0;
  const dshPermClient = createInteractiveAdapter(dshPluginDir, dshBaseEnv, (req, respond) => {
    if (req.method === "session/request_permission") {
      seenPermRequests.push(req);
      const reply = permDecisions[permIdx++];
      respond(reply);
    }
  });
  try {
    const newSess = await dshPermClient.rpc("session/new", {
      cwd: "/tmp/dsh-workspace",
      mcpServers: [],
    });
    const sid = newSess.result.sessionId;
    const pAllow = await dshPermClient.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "need-permission:allow" }],
    });
    const pReject = await dshPermClient.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "need-permission:reject" }],
    });
    const pCancel = await dshPermClient.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "need-permission:cancel" }],
    });
    const pInvalid = await dshPermClient.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "need-permission:invalid" }],
    });

    assert.equal(seenPermRequests.length, 4);
    for (const req of seenPermRequests) {
      assert.equal(req.params.sessionId, sid);
      assert.equal(req.params.toolCall.title, "Run shell command");
      assert.equal(req.params.toolCall.kind, "execute");
      assert.deepEqual(req.params.toolCall.rawInput, { command: "echo hello-dsh" });
    }
    assert.deepEqual(pAllow.result.permissionResult, {
      outcome: { outcome: "selected", optionId: "allow-once" },
    });
    assert.deepEqual(pReject.result.permissionResult, {
      outcome: { outcome: "selected", optionId: "reject-once" },
    });
    assert.deepEqual(pCancel.result.permissionResult, {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pInvalid.result.permissionResult, {
      outcome: { outcome: "selected", optionId: "reject-once" },
    });
  } finally {
    dshPermClient.close();
  }
  console.log("PASS: dsh_acp session/request_permission enrichment & fail-closed test");

  // 5e. Cold-start concurrent discover deduplicates initialize & failed initialize is retryable
  const concurrentInitLog = path.join(fakeDshDir, "fake-dsh-concurrent.jsonl");
  const dshConcurrentClient = createInteractiveAdapter(dshPluginDir, {
    ...dshBaseEnv,
    FAKE_DSH_LOG: concurrentInitLog,
    FAKE_DSH_INIT_DELAY_MS: "100",
    FAKE_DSH_REJECT_DUPLICATE_INIT: "1",
  });
  try {
    const [disc1, disc2] = await Promise.all([
      dshConcurrentClient.rpc("agenthub/discover", {}),
      dshConcurrentClient.rpc("agenthub/discover", {}),
    ]);
    assert.equal(disc1.error, undefined);
    assert.equal(disc2.error, undefined);
    assert.equal(disc1.result.sessions.length, 2);
    assert.equal(disc2.result.sessions.length, 2);
  } finally {
    dshConcurrentClient.close();
  }
  const concurrentEvents = fs
    .readFileSync(concurrentInitLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(concurrentEvents.filter((e) => e.type === "spawn").length, 1);
  assert.equal(concurrentEvents.filter((e) => e.type === "initialize").length, 1);

  const retryInitLog = path.join(fakeDshDir, "fake-dsh-retry.jsonl");
  const dshRetryClient = createInteractiveAdapter(dshPluginDir, {
    ...dshBaseEnv,
    FAKE_DSH_LOG: retryInitLog,
    FAKE_DSH_INIT_DELAY_MS: "50",
    FAKE_DSH_FAIL_FIRST_INIT: "1",
    FAKE_DSH_REJECT_DUPLICATE_INIT: "1",
  });
  try {
    const [fail1, fail2] = await Promise.all([
      dshRetryClient.rpc("agenthub/discover", {}),
      dshRetryClient.rpc("agenthub/discover", {}),
    ]);
    assert.equal(fail1.error?.code, -32000);
    assert.match(fail1.error?.message || "", /transient initialize failure/);
    assert.equal(fail2.error?.code, -32000);
    assert.match(fail2.error?.message || "", /transient initialize failure/);

    const [ok1, ok2] = await Promise.all([
      dshRetryClient.rpc("agenthub/discover", {}),
      dshRetryClient.rpc("agenthub/discover", {}),
    ]);
    assert.equal(ok1.error, undefined);
    assert.equal(ok2.error, undefined);
    assert.equal(ok1.result.sessions.length, 2);
    assert.equal(ok2.result.sessions.length, 2);
  } finally {
    dshRetryClient.close();
  }
  const retryEvents = fs
    .readFileSync(retryInitLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(retryEvents.filter((e) => e.type === "spawn").length, 1);
  assert.equal(retryEvents.filter((e) => e.type === "initialize").length, 2);
  console.log("PASS: dsh_acp concurrent cold-start initialize deduplication & retry test");

  // 5f. Cancel during delayed prompt preparation prevents upstream session/prompt dispatch
  const prepCancelLog = path.join(fakeDshDir, "fake-dsh-prep-cancel.jsonl");
  const readJsonl = (filePath) =>
    fs.existsSync(filePath)
      ? fs
          .readFileSync(filePath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const waitForLogEvent = async (filePath, predicate, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const events = readJsonl(filePath);
      if (events.some(predicate)) return events;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("Timed out waiting for fake DSH log event");
  };
  const dshPrepCancelClient = createInteractiveAdapter(dshPluginDir, {
    ...dshBaseEnv,
    FAKE_DSH_LOG: prepCancelLog,
    FAKE_DSH_HOLD_CONFIG_UNTIL_CANCEL: "1",
  });
  try {
    const newSess = await dshPrepCancelClient.rpc("session/new", {
      cwd: "/tmp/dsh-workspace",
      mcpServers: [],
    });
    const sid = newSess.result.sessionId;

    const cancelledPromptPromise = dshPrepCancelClient.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "cancelled-during-prep" }],
      _meta: { model: "deepseek-reasoner", effort: "high" },
    });
    await waitForLogEvent(
      prepCancelLog,
      (e) => e.type === "set_config_option" && e.params?.value === "deepseek-reasoner",
    );
    dshPrepCancelClient.notify("session/cancel", { sessionId: sid });
    const cancelledResp = await cancelledPromptPromise;
    assert.equal(cancelledResp.error, undefined);
    assert.equal(cancelledResp.result.stopReason, "cancelled");

    const afterCancelEvents = readJsonl(prepCancelLog);
    assert.equal(afterCancelEvents.filter((e) => e.type === "cancel").length, 1);
    assert.equal(afterCancelEvents.filter((e) => e.type === "prompt").length, 0);
    assert.equal(afterCancelEvents.filter((e) => e.type === "set_config_option").length, 1);

    const nextTurnResp = await dshPrepCancelClient.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "next-turn-after-prep-cancel" }],
    });
    assert.equal(nextTurnResp.error, undefined);
    assert.equal(nextTurnResp.result.stopReason, "end_turn");

    const finalEvents = readJsonl(prepCancelLog);
    const prompts = finalEvents.filter((e) => e.type === "prompt");
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].text, "next-turn-after-prep-cancel");
  } finally {
    dshPrepCancelClient.close();
  }
  console.log("PASS: dsh_acp cancel during delayed prompt preparation test");

  // 5g. inspectDshBinary & agenthub/probe hardening (missing, directory, chmod 0644, exit 2, timeout, win32 X_OK skip)
  const { inspectDshBinary } = await import(
    pathToFileURL(path.join(rootDir, "plugins/dsh-acp/adapter.mjs")).href
  );
  const dshHardeningDir = path.join(tmpHome, "dsh-hardening");
  fs.mkdirSync(dshHardeningDir, { recursive: true });
  const dshDirOverride = path.join(dshHardeningDir, "not-a-file");
  fs.mkdirSync(dshDirOverride, { recursive: true });
  const dshNonExecFile = path.join(dshHardeningDir, "dsh-nonexec");
  fs.writeFileSync(dshNonExecFile, "#!/bin/sh\necho dsh 0.4.0-rc.1\n", "utf8");
  if (process.platform !== "win32") {
    fs.chmodSync(dshNonExecFile, 0o644);
  }
  const win32Inspect = inspectDshBinary({ DSH_BINARY: dshNonExecFile }, "win32");
  assert.equal(win32Inspect.binary, dshNonExecFile);
  assert.equal(win32Inspect.error, null);

  const [dshDirProbe] = await callAdapterRaw(
    dshPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, DSH_BINARY: dshDirOverride, PATH: "" },
    [["agenthub/probe", {}]],
  );
  assert.equal(dshDirProbe.result.available, false);
  assert.equal(dshDirProbe.result.binary_path, null);
  assert.match(dshDirProbe.result.error || "", /DSH_BINARY.*directory/i);

  if (process.platform !== "win32") {
    const [dshNonExecProbe] = await callAdapterRaw(
      dshPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, DSH_BINARY: dshNonExecFile, PATH: "" },
      [["agenthub/probe", {}]],
    );
    assert.equal(dshNonExecProbe.result.available, false);
    assert.equal(dshNonExecProbe.result.binary_path, null);
    assert.match(dshNonExecProbe.result.error || "", /DSH_BINARY.*non-executable/i);
  }

  const dshExit2Script = path.join(dshHardeningDir, "dsh-exit2.mjs");
  fs.writeFileSync(
    dshExit2Script,
    'process.stderr.write("SECRET_PROBE_STDERR_MARKER_9911 Unauthorized: invalid DEEPSEEK_API_KEY\\n");\nprocess.exit(2);\n',
    "utf8",
  );
  let dshExit2Bin;
  if (process.platform === "win32") {
    dshExit2Bin = path.join(dshHardeningDir, "dsh-exit2.cmd");
    fs.writeFileSync(dshExit2Bin, `@ECHO off\r\n"${process.execPath}" "${dshExit2Script}" %*\r\n`);
  } else {
    dshExit2Bin = path.join(dshHardeningDir, "dsh-exit2");
    fs.writeFileSync(dshExit2Bin, `#!/bin/sh\nexec "${process.execPath}" "${dshExit2Script}" "$@"\n`);
    fs.chmodSync(dshExit2Bin, 0o755);
  }
  const [dshExit2Probe] = await callAdapterRaw(
    dshPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, DSH_BINARY: dshExit2Bin, PATH: "" },
    [["agenthub/probe", {}]],
  );
  assert.equal(dshExit2Probe.result.available, false);
  assert.equal(dshExit2Probe.result.binary_path, dshExit2Bin);
  assert.equal(dshExit2Probe.result.version, null);
  assert.match(dshExit2Probe.result.error || "", /category=probe_exit/);
  assert.match(dshExit2Probe.result.error || "", /code=2/);
  assert.match(dshExit2Probe.result.error || "", /authentication error/);
  assert.ok(!(dshExit2Probe.result.error || "").includes("SECRET_PROBE_STDERR_MARKER_9911"));

  const dshHangProbeScript = path.join(dshHardeningDir, "dsh-hang-probe.mjs");
  fs.writeFileSync(
    dshHangProbeScript,
    'process.on("SIGTERM", () => {});\nsetInterval(() => {}, 60000);\n',
    "utf8",
  );
  let dshHangProbeBin;
  if (process.platform === "win32") {
    dshHangProbeBin = path.join(dshHardeningDir, "dsh-hang-probe.cmd");
    fs.writeFileSync(dshHangProbeBin, `@ECHO off\r\n"${process.execPath}" "${dshHangProbeScript}" %*\r\n`);
  } else {
    dshHangProbeBin = path.join(dshHardeningDir, "dsh-hang-probe");
    fs.writeFileSync(dshHangProbeBin, `#!/bin/sh\nexec "${process.execPath}" "${dshHangProbeScript}" "$@"\n`);
    fs.chmodSync(dshHangProbeBin, 0o755);
  }
  const [dshHangProbe] = await callAdapterRaw(
    dshPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      DSH_BINARY: dshHangProbeBin,
      DSH_PROBE_TIMEOUT_MS: "250",
      PATH: "",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(dshHangProbe.result.available, false);
  assert.equal(dshHangProbe.result.binary_path, dshHangProbeBin);
  assert.equal(dshHangProbe.result.version, null);
  assert.match(dshHangProbe.result.error || "", /category=probe_timeout/);
  console.log("PASS: dsh_acp probe hardening & override diagnostics test");

  // 5h. EACCES / spawn error recovery without crashing the adapter
  if (process.platform !== "win32") {
    const dshEaccesClient = createInteractiveAdapter(dshPluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      DSH_BINARY: dshNonExecFile,
      PATH: "",
    });
    try {
      const eaccesNew = await dshEaccesClient.rpc("session/new", {
        cwd: "/tmp/dsh-workspace",
        mcpServers: [],
      });
      assert.equal(eaccesNew.error?.code, -32000);
      assert.match(eaccesNew.error?.message || "", /DSH_BINARY.*non-executable/i);
      const stillAlive = await dshEaccesClient.rpc("initialize", { protocolVersion: 1 });
      assert.equal(stillAlive.error, undefined);
      assert.equal(stillAlive.result.agentInfo.version, "1.0.1");
    } finally {
      dshEaccesClient.close();
    }

    const dshBadInterpBin = path.join(dshHardeningDir, "dsh-bad-interp");
    fs.writeFileSync(dshBadInterpBin, "#!/nonexistent-dsh-interp-xyz\n", "utf8");
    fs.chmodSync(dshBadInterpBin, 0o755);
    const dshSpawnErrClient = createInteractiveAdapter(dshPluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      DSH_BINARY: dshBadInterpBin,
      PATH: "",
    });
    try {
      const spawnErrNew = await dshSpawnErrClient.rpc("session/new", {
        cwd: "/tmp/dsh-workspace",
        mcpServers: [],
      });
      assert.equal(spawnErrNew.error?.code, -32000);
      assert.match(spawnErrNew.error?.message || "", /category=spawn_error/);
      const stillAlive2 = await dshSpawnErrClient.rpc("initialize", { protocolVersion: 1 });
      assert.equal(stillAlive2.error, undefined);
    } finally {
      dshSpawnErrClient.close();
    }
  }
  console.log("PASS: dsh_acp EACCES & spawn error recovery test");

  // 5i. Sanitized auth & generic child exit diagnostics without raw stderr leakage
  const dshExitDiagScript = path.join(dshHardeningDir, "dsh-exit-diag.mjs");
  fs.writeFileSync(
    dshExitDiagScript,
    [
      'const mode = process.env.FAKE_DSH_EXIT_MODE || "auth";',
      'if (mode === "auth") {',
      '  process.stderr.write("SECRET_AUTH_STDERR_7722 Unauthorized: invalid DEEPSEEK_API_KEY\\n");',
      '  process.exit(1);',
      '} else {',
      '  process.stderr.write("SECRET_GENERIC_STDERR_8833 internal stack frame /tmp/private\\n");',
      '  process.exit(17);',
      '}',
      '',
    ].join("\n"),
    "utf8",
  );
  let dshExitDiagBin;
  if (process.platform === "win32") {
    dshExitDiagBin = path.join(dshHardeningDir, "dsh-exit-diag.cmd");
    fs.writeFileSync(dshExitDiagBin, `@ECHO off\r\n"${process.execPath}" "${dshExitDiagScript}" %*\r\n`);
  } else {
    dshExitDiagBin = path.join(dshHardeningDir, "dsh-exit-diag");
    fs.writeFileSync(dshExitDiagBin, `#!/bin/sh\nexec "${process.execPath}" "${dshExitDiagScript}" "$@"\n`);
    fs.chmodSync(dshExitDiagBin, 0o755);
  }
  const [dshAuthExitRes] = await callAdapterRaw(
    dshPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      DSH_BINARY: dshExitDiagBin,
      FAKE_DSH_EXIT_MODE: "auth",
    },
    [["session/new", { cwd: "/tmp/dsh-workspace", mcpServers: [] }]],
  );
  assert.equal(dshAuthExitRes.error?.code, -32000);
  assert.match(dshAuthExitRes.error?.message || "", /category=process_exit/);
  assert.match(dshAuthExitRes.error?.message || "", /code=1/);
  assert.match(dshAuthExitRes.error?.message || "", /authentication error/);
  assert.ok(!(dshAuthExitRes.error?.message || "").includes("dsh_acp_exited"));
  assert.ok(!(dshAuthExitRes.error?.message || "").includes("SECRET_AUTH_STDERR_7722"));

  const [dshGenericExitRes] = await callAdapterRaw(
    dshPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      DSH_BINARY: dshExitDiagBin,
      FAKE_DSH_EXIT_MODE: "generic",
    },
    [["session/new", { cwd: "/tmp/dsh-workspace", mcpServers: [] }]],
  );
  assert.equal(dshGenericExitRes.error?.code, -32000);
  assert.match(dshGenericExitRes.error?.message || "", /category=process_exit/);
  assert.match(dshGenericExitRes.error?.message || "", /code=17/);
  assert.match(dshGenericExitRes.error?.message || "", /process exit error/);
  assert.ok(!(dshGenericExitRes.error?.message || "").includes("dsh_acp_exited"));
  assert.ok(!(dshGenericExitRes.error?.message || "").includes("SECRET_GENERIC_STDERR_8833"));
  console.log("PASS: dsh_acp sanitized auth & generic exit diagnostics test");

  // 5j. Control RPC timeout recovery (stalled initialize & stalled session/list)
  const dshTimeoutCountFile = path.join(dshHardeningDir, "timeout-spawns.txt");
  const dshTimeoutScript = path.join(dshHardeningDir, "dsh-timeout.mjs");
  fs.writeFileSync(
    dshTimeoutScript,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'process.on("SIGTERM", () => {});',
      'const countFile = process.env.FAKE_DSH_SPAWN_COUNT_FILE;',
      'const spawnNum = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim() || "0") : 0) + 1;',
      'fs.writeFileSync(countFile, String(spawnNum), "utf8");',
      'const stallMethod = process.env.FAKE_DSH_STALL_METHOD || "initialize";',
      'const logFile = process.env.FAKE_DSH_LOG;',
      'function write(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  const trimmed = line.trim();',
      '  if (!trimmed.startsWith("{")) return;',
      '  const msg = JSON.parse(trimmed);',
      '  if (msg.method === "session/cancel") {',
      '    if (logFile) fs.appendFileSync(logFile, JSON.stringify({ type: "cancel", sessionId: msg.params?.sessionId }) + "\\n");',
      '    return;',
      '  }',
      '  if (msg.method === stallMethod && spawnNum === 1) {',
      '    return;',
      '  }',
      '  if (msg.method === "initialize") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "dsh-acp", version: "0.4.0-rc.1" } } });',
      '  } else if (msg.method === "session/list") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessions: [{ sessionId: "sess_recovered_1", cwd: "/tmp/rec", title: "Recovered", updatedAt: "2026-12-21T10:00:00Z" }], nextCursor: null } });',
      '  } else if (msg.method === "session/new") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_timeout_1" } });',
      '  }',
      '});',
      '',
    ].join("\n"),
    "utf8",
  );
  let dshTimeoutBin;
  if (process.platform === "win32") {
    dshTimeoutBin = path.join(dshHardeningDir, "dsh-timeout.cmd");
    fs.writeFileSync(dshTimeoutBin, `@ECHO off\r\n"${process.execPath}" "${dshTimeoutScript}" %*\r\n`);
  } else {
    dshTimeoutBin = path.join(dshHardeningDir, "dsh-timeout");
    fs.writeFileSync(dshTimeoutBin, `#!/bin/sh\nexec "${process.execPath}" "${dshTimeoutScript}" "$@"\n`);
    fs.chmodSync(dshTimeoutBin, 0o755);
  }

  // Control timeout on initialize -> force-kill & recover on next call
  fs.writeFileSync(dshTimeoutCountFile, "0", "utf8");
  const dshInitTimeoutClient = createInteractiveAdapter(dshPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    DSH_BINARY: dshTimeoutBin,
    DSH_REQUEST_TIMEOUT_MS: "250",
    FAKE_DSH_SPAWN_COUNT_FILE: dshTimeoutCountFile,
    FAKE_DSH_STALL_METHOD: "initialize",
  });
  try {
    const firstTry = await dshInitTimeoutClient.rpc("session/new", {
      cwd: "/tmp/dsh-workspace",
      mcpServers: [],
    });
    assert.equal(firstTry.error?.code, -32000);
    assert.match(firstTry.error?.message || "", /initialize.*timed out/);
    assert.match(firstTry.error?.message || "", /category=rpc_timeout/);

    const secondTry = await dshInitTimeoutClient.rpc("session/new", {
      cwd: "/tmp/dsh-workspace",
      mcpServers: [],
    });
    assert.equal(secondTry.error, undefined);
    assert.equal(secondTry.result.sessionId, "dshacp_sess_timeout_1");
    assert.equal(Number(fs.readFileSync(dshTimeoutCountFile, "utf8").trim()), 2);
  } finally {
    dshInitTimeoutClient.close();
  }

  // Control timeout on stalled session/list -> force-kill & recover on next call
  fs.writeFileSync(dshTimeoutCountFile, "0", "utf8");
  const dshCtrlTimeoutClient = createInteractiveAdapter(dshPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    DSH_BINARY: dshTimeoutBin,
    DSH_REQUEST_TIMEOUT_MS: "250",
    FAKE_DSH_SPAWN_COUNT_FILE: dshTimeoutCountFile,
    FAKE_DSH_STALL_METHOD: "session/list",
  });
  try {
    const firstDisc = await dshCtrlTimeoutClient.rpc("agenthub/discover", {});
    assert.equal(firstDisc.error?.code, -32000);
    assert.match(firstDisc.error?.message || "", /session\/list.*timed out/);
    assert.match(firstDisc.error?.message || "", /category=rpc_timeout/);

    const secondDisc = await dshCtrlTimeoutClient.rpc("agenthub/discover", {});
    assert.equal(secondDisc.error, undefined);
    assert.equal(secondDisc.result.sessions.length, 1);
    assert.equal(secondDisc.result.sessions[0].id, "dshacp_sess_recovered_1");
    assert.equal(Number(fs.readFileSync(dshTimeoutCountFile, "utf8").trim()), 2);
  } finally {
    dshCtrlTimeoutClient.close();
  }
  console.log("PASS: dsh_acp control RPC timeout & recovery test");

  // 5k. Prompt timeout forwards session/cancel for native session ID
  const dshPromptTimeoutLog = path.join(dshHardeningDir, "prompt-timeout.jsonl");
  fs.writeFileSync(dshTimeoutCountFile, "0", "utf8");
  const dshPromptTimeoutClient = createInteractiveAdapter(dshPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    DSH_BINARY: dshTimeoutBin,
    DSH_PROMPT_TIMEOUT_MS: "250",
    FAKE_DSH_SPAWN_COUNT_FILE: dshTimeoutCountFile,
    FAKE_DSH_STALL_METHOD: "session/prompt",
    FAKE_DSH_LOG: dshPromptTimeoutLog,
  });
  try {
    const sess = await dshPromptTimeoutClient.rpc("session/new", {
      cwd: "/tmp/dsh-workspace",
      mcpServers: [],
    });
    assert.equal(sess.result.sessionId, "dshacp_sess_timeout_1");

    const timedOutPrompt = await dshPromptTimeoutClient.rpc("session/prompt", {
      sessionId: sess.result.sessionId,
      prompt: [{ type: "text", text: "hang-prompt" }],
    });
    assert.equal(timedOutPrompt.error?.code, -32000);
    assert.match(timedOutPrompt.error?.message || "", /session\/prompt.*timed out/);
    assert.match(timedOutPrompt.error?.message || "", /category=rpc_timeout/);

    const cancelEvents = await waitForLogEvent(
      dshPromptTimeoutLog,
      (e) => e.type === "cancel" && e.sessionId === "sess_timeout_1",
    );
    assert.ok(cancelEvents.some((e) => e.type === "cancel" && e.sessionId === "sess_timeout_1"));
  } finally {
    dshPromptTimeoutClient.close();
  }
  console.log("PASS: dsh_acp prompt timeout cancellation test");

  // 5l. Session-scoped permission cleanup on session/cancel
  const dshScopedPermLog = path.join(dshHardeningDir, "scoped-perm.jsonl");
  const dshScopedPermScript = path.join(dshHardeningDir, "dsh-scoped-perm.mjs");
  fs.writeFileSync(
    dshScopedPermScript,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'const logFile = process.env.FAKE_DSH_LOG;',
      'function logEvent(evt) { if (logFile) fs.appendFileSync(logFile, JSON.stringify(evt) + "\\n"); }',
      'function write(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }',
      'let sessSeq = 0;',
      'let permSeq = 500;',
      'const pendingPerms = new Map();',
      'const pendingPrompts = new Map();',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  const trimmed = line.trim();',
      '  if (!trimmed.startsWith("{")) return;',
      '  const msg = JSON.parse(trimmed);',
      '  if (msg.id !== undefined && msg.method === undefined) {',
      '    const entry = pendingPerms.get(String(msg.id));',
      '    if (entry) {',
      '      pendingPerms.delete(String(msg.id));',
      '      logEvent({ type: "permission_result", sessionId: entry.sessionId, result: msg.result });',
      '      write({ jsonrpc: "2.0", id: entry.promptId, result: { stopReason: "end_turn", permissionResult: msg.result } });',
      '    }',
      '    return;',
      '  }',
      '  if (msg.method === "session/cancel") {',
      '    const sid = msg.params?.sessionId;',
      '    logEvent({ type: "cancel", sessionId: sid });',
      '    const pId = pendingPrompts.get(sid);',
      '    if (pId !== undefined) {',
      '      pendingPrompts.delete(sid);',
      '      write({ jsonrpc: "2.0", id: pId, result: { stopReason: "cancelled" } });',
      '    }',
      '    return;',
      '  }',
      '  if (msg.method === "initialize") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "dsh-acp", version: "0.4.0-rc.1" } } });',
      '  } else if (msg.method === "session/new") {',
      '    sessSeq += 1;',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `sess_perm_${sessSeq}` } });',
      '  } else if (msg.method === "session/prompt") {',
      '    const sid = msg.params.sessionId;',
      '    pendingPrompts.set(sid, msg.id);',
      '    const reqId = permSeq++;',
      '    pendingPerms.set(String(reqId), { sessionId: sid, promptId: msg.id });',
      '    if (sid === "sess_perm_1") write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "shared", rawInput: { path: "private-a" } } } });',
      '    write({ jsonrpc: "2.0", id: reqId, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "shared" }, options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow once" }, { optionId: "reject-once", kind: "reject_once", name: "Reject once" }] } });',
      '  }',
      '});',
      '',
    ].join("\n"),
    "utf8",
  );
  let dshScopedPermBin;
  if (process.platform === "win32") {
    dshScopedPermBin = path.join(dshHardeningDir, "dsh-scoped-perm.cmd");
    fs.writeFileSync(dshScopedPermBin, `@ECHO off\r\n"${process.execPath}" "${dshScopedPermScript}" %*\r\n`);
  } else {
    dshScopedPermBin = path.join(dshHardeningDir, "dsh-scoped-perm");
    fs.writeFileSync(dshScopedPermBin, `#!/bin/sh\nexec "${process.execPath}" "${dshScopedPermScript}" "$@"\n`);
    fs.chmodSync(dshScopedPermBin, 0o755);
  }
  const heldPerms = new Map();
  let permReadyResolve = null;
  const bothPermsReady = new Promise((resolve) => {
    permReadyResolve = resolve;
  });
  const dshScopedPermClient = createInteractiveAdapter(
    dshPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      DSH_BINARY: dshScopedPermBin,
      DSH_PROMPT_TIMEOUT_MS: "1000",
      FAKE_DSH_LOG: dshScopedPermLog,
    },
    (req, respond) => {
      if (req.method === "session/request_permission") {
        heldPerms.set(req.params.sessionId, { req, respond });
        if (heldPerms.size === 2 && permReadyResolve) {
          permReadyResolve();
        }
      }
    },
  );
  try {
    const sessA = await dshScopedPermClient.rpc("session/new", { cwd: "/tmp/a", mcpServers: [] });
    const sessB = await dshScopedPermClient.rpc("session/new", { cwd: "/tmp/b", mcpServers: [] });
    const sidA = sessA.result.sessionId;
    const sidB = sessB.result.sessionId;

    const promptA = dshScopedPermClient.rpc("session/prompt", {
      sessionId: sidA,
      prompt: [{ type: "text", text: "perm-a" }],
    });
    const promptB = dshScopedPermClient.rpc("session/prompt", {
      sessionId: sidB,
      prompt: [{ type: "text", text: "perm-b" }],
    });

    await bothPermsReady;
    assert.equal(heldPerms.get(sidA).req.params.toolCall.rawInput.path, "private-a");
    assert.equal(heldPerms.get(sidB).req.params.toolCall.rawInput, undefined);
    dshScopedPermClient.notify("session/cancel", { sessionId: sidA });
    const resA = await promptA;
    assert.equal(resA.result.stopReason, "cancelled");

    // Stale permission reply for cancelled session A must be ignored by adapter
    heldPerms.get(sidA).respond({ result: { outcome: { outcome: "selected", optionId: "allow-once" } } });
    // Active permission reply for session B must still be forwarded
    heldPerms.get(sidB).respond({ result: { outcome: { outcome: "selected", optionId: "allow-once" } } });
    const resB = await promptB;
    assert.equal(resB.result.stopReason, "end_turn");
    assert.deepEqual(resB.result.permissionResult, {
      outcome: { outcome: "selected", optionId: "allow-once" },
    });

    const timedOut = await dshScopedPermClient.rpc("session/prompt", {
      sessionId: sidB,
      prompt: [{ type: "text", text: "timeout-before-approval" }],
    });
    assert.match(timedOut.error?.message ?? "", /category=rpc_timeout/);
    heldPerms.get(sidB).respond({ result: { outcome: { outcome: "selected", optionId: "allow-once" } } });
    await dshScopedPermClient.rpc("session/new", { cwd: "/tmp/c", mcpServers: [] });
    const scopedEvents = readJsonl(dshScopedPermLog);
    const permResults = scopedEvents.filter((e) => e.type === "permission_result");
    assert.equal(permResults.length, 1);
    assert.equal(permResults[0].sessionId, "sess_perm_2");
  } finally {
    dshScopedPermClient.close();
  }
  console.log("PASS: dsh_acp session-scoped permission cleanup on cancel test");

  // 7b. OpenClaw local ACP bridge plugin isolated fake-CLI fixture tests
  const openclawEntry = registry.plugins.find((p) => p.id === "openclaw");
  assert.ok(openclawEntry, "openclaw plugin must be present in registry.json");
  assert.equal(openclawEntry.session_prefix, "openclaw_");
  assert.equal(openclawEntry.capabilities?.discover, true);
  assert.equal(openclawEntry.capabilities?.launch, true);
  assert.equal(openclawEntry.capabilities?.resume, true);
  assert.equal(openclawEntry.capabilities?.models, false);
  assert.equal(openclawEntry.capabilities?.history, false);
  assert.equal(openclawEntry.capabilities?.approvals, true);

  const openclawDir = path.join(rootDir, "plugins/openclaw");
  const fakeOcScript = path.join(tmpHome, "fake-openclaw.mjs");
  const fakeOcSpawnCountFile = path.join(tmpHome, "fake-openclaw-spawns.txt");
  const fakeOcPromptLogFile = path.join(tmpHome, "fake-openclaw-prompts.jsonl");
  fs.writeFileSync(
    fakeOcScript,
    `import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
if (process.env.OPENCLAW_HIDE_BANNER !== "1" || process.env.OPENCLAW_SUPPRESS_NOTES !== "1") {
  process.stderr.write("Missing OPENCLAW_HIDE_BANNER=1 or OPENCLAW_SUPPRESS_NOTES=1\\n");
  process.exit(2);
}

if (args.includes("--version")) {
  process.stdout.write("openclaw 2026.12.21\\n");
  process.exit(0);
}

if (args[0] !== "acp") {
  process.stderr.write("Unexpected subcommand: " + args.join(" ") + "\\n");
  process.exit(2);
}

const countFile = process.env.FAKE_OC_SPAWN_COUNT_FILE;
if (countFile) {
  const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim() || "0") : 0;
  fs.writeFileSync(countFile, String(prev + 1), "utf8");
}

const mode = process.env.FAKE_OC_MODE || "online";
if (mode === "offline") {
  const rlOff = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rlOff.on("line", () => {
    process.stderr.write("SYNTHETIC_PRE_INIT_STDERR_MARKER /home/fixture/sample.log\\n");
    process.stderr.write("Gateway offline: ECONNREFUSED 127.0.0.1:18789\\n");
    process.exit(1);
  });
  setTimeout(() => {
    process.stderr.write("SYNTHETIC_PRE_INIT_STDERR_MARKER /home/fixture/sample.log\\n");
    process.exit(1);
  }, 1500);
} else {
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let nextServerReqId = 100;
const pendingPermissions = new Map();
const activeCancellable = new Map();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingPermissions.get(String(msg.id));
    if (resolver) {
      pendingPermissions.delete(String(msg.id));
      resolver(msg);
    }
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = msg.params?.sessionId;
    const cancelFn = activeCancellable.get(sid);
    if (cancelFn) {
      activeCancellable.delete(sid);
      cancelFn(sid);
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    write({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params.protocolVersion ?? 1,
        agentInfo: { name: "openclaw-acp-fake", version: "2026.12.21" },
      },
    });
    return;
  }

  if (method === "session/list") {
    if (!path.isAbsolute(String(params.cwd || ""))) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "cwd must be absolute" } });
      return;
    }
    write({
      jsonrpc: "2.0",
      id,
      result: {
        sessions: [
          {
            sessionId: "oc_native_1",
            cwd: params.cwd,
            title: "Existing OpenClaw Session",
            updatedAt: "2026-12-21T10:00:00.000Z",
          },
        ],
      },
    });
    return;
  }

  if (method === "session/new" || method === "session/load" || method === "session/resume") {
    if (!path.isAbsolute(String(params.cwd || ""))) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "cwd must be absolute" } });
      return;
    }
    if (!Array.isArray(params.mcpServers) || params.mcpServers.length !== 0) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "mcpServers must be empty" } });
      return;
    }
    const nativeSid = method === "session/new" ? "oc_sess_42" : String(params.sessionId || "");
    if (nativeSid.startsWith("openclaw_")) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "sessionId must not include openclaw_ prefix" } });
      return;
    }
    write({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: nativeSid,
        cwd: params.cwd,
        echoMeta: params._meta ?? null,
      },
    });
    return;
  }

  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    if (sid.startsWith("openclaw_")) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "sessionId must not include openclaw_ prefix" } });
      return;
    }
    const text = Array.isArray(params.prompt) ? String(params.prompt[0]?.text || "") : "";
    const promptLogFile = process.env.FAKE_OC_PROMPT_LOG_FILE;
    if (promptLogFile) {
      fs.appendFileSync(promptLogFile, JSON.stringify({ sessionId: sid, text }) + "\\n", "utf8");
    }

    if (text === "turn1-approval") {
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn 1 start" } },
        },
      });
      const permId = nextServerReqId++;
      pendingPermissions.set(String(permId), (reply) => {
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Approved: " + String(reply.result?.outcome?.optionId || "") },
            },
          },
        });
        write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", approvalOutcome: reply.result } });
      });
      write({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { title: "Run shell command", toolCallId: "tc_1" },
          options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
        },
      });
      return;
    }

    if (text === "turn2-cancel") {
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn 2 streaming..." } },
        },
      });
      activeCancellable.set(sid, (cancelledSid) => {
        write({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", cancelledSid } });
      });
      return;
    }

    if (text === "trigger-midrun-exit") {
      process.stderr.write("SYNTHETIC_MIDRUN_STDERR_MARKER /home/fixture/runtime-secret.log\\n");
      process.exit(1);
      return;
    }

    if (text === "trigger-disconnect") {
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "[OpenClaw interruption] Gateway connection lost" },
          },
        },
      });
      write({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "Gateway disconnected: local gateway closed (1006)" },
      });
      setTimeout(() => process.exit(1), 20);
      return;
    }

    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Echo: " + text } },
      },
    });
    write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method: " + method } });
});
}
`,
    "utf8",
  );

  const fakeOcBin = path.join(
    tmpHome,
    process.platform === "win32" ? "fake-openclaw.cmd" : "fake-openclaw",
  );
  if (process.platform === "win32") {
    fs.writeFileSync(
      fakeOcBin,
      `@echo off\r\n"${process.execPath}" "${fakeOcScript}" %*\r\n`,
      "utf8",
    );
  } else {
    fs.writeFileSync(
      fakeOcBin,
      `#!/bin/sh\nexec "${process.execPath}" "${fakeOcScript}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(fakeOcBin, 0o755);
  }

  // 5a. Missing CLI probe and graceful offline discovery
  const [ocMissingInit, ocMissingProbe, ocMissingDisc] = await callAdapter(
    openclawDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      OPENCLAW_BINARY: path.join(tmpHome, "does-not-exist-openclaw"),
    },
    [
      ["initialize", { protocolVersion: 1 }],
      ["agenthub/probe", {}],
      ["agenthub/discover", { cwd: "." }],
    ],
  );
  assert.equal(ocMissingInit.protocolVersion, 1);
  assert.equal(ocMissingInit.capabilities?.models, false);
  assert.equal(ocMissingInit.capabilities?.history, false);
  assert.equal(ocMissingProbe.available, false);
  assert.equal(ocMissingProbe.binary_path, null);
  assert.equal(ocMissingProbe.version, null);
  assert.ok(typeof ocMissingProbe.error === "string" && ocMissingProbe.error.length > 0);
  assert.deepEqual(ocMissingDisc.sessions, []);

  // 5b. Gateway-offline startup diagnostics (sanitized: no raw stderr or local paths) & graceful offline discovery
  const [ocOffProbe, ocOffDisc, ocOffList, ocOffNew] = await callAdapterRaw(
    openclawDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCLAW_BINARY: fakeOcBin,
      FAKE_OC_MODE: "offline",
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", { cwd: "." }],
      ["session/list", { cwd: "." }],
      ["session/new", { cwd: ".", mcpServers: [] }],
    ],
  );
  assert.equal(ocOffProbe.result?.available, true);
  assert.equal(ocOffProbe.result?.binary_path, fakeOcBin);
  assert.equal(ocOffProbe.result?.version, "openclaw 2026.12.21");
  assert.deepEqual(ocOffDisc.result?.sessions, []);
  for (const [label, resp] of [
    ["session/list", ocOffList],
    ["session/new", ocOffNew],
  ]) {
    assert.ok(resp.error, `${label} should fail when Gateway is offline`);
    assert.match(resp.error.message, /^openclaw_acp_startup_failed:/);
    assert.match(resp.error.message, /exit code 1 before initialize/i);
    assert.match(resp.error.message, /local OpenClaw Gateway is running/i);
    const serialized = JSON.stringify(resp);
    assert.ok(
      !serialized.includes("SYNTHETIC_PRE_INIT_STDERR_MARKER"),
      `${label} must not leak raw child stderr marker`,
    );
    assert.ok(
      !serialized.includes("/home/fixture/sample.log"),
      `${label} must not leak raw local path from child stderr`,
    );
    assert.ok(
      !serialized.includes("ECONNREFUSED"),
      `${label} must not leak raw stderr text`,
    );
  }

  // 5b2. Non-executable OPENCLAW_BINARY & spawn error sanitization (POSIX must not leak local binary path)
  if (process.platform !== "win32") {
    const nonExecBin = path.join(tmpHome, "non-exec-openclaw-fixture");
    fs.writeFileSync(nonExecBin, "#!/bin/sh\nexit 0\n", "utf8");
    fs.chmodSync(nonExecBin, 0o644);
    const [ocNonExecProbe, ocNonExecList] = await callAdapterRaw(
      openclawDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        OPENCLAW_BINARY: nonExecBin,
      },
      [
        ["agenthub/probe", {}],
        ["session/list", { cwd: "." }],
      ],
    );
    assert.equal(ocNonExecProbe.result?.available, false);
    assert.equal(ocNonExecProbe.result?.binary_path, null);
    assert.equal(ocNonExecProbe.result?.version, null);
    assert.match(ocNonExecProbe.result?.error || "", /OPENCLAW_BINARY.*non-executable/i);
    assert.ok(
      !JSON.stringify(ocNonExecProbe).includes(nonExecBin) &&
        !JSON.stringify(ocNonExecProbe).includes("non-exec-openclaw-fixture"),
      "non-executable probe error must not leak local binary path",
    );

    assert.ok(ocNonExecList.error, "non-executable binary should fail session/list");
    assert.match(ocNonExecList.error.message, /OPENCLAW_BINARY.*non-executable file \(EACCES\)/i);
    const serializedNonExecErr = JSON.stringify(ocNonExecList);
    assert.ok(
      !serializedNonExecErr.includes(nonExecBin) &&
        !serializedNonExecErr.includes("non-exec-openclaw-fixture"),
      "non-executable RPC error must not leak local binary path",
    );

    const badInterpBin = path.join(tmpHome, "bad-interp-openclaw-fixture");
    fs.writeFileSync(badInterpBin, "#!/nonexistent-openclaw-interp-xyz\nexit 0\n", "utf8");
    fs.chmodSync(badInterpBin, 0o755);
    const [ocBadInterpProbe, ocSpawnErrList] = await callAdapterRaw(
      openclawDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        OPENCLAW_BINARY: badInterpBin,
      },
      [
        ["agenthub/probe", {}],
        ["session/list", { cwd: "." }],
      ],
    );
    assert.equal(ocBadInterpProbe.result?.available, false);
    assert.equal(ocBadInterpProbe.result?.binary_path, null);
    assert.equal(ocBadInterpProbe.result?.version, null);
    assert.match(ocBadInterpProbe.result?.error || "", /^openclaw_probe_spawn_error/);
    assert.ok(
      !(ocBadInterpProbe.result?.error || "").includes(badInterpBin) &&
        !(ocBadInterpProbe.result?.error || "").includes("bad-interp-openclaw-fixture"),
      "probe spawn error must not leak local binary path",
    );

    assert.ok(ocSpawnErrList.error, "bad-interpreter binary should fail with spawn error");
    assert.match(ocSpawnErrList.error.message, /^openclaw_acp_spawn_error \(ENOENT\):/);
    assert.match(ocSpawnErrList.error.message, /local OpenClaw Gateway is running/i);
    const serializedSpawnErr = JSON.stringify(ocSpawnErrList);
    assert.ok(
      !serializedSpawnErr.includes(badInterpBin) &&
        !serializedSpawnErr.includes("bad-interp-openclaw-fixture"),
      "spawn error response must not leak local binary path",
    );
  }

  // 5c. Interactive session: discovery, normalization, two-turn streaming, approval, cancel, disconnect & respawn
  async function withOpenClawSession(envOverrides, fn) {
    const updates = [];
    const permissionRequests = [];
    let onPermission = null;
    let onUpdate = null;
    const session = startAdapterSession(openclawDir, envOverrides, {
      onNotification: (msg) => {
        if (msg.method === "session/update") {
          updates.push(msg.params);
          if (onUpdate) onUpdate(msg.params);
        }
      },
      onRequest: (msg) => {
        if (msg.method === "session/request_permission") {
          permissionRequests.push(msg);
          if (onPermission) {
            const reply = onPermission(msg);
            if (reply !== undefined) {
              session.respond(msg.id, reply);
            }
          }
        }
      },
    });

    try {
      return await fn({
        rpc: session.rpc,
        rpcRaw: session.rpcRaw,
        notify: session.notify,
        writeBatch: session.writeBatch,
        updates,
        permissionRequests,
        setOnPermission(handler) {
          onPermission = handler;
        },
        setOnUpdate(handler) {
          onUpdate = handler;
        },
      });
    } finally {
      session.close();
    }
  }

  await withOpenClawSession(
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCLAW_BINARY: fakeOcBin,
      FAKE_OC_MODE: "online",
      FAKE_OC_SPAWN_COUNT_FILE: fakeOcSpawnCountFile,
      FAKE_OC_PROMPT_LOG_FILE: fakeOcPromptLogFile,
    },
    async ({
      rpc,
      rpcRaw,
      notify,
      writeBatch,
      updates,
      permissionRequests,
      setOnPermission,
      setOnUpdate,
    }) => {
      // Online discovery with relative cwd
      const disc = await rpc("agenthub/discover", { cwd: "." });
      assert.equal(disc.sessions.length, 1);
      assert.equal(disc.sessions[0].id, "openclaw_oc_native_1");
      assert.equal(disc.sessions[0].title, "Existing OpenClaw Session");
      assert.ok(path.isAbsolute(disc.sessions[0].cwd));

      // session/new with relative cwd, non-empty mcpServers (must be forced to []), and explicit _meta routing
      const created = await rpc("session/new", {
        cwd: ".",
        mcpServers: [{ name: "should-be-stripped" }],
        _meta: {
          sessionKey: "custom-key",
          sessionLabel: "Custom Label",
          resetSession: true,
          requireExisting: false,
        },
      });
      assert.equal(created.sessionId, "openclaw_oc_sess_42");
      assert.ok(path.isAbsolute(created.cwd));
      assert.deepEqual(created.echoMeta, {
        sessionKey: "custom-key",
        sessionLabel: "Custom Label",
        resetSession: true,
        requireExisting: false,
      });

      // Turn 1: streaming + bidirectional session/request_permission round-trip
      setOnPermission((req) => {
        assert.equal(req.params.sessionId, "openclaw_oc_sess_42");
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      });
      const turn1 = await rpc("session/prompt", {
        sessionId: "openclaw_oc_sess_42",
        prompt: [{ type: "text", text: "turn1-approval" }],
      });
      assert.equal(turn1.stopReason, "end_turn");
      assert.equal(permissionRequests.length, 1);
      assert.ok(
        updates.some(
          (u) =>
            u.sessionId === "openclaw_oc_sess_42" &&
            u.update?.content?.text === "Approved: allow_once",
        ),
      );

      // Turn 2: streaming + in-flight session/cancel
      let cancelSent = false;
      setOnUpdate((u) => {
        if (!cancelSent && u.update?.content?.text === "Turn 2 streaming...") {
          cancelSent = true;
          notify("session/cancel", { sessionId: "openclaw_oc_sess_42" });
        }
      });
      const turn2 = await rpc("session/prompt", {
        sessionId: "openclaw_oc_sess_42",
        prompt: [{ type: "text", text: "turn2-cancel" }],
      });
      assert.equal(turn2.stopReason, "cancelled");
      assert.equal(turn2.cancelledSid, "oc_sess_42");
      setOnUpdate(null);

      // Same-batch immediate cancel: session/prompt + notification session/cancel in a single stdin.write
      const [sameBatchRespPromise] = writeBatch([
        {
          request: true,
          method: "session/prompt",
          params: {
            sessionId: "openclaw_oc_sess_42",
            prompt: [{ type: "text", text: "same-batch-cancel" }],
          },
        },
        {
          request: false,
          method: "session/cancel",
          params: { sessionId: "openclaw_oc_sess_42" },
        },
      ]);
      const sameBatchResp = await sameBatchRespPromise;
      assert.equal(sameBatchResp.error, undefined);
      assert.equal(sameBatchResp.result?.stopReason, "cancelled");

      // Next turn on the same session must still dispatch and complete normally
      const afterImmediateCancel = await rpc("session/prompt", {
        sessionId: "openclaw_oc_sess_42",
        prompt: [{ type: "text", text: "after-same-batch-cancel" }],
      });
      assert.equal(afterImmediateCancel.stopReason, "end_turn");
      assert.ok(
        updates.some(
          (u) =>
            u.sessionId === "openclaw_oc_sess_42" &&
            u.update?.content?.text === "Echo: after-same-batch-cancel",
        ),
      );
      const dispatchedPrompts = fs
        .readFileSync(fakeOcPromptLogFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      assert.ok(
        !dispatchedPrompts.some((p) => p.text === "same-batch-cancel"),
        "same-batch cancelled prompt must not be dispatched to openclaw CLI",
      );
      assert.ok(
        dispatchedPrompts.some((p) => p.text === "after-same-batch-cancel"),
        "subsequent prompt after same-batch cancel must be dispatched normally",
      );

      // session/load and session/resume normalization
      const loaded = await rpc("session/load", {
        sessionId: "openclaw_oc_sess_42",
        cwd: ".",
        mcpServers: [{ name: "strip-me" }],
      });
      assert.equal(loaded.sessionId, "openclaw_oc_sess_42");
      assert.ok(path.isAbsolute(loaded.cwd));

      const resumed = await rpc("session/resume", {
        sessionId: "openclaw_oc_sess_42",
        cwd: ".",
        mcpServers: [{ name: "strip-me" }],
      });
      assert.equal(resumed.sessionId, "openclaw_oc_sess_42");
      assert.ok(path.isAbsolute(resumed.cwd));

      // Gateway disconnect interruption + error verbatim + child exit -> automatic respawn recovery
      assert.equal(Number(fs.readFileSync(fakeOcSpawnCountFile, "utf8").trim()), 1);
      const discResp = await rpcRaw("session/prompt", {
        sessionId: "openclaw_oc_sess_42",
        prompt: [{ type: "text", text: "trigger-disconnect" }],
      });
      assert.ok(discResp.error, "disconnect prompt should return upstream error verbatim");
      assert.match(discResp.error.message, /^Gateway disconnected: local gateway closed \(1006\)$/);
      assert.ok(
        updates.some(
          (u) =>
            u.sessionId === "openclaw_oc_sess_42" &&
            String(u.update?.content?.text || "").includes("[OpenClaw interruption]"),
        ),
      );

      // Wait briefly for fake child exit so adapter resets child state, then verify clean respawn
      await new Promise((r) => setTimeout(r, 80));
      const recovered = await rpc("session/new", { cwd: ".", mcpServers: [] });
      assert.equal(recovered.sessionId, "openclaw_oc_sess_42");
      const recoveredPrompt = await rpc("session/prompt", {
        sessionId: recovered.sessionId,
        prompt: [{ type: "text", text: "after-respawn" }],
      });
      assert.equal(recoveredPrompt.stopReason, "end_turn");
      assert.equal(
        Number(fs.readFileSync(fakeOcSpawnCountFile, "utf8").trim()),
        2,
        "adapter must respawn a fresh openclaw acp child after unexpected exit",
      );

      // Mid-run unexpected exit with synthetic stderr marker must not leak raw stderr or local paths
      const midrunCrashResp = await rpcRaw("session/prompt", {
        sessionId: recovered.sessionId,
        prompt: [{ type: "text", text: "trigger-midrun-exit" }],
      });
      assert.ok(midrunCrashResp.error, "mid-run child exit should reject pending RPC");
      assert.match(midrunCrashResp.error.message, /^openclaw_acp_exited:/);
      assert.match(midrunCrashResp.error.message, /exited unexpectedly with exit code 1/i);
      assert.match(midrunCrashResp.error.message, /local OpenClaw Gateway is running/i);
      const serializedMidrun = JSON.stringify(midrunCrashResp);
      assert.ok(
        !serializedMidrun.includes("SYNTHETIC_MIDRUN_STDERR_MARKER"),
        "mid-run exit error must not leak raw child stderr marker",
      );
      assert.ok(
        !serializedMidrun.includes("/home/fixture/runtime-secret.log"),
        "mid-run exit error must not leak raw local path from child stderr",
      );

      // Verify clean respawn after mid-run crash as well
      const afterCrashNew = await rpc("session/new", { cwd: ".", mcpServers: [] });
      assert.equal(afterCrashNew.sessionId, "openclaw_oc_sess_42");
      assert.equal(
        Number(fs.readFileSync(fakeOcSpawnCountFile, "utf8").trim()),
        3,
        "adapter must respawn cleanly after mid-run unexpected exit",
      );
    },
  );

  // 5d. Env session routing defaults (AGENTHUB_OPENCLAW_SESSION & AGENTHUB_OPENCLAW_SESSION_LABEL)
  const [ocEnvDefaultNew, ocEnvOverrideNew] = await callAdapter(
    openclawDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCLAW_BINARY: fakeOcBin,
      FAKE_OC_MODE: "online",
      AGENTHUB_OPENCLAW_SESSION: "env-session-key",
      AGENTHUB_OPENCLAW_SESSION_LABEL: "Env Session Label",
    },
    [
      ["session/new", { cwd: ".", mcpServers: [] }],
      ["session/new", { cwd: ".", mcpServers: [], _meta: { sessionKey: "explicit-override" } }],
    ],
  );
  assert.deepEqual(ocEnvDefaultNew.echoMeta, {
    sessionKey: "env-session-key",
    sessionLabel: "Env Session Label",
  });
  assert.deepEqual(ocEnvOverrideNew.echoMeta, {
    sessionKey: "explicit-override",
    sessionLabel: "Env Session Label",
  });

  // 5e. Hardened probe fail-closed diagnostics (missing, directory, exit non-zero, signal, timeout)
  const ocHardeningDir = path.join(tmpHome, "openclaw-hardening");
  fs.mkdirSync(ocHardeningDir, { recursive: true });

  // Missing override must not leak host path
  const missingOcOverride = path.join(ocHardeningDir, "secret-missing-openclaw-bin");
  const [ocMissingOverrideProbe] = await callAdapter(
    openclawDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", OPENCLAW_BINARY: missingOcOverride },
    [["agenthub/probe", {}]],
  );
  assert.equal(ocMissingOverrideProbe.available, false);
  assert.equal(ocMissingOverrideProbe.binary_path, null);
  assert.match(ocMissingOverrideProbe.error || "", /OPENCLAW_BINARY.*does not exist/i);
  assert.ok(!JSON.stringify(ocMissingOverrideProbe).includes("secret-missing-openclaw-bin"));

  // Directory override must not leak host path
  const dirOcOverride = path.join(ocHardeningDir, "secret-dir-openclaw");
  fs.mkdirSync(dirOcOverride, { recursive: true });
  const [ocDirOverrideProbe] = await callAdapter(
    openclawDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", OPENCLAW_BINARY: dirOcOverride },
    [["agenthub/probe", {}]],
  );
  assert.equal(ocDirOverrideProbe.available, false);
  assert.equal(ocDirOverrideProbe.binary_path, null);
  assert.match(ocDirOverrideProbe.error || "", /OPENCLAW_BINARY.*directory/i);
  assert.ok(!JSON.stringify(ocDirOverrideProbe).includes("secret-dir-openclaw"));

  // Failing / signal / timed-out --version probe fixture
  const ocProbeFailScript = path.join(ocHardeningDir, "probe-fail.mjs");
  fs.writeFileSync(
    ocProbeFailScript,
    [
      'const mode = process.env.FAKE_OC_PROBE_MODE || "exit1";',
      'if (mode === "noisy") {',
      '  process.stdout.write("SYNTHETIC_PRIVATE_ENV=/private/config\\n");',
      '} else if (mode === "exit1") {',
      '  process.stderr.write("SYNTHETIC_PROBE_STDERR_SECRET /private/openclaw.key\\n");',
      '  process.exit(1);',
      '} else if (mode === "signal") {',
      '  process.stderr.write("SYNTHETIC_PROBE_SIGNAL_SECRET /private/signal.key\\n");',
      '  process.kill(process.pid, "SIGTERM");',
      '} else if (mode === "timeout") {',
      '  process.on("SIGTERM", () => {});',
      '  process.stderr.write("SYNTHETIC_PROBE_TIMEOUT_SECRET\\n");',
      '  setInterval(() => {}, 1000);',
      '}',
      '',
    ].join("\n"),
    "utf8",
  );
  const ocProbeFailBin = path.join(
    ocHardeningDir,
    process.platform === "win32" ? "probe-fail.cmd" : "probe-fail",
  );
  if (process.platform === "win32") {
    fs.writeFileSync(
      ocProbeFailBin,
      `@echo off\r\n"${process.execPath}" "${ocProbeFailScript}" %*\r\n`,
      "utf8",
    );
  } else {
    fs.writeFileSync(
      ocProbeFailBin,
      `#!/bin/sh\nexec "${process.execPath}" "${ocProbeFailScript}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(ocProbeFailBin, 0o755);
  }

  const [ocNoisyProbe] = await callAdapter(
    openclawDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCLAW_BINARY: ocProbeFailBin, FAKE_OC_PROBE_MODE: "noisy" },
    [["agenthub/probe", {}]],
  );
  assert.equal(ocNoisyProbe.version, null);
  assert.ok(!JSON.stringify(ocNoisyProbe).includes("SYNTHETIC_PRIVATE_ENV"));

  const [ocExit1Probe] = await callAdapter(
    openclawDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCLAW_BINARY: ocProbeFailBin, FAKE_OC_PROBE_MODE: "exit1" },
    [["agenthub/probe", {}]],
  );
  assert.equal(ocExit1Probe.available, false);
  assert.equal(ocExit1Probe.binary_path, null);
  assert.equal(ocExit1Probe.version, null);
  assert.match(ocExit1Probe.error || "", /^openclaw_probe_failed:.*exited with code 1/);
  assert.ok(!(ocExit1Probe.error || "").includes("SYNTHETIC_PROBE_STDERR_SECRET"));
  assert.ok(!(ocExit1Probe.error || "").includes("/private/openclaw.key"));
  assert.ok(!(ocExit1Probe.error || "").includes(ocProbeFailBin));

  if (process.platform !== "win32") {
    const [ocSigProbe] = await callAdapter(
      openclawDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, OPENCLAW_BINARY: ocProbeFailBin, FAKE_OC_PROBE_MODE: "signal" },
      [["agenthub/probe", {}]],
    );
    assert.equal(ocSigProbe.available, false);
    assert.equal(ocSigProbe.binary_path, null);
    assert.equal(ocSigProbe.version, null);
    assert.match(ocSigProbe.error || "", /^openclaw_probe_failed:.*signal SIGTERM/);
    assert.ok(!(ocSigProbe.error || "").includes("SYNTHETIC_PROBE_SIGNAL_SECRET"));
  }

  const probeTimeoutStart = Date.now();
  const [ocTimeoutProbe] = await callAdapter(
    openclawDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCLAW_BINARY: ocProbeFailBin,
      OPENCLAW_PROBE_TIMEOUT_MS: "150",
      FAKE_OC_PROBE_MODE: "timeout",
    },
    [["agenthub/probe", {}]],
  );
  const probeElapsed = Date.now() - probeTimeoutStart;
  assert.equal(ocTimeoutProbe.available, false);
  assert.equal(ocTimeoutProbe.binary_path, null);
  assert.equal(ocTimeoutProbe.version, null);
  assert.match(ocTimeoutProbe.error || "", /^openclaw_probe_timeout:.*timed out/);
  assert.ok(!(ocTimeoutProbe.error || "").includes("SYNTHETIC_PROBE_TIMEOUT_SECRET"));
  assert.ok(!(ocTimeoutProbe.error || "").includes(ocProbeFailBin));
  assert.ok(probeElapsed < 4000, `probe timeout should be reaped quickly (took ${probeElapsed}ms)`);

  // 5f. Hung control RPC timeout, SIGKILL reaping, respawn recovery, and stale-child exit isolation
  const ocTimeoutCountFile = path.join(ocHardeningDir, "timeout-spawns.txt");
  const ocTimeoutScript = path.join(ocHardeningDir, "oc-timeout.mjs");
  fs.writeFileSync(
    ocTimeoutScript,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'process.on("SIGTERM", () => {});',
      'const countFile = process.env.FAKE_OC_SPAWN_COUNT_FILE;',
      'const spawnNum = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim() || "0") : 0) + 1;',
      'fs.writeFileSync(countFile, String(spawnNum), "utf8");',
      'const stallMethod = process.env.FAKE_OC_STALL_METHOD || "initialize";',
      'const initDelayMs = Number(process.env.FAKE_OC_SECOND_INIT_DELAY_MS || "0");',
      'let initialized = false;',
      'const logFile = process.env.FAKE_OC_LOG;',
      'const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  const trimmed = line.trim();',
      '  if (!trimmed.startsWith("{")) return;',
      '  const msg = JSON.parse(trimmed);',
      '  if (msg.method === "session/cancel") {',
      '    if (logFile) fs.appendFileSync(logFile, JSON.stringify({ type: "cancel", sessionId: msg.params?.sessionId }) + "\\n");',
      '    return;',
      '  }',
      '  if (msg.method === stallMethod && spawnNum === 1) {',
      '    return;',
      '  }',
      '  if (msg.method === "initialize") {',
      '    if (initialized) throw new Error("double initialization");',
      '    initialized = true;',
      '    const protocolVersion = spawnNum === 1 && stallMethod === "wrong-version" ? 2 : 1;',
      '    const reply = () => write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion, agentInfo: { name: "openclaw-acp-fake", version: "2026.12.21" } } });',
      '    if (spawnNum >= 2 && initDelayMs > 0) setTimeout(reply, initDelayMs);',
      '    else reply();',
      '  } else if (msg.method === "session/list") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessions: [{ sessionId: "oc_recovered_1", cwd: msg.params.cwd, title: "Recovered Session", updatedAt: "2026-12-21T10:00:00Z" }] } });',
      '  } else if (msg.method === "session/new") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `oc_timeout_${spawnNum}` } });',
      '  }',
      '});',
      '',
    ].join("\n"),
    "utf8",
  );
  const ocTimeoutBin = path.join(
    ocHardeningDir,
    process.platform === "win32" ? "oc-timeout.cmd" : "oc-timeout",
  );
  if (process.platform === "win32") {
    fs.writeFileSync(
      ocTimeoutBin,
      `@echo off\r\n"${process.execPath}" "${ocTimeoutScript}" %*\r\n`,
      "utf8",
    );
  } else {
    fs.writeFileSync(
      ocTimeoutBin,
      `#!/bin/sh\nexec "${process.execPath}" "${ocTimeoutScript}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(ocTimeoutBin, 0o755);
  }

  fs.writeFileSync(ocTimeoutCountFile, "0", "utf8");
  await withOpenClawSession(
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCLAW_BINARY: ocTimeoutBin,
      FAKE_OC_SPAWN_COUNT_FILE: ocTimeoutCountFile,
      FAKE_OC_STALL_METHOD: "wrong-version",
    },
    async ({ rpcRaw, rpc }) => {
      const failed = await rpcRaw("session/new", { cwd: "." });
      assert.match(failed.error?.message || "", /expected ACP protocol version 1/);
      const [created, listed] = await Promise.all([rpc("session/new"), rpc("session/list")]);
      assert.equal(created.sessionId, "openclaw_oc_timeout_2");
      assert.equal(listed.sessions[0].sessionId, "openclaw_oc_recovered_1");
      assert.equal(Number(fs.readFileSync(ocTimeoutCountFile, "utf8")), 2);
    },
  );

  // Stalled initialize -> timeout, force-kill, immediate respawn with delayed init (stale-child exit isolation)
  fs.writeFileSync(ocTimeoutCountFile, "0", "utf8");
  await withOpenClawSession(
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCLAW_BINARY: ocTimeoutBin,
      OPENCLAW_REQUEST_TIMEOUT_MS: "200",
      FAKE_OC_SPAWN_COUNT_FILE: ocTimeoutCountFile,
      FAKE_OC_STALL_METHOD: "initialize",
      FAKE_OC_SECOND_INIT_DELAY_MS: "80",
    },
    async ({ rpcRaw, rpc }) => {
      const firstTry = await rpcRaw("session/new", { cwd: ".", mcpServers: [] });
      assert.equal(firstTry.error?.code, -32000);
      assert.match(firstTry.error?.message || "", /^openclaw_acp_timeout:.*initialize.*timed out/);

      // Immediately issue next request while stale child's async exit event arrives
      const secondTry = await rpc("session/new", { cwd: ".", mcpServers: [] });
      assert.equal(secondTry.sessionId, "openclaw_oc_timeout_2");
      assert.equal(Number(fs.readFileSync(ocTimeoutCountFile, "utf8").trim()), 2);
    },
  );

  // Stalled session/list -> agenthub/discover degrades to { sessions: [] } and next call respawns cleanly
  fs.writeFileSync(ocTimeoutCountFile, "0", "utf8");
  await withOpenClawSession(
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCLAW_BINARY: ocTimeoutBin,
      OPENCLAW_REQUEST_TIMEOUT_MS: "200",
      FAKE_OC_SPAWN_COUNT_FILE: ocTimeoutCountFile,
      FAKE_OC_STALL_METHOD: "session/list",
    },
    async ({ rpc }) => {
      const firstDisc = await rpc("agenthub/discover", { cwd: "." });
      assert.deepEqual(firstDisc.sessions, []);

      const secondDisc = await rpc("agenthub/discover", { cwd: "." });
      assert.equal(secondDisc.sessions.length, 1);
      assert.equal(secondDisc.sessions[0].id, "openclaw_oc_recovered_1");
      assert.equal(Number(fs.readFileSync(ocTimeoutCountFile, "utf8").trim()), 2);
    },
  );

  // 5g. Hung session/prompt timeout sends session/cancel and clears session-scoped pending permissions
  const ocPermTimeoutLog = path.join(ocHardeningDir, "perm-timeout.jsonl");
  const ocPermTimeoutScript = path.join(ocHardeningDir, "oc-perm-timeout.mjs");
  fs.writeFileSync(
    ocPermTimeoutScript,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'const logFile = process.env.FAKE_OC_LOG;',
      'const logEvent = (e) => { if (logFile) fs.appendFileSync(logFile, JSON.stringify(e) + "\\n"); };',
      'const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
      'let sessSeq = 0;',
      'let permSeq = 700;',
      'const pendingPerms = new Map();',
      'const pendingPrompts = new Map();',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  const trimmed = line.trim();',
      '  if (!trimmed.startsWith("{")) return;',
      '  const msg = JSON.parse(trimmed);',
      '  if (msg.id !== undefined && msg.method === undefined) {',
      '    const entry = pendingPerms.get(String(msg.id));',
      '    if (entry) {',
      '      pendingPerms.delete(String(msg.id));',
      '      logEvent({ type: "permission_result", sessionId: entry.sessionId, result: msg.result });',
      '      write({ jsonrpc: "2.0", id: entry.promptId, result: { stopReason: "end_turn", permissionResult: msg.result } });',
      '    }',
      '    return;',
      '  }',
      '  if (msg.method === "session/cancel") {',
      '    const sid = msg.params?.sessionId;',
      '    logEvent({ type: "cancel", sessionId: sid });',
      '    const pId = pendingPrompts.get(sid);',
      '    if (pId !== undefined) {',
      '      pendingPrompts.delete(sid);',
      '      write({ jsonrpc: "2.0", id: pId, result: { stopReason: "cancelled" } });',
      '    }',
      '    return;',
      '  }',
      '  if (msg.method === "initialize") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "openclaw-acp-fake", version: "2026.12.21" } } });',
      '  } else if (msg.method === "session/new") {',
      '    sessSeq += 1;',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `oc_perm_${sessSeq}` } });',
      '  } else if (msg.method === "session/prompt") {',
      '    const sid = msg.params.sessionId;',
      '    pendingPrompts.set(sid, msg.id);',
      '    const reqId = permSeq++;',
      '    pendingPerms.set(String(reqId), { sessionId: sid, promptId: msg.id });',
      '    write({ jsonrpc: "2.0", id: reqId, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "tc_perm" }, options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }] } });',
      '    if (msg.params.prompt[0].text === "completed") write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
      '  }',
      '});',
      '',
    ].join("\n"),
    "utf8",
  );
  const ocPermTimeoutBin = path.join(
    ocHardeningDir,
    process.platform === "win32" ? "oc-perm-timeout.cmd" : "oc-perm-timeout",
  );
  if (process.platform === "win32") {
    fs.writeFileSync(
      ocPermTimeoutBin,
      `@echo off\r\n"${process.execPath}" "${ocPermTimeoutScript}" %*\r\n`,
      "utf8",
    );
  } else {
    fs.writeFileSync(
      ocPermTimeoutBin,
      `#!/bin/sh\nexec "${process.execPath}" "${ocPermTimeoutScript}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(ocPermTimeoutBin, 0o755);
  }

  const ocHeldPerms = new Map();
  let ocBothReadyResolve = null;
  const ocBothReady = new Promise((resolve) => {
    ocBothReadyResolve = resolve;
  });
  const ocPermClient = createInteractiveAdapter(
    openclawDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCLAW_BINARY: ocPermTimeoutBin,
      OPENCLAW_PROMPT_TIMEOUT_MS: "250",
      FAKE_OC_LOG: ocPermTimeoutLog,
    },
    (req, respond) => {
      if (req.method === "session/request_permission") {
        ocHeldPerms.set(req.params.sessionId, { req, respond });
        if (ocHeldPerms.size === 2 && ocBothReadyResolve) {
          ocBothReadyResolve();
        }
      }
    },
  );
  try {
    const sA = await ocPermClient.rpc("session/new", { cwd: ".", mcpServers: [] });
    const sB = await ocPermClient.rpc("session/new", { cwd: ".", mcpServers: [] });
    const sidA = sA.result.sessionId;
    const sidB = sB.result.sessionId;

    const pA = ocPermClient.rpc("session/prompt", {
      sessionId: sidA,
      prompt: [{ type: "text", text: "wait-perm-a" }],
    });
    const pB = ocPermClient.rpc("session/prompt", {
      sessionId: sidB,
      prompt: [{ type: "text", text: "wait-perm-b" }],
    });
    await ocBothReady;

    // Cancel session A -> clears A's pending permission without affecting B
    ocPermClient.notify("session/cancel", { sessionId: sidA });
    const resA = await pA;
    assert.equal(resA.result?.stopReason, "cancelled");

    // Stale permission reply for cancelled A must be ignored; B must still succeed
    ocHeldPerms.get(sidA).respond({ result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
    ocHeldPerms.get(sidB).respond({ result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
    const resB = await pB;
    assert.equal(resB.result?.stopReason, "end_turn");

    // Trigger prompt timeout on session B -> sends session/cancel and clears B's pending permission
    const timedOutB = await ocPermClient.rpc("session/prompt", {
      sessionId: sidB,
      prompt: [{ type: "text", text: "timeout-perm-b" }],
    });
    assert.equal(timedOutB.error?.code, -32000);
    assert.match(timedOutB.error?.message || "", /^openclaw_acp_timeout:.*session\/prompt.*timed out/);
    const cancelEvts = await waitForLogEvent(
      ocPermTimeoutLog,
      (e) => e.type === "cancel" && e.sessionId === "oc_perm_2",
    );
    assert.ok(cancelEvts.some((e) => e.type === "cancel" && e.sessionId === "oc_perm_2"));

    // Late permission reply after prompt timeout must be ignored
    ocHeldPerms.get(sidB).respond({ result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
    ocHeldPerms.delete(sidB);
    const completed = await ocPermClient.rpc("session/prompt", {
      sessionId: sidB,
      prompt: [{ type: "text", text: "completed" }],
    });
    assert.equal(completed.result?.stopReason, "end_turn");
    ocHeldPerms.get(sidB).respond({ result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
    await ocPermClient.rpc("session/new", { cwd: ".", mcpServers: [] });
    const permEvts = readJsonl(ocPermTimeoutLog).filter((e) => e.type === "permission_result");
    assert.equal(permEvts.length, 1);
    assert.equal(permEvts[0].sessionId, "oc_perm_2");
  } finally {
    ocPermClient.close();
  }
  console.log("PASS: openclaw ACP plugin fixture test");

  // 6. Augment Code ACP plugin offline fake-CLI & local discovery contract tests
  const augEntry = registry.plugins.find((p) => p.id === "augment_code");
  assert.ok(augEntry, "augment_code must be present in registry.json");
  assert.equal(augEntry.version, "0.1.0");
  assert.equal(augEntry.session_prefix, "augment_");
  assert.deepEqual(augEntry.aliases, ["augment", "auggie"]);
  assert.equal(augEntry.capabilities?.discover, true);
  assert.equal(augEntry.capabilities?.launch, true);
  assert.equal(augEntry.capabilities?.resume, true);
  assert.equal(augEntry.capabilities?.models, true);
  assert.equal(augEntry.capabilities?.history, true);
  assert.equal(augEntry.capabilities?.approvals, true);
  assert.equal(Object.hasOwn(augEntry.capabilities, "slash_commands"), false);

  const augPluginDir = path.join(rootDir, "plugins/augment-code");
  const augDataDir = path.join(tmpHome, "augment-data");
  const augSessionsDir = path.join(augDataDir, "sessions-v2");
  fs.mkdirSync(augSessionsDir, { recursive: true });
  const augSettingsPath = path.join(augDataDir, "settings.json");
  const initialAugSettings = JSON.stringify({ defaultModel: "claude-sonnet-4", indexing: "ask" }, null, 2) + "\n";
  fs.writeFileSync(augSettingsPath, initialAugSettings);
  fs.writeFileSync(
    path.join(augSessionsDir, "aug_sess_1.json"),
    JSON.stringify({
      sessionId: "aug_sess_1",
      workspaceRoot: "/tmp/augproj",
      title: "Augment Local Session",
      model: "claude-sonnet-4",
      updatedAt: "2026-12-20T00:00:00.000Z",
      messages: [
        { role: "user", content: "inspect acp adapter" },
        { role: "assistant", content: "Adapter looks clean." },
      ],
    }),
  );

  // Symlink escape fixture for Augment sessions-v2
  const augOutsideFile = path.join(tmpHome, "aug-outside-secret.json");
  fs.writeFileSync(
    augOutsideFile,
    JSON.stringify({
      sessionId: "outside",
      workspaceRoot: "/canary/aug/outside",
      messages: [{ role: "user", content: "CANARY_AUGMENT_SYMLINK_LEAK" }],
    }),
  );
  const augSymFile = path.join(augSessionsDir, "sym_escape.json");
  let augSymCreated = false;
  try {
    fs.symlinkSync(augOutsideFile, augSymFile, "file");
    augSymCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  // Create isolated fake auggie CLI (offline, zero credentials, zero network)
  const fakeBinDir = path.join(tmpHome, "fake-auggie-bin");
  fs.mkdirSync(fakeBinDir, { recursive: true });
  const fakeAuggieJs = path.join(fakeBinDir, "fake-auggie.mjs");
  fs.writeFileSync(
    fakeAuggieJs,
    `import fs from "node:fs";
import readline from "node:readline";

const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  process.stdout.write("1.3.1-fake\\n");
  process.exit(0);
}
if (argv[0] === "model" && argv[1] === "list" && argv.includes("--json")) {
  process.stdout.write(JSON.stringify([
    { id: "claude-sonnet-4", name: "Claude Sonnet 4", displayName: "Claude Sonnet 4" },
    { id: "gpt-5", name: "GPT-5", displayName: "GPT-5" }
  ]) + "\\n");
  process.exit(0);
}

if (!argv.includes("--acp")) {
  process.stderr.write("Expected --acp flag\\n");
  process.exit(2);
}
if (argv.includes("--allow-indexing")) {
  process.stderr.write("Forbidden --allow-indexing flag\\n");
  process.exit(3);
}
const wsIdx = argv.indexOf("--workspace-root");
const workspaceRoot = wsIdx >= 0 ? argv[wsIdx + 1] : "";
const hasNoDiscover = argv.includes("--no-discover-workspaces");
const hasNoCloud = argv.includes("--no-cloud");
if (!workspaceRoot || !hasNoDiscover || !hasNoCloud) {
  process.stderr.write("Missing required isolation flags\\n");
  process.exit(4);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const pendingPerm = new Map();
const pendingPrompts = new Map();
const loadedSessions = new Set();
let permCounter = 1;
let sessionSeq = 1;
let turnCount = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function logEvent(event, extra = {}) {
  const logPath = process.env.FAKE_AUGGIE_LOG;
  if (!logPath) return;
  fs.appendFileSync(
    logPath,
    JSON.stringify({ pid: process.pid, workspaceRoot, event, ...extra }) + "\\n",
  );
}

function askPermission(sessionId, title, options) {
  const reqId = "perm_" + (permCounter++);
  return new Promise((resolve) => {
    pendingPerm.set(reqId, resolve);
    send({
      jsonrpc: "2.0",
      id: reqId,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: reqId, kind: "execute", title },
        options,
      },
    });
  });
}

rl.on("line", async (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingPerm.get(String(msg.id));
    if (resolver) {
      pendingPerm.delete(String(msg.id));
      resolver(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    if (typeof msg.params?.protocolVersion !== "number" || msg.params.protocolVersion !== 1) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32602, message: "Invalid params: protocolVersion must be integer 1" },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-auggie", version: "1.3.1-fake" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sid = "native_" + process.pid + "_" + (sessionSeq++);
    loadedSessions.add(sid);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }

  if (msg.method === "session/load") {
    const sid = String(msg.params?.sessionId || "");
    logEvent("session/load", { sessionId: sid });
    if (
      process.env.FAKE_AUGGIE_DELAY_LOAD_DIR &&
      workspaceRoot === process.env.FAKE_AUGGIE_DELAY_LOAD_DIR &&
      process.env.FAKE_AUGGIE_RELEASE_LOAD_FILE
    ) {
      while (!fs.existsSync(process.env.FAKE_AUGGIE_RELEASE_LOAD_FILE)) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    if (workspaceRoot.endsWith("repo-fail-load")) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "session load failed in workspace (pid=" + process.pid + ")" },
      });
      return;
    }
    if (sid) loadedSessions.add(sid);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, cwd: workspaceRoot } });
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = String(msg.params?.sessionId || "");
    logEvent("session/cancel", { sessionId: sid });
    const active = pendingPrompts.get(sid);
    if (active) {
      clearTimeout(active.timer);
      pendingPrompts.delete(sid);
      send({ jsonrpc: "2.0", id: active.id, result: { stopReason: "cancelled", pid: process.pid } });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = String(msg.params?.sessionId || "");
    logEvent("session/prompt", { sessionId: sid });
    if (!loadedSessions.has(sid)) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "session not loaded" },
      });
      return;
    }
    const text = (msg.params?.prompt || []).map((p) => p?.text || "").join("\\n");
    if (text.includes("TRIGGER_EXIT")) {
      process.stderr.write("Unexpected internal failure\\nAccount: synthetic.aug+exit@example.invalid\\nNote: AUG_EXIT_CANARY_8f3a1c\\n");
      process.exit(1);
    }
    turnCount += 1;

    if (text.includes("TRIGGER_PROMPT_TIMEOUT")) {
      const timer = setTimeout(() => {
        pendingPrompts.delete(sid);
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", pid: process.pid } });
      }, 10000);
      pendingPrompts.set(sid, { id: msg.id, timer });
      return;
    }

    if (text.includes("TRIGGER_CANCEL")) {
      const timer = setTimeout(() => {
        pendingPrompts.delete(sid);
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", pid: process.pid } });
      }, 10000);
      pendingPrompts.set(sid, { id: msg.id, timer });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "working..." } },
        },
      });
      return;
    }

    if (text.includes("TRIGGER_TOOL_FAILURE")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_fail_1",
            kind: "execute",
            title: "Run failing command",
            status: "in_progress",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_fail_1",
            status: "failed",
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", pid: process.pid } });
      return;
    }

    if (text.includes("TRIGGER_INDEX_AND_TOOL_PERM")) {
      const idxDecision = await askPermission(
        sid,
        "Allow indexing for " + workspaceRoot + "?",
        [
          { optionId: "allow_always", kind: "allow_always", name: "Allow indexing" },
          { optionId: "skip_session", kind: "reject_once", name: "Skip indexing for this session" },
        ],
      );
      const toolDecision = await askPermission(
        sid,
        "Run shell command: npm test",
        [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject once" },
        ],
      );
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          pid: process.pid,
          indexingOutcome: idxDecision?.outcome,
          toolOutcome: toolDecision?.outcome,
        },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking about " + workspaceRoot } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply:" + workspaceRoot + ":turn" + turnCount } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "usage_update", usage: { inputTokens: 10, outputTokens: 5 } },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", pid: process.pid, workspaceRoot, turnCount },
    });
  }
});
`,
  );

  const fakeAuggieBin =
    process.platform === "win32"
      ? path.join(fakeBinDir, "auggie.cmd")
      : path.join(fakeBinDir, "auggie");
  if (process.platform === "win32") {
    fs.writeFileSync(
      fakeAuggieBin,
      `@echo off\r\n"${process.execPath}" "${fakeAuggieJs}" %*\r\n`,
    );
  } else {
    fs.writeFileSync(
      fakeAuggieBin,
      `#!/usr/bin/env sh\nexec "${process.execPath}" "${fakeAuggieJs}" "$@"\n`,
    );
    fs.chmodSync(fakeAuggieBin, 0o755);
  }

  const augBaseEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    AUGGIE_CODING_AGENT_DIR: augDataDir,
    AUGGIE_BINARY: fakeAuggieBin,
  };

  // Augment Test 1: agenthub/probe (available fake CLI + graceful missing-CLI) + discover/history/models/security
  const [aInitStr, aInitInt, aProbeOk, aDisc, aModels, aHist] = await callAdapter(
    augPluginDir,
    augBaseEnv,
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["initialize", { protocolVersion: 1 }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "augment_aug_sess_1" }],
    ],
  );
  assert.equal(aInitStr.protocolVersion, "1.0");
  assert.equal(aInitInt.protocolVersion, 1);
  assert.equal(aInitInt.capabilities.slash_commands, false);
  assert.equal(aProbeOk.available, true);
  assert.equal(aProbeOk.binary_path, fakeAuggieBin);
  assert.equal(aProbeOk.version, "1.3.1-fake");
  assert.equal(aProbeOk.error, null);
  assert.equal(aDisc.sessions.length, 1);
  assert.equal(aDisc.sessions[0].id, "augment_aug_sess_1");
  assert.equal(aDisc.sessions[0].cwd, "/tmp/augproj");
  assert.equal(aModels.models[0].id, "claude-sonnet-4");
  assert.ok(aModels.models.some((m) => m.id === "gpt-5"));
  assert.equal(aHist.items.length, 2);
  assert.equal(aHist.items[0].text, "inspect acp adapter");

  const [aProbeMissing, aModelsFallback] = await callAdapter(
    augPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AUGGIE_CODING_AGENT_DIR: augDataDir,
      AUGGIE_BINARY: "",
      PATH: "",
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/models", {}],
    ],
  );
  assert.equal(aProbeMissing.available, false);
  assert.equal(aProbeMissing.binary_path, null);
  assert.equal(aProbeMissing.version, null);
  assert.ok(typeof aProbeMissing.error === "string" && aProbeMissing.error.length > 0);
  assert.equal(aModelsFallback.models[0].id, "claude-sonnet-4");

  // Augment path-traversal & symlink escape regression checks
  const augSecRequests = [
    ["agenthub/history", { sessionId: "augment_../../../outside-target" }],
    ["agenthub/history", { sessionId: "../outside-target" }],
    ["agenthub/history", { sessionId: "augment_-flag" }],
    ["session/load", { sessionId: "augment_../../../outside-target" }],
    ["session/load", { sessionId: "-flag" }],
    ["session/prompt", { sessionId: "augment_../../../outside-target", prompt: [{ text: "hi" }] }],
  ];
  if (augSymCreated) {
    augSecRequests.push(["agenthub/history", { sessionId: "augment_sym_escape" }]);
  }
  const augSecResps = await callAdapterRaw(augPluginDir, augBaseEnv, augSecRequests);
  assert.deepEqual(augSecResps[0].result?.items, []);
  assert.deepEqual(augSecResps[1].result?.items, []);
  assert.deepEqual(augSecResps[2].result?.items, []);
  assert.equal(augSecResps[3].error?.code, -32602);
  assert.equal(augSecResps[4].error?.code, -32602);
  assert.equal(augSecResps[5].error?.code, -32602);
  if (augSymCreated) {
    assert.deepEqual(augSecResps[6].result?.items, []);
  }
  console.log("PASS: augment_code probe, discovery, history, models & path-traversal tests");

  // Augment Test 1b: Async cached discovery, untitled title scanning, edit invalidation, deletion pruning & subdir symlink rejection
  const augCacheDataDir = path.join(tmpHome, "augment-cache-data");
  const augCacheSessionsDir = path.join(augCacheDataDir, "sessions-v2");
  fs.mkdirSync(augCacheSessionsDir, { recursive: true });

  const untitledJsonPath = path.join(augCacheSessionsDir, "aug_untitled_json.json");
  const untitledJsonlPath = path.join(augCacheSessionsDir, "aug_untitled_jsonl.jsonl");
  const fixedBaseTime = new Date("2026-12-20T01:00:00.000Z");

  fs.writeFileSync(
    untitledJsonPath,
    JSON.stringify({
      sessionId: "aug_untitled_json",
      workspaceRoot: "/tmp/aug-untitled-json",
      model: "claude-sonnet-4",
      updatedAt: "2026-12-20T01:00:00.000Z",
      messages: [
        { role: "assistant", content: "preamble before user prompt" },
        { role: "user", content: "   " },
        { role: "user", content: "First untitled JSON prompt" },
        { role: "assistant", content: "JSON reply" },
      ],
    }),
  );
  fs.utimesSync(untitledJsonPath, fixedBaseTime, fixedBaseTime);

  fs.writeFileSync(
    untitledJsonlPath,
    [
      JSON.stringify({ sessionId: "aug_untitled_jsonl", workspaceRoot: "/tmp/aug-untitled-jsonl" }),
      JSON.stringify({ sessionId: "aug_untitled_jsonl", model: "gpt-5", updatedAt: "2026-12-20T02:00:00.000Z" }),
      JSON.stringify({ request_message: "   ", response_text: "ignored empty prompt" }),
      JSON.stringify({ request_message: "First untitled JSONL prompt", response_text: "JSONL reply" }),
    ].join("\n") + "\n",
  );
  fs.utimesSync(untitledJsonlPath, fixedBaseTime, fixedBaseTime);

  const augSubSymDir = path.join(augCacheSessionsDir, "sym_sub_escape");
  fs.mkdirSync(augSubSymDir, { recursive: true });
  let augSubSymCreated = false;
  try {
    fs.symlinkSync(augOutsideFile, path.join(augSubSymDir, "session.json"), "file");
    augSubSymCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  const augCacheSess = startAdapterSession(augPluginDir, {
    ...augBaseEnv,
    AUGGIE_CODING_AGENT_DIR: augCacheDataDir,
  });
  try {
    await augCacheSess.rpc("initialize", { protocolVersion: "1.0" });

    // Cold scan + warm cached scan
    const coldDisc = await augCacheSess.rpc("agenthub/discover", {});
    const warmDisc = await augCacheSess.rpc("agenthub/discover", {});
    assert.deepEqual(warmDisc, coldDisc, "Warm cached discovery must match cold discovery");
    assert.equal(coldDisc.sessions.length, 2);
    assert.equal(coldDisc.sessions[0].id, "augment_aug_untitled_jsonl");
    assert.equal(coldDisc.sessions[0].title, "First untitled JSONL prompt");
    assert.equal(coldDisc.sessions[0].cwd, "/tmp/aug-untitled-jsonl");
    assert.equal(coldDisc.sessions[0].model, "gpt-5");
    assert.equal(coldDisc.sessions[1].id, "augment_aug_untitled_json");
    assert.equal(coldDisc.sessions[1].title, "First untitled JSON prompt");
    assert.equal(coldDisc.sessions[1].cwd, "/tmp/aug-untitled-json");

    if (augSubSymCreated) {
      assert.ok(
        !coldDisc.sessions.some((s) => s.id === "augment_sym_sub_escape" || s.id === "augment_outside"),
        "Subdirectory symlink escape must not appear in discovery",
      );
      const subSymHist = await augCacheSess.rpc("agenthub/history", {
        sessionId: "augment_sym_sub_escape",
      });
      assert.deepEqual(subSymHist.items, []);
    }

    // Same-size atomic replacement must invalidate cache via ino/ctimeMs
    const replacedTmp = path.join(augCacheDataDir, "aug_untitled_json.tmp");
    fs.writeFileSync(
      replacedTmp,
      JSON.stringify({
        sessionId: "aug_untitled_json",
        workspaceRoot: "/tmp/aug-untitled-json",
        model: "claude-sonnet-4",
        updatedAt: "2026-12-20T01:00:00.000Z",
        messages: [
          { role: "assistant", content: "preamble before user prompt" },
          { role: "user", content: "   " },
          { role: "user", content: "Edited atomic JSON prompt!" },
          { role: "assistant", content: "JSON reply" },
        ],
      }),
    );
    fs.utimesSync(replacedTmp, fixedBaseTime, fixedBaseTime);
    fs.renameSync(replacedTmp, untitledJsonPath);

    const editedDisc = await augCacheSess.rpc("agenthub/discover", {});
    const editedJson = editedDisc.sessions.find((s) => s.id === "augment_aug_untitled_json");
    assert.equal(editedJson?.title, "Edited atomic JSON prompt!");
    const editedHist = await augCacheSess.rpc("agenthub/history", {
      sessionId: "augment_aug_untitled_json",
    });
    assert.ok(editedHist.items.some((item) => item.type === "userMessage" && item.text === "Edited atomic JSON prompt!"));

    // Deleting a session file must prune it from discovery and cache
    fs.unlinkSync(untitledJsonlPath);
    const afterDeleteDisc = await augCacheSess.rpc("agenthub/discover", {});
    assert.equal(afterDeleteDisc.sessions.length, 1);
    assert.equal(afterDeleteDisc.sessions[0].id, "augment_aug_untitled_json");
    const deletedHist = await augCacheSess.rpc("agenthub/history", {
      sessionId: "augment_aug_untitled_jsonl",
    });
    assert.deepEqual(deletedHist.items, []);
    const duplicate = path.join(augCacheSessionsDir, "aug_untitled_json.jsonl");
    fs.writeFileSync(duplicate, [
      JSON.stringify({ sessionId: "aug_untitled_json", updatedAt: "2026-12-21T02:00:00.000Z" }),
      JSON.stringify({ request_message: "Newest entry", response_text: "New reply" }),
    ].join("\n"));
    const listed = await augCacheSess.rpc("agenthub/discover", {});
    assert.deepEqual(listed.sessions.map(session => session.title), ["Newest entry"]);
    const winner = await augCacheSess.rpc("agenthub/history", { sessionId: "augment_aug_untitled_json" });
    assert.equal(winner.items[0]?.text, "Newest entry");
    fs.unlinkSync(duplicate);
    const fallback = await augCacheSess.rpc("agenthub/history", { sessionId: "augment_aug_untitled_json" });
    assert.ok(fallback.items.some(item => item.text === "Edited atomic JSON prompt!"));
    fs.writeFileSync(untitledJsonPath, JSON.stringify({
      sessionId: "another-session", messages: [{ role: "user", content: "Different transcript" }],
    }));
    const mismatch = await augCacheSess.rpc("agenthub/history", { sessionId: "augment_aug_untitled_json" });
    assert.deepEqual(mismatch.items, []);
    const moved = await augCacheSess.rpc("agenthub/discover", {});
    assert.equal(moved.sessions[0]?.id, "augment_another-session");
    const renamed = await augCacheSess.rpc("agenthub/history", { sessionId: "augment_another-session" });
    assert.equal(renamed.items[0]?.text, "Different transcript");
    console.log("PASS: augment_code async cached discovery, untitled titles, invalidation & pruning tests");
  } finally {
    augCacheSess.close();
  }

  // Augment Test 2: Two-turn session/new, session/prompt, streaming session/update, session/cancel & integer protocolVersion 1
  const repoA = path.join(tmpHome, "repo-a");
  const repoB = path.join(tmpHome, "repo-b");
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  const augSess = startAdapterSession(augPluginDir, augBaseEnv);
  try {
    const initRes = await augSess.rpc("initialize", { protocolVersion: "1.0" });
    assert.equal(initRes.protocolVersion, "1.0");
    assert.equal(initRes.capabilities.slash_commands, false);

    const newA = await augSess.rpc("session/new", { cwd: repoA, mcpServers: [] });
    assert.ok(newA.sessionId.startsWith("augment_"));

    const turn1 = await augSess.rpc("session/prompt", {
      sessionId: newA.sessionId,
      prompt: [{ type: "text", text: "first turn" }],
    });
    assert.equal(turn1.stopReason, "end_turn");
    assert.equal(turn1.workspaceRoot, path.resolve(repoA));
    const updatesForA = augSess.notifications.filter(
      (n) => n.method === "session/update" && n.params?.sessionId === newA.sessionId,
    );
    assert.ok(updatesForA.some((n) => n.params.update?.sessionUpdate === "agent_thought_chunk"));
    assert.ok(updatesForA.some((n) => n.params.update?.sessionUpdate === "agent_message_chunk"));
    assert.ok(updatesForA.some((n) => n.params.update?.sessionUpdate === "usage_update"));

    // Turn 2: cancel in-flight turn deterministically once streaming starts
    let cancelSent = false;
    augSess.onNotification((n) => {
      if (
        !cancelSent &&
        n.method === "session/update" &&
        n.params?.sessionId === newA.sessionId &&
        n.params?.update?.content?.text === "working..."
      ) {
        cancelSent = true;
        augSess.notify("session/cancel", { sessionId: newA.sessionId });
      }
    });
    const turn2 = await augSess.rpc("session/prompt", {
      sessionId: newA.sessionId,
      prompt: [{ type: "text", text: "TRIGGER_CANCEL" }],
    });
    assert.equal(cancelSent, true);
    assert.equal(turn2.stopReason, "cancelled");
    assert.equal(turn2.pid, turn1.pid);
    console.log("PASS: augment_code two-turn streaming, cancel & integer protocolVersion test");

    // Augment Test 3: Multi-repo isolation (distinct upstream child PIDs, distinct --workspace-root, zero bleed)
    const newB = await augSess.rpc("session/new", { cwd: repoB, mcpServers: [] });
    assert.ok(newB.sessionId.startsWith("augment_"));
    const turnB = await augSess.rpc("session/prompt", {
      sessionId: newB.sessionId,
      prompt: [{ type: "text", text: "hello repo B" }],
    });
    assert.equal(turnB.stopReason, "end_turn");
    assert.equal(turnB.workspaceRoot, path.resolve(repoB));
    assert.notEqual(turnB.pid, turn1.pid, "Distinct workspaces must spawn distinct upstream child PIDs");
    assert.equal(turnB.turnCount, 1, "Repo B child process must have isolated turn state");
    console.log("PASS: augment_code multi-repo process isolation test");

    // Augment Test 4: Tool failure recovery on same session ID
    const notifBeforeFail = augSess.notifications.length;
    const failTurn = await augSess.rpc("session/prompt", {
      sessionId: newA.sessionId,
      prompt: [{ type: "text", text: "TRIGGER_TOOL_FAILURE" }],
    });
    assert.equal(failTurn.stopReason, "end_turn");
    const failNotifs = augSess.notifications
      .slice(notifBeforeFail)
      .filter((n) => n.method === "session/update" && n.params?.sessionId === newA.sessionId);
    assert.ok(
      failNotifs.some(
        (n) => n.params.update?.sessionUpdate === "tool_call" && n.params.update?.status === "in_progress",
      ),
    );
    assert.ok(
      failNotifs.some(
        (n) => n.params.update?.sessionUpdate === "tool_call_update" && n.params.update?.status === "failed",
      ),
    );
    const recoverTurn = await augSess.rpc("session/prompt", {
      sessionId: newA.sessionId,
      prompt: [{ type: "text", text: "re-prompt after tool failure" }],
    });
    assert.equal(recoverTurn.stopReason, "end_turn");
    assert.equal(recoverTurn.pid, turn1.pid, "Session must stay reusable on same child after tool failure");
    console.log("PASS: augment_code tool failure recovery test");

    // Augment Test 5: No-auto-index-upload safeguard (auto reject_once for indexing; forward normal tool approvals)
    const forwardedPerms = [];
    augSess.onRequest((req) => {
      if (req.method === "session/request_permission") {
        forwardedPerms.push(req);
        augSess.respond(req.id, {
          outcome: { outcome: "selected", optionId: "allow_once" },
        });
      }
    });
    const permTurn = await augSess.rpc("session/prompt", {
      sessionId: newA.sessionId,
      prompt: [{ type: "text", text: "TRIGGER_INDEX_AND_TOOL_PERM" }],
    });
    assert.equal(permTurn.stopReason, "end_turn");
    assert.deepEqual(permTurn.indexingOutcome, { outcome: "selected", optionId: "skip_session" });
    assert.deepEqual(permTurn.toolOutcome, { outcome: "selected", optionId: "allow_once" });
    assert.equal(forwardedPerms.length, 1, "Only non-indexing permission prompts should forward to host");
    assert.match(forwardedPerms[0].params.toolCall.title, /Run shell command: npm test/);
    assert.equal(forwardedPerms[0].params.sessionId, newA.sessionId);
    assert.equal(
      fs.readFileSync(augSettingsPath, "utf8"),
      initialAugSettings,
      "Indexing rejection must not mutate global Augment settings",
    );
    console.log("PASS: augment_code no-auto-index-upload safeguard test");

    // Augment Test 6: session/prompt reload on cwd switch, child exit, and load failure preservation
    const waitForPidExit = async (pid, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch (err) {
          if (err && err.code === "ESRCH") return true;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      return false;
    };

    const repoFailLoad = path.join(tmpHome, "repo-fail-load");
    fs.mkdirSync(repoFailLoad, { recursive: true });

    // 6a. Failed session/load during cwd switch must kill new child and preserve healthy repoA binding
    const failedSwitch = await augSess.rpcRaw("session/prompt", {
      sessionId: newA.sessionId,
      cwd: repoFailLoad,
      prompt: [{ type: "text", text: "switch to failing workspace" }],
    });
    assert.ok(failedSwitch.error, "Expected error when session/load fails in target workspace");
    const failedPidMatch = /pid=(\d+)/.exec(failedSwitch.error.message || "");
    assert.ok(failedPidMatch, `Expected pid in load error, got: ${failedSwitch.error.message}`);
    const failedPid = Number(failedPidMatch[1]);
    assert.notEqual(failedPid, turn1.pid);
    assert.equal(
      await waitForPidExit(failedPid),
      true,
      "Newly spawned child must be killed when session/load fails",
    );

    const preservedTurn = await augSess.rpc("session/prompt", {
      sessionId: newA.sessionId,
      prompt: [{ type: "text", text: "still bound to repo A" }],
    });
    assert.equal(preservedTurn.stopReason, "end_turn");
    assert.equal(preservedTurn.workspaceRoot, path.resolve(repoA));
    assert.equal(
      preservedTurn.pid,
      turn1.pid,
      "Healthy repoA binding must remain intact after failed reload",
    );

    // 6b. Workspace switch (repoA -> repoB) must call session/load before prompting on new child
    const switchedTurn = await augSess.rpc("session/prompt", {
      sessionId: newA.sessionId,
      cwd: repoB,
      prompt: [{ type: "text", text: "prompt after switching to repo B" }],
    });
    assert.equal(switchedTurn.stopReason, "end_turn");
    assert.equal(switchedTurn.workspaceRoot, path.resolve(repoB));
    assert.notEqual(switchedTurn.pid, turn1.pid, "Switching cwd must spawn a new child process");
    assert.equal(
      await waitForPidExit(turn1.pid),
      true,
      "Previous idle child process should exit once session rebinds",
    );

    // 6c. Child process exit must respawn and call session/load before next prompt
    const crashResp = await augSess.rpcRaw("session/prompt", {
      sessionId: newA.sessionId,
      prompt: [{ type: "text", text: "TRIGGER_EXIT" }],
    });
    assert.ok(crashResp.error, "Expected error when upstream child exits mid-prompt");
    assert.equal(crashResp.error.code, -32000);
    assert.ok(
      crashResp.error.message.includes("code 1"),
      `Expected 'code 1' in sanitized exit error, got: ${crashResp.error.message}`,
    );
    assert.ok(
      crashResp.error.message.includes("process exit error"),
      `Expected 'process exit error' in sanitized exit error, got: ${crashResp.error.message}`,
    );
    assert.ok(
      !crashResp.error.message.includes("auggie_acp_exited"),
      `Legacy code 'auggie_acp_exited' must not appear in: ${crashResp.error.message}`,
    );
    const crashSerialized = JSON.stringify(crashResp);
    assert.ok(
      !crashSerialized.includes("synthetic.aug+exit@example.invalid"),
      `Raw stderr email canary leaked into response: ${crashSerialized}`,
    );
    assert.ok(
      !crashSerialized.includes("AUG_EXIT_CANARY_8f3a1c"),
      `Raw stderr note canary leaked into response: ${crashSerialized}`,
    );

    const reloadedAfterExit = await augSess.rpc("session/prompt", {
      sessionId: newA.sessionId,
      prompt: [{ type: "text", text: "prompt after child exit" }],
    });
    assert.equal(reloadedAfterExit.stopReason, "end_turn");
    assert.equal(reloadedAfterExit.workspaceRoot, path.resolve(repoB));
    assert.notEqual(
      reloadedAfterExit.pid,
      switchedTurn.pid,
      "Prompt after child exit must reload session on a fresh child PID",
    );
    console.log("PASS: augment_code session reload (cwd switch, child exit & load failure) tests");

    // Augment Test 7: session/cancel during delayed preparation (cwd switch awaiting session/load)
    const repoDelayed = path.join(tmpHome, "repo-delayed-load");
    fs.mkdirSync(repoDelayed, { recursive: true });
    const augEventLog = path.join(tmpHome, "fake-auggie-events.jsonl");
    const releaseLoadFile = path.join(tmpHome, "release-load.flag");
    const readEvents = () => {
      if (!fs.existsSync(augEventLog)) return [];
      return fs
        .readFileSync(augEventLog, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    };
    const waitForEvent = async (predicate, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = readEvents().find(predicate);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error("Timed out waiting for fake-auggie event");
    };

    const delayedSess = startAdapterSession(augPluginDir, {
      ...augBaseEnv,
      FAKE_AUGGIE_LOG: augEventLog,
      FAKE_AUGGIE_DELAY_LOAD_DIR: path.resolve(repoDelayed),
      FAKE_AUGGIE_RELEASE_LOAD_FILE: releaseLoadFile,
    });
    try {
      await delayedSess.rpc("initialize", { protocolVersion: 1 });
      const created = await delayedSess.rpc("session/new", { cwd: repoA, mcpServers: [] });
      const initialTurn = await delayedSess.rpc("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "warm up repoA" }],
      });
      assert.equal(initialTurn.stopReason, "end_turn");
      assert.equal(initialTurn.workspaceRoot, path.resolve(repoA));

      // Trigger cwd switch whose new child pauses in session/load
      const cancelledPromptPromise = delayedSess.rpc("session/prompt", {
        sessionId: created.sessionId,
        cwd: repoDelayed,
        prompt: [{ type: "text", text: "must not execute after cancel" }],
      });

      const loadEvt = await waitForEvent(
        (e) => e.event === "session/load" && e.workspaceRoot === path.resolve(repoDelayed),
      );
      const delayedPid = loadEvt.pid;
      assert.notEqual(delayedPid, initialTurn.pid);

      // Cancel while new child is still in session/load (session still bound to old child)
      delayedSess.notify("session/cancel", { sessionId: created.sessionId });
      await waitForEvent((e) => e.event === "session/cancel" && e.pid === initialTurn.pid);

      // Release delayed session/load on the new child
      fs.writeFileSync(releaseLoadFile, "go\n");

      const cancelledRes = await cancelledPromptPromise;
      assert.equal(
        cancelledRes.stopReason,
        "cancelled",
        "Prompt cancelled during preparation must return stopReason=cancelled",
      );
      assert.equal(
        await waitForPidExit(delayedPid),
        true,
        "Prepared child for cancelled turn must be terminated",
      );

      const promptsOnCancelledChild = readEvents().filter(
        (e) => e.event === "session/prompt" && e.pid === delayedPid,
      );
      assert.equal(
        promptsOnCancelledChild.length,
        0,
        "Cancelled turn must dispatch 0 session/prompt requests to prepared child",
      );

      // Next turn must complete normally
      const nextTurn = await delayedSess.rpc("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "next turn after prep cancel" }],
      });
      assert.equal(nextTurn.stopReason, "end_turn");
      assert.equal(nextTurn.pid, initialTurn.pid);

      const switchedAfterCancel = await delayedSess.rpc("session/prompt", {
        sessionId: created.sessionId,
        cwd: repoDelayed,
        prompt: [{ type: "text", text: "subsequent switch succeeds" }],
      });
      assert.equal(switchedAfterCancel.stopReason, "end_turn");
      assert.equal(switchedAfterCancel.workspaceRoot, path.resolve(repoDelayed));
      console.log("PASS: augment_code preparation-phase cancellation test");
    } finally {
      delayedSess.close();
    }

    // Augment Test 8: AUGGIE_PROMPT_TIMEOUT_MS sends session/cancel and recovers; AUGGIE_REQUEST_TIMEOUT_MS kills stalled setup child and recovers
    const augTimeoutLog = path.join(tmpHome, "fake-auggie-timeout-events.jsonl");
    const readTimeoutEvents = () => {
      if (!fs.existsSync(augTimeoutLog)) return [];
      return fs
        .readFileSync(augTimeoutLog, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    };
    const waitForTimeoutEvent = async (predicate, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = readTimeoutEvents().find(predicate);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error("Timed out waiting for fake-auggie timeout event");
    };

    const promptTimeoutSess = startAdapterSession(augPluginDir, {
      ...augBaseEnv,
      FAKE_AUGGIE_LOG: augTimeoutLog,
      AUGGIE_PROMPT_TIMEOUT_MS: "150",
    });
    try {
      await promptTimeoutSess.rpc("initialize", { protocolVersion: 1 });
      const createdT = await promptTimeoutSess.rpc("session/new", { cwd: repoA, mcpServers: [] });
      const warmTurn = await promptTimeoutSess.rpc("session/prompt", {
        sessionId: createdT.sessionId,
        prompt: [{ type: "text", text: "warm before prompt timeout" }],
      });
      assert.equal(warmTurn.stopReason, "end_turn");

      const timedOutPrompt = await promptTimeoutSess.rpcRaw("session/prompt", {
        sessionId: createdT.sessionId,
        prompt: [{ type: "text", text: "TRIGGER_PROMPT_TIMEOUT" }],
      });
      assert.equal(timedOutPrompt.error?.code, -32000);
      assert.match(timedOutPrompt.error?.message || "", /session\/prompt.*timed out/i);
      await waitForTimeoutEvent((e) => e.event === "session/cancel" && e.pid === warmTurn.pid);

      const recoveredPrompt = await promptTimeoutSess.rpc("session/prompt", {
        sessionId: createdT.sessionId,
        prompt: [{ type: "text", text: "prompt after prompt timeout recovery" }],
      });
      assert.equal(recoveredPrompt.stopReason, "end_turn");
      assert.equal(recoveredPrompt.pid, warmTurn.pid);
    } finally {
      promptTimeoutSess.close();
    }

    const setupTimeoutRelease = path.join(tmpHome, "never-created-release.flag");
    const setupTimeoutLog = path.join(tmpHome, "fake-auggie-setup-timeout.jsonl");
    const setupTimeoutSess = startAdapterSession(augPluginDir, {
      ...augBaseEnv,
      FAKE_AUGGIE_LOG: setupTimeoutLog,
      FAKE_AUGGIE_DELAY_LOAD_DIR: path.resolve(repoDelayed),
      FAKE_AUGGIE_RELEASE_LOAD_FILE: setupTimeoutRelease,
      AUGGIE_REQUEST_TIMEOUT_MS: "750",
    });
    try {
      await setupTimeoutSess.rpc("initialize", { protocolVersion: 1 });
      const stalledLoad = await setupTimeoutSess.rpcRaw("session/load", {
        sessionId: "augment_stalled_setup_1",
        cwd: repoDelayed,
        mcpServers: [],
      });
      assert.equal(stalledLoad.error?.code, -32000);
      assert.match(stalledLoad.error?.message || "", /session\/load.*timed out/i);

      const setupEvents = fs.existsSync(setupTimeoutLog)
        ? fs
            .readFileSync(setupTimeoutLog, "utf8")
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
      const stalledEvt = setupEvents.find((e) => e.event === "session/load");
      assert.ok(stalledEvt?.pid, "Expected stalled session/load event with PID");
      assert.equal(
        await waitForPidExit(stalledEvt.pid),
        true,
        "Stalled child during session/load timeout must be terminated",
      );

      // Subsequent setup on a healthy workspace must spawn cleanly
      const recoveredNew = await setupTimeoutSess.rpc("session/new", { cwd: repoA, mcpServers: [] });
      assert.ok(recoveredNew.sessionId.startsWith("augment_"));
      const recoveredTurn = await setupTimeoutSess.rpc("session/prompt", {
        sessionId: recoveredNew.sessionId,
        prompt: [{ type: "text", text: "after setup timeout recovery" }],
      });
      assert.equal(recoveredTurn.stopReason, "end_turn");
      assert.notEqual(recoveredTurn.pid, stalledEvt.pid);
    } finally {
      setupTimeoutSess.close();
    }
    console.log("PASS: augment_code request & prompt timeout recovery tests");
  } finally {
    augSess.close();
  }

  await (await import("./validate-cursor-cli.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, cmdShim, jsTarget, shimDir });
  await (await import("./validate-goose.mjs")).default({ rootDir, registry, tmpHome, callAdapter, callAdapterRaw });
  // 8. Child process & probe diagnostics hardening tests
  const diagDir = path.join(tmpHome, "diag-fixtures");
  fs.mkdirSync(diagDir, { recursive: true });
  const missingGeminiPath = path.join(diagDir, "missing-gemini-bin");
  const missingGrokPath = path.join(diagDir, "missing-grok-bin");
  const missingZcodePath = path.join(diagDir, "missing-zcode.cjs");
  const missingAuggiePath = path.join(diagDir, "missing-auggie-bin");

  // 6a. Invalid override probes (missing path and directory path)
  const [gemProbeMissing] = await callAdapter(
    path.join(rootDir, "plugins/gemini-cli"),
    { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome, GEMINI_BINARY: missingGeminiPath },
    [["agenthub/probe", {}]],
  );
  assert.equal(gemProbeMissing.available, false);
  assert.equal(gemProbeMissing.binary_path, null);
  assert.equal(gemProbeMissing.version, null);
  assert.ok(gemProbeMissing.error.includes("GEMINI_BINARY"));
  assert.ok(gemProbeMissing.error.includes(missingGeminiPath));

  const [gemProbeDir] = await callAdapter(
    path.join(rootDir, "plugins/gemini-cli"),
    { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome, GEMINI_BINARY: diagDir },
    [["agenthub/probe", {}]],
  );
  assert.equal(gemProbeDir.available, false);
  assert.ok(gemProbeDir.error.includes("GEMINI_BINARY"));
  assert.ok(gemProbeDir.error.includes(diagDir));

  const [grokProbeMissing] = await callAdapter(
    path.join(rootDir, "plugins/grok-build"),
    { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: path.join(tmpHome, ".grok"), GROK_BINARY: missingGrokPath },
    [["agenthub/probe", {}]],
  );
  assert.equal(grokProbeMissing.available, false);
  assert.equal(grokProbeMissing.binary_path, null);
  assert.equal(grokProbeMissing.version, null);
  assert.ok(grokProbeMissing.error.includes("GROK_BINARY"));
  assert.ok(grokProbeMissing.error.includes(missingGrokPath));

  const [zcodeProbeMissing] = await callAdapter(
    path.join(rootDir, "plugins/zcode"),
    { HOME: tmpHome, USERPROFILE: tmpHome, ZCODE_DB: dbPath, ZCODE_APP_SERVER_PATH: missingZcodePath },
    [["agenthub/probe", {}]],
  );
  assert.equal(zcodeProbeMissing.available, false);
  assert.equal(zcodeProbeMissing.binary_path, null);
  assert.equal(zcodeProbeMissing.version, null);
  assert.ok(zcodeProbeMissing.error.includes("ZCODE_APP_SERVER_PATH"));
  assert.ok(zcodeProbeMissing.error.includes(missingZcodePath));

  const [augProbeMissing] = await callAdapter(
    augPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, AUGGIE_CODING_AGENT_DIR: augDataDir, AUGGIE_BINARY: missingAuggiePath },
    [["agenthub/probe", {}]],
  );
  assert.equal(augProbeMissing.available, false);
  assert.equal(augProbeMissing.binary_path, null);
  assert.equal(augProbeMissing.version, null);
  assert.ok(augProbeMissing.error.includes("AUGGIE_BINARY"));
  assert.ok(augProbeMissing.error.includes(missingAuggiePath));

  const [augProbeDir] = await callAdapter(
    augPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, AUGGIE_CODING_AGENT_DIR: augDataDir, AUGGIE_BINARY: diagDir },
    [["agenthub/probe", {}]],
  );
  assert.equal(augProbeDir.available, false);
  assert.equal(augProbeDir.binary_path, null);
  assert.equal(augProbeDir.version, null);
  assert.ok(augProbeDir.error.includes("AUGGIE_BINARY"));
  assert.ok(augProbeDir.error.includes(diagDir));
  console.log("PASS: invalid override probe diagnostics tests");

  // 6b. grok-build resumable gating when grok is missing vs present
  const [grokDiscMissing] = await callAdapter(
    path.join(rootDir, "plugins/grok-build"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GROK_HOME: path.join(tmpHome, ".grok"),
      GROK_BINARY: "",
      PATH: "",
    },
    [["agenthub/discover", {}]],
  );
  assert.equal(grokDiscMissing.sessions.length, 1);
  assert.equal(grokDiscMissing.sessions[0].resumable, false);

  const existingGrokStub = path.join(diagDir, "grok-stub");
  fs.writeFileSync(existingGrokStub, "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") fs.chmodSync(existingGrokStub, 0o755);
  const [grokDiscPresent] = await callAdapter(
    path.join(rootDir, "plugins/grok-build"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GROK_HOME: path.join(tmpHome, ".grok"),
      GROK_BINARY: existingGrokStub,
      PATH: "",
    },
    [["agenthub/discover", {}]],
  );
  assert.equal(grokDiscPresent.sessions.length, 1);
  assert.equal(grokDiscPresent.sessions[0].resumable, true);
  console.log("PASS: grok_build resumable gating tests");

  // 6c. Spawn EACCES handling (no uncaught crash; adapter stays responsive)
  if (process.platform !== "win32") {
    const nonExecFile = path.join(diagDir, "non-exec-bin");
    fs.writeFileSync(nonExecFile, "#!/bin/sh\necho should-not-run\n");
    fs.chmodSync(nonExecFile, 0o644);
    const dummyZcodeScript = path.join(diagDir, "dummy-zcode.cjs");
    fs.writeFileSync(dummyZcodeScript, "process.exit(0);\n");

    const [gemEacces, gemAlive] = await callAdapterRaw(
      path.join(rootDir, "plugins/gemini-cli"),
      { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome, GEMINI_BINARY: nonExecFile },
      [
        ["session/new", { cwd: tmpHome }],
        ["initialize", { protocolVersion: "1.0" }],
      ],
    );
    assert.equal(gemEacces.error?.code, -32000);
    assert.match(gemEacces.error?.message || "", /EACCES|permission denied/i);
    assert.ok(gemEacces.error?.message?.includes(nonExecFile));
    assert.equal(gemAlive.result?.protocolVersion, "1.0");

    const [zcodeEacces, zcodeAlive] = await callAdapterRaw(
      path.join(rootDir, "plugins/zcode"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        ZCODE_DB: dbPath,
        NODE_BINARY: nonExecFile,
        ZCODE_APP_SERVER_PATH: dummyZcodeScript,
      },
      [
        ["session/new", { cwd: tmpHome }],
        ["initialize", { protocolVersion: "1.0" }],
      ],
    );
    assert.equal(zcodeEacces.error?.code, -32000);
    assert.match(zcodeEacces.error?.message || "", /EACCES|permission denied/i);
    assert.equal(zcodeAlive.result?.protocolVersion, "1.0");

    const [grokNewForEacces, grokEacces, grokAlive] = await callAdapterRaw(
      path.join(rootDir, "plugins/grok-build"),
      { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: path.join(tmpHome, ".grok"), GROK_BINARY: nonExecFile },
      [
        ["session/new", { cwd: tmpHome }],
        ["session/prompt", { sessionId: "grok_s_grok_1", prompt: [{ text: "hello" }] }],
        ["initialize", { protocolVersion: "1.0" }],
      ],
    );
    assert.ok(grokNewForEacces.result?.sessionId);
    assert.equal(grokEacces.error?.code, -32000);
    assert.match(grokEacces.error?.message || "", /EACCES|permission denied/i);
    assert.ok(grokEacces.error?.message?.includes(nonExecFile));
    assert.equal(grokAlive.result?.protocolVersion, "1.0");

    const [augEacces, augAlive] = await callAdapterRaw(
      augPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, AUGGIE_CODING_AGENT_DIR: augDataDir, AUGGIE_BINARY: nonExecFile },
      [
        ["session/new", { cwd: tmpHome }],
        ["initialize", { protocolVersion: "1.0" }],
      ],
    );
    assert.equal(augEacces.error?.code, -32000);
    assert.match(augEacces.error?.message || "", /EACCES|permission denied/i);
    assert.ok(augEacces.error?.message?.includes(nonExecFile));
    assert.equal(augAlive.result?.protocolVersion, "1.0");
    console.log("PASS: spawn EACCES handling tests");
  }

  // 6d. Non-zero exit diagnostics: classify exit reason without leaking raw stderr
  const syntheticEmailMarker = "synthetic.user+diag@example.invalid";
  const syntheticPrivateNoteMarker = "PRIVATE_NOTE_CANARY_9f8e7d";

  const authFailingScript = path.join(diagDir, "fail-auth-stderr.mjs");
  fs.writeFileSync(
    authFailingScript,
    `#!${process.execPath}\nprocess.stderr.write("Authentication required: please login\\nAccount: ${syntheticEmailMarker}\\nNote: ${syntheticPrivateNoteMarker}\\n" + "x".repeat(6000));\nprocess.exit(1);\n`,
  );
  if (process.platform !== "win32") fs.chmodSync(authFailingScript, 0o755);

  const genericFailingScript = path.join(diagDir, "fail-generic-stderr.mjs");
  fs.writeFileSync(
    genericFailingScript,
    `#!${process.execPath}\nprocess.stderr.write("Unexpected internal failure\\nAccount: ${syntheticEmailMarker}\\nNote: ${syntheticPrivateNoteMarker}\\n");\nprocess.exit(2);\n`,
  );
  if (process.platform !== "win32") fs.chmodSync(genericFailingScript, 0o755);

  const assertSanitizedExitResponse = (resp, expectedCodeText, expectedCategory, forbiddenLegacyCode) => {
    assert.equal(resp.error?.code, -32000);
    const msg = resp.error?.message || "";
    const serialized = JSON.stringify(resp);
    assert.ok(msg.includes(expectedCodeText), `Expected '${expectedCodeText}' in: ${msg}`);
    assert.ok(msg.includes(expectedCategory), `Expected '${expectedCategory}' in: ${msg}`);
    assert.ok(!serialized.includes(syntheticEmailMarker), `Synthetic email marker leaked into response: ${serialized}`);
    assert.ok(
      !serialized.includes(syntheticPrivateNoteMarker),
      `Synthetic private note marker leaked into response: ${serialized}`,
    );
    if (forbiddenLegacyCode) {
      assert.ok(!msg.includes(forbiddenLegacyCode), `Legacy code '${forbiddenLegacyCode}' present in: ${msg}`);
    }
  };

  const [zcodeAuthExitErr] = await callAdapterRaw(
    path.join(rootDir, "plugins/zcode"),
    { HOME: tmpHome, USERPROFILE: tmpHome, ZCODE_DB: dbPath, ZCODE_APP_SERVER_PATH: authFailingScript },
    [["session/new", { cwd: tmpHome }]],
  );
  assertSanitizedExitResponse(zcodeAuthExitErr, "code 1", "authentication error", "zcode_process_exited");

  const [zcodeGenericExitErr] = await callAdapterRaw(
    path.join(rootDir, "plugins/zcode"),
    { HOME: tmpHome, USERPROFILE: tmpHome, ZCODE_DB: dbPath, ZCODE_APP_SERVER_PATH: genericFailingScript },
    [["session/new", { cwd: tmpHome }]],
  );
  assertSanitizedExitResponse(zcodeGenericExitErr, "code 2", "process exit error", "zcode_process_exited");
  assert.notEqual(zcodeAuthExitErr.error?.message, zcodeGenericExitErr.error?.message);

  if (process.platform !== "win32") {
    const [gemAuthExitErr] = await callAdapterRaw(
      path.join(rootDir, "plugins/gemini-cli"),
      { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome, GEMINI_BINARY: authFailingScript },
      [["session/new", { cwd: tmpHome }]],
    );
    assertSanitizedExitResponse(gemAuthExitErr, "code 1", "authentication error", "gemini_acp_exited");

    const [gemGenericExitErr] = await callAdapterRaw(
      path.join(rootDir, "plugins/gemini-cli"),
      { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome, GEMINI_BINARY: genericFailingScript },
      [["session/new", { cwd: tmpHome }]],
    );
    assertSanitizedExitResponse(gemGenericExitErr, "code 2", "process exit error", "gemini_acp_exited");
    assert.notEqual(gemAuthExitErr.error?.message, gemGenericExitErr.error?.message);

    const [grokAuthExitErr] = await callAdapterRaw(
      path.join(rootDir, "plugins/grok-build"),
      { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: path.join(tmpHome, ".grok"), GROK_BINARY: authFailingScript },
      [["session/prompt", { sessionId: "grok_s_grok_1", prompt: [{ text: "hi" }] }]],
    );
    assertSanitizedExitResponse(grokAuthExitErr, "code 1", "authentication error", null);

    const [grokGenericExitErr] = await callAdapterRaw(
      path.join(rootDir, "plugins/grok-build"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        GROK_HOME: path.join(tmpHome, ".grok"),
        GROK_BINARY: genericFailingScript,
      },
      [["session/prompt", { sessionId: "grok_s_grok_1", prompt: [{ text: "hi" }] }]],
    );
    assertSanitizedExitResponse(grokGenericExitErr, "code 2", "process exit error", null);
    assert.notEqual(grokAuthExitErr.error?.message, grokGenericExitErr.error?.message);

    const [augAuthExitErr] = await callAdapterRaw(
      augPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, AUGGIE_CODING_AGENT_DIR: augDataDir, AUGGIE_BINARY: authFailingScript },
      [["session/new", { cwd: tmpHome }]],
    );
    assertSanitizedExitResponse(augAuthExitErr, "code 1", "authentication error", "auggie_acp_exited");

    const [augGenericExitErr] = await callAdapterRaw(
      augPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, AUGGIE_CODING_AGENT_DIR: augDataDir, AUGGIE_BINARY: genericFailingScript },
      [["session/new", { cwd: tmpHome }]],
    );
    assertSanitizedExitResponse(augGenericExitErr, "code 2", "process exit error", "auggie_acp_exited");
    assert.notEqual(augAuthExitErr.error?.message, augGenericExitErr.error?.message);
  }
  console.log("PASS: non-zero exit sanitized diagnostics tests");

  // 6e. Bounded request & prompt timeouts
  const hangingScript = path.join(diagDir, "hang.mjs");
  fs.writeFileSync(hangingScript, `#!${process.execPath}\nsetInterval(() => {}, 60_000);\n`);
  if (process.platform !== "win32") fs.chmodSync(hangingScript, 0o755);

  const [zcodeTimeoutErr] = await callAdapterRaw(
    path.join(rootDir, "plugins/zcode"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      ZCODE_DB: dbPath,
      ZCODE_APP_SERVER_PATH: hangingScript,
      ZCODE_REQUEST_TIMEOUT_MS: "150",
    },
    [["session/new", { cwd: tmpHome }]],
  );
  assert.equal(zcodeTimeoutErr.error?.code, -32000);
  assert.match(zcodeTimeoutErr.error?.message || "", /timed out/i);
  assert.ok(!zcodeTimeoutErr.error?.message?.includes("zcode_timeout"));

  if (process.platform !== "win32") {
    const [gemTimeoutErr] = await callAdapterRaw(
      path.join(rootDir, "plugins/gemini-cli"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        GEMINI_CLI_HOME: tmpHome,
        GEMINI_BINARY: hangingScript,
        GEMINI_ACP_REQUEST_TIMEOUT_MS: "150",
      },
      [["session/new", { cwd: tmpHome }]],
    );
    assert.equal(gemTimeoutErr.error?.code, -32000);
    assert.match(gemTimeoutErr.error?.message || "", /timed out/i);
    assert.match(gemTimeoutErr.error?.message || "", /gemini/i);

    const [grokTimeoutErr] = await callAdapterRaw(
      path.join(rootDir, "plugins/grok-build"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        GROK_HOME: path.join(tmpHome, ".grok"),
        GROK_BINARY: hangingScript,
        GROK_PROMPT_TIMEOUT_MS: "150",
      },
      [["session/prompt", { sessionId: "grok_s_grok_1", prompt: [{ text: "hi" }] }]],
    );
    assert.equal(grokTimeoutErr.error?.code, -32000);
    assert.match(grokTimeoutErr.error?.message || "", /timed out/i);
    assert.match(grokTimeoutErr.error?.message || "", /grok/i);

    const [augInitTimeoutErr] = await callAdapterRaw(
      augPluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        AUGGIE_CODING_AGENT_DIR: augDataDir,
        AUGGIE_BINARY: hangingScript,
        AUGGIE_REQUEST_TIMEOUT_MS: "150",
      },
      [["session/new", { cwd: tmpHome }]],
    );
    assert.equal(augInitTimeoutErr.error?.code, -32000);
    assert.match(augInitTimeoutErr.error?.message || "", /timed out/i);
    assert.match(augInitTimeoutErr.error?.message || "", /augment|auggie/i);
  }
  console.log("PASS: bounded request and prompt timeout tests");

  // 6f. Probe executability, non-zero exit, timeout, signal, and healthy control fixtures
  if (process.platform !== "win32") {
    const probeNonExecFile = path.join(diagDir, "probe-non-exec");
    fs.writeFileSync(probeNonExecFile, "#!/bin/sh\necho 1.2.3\n");
    fs.chmodSync(probeNonExecFile, 0o644);

    const probeSignalScript = path.join(diagDir, "probe-signal.mjs");
    fs.writeFileSync(
      probeSignalScript,
      `#!${process.execPath}\nprocess.stderr.write("Account: ${syntheticEmailMarker}\\nNote: ${syntheticPrivateNoteMarker}\\n");\nprocess.kill(process.pid, "SIGTERM");\n`,
    );
    fs.chmodSync(probeSignalScript, 0o755);

    const probeHealthyScript = path.join(diagDir, "probe-healthy.mjs");
    fs.writeFileSync(probeHealthyScript, `#!${process.execPath}\nprocess.stdout.write("1.2.3\\n");\nprocess.exit(0);\n`);
    fs.chmodSync(probeHealthyScript, 0o755);

    const probeTargets = [
      {
        name: "gemini-cli",
        dir: path.join(rootDir, "plugins/gemini-cli"),
        baseEnv: { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome },
        binEnv: "GEMINI_BINARY",
        timeoutEnv: "GEMINI_PROBE_TIMEOUT_MS",
        expectNullBinaryPathOnFailure: true,
      },
      {
        name: "grok-build",
        dir: path.join(rootDir, "plugins/grok-build"),
        baseEnv: { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: path.join(tmpHome, ".grok") },
        binEnv: "GROK_BINARY",
        timeoutEnv: "GROK_PROBE_TIMEOUT_MS",
        expectNullBinaryPathOnFailure: true,
      },
      {
        name: "augment-code",
        dir: augPluginDir,
        baseEnv: { HOME: tmpHome, USERPROFILE: tmpHome, AUGGIE_CODING_AGENT_DIR: augDataDir },
        binEnv: "AUGGIE_BINARY",
        timeoutEnv: "AUGGIE_PROBE_TIMEOUT_MS",
      },
    ];

    for (const target of probeTargets) {
      // Non-executable regular file (0644 -> EACCES)
      const [probeEacces] = await callAdapter(
        target.dir,
        { ...target.baseEnv, [target.binEnv]: probeNonExecFile },
        [["agenthub/probe", {}]],
      );
      assert.equal(probeEacces.available, false, `${target.name} 0644 probe must be unavailable`);
      assert.equal(
        probeEacces.binary_path,
        target.expectNullBinaryPathOnFailure ? null : probeNonExecFile,
      );
      assert.equal(probeEacces.version, null);
      assert.match(probeEacces.error || "", /permission error.*EACCES/i);

      // Script exiting with code 2 on --version (must not leak stderr canaries)
      const [probeExit2] = await callAdapter(
        target.dir,
        { ...target.baseEnv, [target.binEnv]: genericFailingScript },
        [["agenthub/probe", {}]],
      );
      const exit2Serialized = JSON.stringify(probeExit2);
      assert.equal(probeExit2.available, false, `${target.name} exit-2 probe must be unavailable`);
      assert.equal(
        probeExit2.binary_path,
        target.expectNullBinaryPathOnFailure ? null : genericFailingScript,
      );
      assert.equal(probeExit2.version, null);
      assert.ok((probeExit2.error || "").includes("code 2"));
      assert.ok((probeExit2.error || "").includes("process exit error"));
      assert.ok(!exit2Serialized.includes(syntheticEmailMarker));
      assert.ok(!exit2Serialized.includes(syntheticPrivateNoteMarker));

      // Script timing out on --version (ETIMEDOUT)
      const [probeTimeout] = await callAdapter(
        target.dir,
        { ...target.baseEnv, [target.binEnv]: hangingScript, [target.timeoutEnv]: "150" },
        [["agenthub/probe", {}]],
      );
      assert.equal(probeTimeout.available, false, `${target.name} timeout probe must be unavailable`);
      assert.equal(
        probeTimeout.binary_path,
        target.expectNullBinaryPathOnFailure ? null : hangingScript,
      );
      assert.equal(probeTimeout.version, null);
      assert.match(probeTimeout.error || "", /probe timeout|timed out/i);

      // Script terminated by signal on --version (SIGTERM)
      const [probeSignal] = await callAdapter(
        target.dir,
        { ...target.baseEnv, [target.binEnv]: probeSignalScript },
        [["agenthub/probe", {}]],
      );
      const signalSerialized = JSON.stringify(probeSignal);
      assert.equal(probeSignal.available, false, `${target.name} signal probe must be unavailable`);
      assert.equal(
        probeSignal.binary_path,
        target.expectNullBinaryPathOnFailure ? null : probeSignalScript,
      );
      assert.equal(probeSignal.version, null);
      assert.ok((probeSignal.error || "").includes("SIGTERM"));
      assert.ok((probeSignal.error || "").includes("signal termination"));
      assert.ok(!signalSerialized.includes(syntheticEmailMarker));
      assert.ok(!signalSerialized.includes(syntheticPrivateNoteMarker));

      // Healthy control fixture (--version exits 0 with version output)
      const [probeHealthy] = await callAdapter(
        target.dir,
        { ...target.baseEnv, [target.binEnv]: probeHealthyScript },
        [["agenthub/probe", {}]],
      );
      assert.equal(probeHealthy.available, true, `${target.name} healthy probe must be available`);
      assert.equal(probeHealthy.binary_path, probeHealthyScript);
      assert.equal(probeHealthy.version, "1.2.3");
      assert.equal(probeHealthy.error, null);
    }

    // Invalid/non-positive AUGGIE_PROBE_TIMEOUT_MS must fall back to default (2500ms)
    const [augInvalidTimeoutProbe] = await callAdapter(
      augPluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        AUGGIE_CODING_AGENT_DIR: augDataDir,
        AUGGIE_BINARY: probeHealthyScript,
        AUGGIE_PROBE_TIMEOUT_MS: "0",
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(augInvalidTimeoutProbe.available, true);
    assert.equal(augInvalidTimeoutProbe.version, "1.2.3");
    assert.equal(augInvalidTimeoutProbe.error, null);
    console.log("PASS: probe executability, exit/signal/timeout, and healthy control tests");
  }

  // 6g. grok-build hardened lifecycle, discovery, Windows shim, and probe tests
  {
    const grokPluginDir = path.join(rootDir, "plugins/grok-build");
    const grokHardeningDir = path.join(tmpHome, "grok-hardening");
    fs.mkdirSync(grokHardeningDir, { recursive: true });

    // Windows %~dp0 .cmd shim parsing (without trailing %) & unsafe bin/args rejection
    const tildeShimDir = path.join(grokHardeningDir, "win-tilde-shim");
    const tildeJsDir = path.join(tildeShimDir, "node_modules", "@xai", "grok", "dist");
    fs.mkdirSync(tildeJsDir, { recursive: true });
    const tildeJsTarget = path.join(tildeJsDir, "cli.mjs");
    fs.writeFileSync(tildeJsTarget, "console.log('2.3.4');\n");
    const tildeCmd = path.join(tildeShimDir, "grok.cmd");
    fs.writeFileSync(
      tildeCmd,
      '@ECHO off\r\n"%_prog%" "%~dp0\\node_modules\\@xai\\grok\\dist\\cli.mjs" %*\r\n',
    );
    const tildeSpec = resolveGrokSpawn(tildeCmd, ["--version"], "win32");
    assert.equal(tildeSpec.command, process.execPath);
    assert.deepEqual(tildeSpec.args, [tildeJsTarget, "--version"]);
    assert.equal(tildeSpec.options?.shell, undefined);
    assert.equal(tildeSpec.options?.windowsHide, true);

    const unparsedCmd = path.join(grokHardeningDir, "grok&calc.cmd");
    fs.writeFileSync(unparsedCmd, "@ECHO off\r\necho plain\r\n");
    assert.throws(
      () => resolveGrokSpawn(unparsedCmd, ["--version"], "win32"),
      /Unsafe shell metacharacter in Windows command path/,
    );
    const safeFallbackCmd = path.join(grokHardeningDir, "grok-plain.cmd");
    fs.writeFileSync(safeFallbackCmd, "@ECHO off\r\necho plain\r\n");
    assert.throws(
      () => resolveGrokSpawn(safeFallbackCmd, ["hello&calc"], "win32"),
      /Unsafe shell metacharacter in Windows command argument/,
    );
    const safeFallbackSpec = resolveGrokSpawn(safeFallbackCmd, ["--version"], "win32");
    assert.equal(safeFallbackSpec.options?.shell, true);
    const spacedCmd = path.join(grokHardeningDir, "grok build.cmd");
    const spacedSpec = resolveGrokSpawn(spacedCmd, ["--file", "my prompts/one.txt"], "win32");
    assert.equal(spacedSpec.command, `"${spacedCmd}"`);
    assert.deepEqual(spacedSpec.args, ["--file", '"my prompts/one.txt"']);

    // Missing binary probe
    const emptyHome = path.join(grokHardeningDir, "empty-home");
    fs.mkdirSync(emptyHome, { recursive: true });
    const [grokProbeNoBin] = await callAdapter(
      grokPluginDir,
      { HOME: emptyHome, USERPROFILE: emptyHome, GROK_HOME: path.join(tmpHome, ".grok"), GROK_BINARY: "", PATH: "" },
      [["agenthub/probe", {}]],
    );
    assert.equal(grokProbeNoBin.available, false);
    assert.equal(grokProbeNoBin.binary_path, null);
    assert.equal(grokProbeNoBin.version, null);
    assert.match(grokProbeNoBin.error || "", /not found/i);

    if (process.platform !== "win32") {
      const isPidAlive = (pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (err) {
          return err?.code !== "ESRCH";
        }
      };

      const waitForPidDead = async (pid, timeoutMs = 2000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (!isPidAlive(pid)) return true;
          await new Promise((r) => setTimeout(r, 30));
        }
        return !isPidAlive(pid);
      };

      // Probe: healthy ("grok 2.3.4"), 0644 PATH & ~/.local/bin shadowing, noisy stdout, SIGTERM-ignoring timeout
      const shadowHome = path.join(grokHardeningDir, "shadow-home");
      const shadowLocalBin = path.join(shadowHome, ".local", "bin");
      const shadowPathDir1 = path.join(grokHardeningDir, "path1");
      const shadowPathDir2 = path.join(grokHardeningDir, "path2");
      fs.mkdirSync(shadowLocalBin, { recursive: true });
      fs.mkdirSync(shadowPathDir1, { recursive: true });
      fs.mkdirSync(shadowPathDir2, { recursive: true });

      const nonExecLocal = path.join(shadowLocalBin, "grok");
      fs.writeFileSync(nonExecLocal, "#!/bin/sh\necho 0.0.1\n");
      fs.chmodSync(nonExecLocal, 0o644);

      const nonExecPath1 = path.join(shadowPathDir1, "grok");
      fs.writeFileSync(nonExecPath1, "#!/bin/sh\necho 0.0.2\n");
      fs.chmodSync(nonExecPath1, 0o644);

      // With only 0644 files in ~/.local/bin and PATH, discover must report resumable: false
      const [grokDiscShadowOnly] = await callAdapter(
        grokPluginDir,
        {
          HOME: shadowHome,
          USERPROFILE: shadowHome,
          GROK_HOME: path.join(tmpHome, ".grok"),
          GROK_BINARY: "",
          PATH: shadowPathDir1,
        },
        [["agenthub/discover", {}]],
      );
      assert.equal(grokDiscShadowOnly.sessions.length, 1);
      assert.equal(grokDiscShadowOnly.sessions[0].resumable, false);

      // Adding a valid executable in path2 must bypass 0644 files in ~/.local/bin and path1
      const validPath2 = path.join(shadowPathDir2, "grok");
      fs.writeFileSync(
        validPath2,
        `#!${process.execPath}\nprocess.stdout.write("grok 2.3.4 (abc1234)\\n");\nprocess.exit(0);\n`,
      );
      fs.chmodSync(validPath2, 0o755);

      const [grokProbeShadowed] = await callAdapter(
        grokPluginDir,
        {
          HOME: shadowHome,
          USERPROFILE: shadowHome,
          GROK_HOME: path.join(tmpHome, ".grok"),
          GROK_BINARY: "",
          PATH: `${shadowPathDir1}${path.delimiter}${shadowPathDir2}`,
        },
        [["agenthub/probe", {}]],
      );
      assert.equal(grokProbeShadowed.available, true);
      assert.equal(grokProbeShadowed.binary_path, validPath2);
      assert.equal(grokProbeShadowed.version, "2.3.4");
      assert.equal(grokProbeShadowed.error, null);

      // Noisy stdout probe (exits 0 with secret/banner) -> version: null, no secret leakage
      const noisyProbeScript = path.join(grokHardeningDir, "probe-noisy.mjs");
      fs.writeFileSync(
        noisyProbeScript,
        `#!${process.execPath}\nprocess.stdout.write("Welcome! API_KEY=GROK_SECRET_CANARY_9911\\n");\nprocess.exit(0);\n`,
      );
      fs.chmodSync(noisyProbeScript, 0o755);
      const [grokProbeNoisy] = await callAdapter(
        grokPluginDir,
        { HOME: emptyHome, USERPROFILE: emptyHome, GROK_HOME: path.join(tmpHome, ".grok"), GROK_BINARY: noisyProbeScript },
        [["agenthub/probe", {}]],
      );
      assert.equal(grokProbeNoisy.available, true);
      assert.equal(grokProbeNoisy.binary_path, noisyProbeScript);
      assert.equal(grokProbeNoisy.version, null);
      assert.equal(grokProbeNoisy.error, null);
      assert.ok(!JSON.stringify(grokProbeNoisy).includes("GROK_SECRET_CANARY_9911"));

      // SIGTERM-ignoring probe script -> killed via SIGKILL on timeout
      const probeSigtermPidFile = path.join(grokHardeningDir, "probe-sigterm-pid.txt");
      const probeIgnoreSigtermScript = path.join(grokHardeningDir, "probe-ignore-sigterm.mjs");
      fs.writeFileSync(
        probeIgnoreSigtermScript,
        `#!${process.execPath}
import fs from "node:fs";
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(probeSigtermPidFile)}, String(process.pid));
setInterval(() => {}, 60_000);
`,
      );
      fs.chmodSync(probeIgnoreSigtermScript, 0o755);
      const [grokProbeIgnoreTimeout] = await callAdapter(
        grokPluginDir,
        {
          HOME: emptyHome,
          USERPROFILE: emptyHome,
          GROK_HOME: path.join(tmpHome, ".grok"),
          GROK_BINARY: probeIgnoreSigtermScript,
          GROK_PROBE_TIMEOUT_MS: "150",
        },
        [["agenthub/probe", {}]],
      );
      assert.equal(grokProbeIgnoreTimeout.available, false);
      assert.equal(grokProbeIgnoreTimeout.binary_path, null);
      assert.equal(grokProbeIgnoreTimeout.version, null);
      assert.match(grokProbeIgnoreTimeout.error || "", /probe timeout|timed out/i);
      if (fs.existsSync(probeSigtermPidFile)) {
        const probePid = Number(fs.readFileSync(probeSigtermPidFile, "utf8").trim());
        assert.ok(await waitForPidDead(probePid), `Probe PID ${probePid} should have been killed by SIGKILL`);
      }

      // Streaming output + two-turn resume + temp prompt file cleanup
      const turnLogFile = path.join(grokHardeningDir, "turns.jsonl");
      const streamingFakeCli = path.join(grokHardeningDir, "fake-grok-stream.mjs");
      fs.writeFileSync(
        streamingFakeCli,
        `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
const pfIdx = args.indexOf("--prompt-file");
const tmpFile = pfIdx >= 0 ? args[pfIdx + 1] : null;
const promptText = tmpFile && fs.existsSync(tmpFile) ? fs.readFileSync(tmpFile, "utf8") : "";
fs.appendFileSync(${JSON.stringify(turnLogFile)}, JSON.stringify({ args, tmpFile, promptText }) + "\\n");
process.stdout.write(JSON.stringify({ type: "tool_call", id: "tc_1", toolName: "read_file" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "tool_call_update", id: "tc_1", status: "completed" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "text", data: "echo:" + promptText }) + "\\n");
process.exit(0);
`,
      );
      fs.chmodSync(streamingFakeCli, 0o755);

      const streamSession = startAdapterSession(grokPluginDir, {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        GROK_HOME: path.join(tmpHome, ".grok"),
        GROK_BINARY: streamingFakeCli,
      });
      try {
        const initRes = await streamSession.rpc("initialize", { protocolVersion: "1.0" });
        assert.equal(initRes.agentInfo?.version, "1.0.2");
        const created = await streamSession.rpc("session/new", { cwd: tmpHome, _meta: { model: "grok-3-developer" } });
        assert.ok(created.sessionId.startsWith("grok_"));
        const nativeId = created.sessionId.slice(5);

        const turn1 = await streamSession.rpc("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ text: "first turn" }],
        });
        assert.equal(turn1.stopReason, "end_turn");

        const turn2 = await streamSession.rpc("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ text: "second turn" }],
        });
        assert.equal(turn2.stopReason, "end_turn");

        const updates = streamSession.notifications
          .filter((n) => n.method === "session/update")
          .map((n) => n.params.update);
        assert.ok(updates.some((u) => u.sessionUpdate === "tool_call" && u.toolCallId === "tc_1"));
        assert.ok(updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed"));
        assert.ok(updates.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content?.text === "echo:first turn"));
        assert.ok(updates.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content?.text === "echo:second turn"));

        const recordedTurns = fs
          .readFileSync(turnLogFile, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        assert.equal(recordedTurns.length, 2);
        assert.ok(!recordedTurns[0].args.includes("--resume"), "Turn 1 should not pass --resume");
        assert.ok(recordedTurns[0].args.includes("--model"), "Turn 1 should pass --model");
        const resumeIdx = recordedTurns[1].args.indexOf("--resume");
        assert.ok(resumeIdx >= 0 && recordedTurns[1].args[resumeIdx + 1] === nativeId, "Turn 2 should pass --resume <nativeId>");
        assert.equal(fs.existsSync(recordedTurns[0].tmpFile), false, "Turn 1 temp prompt file must be deleted");
        assert.equal(fs.existsSync(recordedTurns[1].tmpFile), false, "Turn 2 temp prompt file must be deleted");
      } finally {
        streamSession.close();
      }

      // SIGTERM-ignoring fake CLI helper for cancel, prompt timeout, EOF, SIGTERM, and SIGINT tests
      const makeStubbornCli = (name, markerPath) => {
        const scriptPath = path.join(grokHardeningDir, name);
        fs.writeFileSync(
          scriptPath,
          `#!${process.execPath}
import fs from "node:fs";
process.on("SIGTERM", () => {});
const args = process.argv.slice(2);
const pfIdx = args.indexOf("--prompt-file");
const tmpFile = pfIdx >= 0 ? args[pfIdx + 1] : null;
fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ pid: process.pid, tmpFile }));
process.stdout.write(JSON.stringify({ type: "text", data: "ready" }) + "\\n");
setInterval(() => {}, 60_000);
`,
        );
        fs.chmodSync(scriptPath, 0o755);
        return scriptPath;
      };

      // session/cancel: invalid sessionId returns -32602; valid cancel returns { cancelled: true } and SIGKILLs stubborn child
      const cancelMarker = path.join(grokHardeningDir, "cancel-marker.json");
      const cancelCli = makeStubbornCli("fake-grok-cancel.mjs", cancelMarker);
      const cancelSession = startAdapterSession(grokPluginDir, {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        GROK_HOME: path.join(tmpHome, ".grok"),
        GROK_BINARY: cancelCli,
        GROK_KILL_GRACE_MS: "150",
      });
      try {
        const invalidCancel = await cancelSession.rpcRaw("session/cancel", { sessionId: "grok_../bad" });
        assert.equal(invalidCancel.error?.code, -32602);

        const created = await cancelSession.rpc("session/new", { cwd: tmpHome });
        const promptPromise = cancelSession.rpc("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ text: "cancel me" }],
        });
        await cancelSession.waitForNotification(
          (n) => n.method === "session/update" && n.params?.update?.content?.text === "ready",
        );
        const cancelRes = await cancelSession.rpc("session/cancel", { sessionId: created.sessionId });
        assert.deepEqual(cancelRes, { cancelled: true });

        const promptOutcome = await promptPromise;
        assert.equal(promptOutcome.stopReason, "cancelled");
        const cancelInfo = JSON.parse(fs.readFileSync(cancelMarker, "utf8"));
        assert.ok(await waitForPidDead(cancelInfo.pid), `Cancelled child PID ${cancelInfo.pid} must be reaped`);
        assert.equal(fs.existsSync(cancelInfo.tmpFile), false, "Cancelled prompt temp file must be deleted");
      } finally {
        cancelSession.close();
      }

      // Prompt timeout SIGKILL escalation & temp prompt file cleanup
      const timeoutMarker = path.join(grokHardeningDir, "timeout-marker.json");
      const timeoutCli = makeStubbornCli("fake-grok-timeout.mjs", timeoutMarker);
      const [timeoutResp] = await callAdapterRaw(
        grokPluginDir,
        {
          HOME: emptyHome,
          USERPROFILE: emptyHome,
          GROK_HOME: path.join(tmpHome, ".grok"),
          GROK_BINARY: timeoutCli,
          GROK_PROMPT_TIMEOUT_MS: "150",
          GROK_KILL_GRACE_MS: "150",
        },
        [["session/prompt", { sessionId: "grok_s_grok_1", prompt: [{ text: "timeout me" }] }]],
      );
      assert.equal(timeoutResp.error?.code, -32000);
      assert.match(timeoutResp.error?.message || "", /timed out/i);
      const timeoutInfo = JSON.parse(fs.readFileSync(timeoutMarker, "utf8"));
      assert.ok(await waitForPidDead(timeoutInfo.pid), `Timed-out child PID ${timeoutInfo.pid} must be reaped via SIGKILL`);
      assert.equal(fs.existsSync(timeoutInfo.tmpFile), false, "Timed-out prompt temp file must be deleted");

      // Host stdin EOF, SIGTERM, and SIGINT reaping with temp prompt file cleanup
      for (const mode of ["eof", "SIGTERM", "SIGINT"]) {
        const marker = path.join(grokHardeningDir, `reap-${mode}.json`);
        const cli = makeStubbornCli(`fake-grok-reap-${mode}.mjs`, marker);
        const reapSession = startAdapterSession(grokPluginDir, {
          HOME: emptyHome,
          USERPROFILE: emptyHome,
          GROK_HOME: path.join(tmpHome, ".grok"),
          GROK_BINARY: cli,
          GROK_KILL_GRACE_MS: "150",
        });
        const exitPromise = new Promise((resolve) => {
          reapSession.child.once("close", (code, signal) => resolve({ code, signal }));
        });
        const created = await reapSession.rpc("session/new", { cwd: tmpHome });
        const pendingPrompt = reapSession
          .rpcRaw("session/prompt", { sessionId: created.sessionId, prompt: [{ text: `reap ${mode}` }] })
          .catch(() => null);
        await reapSession.waitForNotification(
          (n) => n.method === "session/update" && n.params?.update?.content?.text === "ready",
        );
        const info = JSON.parse(fs.readFileSync(marker, "utf8"));
        assert.equal(fs.existsSync(info.tmpFile), true, `Temp prompt file should exist before ${mode}`);

        if (mode === "eof") {
          reapSession.child.stdin.end();
        } else {
          reapSession.child.kill(mode);
        }
        await Promise.race([
          exitPromise,
          new Promise((_, reject) => setTimeout(() => reject(new Error(`Adapter did not exit on ${mode}`)), 4000)),
        ]);
        await pendingPrompt;
        assert.ok(await waitForPidDead(info.pid), `Child PID ${info.pid} must be reaped on host ${mode}`);
        assert.equal(fs.existsSync(info.tmpFile), false, `Temp prompt file must be deleted on host ${mode}`);
      }
    }
    console.log("PASS: grok_build hardened lifecycle, discovery, Windows shim, and probe tests");
  }

  await (await import("./validate-cline-cli.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-mcp-inspector.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  // 7. Helper to create isolated temporary plugin repositories under tmpHome
  const fixturesRoot = path.join(tmpHome, "registry-fixtures");
  fs.mkdirSync(fixturesRoot, { recursive: true });
  let fixtureSeq = 0;

  function createFixtureRepo(plugins) {
    fixtureSeq += 1;
    const repoDir = path.join(fixturesRoot, `repo-${fixtureSeq}`);
    const repoPluginsDir = path.join(repoDir, "plugins");
    fs.mkdirSync(repoPluginsDir, { recursive: true });
    for (const plugin of plugins) {
      const pDir = path.join(repoPluginsDir, plugin.folder);
      fs.mkdirSync(pDir, { recursive: true });
      if (plugin.manifest !== undefined) {
        fs.writeFileSync(
          path.join(pDir, "plugin.json"),
          JSON.stringify(plugin.manifest, null, 2) + "\n",
          "utf8",
        );
      }
      if (plugin.files) {
        for (const [relPath, content] of Object.entries(plugin.files)) {
          const abs = path.join(pDir, relPath);
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, content);
        }
      }
    }
    return repoDir;
  }

  function makeMinimalAdapterSource(handlersCode) {
    return [
      'import readline from "node:readline";',
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      "function respond(id, result) {",
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");',
      "}",
      "function respondError(id, code, message) {",
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\\n");',
      "}",
      'rl.on("line", (line) => {',
      "  const trimmed = line.trim();",
      "  if (!trimmed) return;",
      "  const req = JSON.parse(trimmed);",
      "  const { id, method } = req;",
      handlersCode,
      "});",
      "",
    ].join("\n");
  }

  function makeValidManifest(overrides = {}) {
    return {
      schema_version: 1,
      id: "sample_agent",
      name: "Sample Agent",
      version: "1.0.0",
      category: "agent",
      min_runner_version: "2.8.0",
      session_prefix: "sample_",
      aliases: ["sample_cli"],
      capabilities: {
        discover: true,
        launch: true,
        resume: true,
        models: true,
        history: true,
        approvals: false,
      },
      runtime: {
        protocol: "acp",
        command: "node",
        args: ["adapter.mjs"],
        env: {},
      },
      ...overrides,
    };
  }

  // 5. Isolated non-session tool fixture (modeled after read-only usage tool)
  const toolAdapterSrc = makeMinimalAdapterSource(`
  if (method === "initialize") return respond(id, { protocolVersion: "1.0" });
  if (method === "agenthub/probe") return respond(id, { available: true, version: "1.0.0" });
  if (method === "agenthub/discover") {
    return respond(id, { sessions: [{ id: "usage_001", title: "Usage Report", total_tokens: 420 }] });
  }
  if (method === "session/new" || method === "session/load" || method === "session/prompt") {
    return respondError(id, -32601, "Method not found: non-session tool plugin");
  }
  return respondError(id, -32601, "Method not found");
`);
  const toolRepoDir = createFixtureRepo([
    {
      folder: "usage-tool",
      manifest: {
        schema_version: 1,
        id: "usage_tool",
        name: "Usage Tool",
        version: "1.0.0",
        category: "tool",
        description: "Read-only usage analytics tool plugin",
        min_runner_version: "2.8.0",
        session_prefix: "usage_",
        capabilities: {
          discover: true,
          launch: false,
          resume: false,
          models: false,
          history: true,
          approvals: false,
        },
        runtime: {
          protocol: "acp",
          command: "node",
          args: ["adapter.mjs"],
          env: {},
        },
      },
      files: { "adapter.mjs": toolAdapterSrc },
    },
  ]);
  const toolBuilt = buildRegistry({ rootDir: toolRepoDir, write: false });
  assert.equal(toolBuilt.registry.plugins.length, 1);
  assert.equal(toolBuilt.registry.plugins[0].category, "tool");
  assert.equal(toolBuilt.registry.plugins[0].capabilities.launch, false);
  assert.equal(toolBuilt.registry.plugins[0].capabilities.resume, false);
  const [tInit, tProbe, tDisc, tNew, tLoad, tPrompt] = await callAdapterRaw(
    path.join(toolRepoDir, "plugins", "usage-tool"),
    { HOME: tmpHome, USERPROFILE: tmpHome },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["session/new", { cwd: tmpHome }],
      ["session/load", { sessionId: "usage_001" }],
      ["session/prompt", { sessionId: "usage_001", prompt: [{ text: "hi" }] }],
    ],
  );
  assert.equal(tInit.result?.protocolVersion, "1.0");
  assert.equal(tProbe.result?.available, true);
  assert.equal(tDisc.result?.sessions?.length, 1);
  assert.equal(tDisc.result?.sessions?.[0]?.id, "usage_001");
  assert.equal(tNew.error?.code, -32601);
  assert.equal(tLoad.error?.code, -32601);
  assert.equal(tPrompt.error?.code, -32601);
  console.log("PASS: isolated non-session tool fixture test");

  // 6. Isolated non-session gateway fixture
  const gatewayAdapterSrc = makeMinimalAdapterSource(`
  if (method === "initialize") return respond(id, { protocolVersion: "1.0" });
  if (method === "agenthub/probe") return respond(id, { available: true, version: "1.0.0" });
  if (method === "agenthub/models") {
    return respond(id, { models: [{ id: "gateway-pro-1", name: "Gateway Pro 1" }] });
  }
  if (method === "session/new" || method === "session/load" || method === "session/prompt") {
    return respondError(id, -32601, "Method not found: non-session gateway plugin");
  }
  return respondError(id, -32601, "Method not found");
`);
  const gatewayRepoDir = createFixtureRepo([
    {
      folder: "model-gateway",
      manifest: {
        schema_version: 1,
        id: "model_gateway",
        name: "Model Gateway",
        version: "1.2.0",
        category: "gateway",
        description: "Model catalog gateway plugin",
        min_runner_version: "2.8.0",
        session_prefix: "gateway_",
        capabilities: {
          discover: false,
          launch: false,
          resume: false,
          models: true,
          history: false,
          approvals: false,
        },
        runtime: {
          protocol: "acp",
          command: "node",
          args: ["adapter.mjs"],
          env: {},
        },
      },
      files: { "adapter.mjs": gatewayAdapterSrc },
    },
  ]);
  const gatewayBuilt = buildRegistry({ rootDir: gatewayRepoDir, write: false });
  assert.equal(gatewayBuilt.registry.plugins.length, 1);
  assert.equal(gatewayBuilt.registry.plugins[0].category, "gateway");
  const [gwInit, gwProbe, gwModels, gwDisc, gwHist, gwNew, gwLoad, gwPrompt] = await callAdapterRaw(
    path.join(gatewayRepoDir, "plugins", "model-gateway"),
    { HOME: tmpHome, USERPROFILE: tmpHome },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/models", {}],
      ["agenthub/discover", {}],
      ["agenthub/history", { sessionId: "gateway_001" }],
      ["session/new", { cwd: tmpHome }],
      ["session/load", { sessionId: "gateway_001" }],
      ["session/prompt", { sessionId: "gateway_001", prompt: [{ text: "hi" }] }],
    ],
  );
  assert.equal(gwInit.result?.protocolVersion, "1.0");
  assert.equal(gwProbe.result?.available, true);
  assert.equal(gwModels.result?.models?.[0]?.id, "gateway-pro-1");
  assert.equal(gwDisc.error?.code, -32601);
  assert.equal(gwHist.error?.code, -32601);
  assert.equal(gwNew.error?.code, -32601);
  assert.equal(gwLoad.error?.code, -32601);
  assert.equal(gwPrompt.error?.code, -32601);
  console.log("PASS: isolated non-session gateway fixture test");

  // 7. Isolated legacy ACP agent fixture (omitting optional category, session_prefixes, homepage, icon)
  const legacyRepoDir = createFixtureRepo([
    {
      folder: "legacy-agent",
      manifest: {
        schema_version: 1,
        id: "legacy_agent",
        name: "Legacy ACP Agent",
        version: "0.9.0-beta.1+build.7",
        runtime: {
          protocol: "acp",
          command: "node",
          args: ["adapter.mjs"],
        },
      },
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  const legacyBuilt = buildRegistry({ rootDir: legacyRepoDir, write: false });
  assert.equal(legacyBuilt.registry.plugins.length, 1);
  const legacyEntry = legacyBuilt.registry.plugins[0];
  assert.equal(legacyEntry.category, "agent");
  assert.equal(legacyEntry.min_runner_version, "2.8.0");
  assert.equal(legacyEntry.homepage, null);
  assert.equal(legacyEntry.icon, null);
  assert.equal(legacyEntry.session_prefixes, undefined);
  assert.equal(legacyEntry.files.length, 2);
  for (const file of legacyEntry.files) {
    const abs = path.join(legacyRepoDir, file.url);
    const bytes = fs.readFileSync(abs);
    assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), file.sha256);
    assert.equal(bytes.length, file.size);
  }
  console.log("PASS: isolated legacy ACP agent fixture test");

  // 8. Negative contract & integrity fixtures (G01-G12 + code-point ordering + CLI --root/--check)
  // G01: Unknown / non-string category
  for (const badCategory of ["mcp", "unknown", "", 123, null]) {
    const repo = createFixtureRepo([
      {
        folder: "bad-cat",
        manifest: makeValidManifest({ category: badCategory }),
        files: { "adapter.mjs": "export {};\n" },
      },
    ]);
    assert.throws(() => buildRegistry({ rootDir: repo, write: false }), /Invalid category/);
  }

  // G02: Non-boolean capabilities
  for (const badCaps of [{ discover: "yes" }, { launch: 1 }, { approvals: "false" }, { cancel: true }, "invalid"]) {
    const repo = createFixtureRepo([
      {
        folder: "bad-caps",
        manifest: makeValidManifest({ capabilities: badCaps }),
        files: { "adapter.mjs": "export {};\n" },
      },
    ]);
    assert.throws(() => buildRegistry({ rootDir: repo, write: false }), /capabilities/);
  }

  // G03: tool / gateway explicit 6-key boolean capability matrix & Runner-blocked capabilities
  for (const nonSessionCat of ["tool", "gateway"]) {
    for (const badCaps of [
      undefined,
      {},
      { discover: false, resume: false, models: false, history: false, approvals: false },
      { discover: false, launch: false, models: false, history: false, approvals: false },
      { discover: false, launch: true, resume: false, models: false, history: false, approvals: false },
      { discover: false, launch: false, resume: true, models: false, history: false, approvals: false },
      { discover: false, launch: false, resume: false, models: false, history: false, approvals: true },
      { discover: false, launch: false, resume: false, models: false, history: false },
      { discover: false, launch: false, resume: false, history: false, approvals: false },
    ]) {
      const manifest = makeValidManifest({ category: nonSessionCat, capabilities: badCaps });
      if (badCaps === undefined) delete manifest.capabilities;
      const repo = createFixtureRepo([
        {
          folder: `bad-${nonSessionCat}`,
          manifest,
          files: { "adapter.mjs": "export {};\n" },
        },
      ]);
      assert.throws(
        () => buildRegistry({ rootDir: repo, write: false }),
        /requires explicit (boolean )?capabilities\.(discover|launch|resume|models|history|approvals)/,
      );
    }
  }
  // Tool omitted discover/history keys must fail
  for (const omittedToolCaps of [
    { launch: false, resume: false, models: false, history: true, approvals: false },
    { discover: true, launch: false, resume: false, models: false, approvals: false },
  ]) {
    const repo = createFixtureRepo([
      {
        folder: "bad-tool-omit",
        manifest: makeValidManifest({ category: "tool", capabilities: omittedToolCaps }),
        files: { "adapter.mjs": "export {};\n" },
      },
    ]);
    assert.throws(
      () => buildRegistry({ rootDir: repo, write: false }),
      /requires explicit boolean capabilities\.(discover|history)/,
    );
  }
  // Gateway discover: true and history: true must fail (matching Runner gateway RPC blocks)
  for (const badGwCaps of [
    { discover: true, launch: false, resume: false, models: true, history: false, approvals: false },
    { discover: false, launch: false, resume: false, models: true, history: true, approvals: false },
    { launch: false, resume: false, models: true, history: false, approvals: false },
    { discover: false, launch: false, resume: false, models: true, approvals: false },
  ]) {
    const repo = createFixtureRepo([
      {
        folder: "bad-gw-caps",
        manifest: makeValidManifest({ category: "gateway", capabilities: badGwCaps }),
        files: { "adapter.mjs": "export {};\n" },
      },
    ]);
    assert.throws(
      () => buildRegistry({ rootDir: repo, write: false }),
      /requires explicit capabilities\.(discover|history) === false/,
    );
  }

  // G04: Invalid SemVer for version and min_runner_version
  for (const badVer of ["1.0", "v1.0.0", "01.0.0", "1.0.0-", "latest", 100]) {
    const repoVer = createFixtureRepo([
      {
        folder: "bad-ver",
        manifest: makeValidManifest({ version: badVer }),
        files: { "adapter.mjs": "export {};\n" },
      },
    ]);
    assert.throws(() => buildRegistry({ rootDir: repoVer, write: false }), /Invalid SemVer for version/);

    const repoMin = createFixtureRepo([
      {
        folder: "bad-min-ver",
        manifest: makeValidManifest({ min_runner_version: badVer }),
        files: { "adapter.mjs": "export {};\n" },
      },
    ]);
    assert.throws(
      () => buildRegistry({ rootDir: repoMin, write: false }),
      /Invalid SemVer for min_runner_version/,
    );
  }

  // G05: Reserved native agent IDs & reserved/invalid session_prefix, session_prefixes, aliases
  for (const reservedId of RESERVED_NATIVE_AGENT_IDS) {
    assert.throws(
      () => validatePluginManifest(makeValidManifest({ id: reservedId })),
      /reserved native agent/,
    );
  }
  const reservedRepo = createFixtureRepo([
    {
      folder: "reserved-id",
      manifest: makeValidManifest({ id: "codex" }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  assert.throws(() => buildRegistry({ rootDir: reservedRepo, write: false }), /reserved native agent/);

  for (const [field, badVal] of [
    ["session_prefix", "codex_"],
    ["session_prefix", "claude_x"],
    ["session_prefix", "antigravity_1"],
    ["session_prefix", "acp_1"],
    ["session_prefix", "deepseek_harness_1"],
    ["session_prefix", "ab"],
    ["session_prefixes", ["valid_", "claude_legacy_"]],
    ["aliases", ["codex_alt"]],
    ["aliases", ["cli"]],
  ]) {
    const repo = createFixtureRepo([
      {
        folder: "bad-ident",
        manifest: makeValidManifest({ [field]: badVal }),
        files: { "adapter.mjs": "export {};\n" },
      },
    ]);
    assert.throws(() => buildRegistry({ rootDir: repo, write: false }), /(Reserved|Invalid)/);
  }

  // G06: Unsafe runtime.args path traversal, invalid extension, missing entrypoint, bad protocol/command
  for (const badRuntime of [
    { protocol: "http", command: "node", args: ["adapter.mjs"] },
    { protocol: "acp", command: "python3", args: ["adapter.mjs"] },
    { protocol: "acp", command: "node", args: [] },
    { protocol: "acp", command: "node", args: ["../escape.mjs"] },
    { protocol: "acp", command: "node", args: ["/abs/adapter.mjs"] },
    { protocol: "acp", command: "node", args: ["sub\\adapter.mjs"] },
    { protocol: "acp", command: "node", args: ["C:adapter.mjs"] },
    { protocol: "acp", command: "node", args: ["./adapter.mjs"] },
    { protocol: "acp", command: "node", args: ["adapter.py"] },
    { protocol: "acp", command: "node", args: ["missing.mjs"] },
  ]) {
    const repo = createFixtureRepo([
      {
        folder: "bad-runtime",
        manifest: makeValidManifest({ runtime: badRuntime }),
        files: { "adapter.mjs": "export {};\n" },
      },
    ]);
    assert.throws(() => buildRegistry({ rootDir: repo, write: false }));
  }

  // G07: Forbidden runtime.env keys (all 26 keys + AGENTHUB_* prefix, case-insensitive)
  assert.equal(FORBIDDEN_RUNTIME_ENV_KEYS.length, 26);
  assert.ok(FORBIDDEN_RUNTIME_ENV_KEYS.includes("NODE_PATH"));
  assert.ok(FORBIDDEN_RUNTIME_ENV_KEYS.includes("SSL_KEYLOG_FILE"));
  assert.deepEqual(FORBIDDEN_RUNTIME_ENV_PREFIXES, ["AGENTHUB_"]);
  for (const envKey of [
    ...FORBIDDEN_RUNTIME_ENV_KEYS,
    "  node_path  ",
    "  ssl_keylog_file  ",
    "AGENTHUB_ALLOW_NATIVE_PLUGINS",
    "agenthub_token",
    "  AgentHub_Custom_Flag  ",
  ]) {
    assert.throws(
      () =>
        validatePluginManifest(
          makeValidManifest({
            runtime: {
              protocol: "acp",
              command: "node",
              args: ["adapter.mjs"],
              env: { [envKey.toLowerCase()]: "injected" },
            },
          }),
        ),
      /Forbidden runtime\.env key/,
    );
  }
  for (const invalid of [{ env: { "bad-key": "x" } }, { env: { SAFE: "bad\0value" } }, { args: ["adapter.mjs", "bad\0arg"] }]) {
    const runtime = { protocol: "acp", command: "node", args: ["adapter.mjs"], ...invalid };
    assert.throws(() => validatePluginManifest(makeValidManifest({ runtime })), /Invalid runtime\.env key|NUL-free/);
  }
  const badEnvRepo = createFixtureRepo([
    {
      folder: "bad-env",
      manifest: makeValidManifest({
        runtime: {
          protocol: "acp",
          command: "node",
          args: ["adapter.mjs"],
          env: { node_options: "--inspect" },
        },
      }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  assert.throws(() => buildRegistry({ rootDir: badEnvRepo, write: false }), /Forbidden runtime\.env key/);
  const badPrefixEnvRepo = createFixtureRepo([
    {
      folder: "bad-prefix-env",
      manifest: makeValidManifest({
        runtime: {
          protocol: "acp",
          command: "node",
          args: ["adapter.mjs"],
          env: { agenthub_override: "1" },
        },
      }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  assert.throws(() => buildRegistry({ rootDir: badPrefixEnvRepo, write: false }), /Forbidden runtime\.env key/);

  // G08: Forbidden Node runtime flags (all 18 flags + '=' variants + canonical intermediate symlink check)
  assert.equal(FORBIDDEN_NODE_FLAGS.length, 18);
  assert.equal(FORBIDDEN_NODE_FLAG_PREFIXES.length, 13);
  for (const flag of [
    ...FORBIDDEN_NODE_FLAGS,
    ...FORBIDDEN_NODE_FLAG_PREFIXES.map((prefix) => `${prefix}payload`),
    "-C=development",
    "--conditions=development",
    "--env-file=.env",
    "--env-file-if-exists=.env.local",
    "--inspect=127.0.0.1:9229",
    "--inspect-brk=0",
    "--inspect-port=9229",
    "--inspect-wait=9229",
    "  --inspect-port=9229  ",
  ]) {
    assert.throws(
      () =>
        validatePluginManifest(
          makeValidManifest({
            runtime: {
              protocol: "acp",
              command: "node",
              args: ["adapter.mjs", flag],
              env: {},
            },
          }),
        ),
      /Forbidden Node runtime flag/,
    );
  }
  const badFlagRepo = createFixtureRepo([
    {
      folder: "bad-flag",
      manifest: makeValidManifest({
        runtime: {
          protocol: "acp",
          command: "node",
          args: ["adapter.mjs", "--import=./evil.mjs"],
          env: {},
        },
      }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  assert.throws(() => buildRegistry({ rootDir: badFlagRepo, write: false }), /Forbidden Node runtime flag/);
  assert.throws(
    () => validateRuntimeSpec({ protocol: "acp", command: "node", args: ["-adapter.mjs"] }),
    /Invalid runtime.args\[0\]/,
  );

  // Canonical entrypoint containment: reject symlinked intermediate subdirectory escaping pluginDir
  const symlinkSubdirParent = path.join(fixturesRoot, "symlink-subdir-check");
  const symlinkSubdirPlugin = path.join(symlinkSubdirParent, "plugin-root");
  const symlinkSubdirOutside = path.join(symlinkSubdirParent, "outside-target");
  fs.mkdirSync(symlinkSubdirPlugin, { recursive: true });
  fs.mkdirSync(symlinkSubdirOutside, { recursive: true });
  fs.writeFileSync(path.join(symlinkSubdirOutside, "adapter.mjs"), "export {};\n", "utf8");
  let intermediateSymlinkCreated = false;
  try {
    fs.symlinkSync(symlinkSubdirOutside, path.join(symlinkSubdirPlugin, "sub"), "dir");
    intermediateSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }
  if (intermediateSymlinkCreated) {
    assert.throws(
      () =>
        validateRuntimeSpec(
          { protocol: "acp", command: "node", args: ["sub/adapter.mjs"], env: {} },
          { pluginDir: symlinkSubdirPlugin, context: "symlink-subdir-fixture" },
        ),
      /escapes plugin directory/,
    );
  }

  // G09: Duplicate manifest.id and cross-plugin session_prefix / session_prefixes / aliases collisions
  const dupIdRepo = createFixtureRepo([
    {
      folder: "folder-a",
      manifest: makeValidManifest({ id: "dup_plugin", session_prefix: "dup_a_", aliases: ["dup_alpha"] }),
      files: { "adapter.mjs": "export {};\n" },
    },
    {
      folder: "folder-b",
      manifest: makeValidManifest({ id: "dup_plugin", session_prefix: "dup_b_", aliases: ["dup_beta"] }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  assert.throws(() => buildRegistry({ rootDir: dupIdRepo, write: false }), /Duplicate plugin id/);
  assert.throws(
    () => validatePluginManifest(makeValidManifest({ aliases: ["same_alias", " SAME_ALIAS "] })),
    /Duplicate alias/,
  );

  const overlapRepo = createFixtureRepo([
    {
      folder: "legacy-owner",
      manifest: makeValidManifest({ id: "legacy_owner", session_prefix: undefined, session_prefixes: ["old_view_"], aliases: [] }),
      files: { "adapter.mjs": "export {};\n" },
    },
    {
      folder: "new-owner",
      manifest: makeValidManifest({ id: "new_owner", session_prefix: "LEGACY_OWNER_child_", aliases: [] }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  assert.throws(
    () => buildRegistry({ rootDir: overlapRepo, write: false }),
    /Overlapping session prefix.*new-owner.*legacy-owner/,
  );

  const dupPrefixRepo = createFixtureRepo([
    {
      folder: "prefix-a",
      manifest: makeValidManifest({ id: "prefix_a", session_prefix: "shared_", aliases: ["alias_pa"] }),
      files: { "adapter.mjs": "export {};\n" },
    },
    {
      folder: "prefix-b",
      manifest: makeValidManifest({ id: "prefix_b", session_prefix: "SHARED_", aliases: ["alias_pb"] }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  assert.throws(
    () => buildRegistry({ rootDir: dupPrefixRepo, write: false }),
    /Duplicate session prefix.*prefix-b.*prefix-a/,
  );

  const dupImplicitPrefixRepo = createFixtureRepo([
    {
      folder: "imp-a",
      manifest: (() => {
        const m = makeValidManifest({ id: "imp_a", aliases: ["alias_ia"] });
        delete m.session_prefix;
        return m;
      })(),
      files: { "adapter.mjs": "export {};\n" },
    },
    {
      folder: "imp-b",
      manifest: makeValidManifest({
        id: "imp_b",
        session_prefix: "imp_b_",
        session_prefixes: ["imp_b_", "IMP_A_"],
        aliases: ["alias_ib"],
      }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  assert.throws(
    () => buildRegistry({ rootDir: dupImplicitPrefixRepo, write: false }),
    /Duplicate session prefix.*imp-b.*imp-a/,
  );

  const dupAliasRepo = createFixtureRepo([
    {
      folder: "alias-a",
      manifest: makeValidManifest({ id: "alias_a", session_prefix: "aliasa_", aliases: ["Shared_Alias"] }),
      files: { "adapter.mjs": "export {};\n" },
    },
    {
      folder: "alias-b",
      manifest: makeValidManifest({ id: "alias_b", session_prefix: "aliasb_", aliases: ["shared_alias"] }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  assert.throws(
    () => buildRegistry({ rootDir: dupAliasRepo, write: false }),
    /Duplicate alias.*alias-b.*alias-a/,
  );

  const idCollidesWithPriorAliasRepo = createFixtureRepo([
    {
      folder: "alias-collider",
      manifest: makeValidManifest({ id: "other_tool", session_prefix: "othert_", aliases: ["TARGET_TOOL"] }),
      files: { "adapter.mjs": "export {};\n" },
    },
    {
      folder: "id-owner",
      manifest: makeValidManifest({ id: "target_tool", session_prefix: "targett_", aliases: ["target_cli"] }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  assert.throws(
    () => buildRegistry({ rootDir: idCollidesWithPriorAliasRepo, write: false }),
    /Plugin id "target_tool".*id-owner.*collides with alias "TARGET_TOOL".*alias-collider/,
  );

  const aliasCollidesWithPriorIdRepo = createFixtureRepo([
    {
      folder: "a-id-owner",
      manifest: makeValidManifest({ id: "target_tool", session_prefix: "targett_", aliases: ["target_cli"] }),
      files: { "adapter.mjs": "export {};\n" },
    },
    {
      folder: "z-alias-collider",
      manifest: makeValidManifest({ id: "other_tool", session_prefix: "othert_", aliases: ["TARGET_TOOL"] }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  assert.throws(
    () => buildRegistry({ rootDir: aliasCollidesWithPriorIdRepo, write: false }),
    /Duplicate alias "TARGET_TOOL".*z-alias-collider.*collides with plugin id "target_tool".*a-id-owner/,
  );

  // G10: Symlinks inside plugin directory and at plugin folder level
  const symlinkFileRepo = createFixtureRepo([
    {
      folder: "sym-inner",
      manifest: makeValidManifest({ id: "sym_inner", session_prefix: "syminner_" }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  const externalFile = path.join(fixturesRoot, "external-target.mjs");
  fs.writeFileSync(externalFile, "export {};\n", "utf8");
  let innerSymlinkCreated = false;
  try {
    fs.symlinkSync(externalFile, path.join(symlinkFileRepo, "plugins", "sym-inner", "linked.mjs"));
    innerSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }
  if (innerSymlinkCreated) {
    assert.throws(() => buildRegistry({ rootDir: symlinkFileRepo, write: false }), /Symlink is not allowed/);
  }

  const symlinkDirRepo = createFixtureRepo([]);
  const externalPluginDir = path.join(fixturesRoot, "external-plugin-dir");
  fs.mkdirSync(externalPluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(externalPluginDir, "plugin.json"),
    JSON.stringify(makeValidManifest({ id: "sym_dir", session_prefix: "symdir_" }), null, 2),
    "utf8",
  );
  fs.writeFileSync(path.join(externalPluginDir, "adapter.mjs"), "export {};\n", "utf8");
  let folderSymlinkCreated = false;
  try {
    fs.symlinkSync(externalPluginDir, path.join(symlinkDirRepo, "plugins", "linked-folder"), "dir");
    folderSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }
  if (folderSymlinkCreated) {
    assert.throws(() => buildRegistry({ rootDir: symlinkDirRepo, write: false }), /Symlink is not allowed/);
  }

  // G11: Case-insensitive relative file path collision per plugin
  const caseRepo = createFixtureRepo([
    {
      folder: "case-plugin",
      manifest: makeValidManifest({ id: "case_plugin", session_prefix: "casep_" }),
      files: { "adapter.mjs": "export {};\n", "Helper.mjs": "export const a = 1;\n" },
    },
  ]);
  const casePluginDir = path.join(caseRepo, "plugins", "case-plugin");
  fs.writeFileSync(path.join(casePluginDir, "helper.mjs"), "export const b = 2;\n", "utf8");
  const diskEntries = fs.readdirSync(casePluginDir);
  if (diskEntries.includes("Helper.mjs") && diskEntries.includes("helper.mjs")) {
    assert.throws(
      () => buildRegistry({ rootDir: caseRepo, write: false }),
      /Case-insensitive file path collision/,
    );
  }
  assert.throws(
    () =>
      validateRegistryEntry({
        ...makeValidManifest({ id: "case_entry", session_prefix: "casee_" }),
        files: [
          { path: "adapter.mjs", url: "plugins/c/adapter.mjs", sha256: "a".repeat(64), size: 10 },
          { path: "Helper.mjs", url: "plugins/c/Helper.mjs", sha256: "b".repeat(64), size: 10 },
          { path: "helper.mjs", url: "plugins/c/helper.mjs", sha256: "c".repeat(64), size: 10 },
        ],
      }),
    /Case-insensitive file path collision/,
  );

  // G12: Runner file count, file byte size, total byte size, and registry byte size limits
  const manyFiles = { "adapter.mjs": "export {};\n" };
  for (let i = 0; i < MAX_PLUGIN_FILES; i += 1) {
    manyFiles[`extra/f${i}.txt`] = "x";
  }
  const tooManyFilesRepo = createFixtureRepo([
    {
      folder: "many-files",
      manifest: makeValidManifest({ id: "many_files", session_prefix: "manyf_" }),
      files: manyFiles,
    },
  ]);
  assert.throws(
    () => buildRegistry({ rootDir: tooManyFilesRepo, write: false }),
    /MAX_PLUGIN_FILES/,
  );

  const sizeLimitRepo = createFixtureRepo([
    {
      folder: "size-limit",
      manifest: makeValidManifest({
        id: "size_limit",
        session_prefix: "sizel_",
        description: "中文多字节描述测试".repeat(20),
      }),
      files: {
        "adapter.mjs": "export {};\n",
        "payload-a.txt": "a".repeat(600),
        "payload-b.txt": "b".repeat(600),
      },
    },
  ]);
  assert.throws(
    () =>
      buildRegistry({
        rootDir: sizeLimitRepo,
        write: false,
        limits: { maxPluginFileBytes: 512 },
      }),
    /MAX_PLUGIN_FILE_BYTES/,
  );
  assert.throws(
    () =>
      buildRegistry({
        rootDir: sizeLimitRepo,
        write: false,
        limits: { maxPluginTotalBytes: 1024 },
      }),
    /MAX_PLUGIN_TOTAL_BYTES/,
  );
  assert.throws(
    () =>
      buildRegistry({
        rootDir: sizeLimitRepo,
        write: false,
        limits: { maxRegistryBytes: 512 },
      }),
    /MAX_REGISTRY_BYTES/,
  );
  assert.throws(
    () =>
      validateRegistryEntry({
        ...makeValidManifest({ id: "oversize_file", session_prefix: "overf_" }),
        files: [
          { path: "adapter.mjs", url: "plugins/o/adapter.mjs", sha256: "a".repeat(64), size: 10 },
          {
            path: "blob.bin",
            url: "plugins/o/blob.bin",
            sha256: "b".repeat(64),
            size: MAX_PLUGIN_FILE_BYTES + 1,
          },
        ],
      }),
    /MAX_PLUGIN_FILE_BYTES/,
  );
  assert.throws(
    () =>
      validateRegistryEntry({
        ...makeValidManifest({ id: "oversize_total", session_prefix: "overt_" }),
        files: [
          { path: "adapter.mjs", url: "plugins/o/adapter.mjs", sha256: "a".repeat(64), size: 10 },
          { path: "p1.bin", url: "plugins/o/p1.bin", sha256: "b".repeat(64), size: MAX_PLUGIN_FILE_BYTES },
          { path: "p2.bin", url: "plugins/o/p2.bin", sha256: "c".repeat(64), size: MAX_PLUGIN_FILE_BYTES },
          { path: "p3.bin", url: "plugins/o/p3.bin", sha256: "d".repeat(64), size: MAX_PLUGIN_FILE_BYTES },
          { path: "p4.bin", url: "plugins/o/p4.bin", sha256: "e".repeat(64), size: MAX_PLUGIN_FILE_BYTES },
        ],
      }),
    /MAX_PLUGIN_TOTAL_BYTES/,
  );

  // Code-point folder ordering: ASCII 'Z' (0x5A) must precede 'a' (0x61)
  const orderRepo = createFixtureRepo([
    {
      folder: "a_plugin",
      manifest: makeValidManifest({ id: "alpha_plugin", session_prefix: "alpha_", aliases: ["alpha_cli"] }),
      files: { "adapter.mjs": "export {};\n" },
    },
    {
      folder: "Z_plugin",
      manifest: makeValidManifest({ id: "zulu_plugin", session_prefix: "zulu_", aliases: ["zulu_cli"] }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  const orderedBuilt = buildRegistry({ rootDir: orderRepo, write: false });
  assert.deepEqual(
    orderedBuilt.registry.plugins.map((p) => p.id),
    ["zulu_plugin", "alpha_plugin"],
  );

  // Verify build-registry.mjs CLI --root and --check flags
  const buildScript = path.join(rootDir, "scripts", "build-registry.mjs");
  const cliWrite = spawnSync(process.execPath, [buildScript, "--root", orderRepo], {
    encoding: "utf8",
  });
  assert.equal(cliWrite.status, 0, cliWrite.stderr);
  const cliCheckOk = spawnSync(process.execPath, [buildScript, "--root", orderRepo, "--check"], {
    encoding: "utf8",
  });
  assert.equal(cliCheckOk.status, 0, cliCheckOk.stderr);
  fs.writeFileSync(path.join(orderRepo, "registry.json"), "{}\n", "utf8");
  const cliCheckFail = spawnSync(process.execPath, [buildScript, "--root", orderRepo, "--check"], {
    encoding: "utf8",
  });
  assert.notEqual(cliCheckFail.status, 0);

  // Subdirectory sorting before entrypoint (e.g. "000/example.txt" before "adapter.mjs" & "plugin.json")
  const subdirFirstRepo = createFixtureRepo([
    {
      folder: "subdir-first",
      manifest: makeValidManifest({ id: "subdir_first", session_prefix: "subdir_" }),
      files: {
        "000/example.txt": "nested file sorting before adapter.mjs\n",
        "adapter.mjs": "export {};\n",
      },
    },
  ]);
  const subdirWrite = spawnSync(process.execPath, [buildScript, "--root", subdirFirstRepo], {
    encoding: "utf8",
  });
  assert.equal(subdirWrite.status, 0, subdirWrite.stderr);
  const subdirRegistry = validateRegistryOnDisk(subdirFirstRepo, { minPlugins: 1 });
  assert.equal(subdirRegistry.plugins[0].files[0].path, "000/example.txt");
  const subdirCheck = spawnSync(
    process.execPath,
    [buildScript, "--root", subdirFirstRepo, "--check"],
    { encoding: "utf8" },
  );
  assert.equal(subdirCheck.status, 0, subdirCheck.stderr);

  console.log("PASS: negative contract & integrity fixtures (G01-G12, code-point ordering, --check CLI)");

  // 9. Magpie standalone usage module & 8-rule synthetic parity fixture suite
  await validateMagpieUsageParity({ rootDir, tmpHome, registry });

  await (await import("./validate-jetbrains-junie.mjs")).default({
    rootDir,
    registry,
    tmpHome,
    callAdapter,
    callAdapterRaw,
  });
  // 10. CCS account-profile ACP plugin isolated fake-CLI tests
  const ccsEntry = registry.plugins.find((p) => p.id === "ccs");
  assert.ok(ccsEntry, "Missing ccs entry in registry.json");
  assert.equal(ccsEntry.session_prefix, "ccs_");
  assert.deepEqual(ccsEntry.aliases, ["ccs_account"]);
  assert.deepEqual(ccsEntry.capabilities, {
    discover: true,
    launch: true,
    resume: true,
    models: false,
    history: false,
    approvals: false,
  });

  const ccsPluginDir = path.join(rootDir, "plugins/ccs");
  const ccsFakeBinDir = path.join(tmpHome, "ccs-fake-bin");
  fs.mkdirSync(ccsFakeBinDir, { recursive: true });
  const ccsInvocationLog = path.join(tmpHome, "ccs-invocations.jsonl");
  const fakeCcsScript = path.join(ccsFakeBinDir, "ccs");
  const fakeCcsBody = [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const args = process.argv.slice(2);',
    'const logPath = process.env.CCS_TEST_LOG;',
    'const isVersion = args.includes("--version");',
    'if (logPath) {',
    '  const entry = { args, noPreDispatch: process.env.CCS_NO_PRE_DISPATCH || null };',
    '  if (isVersion) entry.ccsDir = process.env.CCS_DIR || null;',
    '  fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n");',
    '}',
    'if (isVersion) {',
    '  if (process.env.CCS_NO_PRE_DISPATCH === "1") {',
    '    process.stderr.write("pre-dispatch disabled: --version skipped\\n");',
    '    process.exit(1);',
    '  }',
    '  if (process.env.CCS_DIR) {',
    '    fs.writeFileSync(path.join(process.env.CCS_DIR, "probe-touch.tmp"), "ok", "utf8");',
    '  }',
    '  process.stdout.write("ccs 8.11.1-fake\\n");',
    '  process.exit(0);',
    '}',
    'const profile = args[0] || "";',
    'const pIdx = args.indexOf("-p");',
    'const prompt = pIdx >= 0 ? (args[pIdx + 1] || "") : "";',
    'const rIdx = args.indexOf("--resume");',
    'const resumeId = rIdx >= 0 ? (args[rIdx + 1] || "") : null;',
    'if (prompt === "IGNORE_TERM") {',
    '  process.on("SIGTERM", () => process.stdout.write(JSON.stringify({ type: "text", text: "late-timeout-output" }) + "\\n"));',
    '  fs.writeFileSync(process.env.CCS_PID_FILE, String(process.pid));',
    '  setTimeout(() => process.exit(1), 6000);',
    '  return;',
    '}',
    'if (prompt.includes("SLEEP_FOR_CANCEL")) {',
    '  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cancel_sess_1" }) + "\\n");',
    '  const timer = setInterval(() => {}, 1000);',
    '  process.on("SIGTERM", () => { clearInterval(timer); process.exit(143); });',
    '  return;',
    '}',
    'if (prompt.includes("DELAY_NORMAL_EXIT")) {',
    '  const sessId = resumeId || ("native_" + profile + "_delayed");',
    '  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sessId }) + "\\n");',
    '  setTimeout(() => {',
    '    process.stdout.write(JSON.stringify({',
    '      type: "assistant",',
    '      message: { content: [{ type: "text", text: "profile=" + profile + ";resume=" + (resumeId || "new") + ";prompt=" + prompt }] }',
    '    }) + "\\n");',
    '    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: sessId, result: "done" }) + "\\n");',
    '    process.exit(0);',
    '  }, 350);',
    '  return;',
    '}',
    'const sessId = resumeId || ("native_" + profile + "_001");',
    'process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sessId }) + "\\n");',
    'process.stdout.write(JSON.stringify({',
    '  type: "assistant",',
    '  message: { content: [{ type: "text", text: "profile=" + profile + ";resume=" + (resumeId || "new") + ";prompt=" + prompt }] }',
    '}) + "\\n");',
    'process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: sessId, result: "done" }) + "\\n");',
  ].join("\n") + "\n";
  fs.writeFileSync(fakeCcsScript, fakeCcsBody, "utf8");
  fs.chmodSync(fakeCcsScript, 0o755);
  if (process.platform === "win32") {
    fs.writeFileSync(
      path.join(ccsFakeBinDir, "ccs.cmd"),
      `@echo off\r\n"${process.execPath}" "${fakeCcsScript}" %*\r\n`,
      "utf8",
    );
  }

  // 5a. Missing CLI check
  const ccsMissingCliHome = path.join(tmpHome, "ccs-missing-cli-home");
  fs.mkdirSync(ccsMissingCliHome, { recursive: true });
  const [ccsNoCliInit, ccsNoCliProbe, ccsNoCliDisc] = await callAdapter(
    ccsPluginDir,
    {
      HOME: ccsMissingCliHome,
      USERPROFILE: ccsMissingCliHome,
      PATH: "",
      CCS_BINARY: "",
      CCS_HOME: "",
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(ccsNoCliInit.protocolVersion, "1.0");
  assert.deepEqual(ccsNoCliInit.capabilities, ccsEntry.capabilities);
  assert.equal(ccsNoCliProbe.available, false);
  assert.ok(typeof ccsNoCliProbe.error === "string" && ccsNoCliProbe.error.length > 0);
  assert.deepEqual(ccsNoCliDisc.profiles, []);
  assert.deepEqual(ccsNoCliDisc.sessions, []);
  assert.equal(fs.existsSync(path.join(ccsMissingCliHome, ".ccs")), false);

  // 5b. Missing config check (CLI present, no ~/.ccs/)
  const ccsEmptyHome = path.join(tmpHome, "ccs-empty-home");
  fs.mkdirSync(ccsEmptyHome, { recursive: true });
  const ccsPathEnv = `${ccsFakeBinDir}${path.delimiter}${path.dirname(process.execPath)}`;
  const [ccsEmptyProbe, ccsEmptyDisc, ccsEmptyNewRaw] = await callAdapterRaw(
    ccsPluginDir,
    {
      HOME: ccsEmptyHome,
      USERPROFILE: ccsEmptyHome,
      PATH: ccsPathEnv,
      CCS_NO_PRE_DISPATCH: "1",
      CCS_TEST_LOG: ccsInvocationLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["session/new", { cwd: ccsEmptyHome }],
    ],
  );
  assert.equal(ccsEmptyProbe.result?.available, true);
  assert.equal(ccsEmptyProbe.result?.version, "8.11.1-fake");
  assert.deepEqual(ccsEmptyDisc.result?.profiles, []);
  assert.equal(ccsEmptyNewRaw.error?.code, -32602);
  assert.equal(fs.existsSync(path.join(ccsEmptyHome, ".ccs")), false);

  // Verify probe deleted CCS_NO_PRE_DISPATCH, used and cleaned up a temporary CCS_DIR, and discover did NOT spawn ccs
  const probeLogs = fs.readFileSync(ccsInvocationLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(probeLogs.length, 1);
  assert.deepEqual(probeLogs[0].args, ["--version"]);
  assert.equal(probeLogs[0].noPreDispatch, null);
  assert.ok(typeof probeLogs[0].ccsDir === "string" && probeLogs[0].ccsDir.length > 0);
  assert.notEqual(probeLogs[0].ccsDir, path.join(ccsEmptyHome, ".ccs"));
  assert.equal(fs.existsSync(probeLogs[0].ccsDir), false, "Temporary probe CCS_DIR must be removed after probe");

  // 5c. Populated config: account discovery (non-secret, non-mutating), dual-profile isolation, resume, rejection, cancel
  const ccsHome = path.join(tmpHome, "ccs-full-home");
  const ccsCfgDir = path.join(ccsHome, ".ccs");
  fs.mkdirSync(ccsCfgDir, { recursive: true });
  const configYamlPath = path.join(ccsCfgDir, "config.yaml");
  const profilesJsonPath = path.join(ccsCfgDir, "profiles.json");
  const configYamlContent = [
    "version: 2",
    "default: work",
    "accounts:",
    "  work:",
    '    created: "2026-10-01T00:00:00Z"',
    "    context_mode: isolated",
    '    oauth_token: "SECRET_SHOULD_NEVER_LEAK_YAML"',
    "  personal: {}",
    "profiles:",
    "  glm:",
    "    type: api",
    "    settings: ~/.ccs/glm.settings.json",
    "cliproxy:",
    "  variants:",
    "    myproxy:",
    "      provider: gemini",
  ].join("\n") + "\n";
  const profilesJsonContent = JSON.stringify(
    {
      default: "work",
      profiles: {
        work: {
          type: "account",
          created: "2026-10-01T00:00:00Z",
          api_key: "SECRET_SHOULD_NEVER_LEAK_JSON",
        },
        staging: {
          type: "account",
          created: "2026-10-02T00:00:00Z",
        },
      },
    },
    null,
    2,
  ) + "\n";
  fs.writeFileSync(configYamlPath, configYamlContent, "utf8");
  fs.writeFileSync(profilesJsonPath, profilesJsonContent, "utf8");
  fs.writeFileSync(ccsInvocationLog, "", "utf8");

  const ccsClient = startAdapterSession(ccsPluginDir, {
    HOME: ccsHome,
    USERPROFILE: ccsHome,
    PATH: ccsPathEnv,
    CCS_TEST_LOG: ccsInvocationLog,
  });
  try {
    const discResp = await ccsClient.rpcRaw("agenthub/discover", {});
    assert.ok(!discResp.error);
    const discoveredNames = discResp.result.profiles.map((p) => p.name);
    assert.deepEqual(discoveredNames, ["personal", "staging", "work"]);
    const discSerialized = JSON.stringify(discResp.result);
    assert.equal(discSerialized.includes("SECRET_SHOULD_NEVER_LEAK"), false);
    assert.equal(discSerialized.includes("glm"), false);
    assert.equal(discSerialized.includes("myproxy"), false);
    // Discovery must not spawn ccs or mutate ~/.ccs/
    assert.equal(fs.readFileSync(ccsInvocationLog, "utf8"), "");
    assert.deepEqual(fs.readdirSync(ccsCfgDir).sort(), ["config.yaml", "profiles.json"]);
    assert.equal(fs.readFileSync(configYamlPath, "utf8"), configYamlContent);
    assert.equal(fs.readFileSync(profilesJsonPath, "utf8"), profilesJsonContent);

    // Reject settings and cliproxy profiles on session/new and session/load
    const settingsNew = await ccsClient.rpcRaw("session/new", { cwd: ccsHome, _meta: { profile: "glm" } });
    assert.equal(settingsNew.error?.code, -32602);
    assert.match(settingsNew.error?.message || "", /settings/i);
    assert.match(settingsNew.error?.message || "", /account/i);

    const cliproxyVariantNew = await ccsClient.rpcRaw("session/new", { cwd: ccsHome, _meta: { profile: "myproxy" } });
    assert.equal(cliproxyVariantNew.error?.code, -32602);
    assert.match(cliproxyVariantNew.error?.message || "", /cliproxy/i);

    const cliproxyBuiltinNew = await ccsClient.rpcRaw("session/new", { cwd: ccsHome, _meta: { profile: "gemini" } });
    assert.equal(cliproxyBuiltinNew.error?.code, -32602);
    assert.match(cliproxyBuiltinNew.error?.message || "", /cliproxy/i);

    const settingsLoad = await ccsClient.rpcRaw("session/load", { sessionId: "ccs_glm__sess1", cwd: ccsHome });
    assert.equal(settingsLoad.error?.code, -32602);
    const cliproxyLoad = await ccsClient.rpcRaw("session/load", { sessionId: "ccs_myproxy__sess1", cwd: ccsHome });
    assert.equal(cliproxyLoad.error?.code, -32602);

    // Dual-profile isolation: work vs personal
    const workNew = await ccsClient.rpcRaw("session/new", { cwd: ccsHome, _meta: { profile: "work" } });
    const personalNew = await ccsClient.rpcRaw("session/new", { cwd: ccsHome, _meta: { profile: "personal" } });
    assert.ok(workNew.result?.sessionId?.startsWith("ccs_work__"));
    assert.ok(personalNew.result?.sessionId?.startsWith("ccs_personal__"));

    const workPrompt = await ccsClient.rpcRaw("session/prompt", {
      sessionId: workNew.result.sessionId,
      prompt: [{ text: "hello work" }],
    });
    assert.equal(workPrompt.result?.stopReason, "end_turn");

    const personalPrompt = await ccsClient.rpcRaw("session/prompt", {
      sessionId: personalNew.result.sessionId,
      prompt: [{ text: "hello personal" }],
    });
    assert.equal(personalPrompt.result?.stopReason, "end_turn");

    const workUpdates = ccsClient.notifications.filter(
      (n) => n.method === "session/update" && n.params?.sessionId === workNew.result.sessionId,
    );
    const personalUpdates = ccsClient.notifications.filter(
      (n) => n.method === "session/update" && n.params?.sessionId === personalNew.result.sessionId,
    );
    assert.ok(workUpdates.some((u) => u.params?.update?.content?.text?.includes("profile=work;resume=new;prompt=hello work")));
    assert.ok(
      personalUpdates.some((u) => u.params?.update?.content?.text?.includes("profile=personal;resume=new;prompt=hello personal")),
    );

    // Resume on owning profile works, cross-profile mismatch is rejected
    const resumeId = "ccs_work__existing_sess_42";
    const mismatchLoad = await ccsClient.rpcRaw("session/load", {
      sessionId: resumeId,
      cwd: ccsHome,
      _meta: { profile: "personal" },
    });
    assert.equal(mismatchLoad.error?.code, -32602);
    assert.match(mismatchLoad.error?.message || "", /mismatch/i);

    const mismatchPrompt = await ccsClient.rpcRaw("session/prompt", {
      sessionId: resumeId,
      prompt: [{ text: "leak check" }],
      _meta: { profile: "personal" },
    });
    assert.equal(mismatchPrompt.error?.code, -32602);
    assert.match(mismatchPrompt.error?.message || "", /mismatch/i);

    // Malformed / unsafe session IDs rejected
    for (const badId of [
      "ccs_../evil__abc",
      "ccs_work__../evil",
      "work__abc",
      "ccs_-flag__abc",
      "ccs_work__",
      "ccs___abc",
    ]) {
      const badLoad = await ccsClient.rpcRaw("session/load", { sessionId: badId, cwd: ccsHome });
      assert.equal(badLoad.error?.code, -32602, `Expected -32602 for bad sessionId ${badId}`);
    }

    const validLoad = await ccsClient.rpcRaw("session/load", { sessionId: resumeId, cwd: ccsHome });
    assert.equal(validLoad.result?.sessionId, resumeId);
    assert.equal(validLoad.result?.profile, "work");

    const resumedPrompt = await ccsClient.rpcRaw("session/prompt", {
      sessionId: resumeId,
      prompt: [{ text: "continue work" }],
    });
    assert.equal(resumedPrompt.result?.stopReason, "end_turn");

    const spawnLogs = fs.readFileSync(ccsInvocationLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(spawnLogs.length, 3);
    assert.deepEqual(spawnLogs[0], {
      args: ["work", "-p", "hello work", "--output-format", "stream-json", "--verbose"],
      noPreDispatch: "1",
    });
    assert.deepEqual(spawnLogs[1], {
      args: ["personal", "-p", "hello personal", "--output-format", "stream-json", "--verbose"],
      noPreDispatch: "1",
    });
    assert.deepEqual(spawnLogs[2], {
      args: ["work", "--resume", "existing_sess_42", "-p", "continue work", "--output-format", "stream-json", "--verbose"],
      noPreDispatch: "1",
    });

    // session/cancel terminates in-flight child cleanly
    const cancelNew = await ccsClient.rpcRaw("session/new", { cwd: ccsHome, _meta: { profile: "staging" } });
    const cancelSid = cancelNew.result.sessionId;
    const cancelPromptPromise = ccsClient.rpcRaw("session/prompt", {
      sessionId: cancelSid,
      prompt: [{ text: "SLEEP_FOR_CANCEL" }],
    });
    await new Promise((r) => setTimeout(r, 150));
    const cancelAck = await ccsClient.rpcRaw("session/cancel", { sessionId: cancelSid });
    assert.equal(cancelAck.result?.stopReason, "cancelled");
    const cancelledPrompt = await cancelPromptPromise;
    assert.equal(cancelledPrompt.result?.stopReason, "cancelled");

    // session/load during an in-flight prompt preserves the same state object so next turn succeeds
    const reloadNew = await ccsClient.rpcRaw("session/new", { cwd: ccsHome, _meta: { profile: "work" } });
    const reloadSid = reloadNew.result.sessionId;
    const reloadFirstPromptPromise = ccsClient.rpcRaw("session/prompt", {
      sessionId: reloadSid,
      prompt: [{ text: "DELAY_NORMAL_EXIT" }],
    });
    await new Promise((r) => setTimeout(r, 80));
    const midFlightLoad = await ccsClient.rpcRaw("session/load", { sessionId: reloadSid, cwd: ccsHome });
    assert.ok(!midFlightLoad.error, `Unexpected error on mid-flight session/load: ${midFlightLoad.error?.message}`);
    assert.equal(midFlightLoad.result?.sessionId, reloadSid);
    const reloadFirstPrompt = await reloadFirstPromptPromise;
    assert.equal(reloadFirstPrompt.result?.stopReason, "end_turn");

    const reloadSecondPrompt = await ccsClient.rpcRaw("session/prompt", {
      sessionId: reloadSid,
      prompt: [{ text: "after mid-flight load" }],
    });
    assert.ok(
      !reloadSecondPrompt.error,
      `Unexpected error on prompt after mid-flight load: ${reloadSecondPrompt.error?.message}`,
    );
    assert.equal(reloadSecondPrompt.result?.stopReason, "end_turn");
    const reloadUpdates = ccsClient.notifications.filter(
      (n) => n.method === "session/update" && n.params?.sessionId === reloadSid,
    );
    assert.ok(
      reloadUpdates.some((u) =>
        u.params?.update?.content?.text?.includes("profile=work;resume=native_work_delayed;prompt=after mid-flight load"),
      ),
    );

    // session/load during an in-flight prompt preserves cancel semantics and allows subsequent turns
    const reloadCancelNew = await ccsClient.rpcRaw("session/new", { cwd: ccsHome, _meta: { profile: "staging" } });
    const reloadCancelSid = reloadCancelNew.result.sessionId;
    const reloadCancelPromptPromise = ccsClient.rpcRaw("session/prompt", {
      sessionId: reloadCancelSid,
      prompt: [{ text: "SLEEP_FOR_CANCEL" }],
    });
    await new Promise((r) => setTimeout(r, 80));
    const midFlightCancelLoad = await ccsClient.rpcRaw("session/load", { sessionId: reloadCancelSid, cwd: ccsHome });
    assert.ok(!midFlightCancelLoad.error);
    const midFlightCancelAck = await ccsClient.rpcRaw("session/cancel", { sessionId: reloadCancelSid });
    assert.equal(midFlightCancelAck.result?.cancelled, true);
    assert.equal(midFlightCancelAck.result?.stopReason, "cancelled");
    const midFlightCancelledPrompt = await reloadCancelPromptPromise;
    assert.equal(midFlightCancelledPrompt.result?.stopReason, "cancelled");
    const postCancelPrompt = await ccsClient.rpcRaw("session/prompt", {
      sessionId: reloadCancelSid,
      prompt: [{ text: "after reload and cancel" }],
    });
    assert.ok(!postCancelPrompt.error);
    assert.equal(postCancelPrompt.result?.stopReason, "end_turn");

    // Verify ~/.ccs/ still untouched after all operations
    assert.deepEqual(fs.readdirSync(ccsCfgDir).sort(), ["config.yaml", "profiles.json"]);
  } finally {
    ccsClient.close();
  }

  // 5d. Sanitized CLI failure diagnostics: never leak raw stderr / local paths / account info over JSON-RPC
  const ccsDiagBinDir = path.join(tmpHome, "ccs-diag-bin");
  fs.mkdirSync(ccsDiagBinDir, { recursive: true });
  const ccsSyntheticEmail = "synthetic.ccs.user+diag@example.invalid";
  const ccsSyntheticPath = "/home/synthetic-user/.ccs/accounts/work/credentials.json";
  const ccsSyntheticMarker = "CCS_PRIVATE_DIAG_CANARY_42a9c1";
  const ccsDiagScript = path.join(ccsDiagBinDir, "ccs-diag");
  const ccsDiagBody = [
    `#!${process.execPath}`,
    "const args = process.argv.slice(2);",
    'if (args.includes("--version")) {',
    '  process.stdout.write("ccs 8.11.1-diag\\n");',
    "  process.exit(0);",
    "}",
    'const pIdx = args.indexOf("-p");',
    'const prompt = pIdx >= 0 ? (args[pIdx + 1] || "") : "";',
    `const markers = "Account: ${ccsSyntheticEmail}\\nPath: ${ccsSyntheticPath}\\nCanary: ${ccsSyntheticMarker}\\n";`,
    'if (prompt.includes("FAIL_AUTH_STDERR")) {',
    '  process.stderr.write("Authentication required: please login\\n" + markers + "x".repeat(6000));',
    "  process.exit(1);",
    "}",
    'if (prompt.includes("FAIL_SIGNAL_STDERR")) {',
    '  process.stderr.write("Terminating abnormally\\n" + markers);',
    '  process.kill(process.pid, "SIGTERM");',
    "  setInterval(() => {}, 1000);",
    "  return;",
    "}",
    'if (prompt.includes("FAIL_RESULT_ERROR")) {',
    '  process.stdout.write(JSON.stringify({ type: "result", is_error: true, result: "Permission denied at " + markers }) + "\\n");',
    "  process.exit(2);",
    "}",
    'process.stderr.write("Internal failure\\n" + markers);',
    "process.exit(2);",
  ].join("\n") + "\n";
  fs.writeFileSync(ccsDiagScript, ccsDiagBody, "utf8");
  fs.chmodSync(ccsDiagScript, 0o755);
  let ccsDiagBinary = ccsDiagScript;
  if (process.platform === "win32") {
    ccsDiagBinary = path.join(ccsDiagBinDir, "ccs-diag.cmd");
    fs.writeFileSync(
      ccsDiagBinary,
      `@echo off\r\n"${process.execPath}" "${ccsDiagScript}" %*\r\n`,
      "utf8",
    );
  }

  const assertCcsSanitizedError = (resp, expectedStatusText, expectedCategory) => {
    assert.equal(resp.error?.code, -32000);
    const msg = resp.error?.message || "";
    const serialized = JSON.stringify(resp);
    assert.ok(msg.includes(expectedStatusText), `Expected '${expectedStatusText}' in: ${msg}`);
    assert.ok(msg.includes(expectedCategory), `Expected '${expectedCategory}' in: ${msg}`);
    for (const marker of [ccsSyntheticEmail, ccsSyntheticPath, ccsSyntheticMarker]) {
      assert.ok(!serialized.includes(marker), `Synthetic diagnostic marker '${marker}' leaked into response: ${serialized}`);
    }
  };

  const ccsDiagClient = startAdapterSession(ccsPluginDir, {
    HOME: ccsHome,
    USERPROFILE: ccsHome,
    PATH: "",
    CCS_BINARY: ccsDiagBinary,
  });
  try {
    const diagProbe = await ccsDiagClient.rpcRaw("agenthub/probe", {});
    assert.equal(diagProbe.result?.available, true);
    assert.equal(diagProbe.result?.version, "8.11.1-diag");

    const diagNew = await ccsDiagClient.rpcRaw("session/new", { cwd: ccsHome, _meta: { profile: "work" } });
    assert.ok(diagNew.result?.sessionId?.startsWith("ccs_work__"));

    const genericFail = await ccsDiagClient.rpcRaw("session/prompt", {
      sessionId: diagNew.result.sessionId,
      prompt: [{ text: "FAIL_GENERIC_STDERR" }],
    });
    assertCcsSanitizedError(genericFail, "code 2", "process exit error");

    const authFail = await ccsDiagClient.rpcRaw("session/prompt", {
      sessionId: diagNew.result.sessionId,
      prompt: [{ text: "FAIL_AUTH_STDERR" }],
    });
    assertCcsSanitizedError(authFail, "code 1", "authentication error");
    assert.notEqual(genericFail.error?.message, authFail.error?.message);

    const resultFail = await ccsDiagClient.rpcRaw("session/prompt", {
      sessionId: diagNew.result.sessionId,
      prompt: [{ text: "FAIL_RESULT_ERROR" }],
    });
    assertCcsSanitizedError(resultFail, "code 2", "permission error");

    if (process.platform !== "win32") {
      const signalFail = await ccsDiagClient.rpcRaw("session/prompt", {
        sessionId: diagNew.result.sessionId,
        prompt: [{ text: "FAIL_SIGNAL_STDERR" }],
      });
      assertCcsSanitizedError(signalFail, "SIGTERM", "signal termination");
    }
  } finally {
    ccsDiagClient.close();
  }

  // 5e. Invalid CCS_BINARY overrides and hardened probe failure diagnostics (with canary leak checks)
  const missingCcsBin = path.join(ccsDiagBinDir, "does-not-exist-ccs");
  const [ccsProbeMissingOverride] = await callAdapter(
    ccsPluginDir,
    { HOME: ccsHome, USERPROFILE: ccsHome, PATH: ccsPathEnv, CCS_BINARY: missingCcsBin },
    [["agenthub/probe", {}]],
  );
  assert.equal(ccsProbeMissingOverride.available, false);
  assert.equal(ccsProbeMissingOverride.binary_path, null);
  assert.equal(ccsProbeMissingOverride.version, null);
  assert.ok((ccsProbeMissingOverride.error || "").includes("CCS_BINARY"));
  assert.ok((ccsProbeMissingOverride.error || "").includes(missingCcsBin));

  const [ccsProbeDirOverride] = await callAdapter(
    ccsPluginDir,
    { HOME: ccsHome, USERPROFILE: ccsHome, PATH: ccsPathEnv, CCS_BINARY: ccsDiagBinDir },
    [["agenthub/probe", {}]],
  );
  assert.equal(ccsProbeDirOverride.available, false);
  assert.equal(ccsProbeDirOverride.binary_path, null);
  assert.equal(ccsProbeDirOverride.version, null);
  assert.ok((ccsProbeDirOverride.error || "").includes("CCS_BINARY"));
  assert.ok((ccsProbeDirOverride.error || "").includes(ccsDiagBinDir));

  // Empty CCS_BINARY="" preserves missing-CLI behavior without crashing even when PATH has ccs
  const [ccsProbeEmptyOverride] = await callAdapter(
    ccsPluginDir,
    { HOME: ccsHome, USERPROFILE: ccsHome, PATH: ccsPathEnv, CCS_BINARY: "" },
    [["agenthub/probe", {}]],
  );
  assert.equal(ccsProbeEmptyOverride.available, false);
  assert.equal(ccsProbeEmptyOverride.binary_path, null);
  assert.equal(ccsProbeEmptyOverride.version, null);
  assert.ok(typeof ccsProbeEmptyOverride.error === "string" && ccsProbeEmptyOverride.error.length > 0);

  // Invalid CCS_PROBE_TIMEOUT_MS falls back safely to default on healthy binary
  const [ccsProbeInvalidTimeoutFallback] = await callAdapter(
    ccsPluginDir,
    {
      HOME: ccsEmptyHome,
      USERPROFILE: ccsEmptyHome,
      PATH: ccsPathEnv,
      CCS_PROBE_TIMEOUT_MS: "not-a-number",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(ccsProbeInvalidTimeoutFallback.available, true);
  assert.equal(ccsProbeInvalidTimeoutFallback.version, "8.11.1-fake");

  const assertNoCcsCanaries = (payload) => {
    const serialized = JSON.stringify(payload);
    for (const marker of [ccsSyntheticEmail, ccsSyntheticPath, ccsSyntheticMarker]) {
      assert.ok(!serialized.includes(marker), `Synthetic canary '${marker}' leaked into payload: ${serialized}`);
    }
  };

  if (process.platform !== "win32") {
    // 0644 non-executable probe
    const ccsNonExecFile = path.join(ccsDiagBinDir, "ccs-non-exec");
    fs.writeFileSync(ccsNonExecFile, "#!/bin/sh\necho ccs 8.11.1\n", "utf8");
    fs.chmodSync(ccsNonExecFile, 0o644);
    const [ccsProbeEacces] = await callAdapter(
      ccsPluginDir,
      { HOME: ccsHome, USERPROFILE: ccsHome, PATH: "", CCS_BINARY: ccsNonExecFile },
      [["agenthub/probe", {}]],
    );
    assert.equal(ccsProbeEacces.available, false);
    assert.equal(ccsProbeEacces.binary_path, null);
    assert.equal(ccsProbeEacces.version, null);
    assert.ok((ccsProbeEacces.error || "").includes("CCS_BINARY"));
    assert.match(ccsProbeEacces.error || "", /permission error.*EACCES/i);

    // 0644 file earlier in PATH must not shadow executable 0755 ccs later in PATH
    const ccsShadowDir = path.join(tmpHome, "ccs-shadow-path-dir");
    fs.mkdirSync(ccsShadowDir, { recursive: true });
    const ccsShadowFile = path.join(ccsShadowDir, "ccs");
    fs.writeFileSync(ccsShadowFile, "#!/bin/sh\necho ccs 0.0.0-shadow\n", "utf8");
    fs.chmodSync(ccsShadowFile, 0o644);
    const [ccsProbeUnshadowed] = await callAdapter(
      ccsPluginDir,
      {
        HOME: ccsEmptyHome,
        USERPROFILE: ccsEmptyHome,
        PATH: `${ccsShadowDir}${path.delimiter}${ccsPathEnv}`,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(ccsProbeUnshadowed.available, true);
    assert.equal(ccsProbeUnshadowed.binary_path, fakeCcsScript);
    assert.equal(ccsProbeUnshadowed.version, "8.11.1-fake");
    assert.equal(ccsProbeUnshadowed.error, null);

    // Non-zero exit on --version with stderr canaries
    const ccsProbeFailScript = path.join(ccsDiagBinDir, "ccs-probe-exit2");
    fs.writeFileSync(
      ccsProbeFailScript,
      `#!${process.execPath}\nprocess.stderr.write("Unexpected failure\\nAccount: ${ccsSyntheticEmail}\\nPath: ${ccsSyntheticPath}\\nCanary: ${ccsSyntheticMarker}\\n");\nprocess.exit(2);\n`,
      "utf8",
    );
    fs.chmodSync(ccsProbeFailScript, 0o755);
    const [ccsProbeExit2] = await callAdapter(
      ccsPluginDir,
      { HOME: ccsHome, USERPROFILE: ccsHome, PATH: "", CCS_BINARY: ccsProbeFailScript },
      [["agenthub/probe", {}]],
    );
    assert.equal(ccsProbeExit2.available, false);
    assert.equal(ccsProbeExit2.binary_path, null);
    assert.equal(ccsProbeExit2.version, null);
    assert.ok((ccsProbeExit2.error || "").includes("code 2"));
    assert.ok((ccsProbeExit2.error || "").includes("process exit error"));
    assertNoCcsCanaries(ccsProbeExit2);

    // Signal termination on --version with stderr canaries
    const ccsProbeSignalScript = path.join(ccsDiagBinDir, "ccs-probe-signal");
    fs.writeFileSync(
      ccsProbeSignalScript,
      `#!${process.execPath}\nprocess.stderr.write("Account: ${ccsSyntheticEmail}\\nPath: ${ccsSyntheticPath}\\nCanary: ${ccsSyntheticMarker}\\n");\nprocess.kill(process.pid, "SIGTERM");\nsetInterval(() => {}, 1000);\n`,
      "utf8",
    );
    fs.chmodSync(ccsProbeSignalScript, 0o755);
    const [ccsProbeSignal] = await callAdapter(
      ccsPluginDir,
      { HOME: ccsHome, USERPROFILE: ccsHome, PATH: "", CCS_BINARY: ccsProbeSignalScript },
      [["agenthub/probe", {}]],
    );
    assert.equal(ccsProbeSignal.available, false);
    assert.equal(ccsProbeSignal.binary_path, null);
    assert.equal(ccsProbeSignal.version, null);
    assert.ok((ccsProbeSignal.error || "").includes("SIGTERM"));
    assert.ok((ccsProbeSignal.error || "").includes("signal termination"));
    assertNoCcsCanaries(ccsProbeSignal);

    // Probe timeout on --version (verifies temp CCS_DIR is still cleaned up on timeout)
    const ccsProbeTimeoutLog = path.join(tmpHome, "ccs-probe-timeout-dir.txt");
    const ccsProbeHangScript = path.join(ccsDiagBinDir, "ccs-probe-hang");
    fs.writeFileSync(
      ccsProbeHangScript,
      `#!${process.execPath}\nconst fs = require("node:fs");\nif (process.env.CCS_TIMEOUT_LOG) fs.writeFileSync(process.env.CCS_TIMEOUT_LOG, process.env.CCS_DIR || "", "utf8");\nprocess.stderr.write("Canary: ${ccsSyntheticMarker}\\n");\nsetInterval(() => {}, 60000);\n`,
      "utf8",
    );
    fs.chmodSync(ccsProbeHangScript, 0o755);
    const [ccsProbeTimeout] = await callAdapter(
      ccsPluginDir,
      {
        HOME: ccsHome,
        USERPROFILE: ccsHome,
        PATH: "",
        CCS_BINARY: ccsProbeHangScript,
        CCS_PROBE_TIMEOUT_MS: "150",
        CCS_TIMEOUT_LOG: ccsProbeTimeoutLog,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(ccsProbeTimeout.available, false);
    assert.equal(ccsProbeTimeout.binary_path, null);
    assert.equal(ccsProbeTimeout.version, null);
    assert.match(ccsProbeTimeout.error || "", /probe timeout|timed out/i);
    assertNoCcsCanaries(ccsProbeTimeout);
    if (fs.existsSync(ccsProbeTimeoutLog)) {
      const timedOutTempDir = fs.readFileSync(ccsProbeTimeoutLog, "utf8").trim();
      if (timedOutTempDir) {
        assert.equal(fs.existsSync(timedOutTempDir), false, "Temporary probe CCS_DIR must be cleaned up after timeout");
      }
    }

    // Semver-only version extraction: strip banners/warnings and return null when no semver is present
    const ccsBannerNoSemverScript = path.join(ccsDiagBinDir, "ccs-banner-no-semver");
    fs.writeFileSync(
      ccsBannerNoSemverScript,
      `#!${process.execPath}\nprocess.stdout.write("WARNING: token=sk-secret-banner-leak\\nNo semver here\\n");\nprocess.exit(0);\n`,
      "utf8",
    );
    fs.chmodSync(ccsBannerNoSemverScript, 0o755);
    const [ccsProbeNoSemver] = await callAdapter(
      ccsPluginDir,
      { HOME: ccsHome, USERPROFILE: ccsHome, PATH: "", CCS_BINARY: ccsBannerNoSemverScript },
      [["agenthub/probe", {}]],
    );
    assert.equal(ccsProbeNoSemver.available, true);
    assert.equal(ccsProbeNoSemver.binary_path, ccsBannerNoSemverScript);
    assert.equal(ccsProbeNoSemver.version, null);
    assert.equal(ccsProbeNoSemver.error, null);
    assert.equal(JSON.stringify(ccsProbeNoSemver).includes("sk-secret-banner-leak"), false);

    const ccsBannerWithSemverScript = path.join(ccsDiagBinDir, "ccs-banner-with-semver");
    fs.writeFileSync(
      ccsBannerWithSemverScript,
      `#!${process.execPath}\nprocess.stdout.write("WARNING: token=sk-secret-banner-leak\\n@kaitranntt/ccs v8.12.3-rc.1+build.42\\n");\nprocess.exit(0);\n`,
      "utf8",
    );
    fs.chmodSync(ccsBannerWithSemverScript, 0o755);
    const [ccsProbeBannerSemver] = await callAdapter(
      ccsPluginDir,
      { HOME: ccsHome, USERPROFILE: ccsHome, PATH: "", CCS_BINARY: ccsBannerWithSemverScript },
      [["agenthub/probe", {}]],
    );
    assert.equal(ccsProbeBannerSemver.available, true);
    assert.equal(ccsProbeBannerSemver.binary_path, ccsBannerWithSemverScript);
    assert.equal(ccsProbeBannerSemver.version, "8.12.3-rc.1+build.42");
    assert.equal(ccsProbeBannerSemver.error, null);
    assert.equal(JSON.stringify(ccsProbeBannerSemver).includes("sk-secret-banner-leak"), false);
  }

  // 5e2. Windows %~dp0 npm .cmd shim resolution and unsafe bin metacharacter rejection
  const ccsWinShimDir = path.join(tmpHome, "ccs-win-shim");
  const ccsWinDistDir = path.join(ccsWinShimDir, "node_modules", "@kaitranntt", "ccs", "dist");
  fs.mkdirSync(ccsWinDistDir, { recursive: true });
  const ccsWinJsTarget = path.join(ccsWinDistDir, "ccs.js");
  fs.writeFileSync(ccsWinJsTarget, "console.log('8.11.1');\n", "utf8");
  const ccsWinCmdShim = path.join(ccsWinShimDir, "ccs.cmd");
  fs.writeFileSync(
    ccsWinCmdShim,
    '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\@kaitranntt\\ccs\\dist\\ccs.js" %*\r\n',
    "utf8",
  );
  const ccsWinResolved = resolveCcsSpawn(ccsWinCmdShim, ["--version"], "win32");
  assert.equal(ccsWinResolved.command, process.execPath);
  assert.deepEqual(ccsWinResolved.args, [ccsWinJsTarget, "--version"]);
  assert.equal(ccsWinResolved.options.shell, undefined);
  assert.equal(ccsWinResolved.options.windowsHide, true);
  assert.throws(
    () => resolveCcsSpawn(path.join(ccsWinShimDir, "ccs&calc.cmd"), ["--version"], "win32"),
    /metacharacter/i,
  );

  // 5f. Config directory precedence: CCS_DIR (direct) > CCS_HOME (parent + .ccs) > ~/.ccs (read-only, non-secret)
  const ccsHomeParent = path.join(tmpHome, "ccs-home-parent");
  const ccsHomeParentDotCcs = path.join(ccsHomeParent, ".ccs");
  fs.mkdirSync(ccsHomeParentDotCcs, { recursive: true });
  const ccsHomeYaml = [
    "version: 2",
    "default: parent_acct",
    "accounts:",
    "  parent_acct:",
    '    created: "2026-11-01T00:00:00Z"',
    `    oauth_token: "${ccsSyntheticMarker}"`,
  ].join("\n") + "\n";
  fs.writeFileSync(path.join(ccsHomeParentDotCcs, "config.yaml"), ccsHomeYaml, "utf8");

  const ccsDirectDir = path.join(tmpHome, "ccs-direct-config-dir");
  fs.mkdirSync(ccsDirectDir, { recursive: true });
  const ccsDirectYaml = [
    "version: 2",
    "default: direct_acct",
    "accounts:",
    "  direct_acct:",
    '    created: "2026-11-02T00:00:00Z"',
    `    oauth_token: "${ccsSyntheticMarker}"`,
  ].join("\n") + "\n";
  fs.writeFileSync(path.join(ccsDirectDir, "config.yaml"), ccsDirectYaml, "utf8");

  const [ccsHomeDisc] = await callAdapter(
    ccsPluginDir,
    {
      HOME: ccsHome,
      USERPROFILE: ccsHome,
      CCS_HOME: ccsHomeParent,
      CCS_DIR: "",
      PATH: "",
      CCS_BINARY: "",
    },
    [["agenthub/discover", {}]],
  );
  assert.deepEqual(
    ccsHomeDisc.profiles.map((p) => p.name),
    ["parent_acct"],
  );
  assertNoCcsCanaries(ccsHomeDisc);
  assert.deepEqual(fs.readdirSync(ccsHomeParentDotCcs), ["config.yaml"]);

  const [ccsDirDisc] = await callAdapter(
    ccsPluginDir,
    {
      HOME: ccsHome,
      USERPROFILE: ccsHome,
      CCS_HOME: ccsHomeParent,
      CCS_DIR: ccsDirectDir,
      PATH: "",
      CCS_BINARY: "",
    },
    [["agenthub/discover", {}]],
  );
  assert.deepEqual(
    ccsDirDisc.profiles.map((p) => p.name),
    ["direct_acct"],
  );
  assertNoCcsCanaries(ccsDirDisc);
  assert.deepEqual(fs.readdirSync(ccsDirectDir), ["config.yaml"]);

  // 5g. Bounded CCS_PROMPT_TIMEOUT_MS on hung prompt turns + invalid timeout fallback
  const ccsPidFile = path.join(tmpHome, "ccs-timeout.pid");
  const ccsTimeoutClient = startAdapterSession(ccsPluginDir, {
    HOME: ccsHome,
    USERPROFILE: ccsHome,
    PATH: ccsPathEnv,
    CCS_PROMPT_TIMEOUT_MS: "750",
    CCS_PID_FILE: ccsPidFile,
  });
  try {
    const toNew = await ccsTimeoutClient.rpcRaw("session/new", { cwd: ccsHome, _meta: { profile: "work" } });
    assert.ok(toNew.result?.sessionId?.startsWith("ccs_work__"));
    const toPrompt = await ccsTimeoutClient.rpcRaw("session/prompt", {
      sessionId: toNew.result.sessionId,
      prompt: [{ text: process.platform === "win32" ? "SLEEP_FOR_CANCEL" : "IGNORE_TERM" }],
    });
    assert.equal(toPrompt.error?.code, -32000);
    assert.match(toPrompt.error?.message || "", /timed out/i);
    assert.match(toPrompt.error?.message || "", /ccs/i);
    assertNoCcsCanaries(toPrompt);

    // Adapter remains responsive and session is unlocked after timeout
    const afterTimeoutInit = await ccsTimeoutClient.rpcRaw("initialize", { protocolVersion: "1.0" });
    assert.equal(afterTimeoutInit.result?.protocolVersion, "1.0");
    const afterTimeoutPrompt = await ccsTimeoutClient.rpcRaw("session/prompt", {
      sessionId: toNew.result.sessionId,
      prompt: [{ text: "recovered after timeout" }],
    });
    assert.equal(afterTimeoutPrompt.result?.stopReason, "end_turn");
    if (process.platform !== "win32") {
      const timedOutPid = Number(fs.readFileSync(ccsPidFile, "utf8"));
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        try {
          process.kill(timedOutPid, 0);
        } catch (err) {
          if (err.code === "ESRCH") break;
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.throws(() => process.kill(timedOutPid, 0), { code: "ESRCH" });
      assert.doesNotMatch(JSON.stringify(ccsTimeoutClient.notifications), /late-timeout-output/);
    }
  } finally {
    ccsTimeoutClient.close();
  }

  // Invalid CCS_PROMPT_TIMEOUT_MS falls back to default without failing normal turns
  const [ccsFallbackNew, ccsFallbackPrompt] = await callAdapter(
    ccsPluginDir,
    {
      HOME: ccsHome,
      USERPROFILE: ccsHome,
      PATH: ccsPathEnv,
      CCS_PROMPT_TIMEOUT_MS: "-5",
    },
    [
      ["session/new", { cwd: ccsHome, _meta: { profile: "work" } }],
      ["session/prompt", { sessionId: "ccs_work__fallback_timeout_1", prompt: [{ text: "hello fallback" }] }],
    ],
  );
  assert.ok(ccsFallbackNew.sessionId?.startsWith("ccs_work__"));
  assert.equal(ccsFallbackPrompt.stopReason, "end_turn");

  // 5h. Host stdin EOF reaps an active SIGTERM-ignoring child process before adapter exits
  if (process.platform !== "win32") {
    const ccsEofPidFile = path.join(tmpHome, "ccs-eof-reap.pid");
    const ccsEofClient = startAdapterSession(ccsPluginDir, {
      HOME: ccsHome,
      USERPROFILE: ccsHome,
      PATH: ccsPathEnv,
      CCS_PID_FILE: ccsEofPidFile,
    });
    try {
      const eofNew = await ccsEofClient.rpcRaw("session/new", { cwd: ccsHome, _meta: { profile: "work" } });
      assert.ok(eofNew.result?.sessionId?.startsWith("ccs_work__"));
      const inFlightPrompt = ccsEofClient
        .rpcRaw("session/prompt", {
          sessionId: eofNew.result.sessionId,
          prompt: [{ text: "IGNORE_TERM" }],
        })
        .catch(() => null);
      const pidDeadline = Date.now() + 3000;
      while (!fs.existsSync(ccsEofPidFile) && Date.now() < pidDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(fs.existsSync(ccsEofPidFile), true, "Expected IGNORE_TERM child to write PID file");
      const eofChildPid = Number(fs.readFileSync(ccsEofPidFile, "utf8").trim());
      assert.ok(Number.isInteger(eofChildPid) && eofChildPid > 0);
      process.kill(eofChildPid, 0);

      const adapterExitCode = await ccsEofClient.closeGracefully(5000);
      await inFlightPrompt;
      assert.equal(adapterExitCode, 0, "Expected CCS adapter to exit cleanly after reaping child on stdin EOF");

      const reapDeadline = Date.now() + 2000;
      while (Date.now() < reapDeadline) {
        try {
          process.kill(eofChildPid, 0);
        } catch (err) {
          if (err.code === "ESRCH") break;
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.throws(() => process.kill(eofChildPid, 0), { code: "ESRCH" });
    } finally {
      ccsEofClient.close();
    }
  }

  console.log("PASS: ccs ACP plugin isolated fake-CLI tests");
  await (await import("./validate-cc-switch.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-fast-agent.mjs")).default({ rootDir, registry, tmpHome, callAdapter });
  await (await import("./validate-gitleaks.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-scc.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-shellcheck.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-actionlint.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  await (await import("./validate-hadolint.mjs")).default({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
