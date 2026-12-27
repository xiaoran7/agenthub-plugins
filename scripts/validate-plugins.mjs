import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const registryPath = path.join(rootDir, "registry.json");
const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));

assert.equal(registry.schema_version, 1);
assert.ok(Array.isArray(registry.plugins) && registry.plugins.length >= 4);

const seenPrefixes = new Map();
for (const plugin of registry.plugins) {
  assert.match(plugin.id, /^[a-z][a-z0-9_-]{1,63}$/);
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
  for (const file of plugin.files) {
    const abs = path.join(rootDir, file.url);
    assert.ok(fs.existsSync(abs), `Missing file ${abs}`);
    const bytes = fs.readFileSync(abs);
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    assert.equal(sha, file.sha256, `SHA mismatch for ${file.url}`);
    assert.equal(bytes.length, file.size, `Size mismatch for ${file.url}`);
  }
}
console.log("PASS: registry.json SHA-256 & manifest validation");

async function callAdapterRaw(pluginDir, envOverrides, requests) {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
  const child = spawn(process.execPath, manifest.runtime.args, {
    cwd: pluginDir,
    env: { ...process.env, ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 1;
  rl.on("line", (line) => {
    const t = line.trim();
    if (!t.startsWith("{")) return;
    const msg = JSON.parse(t);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      p.resolve(msg);
    }
  });
  const rpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, { resolve });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    const results = [];
    for (const [method, params] of requests) {
      results.push(await rpc(method, params));
    }
    return results;
  } finally {
    child.kill();
  }
}

async function callAdapter(pluginDir, envOverrides, requests) {
  const responses = await callAdapterRaw(pluginDir, envOverrides, requests);
  return responses.map((msg) => {
    if (msg.error) throw new Error(msg.error.message);
    return msg.result;
  });
}

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-plugins-test-"));
try {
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
  console.log("PASS: zcode ACP plugin fixture test");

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

  // 4. Kiro CLI V3 ACP isolated fake-CLI tests
  const kiroEntry = registry.plugins.find((p) => p.id === "kiro_cli");
  assert.ok(kiroEntry, "kiro_cli missing from registry.json");
  assert.equal(kiroEntry.session_prefix, "kiro_");
  assert.equal(kiroEntry.runtime?.protocol, "acp");
  assert.equal(kiroEntry.runtime?.transport, "stdio");
  assert.ok(kiroEntry.aliases?.includes("kiro") && kiroEntry.aliases?.includes("kiro-cli"));

  const { FORBIDDEN_V2_FLAGS, resolveSpawnSpec: resolveKiroSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/kiro-cli/adapter.mjs")).href
  );

  // 4a. Missing binary probe & graceful metadata fallback
  const [kMissInit, kMissProbe, kMissDisc, kMissModels, kMissHist] = await callAdapter(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      KIRO_BINARY: path.join(tmpHome, "nonexistent-kiro-cli"),
    },
    [
      ["initialize", { protocolVersion: 1 }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "kiro_missing_1" }],
    ],
  );
  assert.equal(kMissInit.protocolVersion, 1);
  assert.equal(kMissProbe.available, false);
  assert.equal(kMissProbe.installed, false);
  assert.equal(kMissProbe.binary_path, null);
  assert.equal(kMissProbe.version, null);
  assert.ok(kMissProbe.error);
  assert.deepEqual(kMissDisc.sessions, []);
  assert.deepEqual(kMissModels.models, []);
  assert.deepEqual(kMissHist.items, []);
  console.log("PASS: kiro_cli missing binary probe & graceful fallback test");

  // Create isolated fake kiro-cli script for E2E V3 ACP tests
  const fakeKiroScript = path.join(tmpHome, "fake-kiro-cli.mjs");
  const fakeKiroLogPath = path.join(tmpHome, "fake-kiro-argv.json");
  fs.writeFileSync(
    fakeKiroScript,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const cliArgs = process.argv.slice(2);
if (cliArgs.includes("--version")) {
  process.stdout.write("kiro-cli 3.14.0\\n");
  process.exit(0);
}

const logPath = process.env.FAKE_KIRO_LOG || "";
if (logPath) {
  fs.writeFileSync(logPath, JSON.stringify({ argv: cliArgs }), "utf8");
}
const eventsLogPath = process.env.FAKE_KIRO_EVENTS_LOG || "";
function logEvent(method, sessionId = null) {
  if (!eventsLogPath) return;
  fs.appendFileSync(eventsLogPath, JSON.stringify({ method, sessionId }) + "\\n", "utf8");
}

const mode = process.env.FAKE_KIRO_MODE || "v3";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextReqId = 1;
const pendingClient = new Map();
const activePrompts = new Map();
const turnCounts = new Map();
let setModelCalled = false;
let setConfigCalls = [];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function makeConfigOptions(currentModel = "claude-sonnet-3.7") {
  return [
    {
      id: "model",
      category: "model",
      name: "Model",
      currentValue: currentModel,
      options: [
        { value: "claude-sonnet-3.7", name: "Claude Sonnet 3.7" },
        { value: "claude-sonnet-4", name: "Claude Sonnet 4" },
      ],
    },
  ];
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  if (msg.id !== undefined && msg.method === undefined) {
    const p = pendingClient.get(String(msg.id));
    if (p) {
      pendingClient.delete(String(msg.id));
      p(msg);
    }
    return;
  }

  if (msg.method) {
    logEvent(msg.method, msg.params?.sessionId || null);
  }

  if (msg.method === "session/cancel") {
    const sid = String(msg.params?.sessionId || "");
    const active = activePrompts.get(sid);
    if (active) {
      activePrompts.delete(sid);
      clearTimeout(active.timer);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_cancel_1",
            title: "long_command",
            status: "failed",
            _meta: { kiro: { failureReason: "cancelled" } },
          },
        },
      });
      send({ jsonrpc: "2.0", id: active.reqId, result: { stopReason: "cancelled" } });
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    if (mode === "v2") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "kiro-cli", version: "2.1.0" },
          agentCapabilities: { loadSession: false },
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "kiro-cli", version: "3.14.0" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {} },
          _meta: {
            kiro: {
              engine: "v3",
              extensionMethods: ["kiro.dev/commands/execute", "kiro.dev/metadata"],
            },
          },
        },
      },
    });
    return;
  }

  if (mode === "signed_out") {
    send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Not authenticated: please sign in" } });
    return;
  }

  if (mode === "untrusted_reject" && method === "session/new") {
    process.stderr.write("workspace-trust: remote session and .kiro/settings/cli.json blocked in untrusted workspace\\n");
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message: "Remote sessions are disabled in untrusted workspaces" },
    });
    return;
  }

  if (method === "session/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessions: [
          {
            sessionId: "sess_v3_alpha",
            cwd: "/tmp/kiro-proj",
            title: "Refactor auth",
            model: "claude-sonnet-4",
            updatedAt: "2026-12-22T10:00:00.000Z",
          },
        ],
      },
    });
    return;
  }

  if (method === "session/new") {
    const sid = "sess_v3_live_" + nextReqId++;
    turnCounts.set(sid, 0);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: sid,
        configOptions: makeConfigOptions("claude-sonnet-3.7"),
        _meta: {
          kiro: {
            receivedModelId: params._meta?.kiro?.modelId || null,
            setModelCalled,
          },
        },
      },
    });
    return;
  }

  if (method === "session/set_model") {
    setModelCalled = true;
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "session/set_model removed in V3" } });
    return;
  }

  if (method === "session/set_config_option") {
    setConfigCalls.push(params);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        configOptions: makeConfigOptions(String(params.value || "claude-sonnet-4")),
      },
    });
    return;
  }

  if (method === "session/load") {
    const sid = String(params.sessionId || "");
    const delayMs = Number(process.env.FAKE_KIRO_LOAD_DELAY_MS || "0");
    const emitAndReply = () => {
      if (process.env.FAKE_KIRO_HISTORY_TEXT) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: process.env.FAKE_KIRO_HISTORY_TEXT } },
          },
        });
      } else if (process.env.FAKE_KIRO_SINGLE_HISTORY_ITEM === "1") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "delayed history item" } },
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello kiro" } },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "checking workspace" } },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "hist_tc_1",
              title: "git status",
              status: "completed",
              content: "clean",
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi from v3" } },
          },
        });
      }
      send({
        jsonrpc: "2.0",
        id,
        result: {
          sessionId: sid,
          cwd: params.cwd,
          mcpServersCount: Array.isArray(params.mcpServers) ? params.mcpServers.length : -1,
          configOptions: makeConfigOptions("claude-sonnet-4"),
        },
      });
    };
    if (Number.isFinite(delayMs) && delayMs > 0) {
      setTimeout(emitAndReply, delayMs);
    } else {
      emitAndReply();
    }
    return;
  }

  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    const text = Array.isArray(params.prompt)
      ? params.prompt.map((p) => p?.text || "").join(" ")
      : String(params.prompt || "");

    if (text === "TRIGGER_CRASH") {
      process.exit(1);
    }

    if (text === "TRIGGER_DELAYED_LIVE") {
      const promptDelayMs = Number(process.env.FAKE_KIRO_PROMPT_DELAY_MS || "70");
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LIVE" } },
          },
        });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }, promptDelayMs);
      return;
    }

    if (text === "TRIGGER_CANCEL") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } },
        },
      });
      const timer = setTimeout(() => {
        activePrompts.delete(sid);
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }, 5000);
      activePrompts.set(sid, { reqId: id, timer });
      return;
    }

    if (text === "TRIGGER_PERM_ALLOW" || text === "TRIGGER_PERM_DENY") {
      const permId = "child_perm_" + nextReqId++;
      const options = [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
        { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        { optionId: "reject_always", name: "Always reject", kind: "reject_always" },
      ];
      pendingClient.set(permId, (reply) => {
        const chosen = reply?.result?.outcome?.optionId || reply?.result?.outcome?.outcome || "unknown";
        if (chosen === "reject_once" || chosen === "reject_always") {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc_perm_1",
                title: "rm -rf /tmp/demo",
                status: "failed",
                _meta: { kiro: { failureReason: "denied" } },
              },
            },
          });
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", permissionOutcome: chosen } });
        } else {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc_perm_1",
                title: "echo ok",
                status: "completed",
                content: "ok",
              },
            },
          });
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", permissionOutcome: chosen } });
        }
      });
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc_perm_1", title: "shell_command" },
          options,
        },
      });
      return;
    }

    const turn = (turnCounts.get(sid) || 0) + 1;
    turnCounts.set(sid, turn);
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: \`turn-\${turn}-part1:\` } },
      },
    });
    // Synthetic TurnEnd notification must NOT settle session/prompt prematurely
    send({ jsonrpc: "2.0", method: "TurnEnd", params: { sessionId: sid } });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text } },
      },
    });
    send({
      jsonrpc: "2.0",
      id,
      result: { stopReason: "end_turn", turn, setConfigCallsCount: setConfigCalls.length },
    });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: \`Unknown method \${method}\` } });
});
`,
    "utf8",
  );
  let fakeKiroBin = fakeKiroScript;
  if (process.platform === "win32") {
    fakeKiroBin = path.join(tmpHome, "fake-kiro-cli.cmd");
    fs.writeFileSync(
      fakeKiroBin,
      `@echo off\r\n"${process.execPath}" "${fakeKiroScript}" %*\r\n`,
      "utf8",
    );
  } else {
    fs.chmodSync(fakeKiroScript, 0o755);
  }

  // 4b. Present binary probe, V3 capability negotiation, trusted workspace flag, & metadata RPCs
  const [kInit, kProbe, kDisc, kModels, kHist] = await callAdapter(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      KIRO_WORKSPACE_TRUST: "trusted",
      FAKE_KIRO_LOG: fakeKiroLogPath,
      FAKE_KIRO_MODE: "v3",
    },
    [
      ["initialize", { protocolVersion: 1 }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "kiro_sess_v3_alpha", cwd: "/tmp/kiro-proj" }],
    ],
  );
  assert.equal(kInit.agentInfo.version, "3.14.0");
  assert.equal(kInit.agentCapabilities.loadSession, true);
  assert.deepEqual(kInit.agentCapabilities._meta.kiro.extensionMethods, [
    "kiro.dev/commands/execute",
    "kiro.dev/metadata",
  ]);
  assert.equal(kInit.agentCapabilities._meta.kiro.workspaceTrust, "trusted");
  assert.equal(kProbe.available, true);
  assert.equal(kProbe.installed, true);
  assert.match(kProbe.version, /3\.14\.0/);
  assert.equal(kDisc.sessions.length, 1);
  assert.equal(kDisc.sessions[0].id, "kiro_sess_v3_alpha");
  assert.equal(kModels.models.length, 2);
  assert.equal(kModels.models[1].id, "claude-sonnet-4");
  assert.equal(kHist.items.length, 4);
  assert.equal(kHist.items[0].type, "userMessage");
  assert.equal(kHist.items[0].text, "hello kiro");
  assert.equal(kHist.items[1].type, "thinking");
  assert.equal(kHist.items[2].type, "commandExecution");
  assert.equal(kHist.items[3].type, "agentMessage");
  assert.equal(kHist.items[3].text, "hi from v3");

  const trustedArgvLog = JSON.parse(fs.readFileSync(fakeKiroLogPath, "utf8"));
  assert.deepEqual(trustedArgvLog.argv, [
    "acp",
    "--agent-engine=v3",
    "--workspace-trust=trusted",
  ]);
  for (const forbidden of FORBIDDEN_V2_FLAGS) {
    assert.ok(
      !trustedArgvLog.argv.some((a) => a === forbidden || a.startsWith(`${forbidden}=`)),
      `Forbidden V2 flag found in argv: ${forbidden}`,
    );
  }
  console.log("PASS: kiro_cli V3 capability negotiation, trusted flag & metadata RPC tests");

  // 4c. V2 rejection test (protocolVersion: 1 alone must not be treated as V3)
  const [, kV2New] = await callAdapterRaw(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      FAKE_KIRO_MODE: "v2",
    },
    [
      ["initialize", { protocolVersion: 1 }],
      ["session/new", { cwd: tmpHome, mcpServers: [] }],
    ],
  );
  assert.ok(kV2New.error, "V2 binary should be rejected on session/new");
  assert.match(kV2New.error.message, /V3/i);
  console.log("PASS: kiro_cli V2-only binary rejection test");

  // 4d. Untrusted workspace flag & -32602 + workspace-trust: stderr mapping
  const [, kUntrustedNew] = await callAdapterRaw(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      KIRO_WORKSPACE_TRUST: "untrusted",
      FAKE_KIRO_LOG: fakeKiroLogPath,
      FAKE_KIRO_MODE: "untrusted_reject",
    },
    [
      ["initialize", { protocolVersion: 1 }],
      ["session/new", { cwd: tmpHome, mcpServers: [] }],
    ],
  );
  const untrustedArgvLog = JSON.parse(fs.readFileSync(fakeKiroLogPath, "utf8"));
  assert.deepEqual(untrustedArgvLog.argv, [
    "acp",
    "--agent-engine=v3",
    "--workspace-trust=untrusted",
  ]);
  assert.equal(kUntrustedNew.error?.code, -32602);
  assert.equal(kUntrustedNew.error?.data?.reason, "workspace_trust_rejected");
  assert.ok(
    kUntrustedNew.error?.data?.diagnostics?.some((d) => /workspace-trust:/i.test(d)),
    "Expected workspace-trust: stderr diagnostic in structured error data",
  );
  console.log("PASS: kiro_cli untrusted workspace & -32602 diagnostic test");

  // 4e. Signed-out graceful metadata fallback
  const [kSignOutDisc, kSignOutModels, kSignOutHist] = await callAdapter(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      FAKE_KIRO_MODE: "signed_out",
    },
    [
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "kiro_sess_v3_alpha" }],
    ],
  );
  assert.deepEqual(kSignOutDisc.sessions, []);
  assert.deepEqual(kSignOutModels.models, []);
  assert.deepEqual(kSignOutHist.items, []);
  console.log("PASS: kiro_cli signed-out metadata fallback test");

  // 4f. Interactive E2E: 2-turn streaming, model selection, permission allow/deny + recovery, cancel + recovery, crash recovery
  async function runInteractiveKiroTests() {
    const pluginDir = path.join(rootDir, "plugins/kiro-cli");
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        KIRO_BINARY: fakeKiroBin,
        KIRO_WORKSPACE_TRUST: "trusted",
        FAKE_KIRO_MODE: "v3",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const updates = [];
    const permissionRequests = [];
    let nextId = 1;
    let permHandler = null;

    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
        return;
      }
      if (msg.method === "session/update") {
        updates.push(msg.params);
        return;
      }
      if (msg.method === "session/request_permission") {
        permissionRequests.push(msg);
        if (permHandler) {
          const reply = permHandler(msg);
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: reply }) + "\n");
        }
      }
    });

    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const notify = (method, params = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    };

    try {
      const initResp = await rpc("initialize", { protocolVersion: 1 });
      assert.equal(initResp.result.agentInfo.version, "3.14.0");

      // session/new with _meta.model forwarded via _meta.kiro.modelId and session/set_config_option
      const newResp = await rpc("session/new", {
        cwd: tmpHome,
        mcpServers: [{ name: "demo" }],
        _meta: { model: "claude-sonnet-4" },
      });
      assert.ok(newResp.result?.sessionId?.startsWith("kiro_"));
      assert.equal(newResp.result._meta?.kiro?.receivedModelId, "claude-sonnet-4");
      assert.equal(newResp.result.configOptions?.[0]?.currentValue, "claude-sonnet-4");
      const sid = newResp.result.sessionId;

      // Turn 1 streaming (must ignore synthetic TurnEnd and settle on JSON-RPC response)
      updates.length = 0;
      const t1 = await rpc("session/prompt", { sessionId: sid, prompt: [{ text: "first prompt" }] });
      assert.equal(t1.result?.stopReason, "end_turn");
      assert.equal(t1.result?.turn, 1);
      assert.equal(t1.result?.setConfigCallsCount, 1);
      const t1Text = updates.map((u) => u.update?.content?.text || "").join("");
      assert.equal(t1Text, "turn-1-part1:first prompt");
      assert.ok(updates.every((u) => u.sessionId === sid));

      // Turn 2 streaming on same session
      updates.length = 0;
      const t2 = await rpc("session/prompt", { sessionId: sid, prompt: [{ text: "second prompt" }] });
      assert.equal(t2.result?.stopReason, "end_turn");
      assert.equal(t2.result?.turn, 2);
      const t2Text = updates.map((u) => u.update?.content?.text || "").join("");
      assert.equal(t2Text, "turn-2-part1:second prompt");

      // Permission allow (exact options[] preservation)
      permissionRequests.length = 0;
      permHandler = (req) => {
        assert.deepEqual(
          req.params.options.map((o) => o.optionId),
          ["allow_once", "allow_always", "reject_once", "reject_always"],
        );
        assert.equal(req.params.sessionId, sid);
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      };
      const allowResp = await rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "TRIGGER_PERM_ALLOW" }],
      });
      assert.equal(permissionRequests.length, 1);
      assert.equal(allowResp.result?.permissionOutcome, "allow_once");

      // Permission deny + post-denial recovery
      updates.length = 0;
      permissionRequests.length = 0;
      permHandler = () => ({ outcome: { outcome: "selected", optionId: "reject_once" } });
      const denyResp = await rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "TRIGGER_PERM_DENY" }],
      });
      assert.equal(denyResp.result?.permissionOutcome, "reject_once");
      assert.ok(
        updates.some(
          (u) =>
            u.update?.sessionUpdate === "tool_call_update" &&
            u.update?._meta?.kiro?.failureReason === "denied",
        ),
        "Expected tool_call_update with _meta.kiro.failureReason === 'denied'",
      );
      const postDenyResp = await rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "after deny" }],
      });
      assert.equal(postDenyResp.result?.stopReason, "end_turn");
      assert.equal(postDenyResp.result?.turn, 3);

      // session/cancel + post-cancel recovery
      updates.length = 0;
      const cancelPromptPromise = rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "TRIGGER_CANCEL" }],
      });
      await new Promise((r) => setTimeout(r, 40));
      notify("session/cancel", { sessionId: sid });
      const cancelResp = await cancelPromptPromise;
      assert.equal(cancelResp.result?.stopReason, "cancelled");
      assert.ok(
        updates.some(
          (u) =>
            u.update?.sessionUpdate === "tool_call_update" &&
            u.update?._meta?.kiro?.failureReason === "cancelled",
        ),
        "Expected tool_call_update with _meta.kiro.failureReason === 'cancelled'",
      );
      const postCancelResp = await rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "after cancel" }],
      });
      assert.equal(postCancelResp.result?.stopReason, "end_turn");
      assert.equal(postCancelResp.result?.turn, 4);

      // session/load re-sends cwd & mcpServers and emits replayed updates
      updates.length = 0;
      const loadResp = await rpc("session/load", {
        sessionId: sid,
        cwd: tmpHome,
        mcpServers: [{ name: "demo" }],
      });
      assert.equal(loadResp.result?.sessionId, sid);
      assert.equal(loadResp.result?.cwd, tmpHome);
      assert.equal(loadResp.result?.mcpServersCount, 1);
      assert.ok(updates.length >= 4);

      // Unexpected child exit cleanup & respawn recovery
      const crashResp = await rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "TRIGGER_CRASH" }],
      });
      assert.ok(crashResp.error, "Expected error when child exits unexpectedly");
      const respawnNew = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
      assert.ok(respawnNew.result?.sessionId?.startsWith("kiro_"));
      const respawnPrompt = await rpc("session/prompt", {
        sessionId: respawnNew.result.sessionId,
        prompt: [{ text: "recovered" }],
      });
      assert.equal(respawnPrompt.result?.stopReason, "end_turn");
    } finally {
      child.kill();
    }
  }
  await runInteractiveKiroTests();
  console.log("PASS: kiro_cli 2-turn streaming, permission allow/deny, cancel & crash recovery tests");

  // 4g. Concurrent agenthub/history for same session (coalescing & per-session serialization, zero leaked session/update)
  async function runConcurrentKiroHistoryTests() {
    const pluginDir = path.join(rootDir, "plugins/kiro-cli");
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        KIRO_BINARY: fakeKiroBin,
        KIRO_WORKSPACE_TRUST: "trusted",
        FAKE_KIRO_MODE: "v3",
        FAKE_KIRO_LOAD_DELAY_MS: "60",
        FAKE_KIRO_SINGLE_HISTORY_ITEM: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const leakedUpdates = [];
    let nextId = 1;

    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
        return;
      }
      if (msg.method === "session/update") {
        leakedUpdates.push(msg.params);
      }
    });

    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      await rpc("initialize", { protocolVersion: 1 });

      // Concurrent identical requests (same sessionId & same cwd) — coalesced in-flight load
      const [sameA, sameB] = await Promise.all([
        rpc("agenthub/history", { sessionId: "kiro_sess_v3_alpha", cwd: "/tmp/kiro-proj" }),
        rpc("agenthub/history", { sessionId: "kiro_sess_v3_alpha", cwd: "/tmp/kiro-proj" }),
      ]);
      assert.equal(sameA.result?.items?.length, 1);
      assert.equal(sameB.result?.items?.length, 1);
      assert.equal(sameA.result.items[0].text, "delayed history item");
      assert.equal(sameB.result.items[0].text, "delayed history item");
      assert.equal(leakedUpdates.length, 0, "No replay notifications should leak as live session/update");

      // Concurrent requests for same sessionId with different cwd — serialized per session
      const [diffA, diffB] = await Promise.all([
        rpc("agenthub/history", { sessionId: "kiro_sess_v3_alpha", cwd: "/tmp/kiro-proj-a" }),
        rpc("agenthub/history", { sessionId: "kiro_sess_v3_alpha", cwd: "/tmp/kiro-proj-b" }),
      ]);
      assert.equal(diffA.result?.items?.length, 1);
      assert.equal(diffB.result?.items?.length, 1);
      assert.equal(diffA.result.items[0].text, "delayed history item");
      assert.equal(diffB.result.items[0].text, "delayed history item");
      assert.equal(leakedUpdates.length, 0, "No replay notifications should leak when loads serialize");
    } finally {
      child.kill();
    }
  }
  await runConcurrentKiroHistoryTests();
  console.log("PASS: kiro_cli concurrent agenthub/history isolation & zero-leak tests");

  // 4h. Concurrent session/prompt & agenthub/history mutual exclusion (both orders, cross-session concurrency, non-blocking cancel & approval)
  async function runConcurrentPromptAndHistoryTests() {
    const pluginDir = path.join(rootDir, "plugins/kiro-cli");
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        KIRO_BINARY: fakeKiroBin,
        KIRO_WORKSPACE_TRUST: "trusted",
        FAKE_KIRO_MODE: "v3",
        FAKE_KIRO_PROMPT_DELAY_MS: "70",
        FAKE_KIRO_LOAD_DELAY_MS: "180",
        FAKE_KIRO_HISTORY_TEXT: "PAST",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const liveUpdates = [];
    let nextId = 1;
    let permHandler = null;

    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
        return;
      }
      if (msg.method === "session/update") {
        liveUpdates.push(msg.params);
        return;
      }
      if (msg.method === "session/request_permission" && permHandler) {
        const reply = permHandler(msg);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: reply }) + "\n");
      }
    });

    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const notify = (method, params = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    };

    try {
      await rpc("initialize", { protocolVersion: 1 });
      const newA = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
      const newB = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
      const sidA = newA.result.sessionId;
      const sidB = newB.result.sessionId;

      // Order 1: session/prompt first, then agenthub/history concurrently on same session
      liveUpdates.length = 0;
      const [promptRes1, histRes1] = await Promise.all([
        rpc("session/prompt", { sessionId: sidA, prompt: [{ text: "TRIGGER_DELAYED_LIVE" }] }),
        rpc("agenthub/history", { sessionId: sidA, cwd: tmpHome }),
      ]);
      assert.equal(promptRes1.result?.stopReason, "end_turn");
      assert.equal(liveUpdates.length, 1, "Order 1: host must receive exactly 1 live session/update");
      assert.equal(liveUpdates[0].sessionId, sidA);
      assert.equal(liveUpdates[0].update?.content?.text, "LIVE");
      assert.equal(histRes1.result?.items?.length, 1, "Order 1: history must contain only PAST");
      assert.equal(histRes1.result.items[0].type, "userMessage");
      assert.equal(histRes1.result.items[0].text, "PAST");

      // Order 2: agenthub/history first, then session/prompt concurrently on same session
      liveUpdates.length = 0;
      const [histRes2, promptRes2] = await Promise.all([
        rpc("agenthub/history", { sessionId: sidA, cwd: tmpHome }),
        rpc("session/prompt", { sessionId: sidA, prompt: [{ text: "TRIGGER_DELAYED_LIVE" }] }),
      ]);
      assert.equal(promptRes2.result?.stopReason, "end_turn");
      assert.equal(liveUpdates.length, 1, "Order 2: host must receive exactly 1 live session/update");
      assert.equal(liveUpdates[0].sessionId, sidA);
      assert.equal(liveUpdates[0].update?.content?.text, "LIVE");
      assert.equal(histRes2.result?.items?.length, 1, "Order 2: history must contain only PAST");
      assert.equal(histRes2.result.items[0].type, "userMessage");
      assert.equal(histRes2.result.items[0].text, "PAST");

      // Cross-session concurrency: sidB prompt (70ms) must not be blocked by sidA history (180ms)
      liveUpdates.length = 0;
      const completionOrder = [];
      const [crossHistA, crossPromptB] = await Promise.all([
        rpc("agenthub/history", { sessionId: sidA, cwd: tmpHome }).then((r) => {
          completionOrder.push("sidA_history");
          return r;
        }),
        rpc("session/prompt", { sessionId: sidB, prompt: [{ text: "TRIGGER_DELAYED_LIVE" }] }).then((r) => {
          completionOrder.push("sidB_prompt");
          return r;
        }),
      ]);
      assert.equal(crossPromptB.result?.stopReason, "end_turn");
      assert.equal(completionOrder[0], "sidB_prompt", "Different session prompt should complete concurrently before sidA history");
      assert.equal(liveUpdates.length, 1);
      assert.equal(liveUpdates[0].sessionId, sidB);
      assert.equal(liveUpdates[0].update?.content?.text, "LIVE");
      assert.equal(crossHistA.result?.items?.length, 1);
      assert.equal(crossHistA.result.items[0].text, "PAST");

      // Non-blocking permission approval while agenthub/history is queued behind session/prompt
      liveUpdates.length = 0;
      permHandler = () => ({ outcome: { outcome: "selected", optionId: "allow_once" } });
      const [permPromptRes, permHistRes] = await Promise.all([
        rpc("session/prompt", { sessionId: sidA, prompt: [{ text: "TRIGGER_PERM_ALLOW" }] }),
        rpc("agenthub/history", { sessionId: sidA, cwd: tmpHome }),
      ]);
      assert.equal(permPromptRes.result?.permissionOutcome, "allow_once");
      assert.equal(permHistRes.result?.items?.length, 1);
      assert.equal(permHistRes.result.items[0].text, "PAST");
      assert.ok(liveUpdates.every((u) => u.update?.content?.text !== "PAST"));

      // Non-blocking session/cancel while agenthub/history is queued behind session/prompt
      liveUpdates.length = 0;
      const cancelPromptP = rpc("session/prompt", { sessionId: sidA, prompt: [{ text: "TRIGGER_CANCEL" }] });
      const cancelHistP = rpc("agenthub/history", { sessionId: sidA, cwd: tmpHome });
      await new Promise((r) => setTimeout(r, 30));
      notify("session/cancel", { sessionId: sidA });
      const [cancelPromptRes, cancelHistRes] = await Promise.all([cancelPromptP, cancelHistP]);
      assert.equal(cancelPromptRes.result?.stopReason, "cancelled");
      assert.equal(cancelHistRes.result?.items?.length, 1);
      assert.equal(cancelHistRes.result.items[0].text, "PAST");
      assert.ok(liveUpdates.some((u) => u.update?._meta?.kiro?.failureReason === "cancelled"));
      assert.ok(liveUpdates.every((u) => u.update?.content?.text !== "PAST"));
    } finally {
      child.kill();
    }
  }
  await runConcurrentPromptAndHistoryTests();
  console.log("PASS: kiro_cli concurrent prompt & history mutual exclusion, cross-session & non-blocking cancel/approval tests");

  // 4i. Cancelling a session/prompt queued behind agenthub/history must settle as cancelled with 0 child prompt calls, and subsequent prompts must succeed
  async function runQueuedPromptCancelBehindHistoryTests() {
    const pluginDir = path.join(rootDir, "plugins/kiro-cli");
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const eventsLogPath = path.join(tmpHome, "fake-kiro-queued-cancel-events.ndjson");
    if (fs.existsSync(eventsLogPath)) fs.unlinkSync(eventsLogPath);

    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        KIRO_BINARY: fakeKiroBin,
        KIRO_WORKSPACE_TRUST: "trusted",
        FAKE_KIRO_MODE: "v3",
        FAKE_KIRO_LOAD_DELAY_MS: "180",
        FAKE_KIRO_PROMPT_DELAY_MS: "40",
        FAKE_KIRO_HISTORY_TEXT: "PAST",
        FAKE_KIRO_EVENTS_LOG: eventsLogPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const liveUpdates = [];
    let nextId = 1;

    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
        return;
      }
      if (msg.method === "session/update") {
        liveUpdates.push(msg.params);
      }
    });

    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const readEvents = () => {
      if (!fs.existsSync(eventsLogPath)) return [];
      return fs
        .readFileSync(eventsLogPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    };

    try {
      await rpc("initialize", { protocolVersion: 1 });
      const newRes = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
      const sid = newRes.result.sessionId;

      // Enqueue agenthub/history (180ms), immediately enqueue session/prompt, then cancel at 35ms
      liveUpdates.length = 0;
      const histP = rpc("agenthub/history", { sessionId: sid, cwd: tmpHome });
      const promptP = rpc("session/prompt", { sessionId: sid, prompt: [{ text: "TRIGGER_DELAYED_LIVE" }] });
      await new Promise((r) => setTimeout(r, 35));
      const cancelRes = await rpc("session/cancel", { sessionId: sid });
      assert.equal(cancelRes.result?.cancelled, true);

      const [histRes, promptRes] = await Promise.all([histP, promptP]);
      assert.equal(promptRes.result?.stopReason, "cancelled");
      assert.equal(histRes.result?.items?.length, 1);
      assert.equal(histRes.result.items[0].text, "PAST");
      assert.equal(liveUpdates.length, 0, "Cancelled queued prompt must not emit live session/update");

      const eventsAfterCancel = readEvents();
      const promptCallsAfterCancel = eventsAfterCancel.filter((e) => e.method === "session/prompt");
      assert.equal(
        promptCallsAfterCancel.length,
        0,
        "Child process must receive 0 session/prompt calls for a cancelled queued prompt",
      );

      // Subsequent new session/prompt on the same session must execute normally
      liveUpdates.length = 0;
      const nextPromptRes = await rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "TRIGGER_DELAYED_LIVE" }],
      });
      assert.equal(nextPromptRes.result?.stopReason, "end_turn");
      assert.equal(liveUpdates.length, 1);
      assert.equal(liveUpdates[0].sessionId, sid);
      assert.equal(liveUpdates[0].update?.content?.text, "LIVE");

      const eventsAfterFollowUp = readEvents();
      const promptCallsAfterFollowUp = eventsAfterFollowUp.filter((e) => e.method === "session/prompt");
      assert.equal(
        promptCallsAfterFollowUp.length,
        1,
        "Child process should receive exactly 1 session/prompt call after follow-up prompt",
      );
    } finally {
      child.kill();
    }
  }
  await runQueuedPromptCancelBehindHistoryTests();
  console.log("PASS: kiro_cli queued prompt cancel behind history (0 child prompt calls & follow-up recovery) tests");

  // 5. Version bump and Windows npm .cmd shim resolution checks
  const gemEntry = registry.plugins.find((p) => p.id === "gemini_cli");
  const grokEntry = registry.plugins.find((p) => p.id === "grok_build");
  assert.equal(gemEntry?.version, "1.0.1");
  assert.equal(grokEntry?.version, "1.0.1");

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
  const { resolveSpawnSpec: resolveGemSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/gemini-cli/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveGrokSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/grok-build/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveKiroSpawn]) {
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
  console.log("PASS: Windows .cmd npm shim resolver tests");
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
