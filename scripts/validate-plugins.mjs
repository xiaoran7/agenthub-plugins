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
assert.ok(Array.isArray(registry.plugins) && registry.plugins.length >= 3);

for (const plugin of registry.plugins) {
  assert.match(plugin.id, /^[a-z][a-z0-9_-]{1,63}$/);
  assert.ok(Array.isArray(plugin.files) && plugin.files.length >= 2);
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

  // 4. Kimi CLI isolated fake-CLI ACP proxy fixture
  const kimiEntry = registry.plugins.find((p) => p.id === "kimi_cli");
  assert.ok(kimiEntry, "Missing kimi_cli entry in registry.json");
  assert.equal(kimiEntry.session_prefix, "kimi_");
  assert.deepEqual(kimiEntry.aliases, ["kimi", "kimi_code"]);
  assert.deepEqual(kimiEntry.capabilities, {
    discover: false,
    launch: true,
    resume: true,
    models: false,
    history: false,
    approvals: true,
  });

  const fakeKimiStatePath = path.join(tmpHome, "fake-kimi-state.json");
  const fakeKimiScriptPath = path.join(tmpHome, "fake-kimi-acp.mjs");
  fs.writeFileSync(
    fakeKimiScriptPath,
    `import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("kimi-code 2.11.0-fake\\n");
  process.exit(0);
}
if (args[0] !== "acp") {
  process.stderr.write("Expected 'acp' subcommand\\n");
  process.exit(2);
}

const statePath = process.env.FAKE_KIMI_STATE;
const mode = process.env.FAKE_KIMI_MODE || "resume";
const newIds = (process.env.FAKE_KIMI_NEW_IDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
let newIdIdx = 0;

function readState() {
  if (!statePath || !fs.existsSync(statePath)) return { sessions: {}, cancelled: [], methods: [] };
  const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (!Array.isArray(parsed.methods)) parsed.methods = [];
  return parsed;
}

function writeState(state) {
  if (statePath) fs.writeFileSync(statePath, JSON.stringify(state), "utf8");
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

let initialized = false;
let nextServerReqId = 1;
const pendingClientReplies = new Map();
const pendingCancels = new Map();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  if (msg.id !== undefined && msg.method === undefined) {
    const waiter = pendingClientReplies.get(String(msg.id));
    if (waiter) {
      pendingClientReplies.delete(String(msg.id));
      waiter.resolve(msg);
    }
    return;
  }

  if (msg.method) {
    const st = readState();
    st.methods.push(msg.method);
    writeState(st);
  }

  if (msg.method === "session/cancel") {
    const sid = String(msg.params?.sessionId || "");
    const st = readState();
    st.cancelled.push(sid);
    writeState(st);
    const active = pendingCancels.get(sid);
    if (active) {
      pendingCancels.delete(sid);
      active.resolve({ stopReason: "cancelled" });
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    if (typeof params.protocolVersion !== "number" || params.protocolVersion !== 1) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "protocolVersion must be numeric 1" } });
      return;
    }
    initialized = true;
    send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }

  if (!initialized) {
    send({ jsonrpc: "2.0", id, error: { code: -32002, message: "Not initialized" } });
    return;
  }

  if (method === "session/new") {
    const st = readState();
    const nativeId = newIds[newIdIdx++] || "native-kimi-001";
    st.sessions[nativeId] = { turns: [] };
    writeState(st);
    send({ jsonrpc: "2.0", id, result: { sessionId: nativeId } });
    return;
  }

  if (method === "session/resume") {
    if (mode === "load_fallback") {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: session/resume" } });
      return;
    }
    const sid = String(params.sessionId || "");
    const st = readState();
    if (!st.sessions[sid]) {
      send({ jsonrpc: "2.0", id, error: { code: -32004, message: "Unknown session" } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { sessionId: sid } });
    return;
  }

  if (method === "session/load") {
    const sid = String(params.sessionId || "");
    const st = readState();
    if (!st.sessions[sid]) {
      send({ jsonrpc: "2.0", id, error: { code: -32004, message: "Unknown session" } });
      return;
    }
    for (const turn of st.sessions[sid].turns) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: turn.thought },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: turn.answer },
          },
        },
      });
    }
    send({ jsonrpc: "2.0", id, result: { sessionId: sid } });
    return;
  }

  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    const st = readState();
    if (!st.sessions[sid]) {
      send({ jsonrpc: "2.0", id, error: { code: -32004, message: "Unknown session" } });
      return;
    }
    const text = (Array.isArray(params.prompt) ? params.prompt : [])
      .map((p) => (typeof p?.text === "string" ? p.text : ""))
      .join("\\n");

    if (text === "trigger-cancel") {
      new Promise((resolve) => {
        pendingCancels.set(sid, { resolve });
      }).then((result) => {
        send({ jsonrpc: "2.0", id, result });
      });
      return;
    }

    if (text === "trigger-permission") {
      const reqId = "srvperm_" + nextServerReqId++;
      new Promise((resolve) => {
        pendingClientReplies.set(reqId, { resolve });
        send({
          jsonrpc: "2.0",
          id: reqId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc_1", title: "Run shell command" },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
              { optionId: "reject_once", kind: "reject_once", name: "Reject" },
            ],
          },
        });
      }).then((reply) => {
        const outcome = reply?.result?.outcome?.optionId || "unknown";
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "permission:" + outcome },
            },
          },
        });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      });
      return;
    }

    const turnNum = st.sessions[sid].turns.length + 1;
    const thought = "thought-" + turnNum + ":" + text;
    const answer = "answer-" + turnNum + ":" + text;
    st.sessions[sid].turns.push({ thought, answer });
    writeState(st);

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: thought },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: answer },
        },
      },
    });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method: " + method } });
});
`,
    "utf8",
  );

  const fakeKimiBin =
    process.platform === "win32"
      ? path.join(tmpHome, "fake-kimi.cmd")
      : path.join(tmpHome, "fake-kimi");
  if (process.platform === "win32") {
    fs.writeFileSync(
      fakeKimiBin,
      `@echo off\r\n"${process.execPath}" "${fakeKimiScriptPath}" %*\r\n`,
      "utf8",
    );
  } else {
    fs.writeFileSync(
      fakeKimiBin,
      `#!/bin/sh\nexec "${process.execPath}" "${fakeKimiScriptPath}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(fakeKimiBin, 0o755);
  }

  function startInteractiveAdapter(pluginDir, envOverrides) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const updates = [];
    const permissionRequests = [];
    let permissionHandler = null;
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
        updates.push(msg.params);
        return;
      }
      if (msg.method === "session/request_permission" && msg.id !== undefined) {
        permissionRequests.push(msg);
        if (permissionHandler) {
          const result = permissionHandler(msg);
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
        }
      }
    });

    return {
      updates,
      permissionRequests,
      clearUpdates() {
        updates.length = 0;
      },
      setPermissionHandler(fn) {
        permissionHandler = fn;
      },
      rpc(method, params = {}) {
        return new Promise((resolve) => {
          const id = nextId++;
          pending.set(id, { resolve });
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });
      },
      notify(method, params = {}) {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
      },
      rpcAndNotify(method, params = {}, notifyMethod, notifyParams = {}) {
        return new Promise((resolve) => {
          const id = nextId++;
          pending.set(id, { resolve });
          const batch =
            JSON.stringify({ jsonrpc: "2.0", id, method, params }) +
            "\n" +
            JSON.stringify({ jsonrpc: "2.0", method: notifyMethod, params: notifyParams }) +
            "\n";
          child.stdin.write(batch);
        });
      },
      close() {
        child.kill();
      },
    };
  }

  // 4a. Missing CLI probe check
  const missingKimiHome = path.join(tmpHome, "empty-kimi-home");
  fs.mkdirSync(missingKimiHome, { recursive: true });
  const [kMissingProbe] = await callAdapter(
    path.join(rootDir, "plugins/kimi-cli"),
    {
      HOME: missingKimiHome,
      USERPROFILE: missingKimiHome,
      PATH: "",
      KIMI_BINARY: path.join(missingKimiHome, "does-not-exist-kimi"),
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(kMissingProbe.available, false);
  assert.equal(kMissingProbe.binary_path, null);
  assert.equal(kMissingProbe.version, null);
  assert.match(kMissingProbe.error, /@moonshot-ai\/kimi-code|KIMI_BINARY/i);

  // 4b. Full session lifecycle on first adapter process
  const kimiPluginDir = path.join(rootDir, "plugins/kimi-cli");
  const kimiBaseEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    KIMI_BINARY: fakeKimiBin,
    FAKE_KIMI_STATE: fakeKimiStatePath,
  };
  const kimiClient1 = startInteractiveAdapter(kimiPluginDir, {
    ...kimiBaseEnv,
    FAKE_KIMI_MODE: "resume",
  });
  try {
    const kInit = await kimiClient1.rpc("initialize", { protocolVersion: "1.0" });
    assert.equal(kInit.result.protocolVersion, "1.0");
    assert.deepEqual(kInit.result.capabilities, {
      discover: false,
      launch: true,
      resume: true,
      models: false,
      history: false,
      approvals: true,
    });

    const kProbe = await kimiClient1.rpc("agenthub/probe", {});
    assert.equal(kProbe.result.available, true);
    assert.equal(kProbe.result.binary_path, fakeKimiBin);
    assert.equal(kProbe.result.version, "kimi-code 2.11.0-fake");
    assert.equal(kProbe.result.error, null);

    // Invalid session IDs rejected with -32602
    for (const badId of [
      "kimi_../escape",
      "../escape",
      "kimi_a/b",
      "a\\b",
      "kimi_abc\ndef",
      "abc\u0000def",
      "kimi_-flag",
      "-flag",
      "kimi_",
      "",
    ]) {
      const badLoad = await kimiClient1.rpc("session/load", { sessionId: badId });
      assert.equal(badLoad.error?.code, -32602, `Expected -32602 on session/load for ${JSON.stringify(badId)}`);
      const badPrompt = await kimiClient1.rpc("session/prompt", {
        sessionId: badId,
        prompt: [{ text: "hello" }],
      });
      assert.equal(badPrompt.error?.code, -32602, `Expected -32602 on session/prompt for ${JSON.stringify(badId)}`);
    }

    // Real session/new ID preserved as kimi_<native_id>
    const kNew = await kimiClient1.rpc("session/new", { cwd: tmpHome, mcpServers: [] });
    assert.equal(kNew.result.sessionId, "kimi_native-kimi-001");

    // Turn 1 (prefixed ID) — separated thought & answer chunks without duplication
    kimiClient1.clearUpdates();
    const kTurn1 = await kimiClient1.rpc("session/prompt", {
      sessionId: "kimi_native-kimi-001",
      prompt: [{ text: "first turn" }],
    });
    assert.equal(kTurn1.result.stopReason, "end_turn");
    assert.equal(kimiClient1.updates.length, 2);
    assert.equal(kimiClient1.updates[0].sessionId, "kimi_native-kimi-001");
    assert.equal(kimiClient1.updates[0].update.sessionUpdate, "agent_thought_chunk");
    assert.equal(kimiClient1.updates[0].update.content.text, "thought-1:first turn");
    assert.equal(kimiClient1.updates[1].sessionId, "kimi_native-kimi-001");
    assert.equal(kimiClient1.updates[1].update.sessionUpdate, "agent_message_chunk");
    assert.equal(kimiClient1.updates[1].update.content.text, "answer-1:first turn");

    // Turn 2 (unprefixed ID accepted)
    kimiClient1.clearUpdates();
    const kTurn2 = await kimiClient1.rpc("session/prompt", {
      sessionId: "native-kimi-001",
      prompt: [{ text: "second turn" }],
    });
    assert.equal(kTurn2.result.stopReason, "end_turn");
    assert.equal(kimiClient1.updates.length, 2);
    assert.equal(kimiClient1.updates[0].sessionId, "kimi_native-kimi-001");
    assert.equal(kimiClient1.updates[0].update.sessionUpdate, "agent_thought_chunk");
    assert.equal(kimiClient1.updates[0].update.content.text, "thought-2:second turn");
    assert.equal(kimiClient1.updates[1].sessionId, "kimi_native-kimi-001");
    assert.equal(kimiClient1.updates[1].update.sessionUpdate, "agent_message_chunk");
    assert.equal(kimiClient1.updates[1].update.content.text, "answer-2:second turn");

    // Bidirectional session/request_permission
    kimiClient1.clearUpdates();
    kimiClient1.setPermissionHandler((req) => {
      assert.equal(req.params.sessionId, "kimi_native-kimi-001");
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    });
    const kPermTurn = await kimiClient1.rpc("session/prompt", {
      sessionId: "kimi_native-kimi-001",
      prompt: [{ text: "trigger-permission" }],
    });
    assert.equal(kPermTurn.result.stopReason, "end_turn");
    assert.equal(kimiClient1.permissionRequests.length, 1);
    assert.equal(kimiClient1.updates.length, 1);
    assert.equal(kimiClient1.updates[0].update.content.text, "permission:allow_once");

    // session/cancel forwarding with native session ID
    const cancelPromptPromise = kimiClient1.rpc("session/prompt", {
      sessionId: "kimi_native-kimi-001",
      prompt: [{ text: "trigger-cancel" }],
    });
    await new Promise((r) => setTimeout(r, 50));
    kimiClient1.notify("session/cancel", { sessionId: "kimi_native-kimi-001" });
    const kCancelRes = await cancelPromptPromise;
    assert.equal(kCancelRes.result.stopReason, "cancelled");
    const stateAfterCancel = JSON.parse(fs.readFileSync(fakeKimiStatePath, "utf8"));
    assert.deepEqual(stateAfterCancel.cancelled, ["native-kimi-001"]);
  } finally {
    kimiClient1.close();
  }

  // 4c. Restart recovery across a new adapter process via session/resume (no replay)
  const kimiClient2 = startInteractiveAdapter(kimiPluginDir, {
    ...kimiBaseEnv,
    FAKE_KIMI_MODE: "resume",
  });
  try {
    kimiClient2.clearUpdates();
    const kLoadResume = await kimiClient2.rpc("session/load", {
      sessionId: "native-kimi-001",
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.equal(kLoadResume.result.sessionId, "kimi_native-kimi-001");
    assert.equal(kimiClient2.updates.length, 0);

    const kTurn3 = await kimiClient2.rpc("session/prompt", {
      sessionId: "kimi_native-kimi-001",
      prompt: [{ text: "post-restart resume" }],
    });
    assert.equal(kTurn3.result.stopReason, "end_turn");
    assert.equal(kimiClient2.updates.length, 2);
    assert.equal(kimiClient2.updates[0].update.content.text, "thought-3:post-restart resume");
    assert.equal(kimiClient2.updates[1].update.content.text, "answer-3:post-restart resume");
  } finally {
    kimiClient2.close();
  }

  // 4d. Restart recovery fallback to session/load with replay suppression
  const kimiClient3 = startInteractiveAdapter(kimiPluginDir, {
    ...kimiBaseEnv,
    FAKE_KIMI_MODE: "load_fallback",
  });
  try {
    kimiClient3.clearUpdates();
    const kLoadFallback = await kimiClient3.rpc("session/load", {
      sessionId: "kimi_native-kimi-001",
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.equal(kLoadFallback.result.sessionId, "kimi_native-kimi-001");
    assert.equal(
      kimiClient3.updates.length,
      0,
      "Replayed session/update notifications must be suppressed during session/load fallback",
    );

    const kTurn4 = await kimiClient3.rpc("session/prompt", {
      sessionId: "kimi_native-kimi-001",
      prompt: [{ text: "post-restart load fallback" }],
    });
    assert.equal(kTurn4.result.stopReason, "end_turn");
    assert.equal(kimiClient3.updates.length, 2);
    assert.equal(kimiClient3.updates[0].update.content.text, "thought-4:post-restart load fallback");
    assert.equal(kimiClient3.updates[1].update.content.text, "answer-4:post-restart load fallback");
  } finally {
    kimiClient3.close();
  }
  // 4e. Opaque native ID isolation (demo01 vs kimi_demo01) across prompt, permission, cancel, and restarts
  const opaqueStatePath = path.join(tmpHome, "fake-kimi-opaque-state.json");
  const opaqueBaseEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    KIMI_BINARY: fakeKimiBin,
    FAKE_KIMI_STATE: opaqueStatePath,
  };
  const kimiOpaque1 = startInteractiveAdapter(kimiPluginDir, {
    ...opaqueBaseEnv,
    FAKE_KIMI_MODE: "resume",
    FAKE_KIMI_NEW_IDS: "demo01,kimi_demo01",
  });
  try {
    const newA = await kimiOpaque1.rpc("session/new", { cwd: tmpHome, mcpServers: [] });
    const newB = await kimiOpaque1.rpc("session/new", { cwd: tmpHome, mcpServers: [] });
    assert.equal(newA.result.sessionId, "kimi_demo01");
    assert.equal(newB.result.sessionId, "kimi_kimi_demo01");

    // Prompt session A (native: demo01)
    kimiOpaque1.clearUpdates();
    const promptA1 = await kimiOpaque1.rpc("session/prompt", {
      sessionId: "kimi_demo01",
      prompt: [{ text: "msg-a1" }],
    });
    assert.equal(promptA1.result.stopReason, "end_turn");
    assert.equal(kimiOpaque1.updates.length, 2);
    assert.equal(kimiOpaque1.updates[0].sessionId, "kimi_demo01");
    assert.equal(kimiOpaque1.updates[0].update.content.text, "thought-1:msg-a1");
    assert.equal(kimiOpaque1.updates[1].sessionId, "kimi_demo01");
    assert.equal(kimiOpaque1.updates[1].update.content.text, "answer-1:msg-a1");

    // Prompt session B (native: kimi_demo01) — must not collide with demo01
    kimiOpaque1.clearUpdates();
    const promptB1 = await kimiOpaque1.rpc("session/prompt", {
      sessionId: "kimi_kimi_demo01",
      prompt: [{ text: "msg-b1" }],
    });
    assert.equal(promptB1.result.stopReason, "end_turn");
    assert.equal(kimiOpaque1.updates.length, 2);
    assert.equal(kimiOpaque1.updates[0].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque1.updates[0].update.content.text, "thought-1:msg-b1");
    assert.equal(kimiOpaque1.updates[1].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque1.updates[1].update.content.text, "answer-1:msg-b1");

    // Permission request on native kimi_demo01 must carry host ID kimi_kimi_demo01
    kimiOpaque1.clearUpdates();
    kimiOpaque1.setPermissionHandler((req) => {
      assert.equal(req.params.sessionId, "kimi_kimi_demo01");
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    });
    const permB = await kimiOpaque1.rpc("session/prompt", {
      sessionId: "kimi_kimi_demo01",
      prompt: [{ text: "trigger-permission" }],
    });
    assert.equal(permB.result.stopReason, "end_turn");
    assert.equal(kimiOpaque1.permissionRequests.length, 1);
    assert.equal(kimiOpaque1.updates.length, 1);
    assert.equal(kimiOpaque1.updates[0].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque1.updates[0].update.content.text, "permission:allow_once");

    // Cancel routing must preserve distinct opaque native IDs
    const cancelBPromise = kimiOpaque1.rpc("session/prompt", {
      sessionId: "kimi_kimi_demo01",
      prompt: [{ text: "trigger-cancel" }],
    });
    await new Promise((r) => setTimeout(r, 50));
    kimiOpaque1.notify("session/cancel", { sessionId: "kimi_kimi_demo01" });
    assert.equal((await cancelBPromise).result.stopReason, "cancelled");

    const cancelAPromise = kimiOpaque1.rpc("session/prompt", {
      sessionId: "kimi_demo01",
      prompt: [{ text: "trigger-cancel" }],
    });
    await new Promise((r) => setTimeout(r, 50));
    kimiOpaque1.notify("session/cancel", { sessionId: "kimi_demo01" });
    assert.equal((await cancelAPromise).result.stopReason, "cancelled");

    const opaqueState1 = JSON.parse(fs.readFileSync(opaqueStatePath, "utf8"));
    assert.deepEqual(opaqueState1.cancelled, ["kimi_demo01", "demo01"]);
    assert.equal(opaqueState1.sessions.demo01.turns.length, 1);
    assert.equal(opaqueState1.sessions.kimi_demo01.turns.length, 1);
  } finally {
    kimiOpaque1.close();
  }

  // Restart recovery (session/resume) routing for both demo01 and kimi_demo01
  const kimiOpaque2 = startInteractiveAdapter(kimiPluginDir, {
    ...opaqueBaseEnv,
    FAKE_KIMI_MODE: "resume",
  });
  try {
    kimiOpaque2.clearUpdates();
    const loadBResume = await kimiOpaque2.rpc("session/load", {
      sessionId: "kimi_kimi_demo01",
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.equal(loadBResume.result.sessionId, "kimi_kimi_demo01");
    const loadAResume = await kimiOpaque2.rpc("session/load", {
      sessionId: "kimi_demo01",
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.equal(loadAResume.result.sessionId, "kimi_demo01");
    assert.equal(kimiOpaque2.updates.length, 0);

    const promptB2 = await kimiOpaque2.rpc("session/prompt", {
      sessionId: "kimi_kimi_demo01",
      prompt: [{ text: "msg-b2" }],
    });
    assert.equal(promptB2.result.stopReason, "end_turn");
    assert.equal(kimiOpaque2.updates.length, 2);
    assert.equal(kimiOpaque2.updates[0].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque2.updates[0].update.content.text, "thought-2:msg-b2");
    assert.equal(kimiOpaque2.updates[1].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque2.updates[1].update.content.text, "answer-2:msg-b2");

    kimiOpaque2.clearUpdates();
    const promptA2 = await kimiOpaque2.rpc("session/prompt", {
      sessionId: "kimi_demo01",
      prompt: [{ text: "msg-a2" }],
    });
    assert.equal(promptA2.result.stopReason, "end_turn");
    assert.equal(kimiOpaque2.updates.length, 2);
    assert.equal(kimiOpaque2.updates[0].sessionId, "kimi_demo01");
    assert.equal(kimiOpaque2.updates[0].update.content.text, "thought-2:msg-a2");
    assert.equal(kimiOpaque2.updates[1].sessionId, "kimi_demo01");
    assert.equal(kimiOpaque2.updates[1].update.content.text, "answer-2:msg-a2");
  } finally {
    kimiOpaque2.close();
  }

  // Restart recovery (session/load fallback with replay suppression) for both demo01 and kimi_demo01
  const kimiOpaque3 = startInteractiveAdapter(kimiPluginDir, {
    ...opaqueBaseEnv,
    FAKE_KIMI_MODE: "load_fallback",
  });
  try {
    kimiOpaque3.clearUpdates();
    const loadBFallback = await kimiOpaque3.rpc("session/load", {
      sessionId: "kimi_kimi_demo01",
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.equal(loadBFallback.result.sessionId, "kimi_kimi_demo01");
    const loadAFallback = await kimiOpaque3.rpc("session/load", {
      sessionId: "kimi_demo01",
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.equal(loadAFallback.result.sessionId, "kimi_demo01");
    assert.equal(
      kimiOpaque3.updates.length,
      0,
      "Replayed updates must be suppressed for both demo01 and kimi_demo01 during session/load fallback",
    );

    const promptB3 = await kimiOpaque3.rpc("session/prompt", {
      sessionId: "kimi_kimi_demo01",
      prompt: [{ text: "msg-b3" }],
    });
    assert.equal(promptB3.result.stopReason, "end_turn");
    assert.equal(kimiOpaque3.updates.length, 2);
    assert.equal(kimiOpaque3.updates[0].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque3.updates[0].update.content.text, "thought-3:msg-b3");
    assert.equal(kimiOpaque3.updates[1].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque3.updates[1].update.content.text, "answer-3:msg-b3");

    kimiOpaque3.clearUpdates();
    const promptA3 = await kimiOpaque3.rpc("session/prompt", {
      sessionId: "kimi_demo01",
      prompt: [{ text: "msg-a3" }],
    });
    assert.equal(promptA3.result.stopReason, "end_turn");
    assert.equal(kimiOpaque3.updates.length, 2);
    assert.equal(kimiOpaque3.updates[0].sessionId, "kimi_demo01");
    assert.equal(kimiOpaque3.updates[0].update.content.text, "thought-3:msg-a3");
    assert.equal(kimiOpaque3.updates[1].sessionId, "kimi_demo01");
    assert.equal(kimiOpaque3.updates[1].update.content.text, "answer-3:msg-a3");

    const opaqueStateFinal = JSON.parse(fs.readFileSync(opaqueStatePath, "utf8"));
    assert.equal(opaqueStateFinal.sessions.demo01.turns.length, 3);
    assert.equal(opaqueStateFinal.sessions.kimi_demo01.turns.length, 3);
  } finally {
    kimiOpaque3.close();
  }

  // 4f. Immediate session/cancel written in the same chunk as session/prompt must not dispatch prompt to child
  const immediateCancelStatePath = path.join(tmpHome, "fake-kimi-immediate-cancel-state.json");
  const kimiImmediateCancel = startInteractiveAdapter(kimiPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    KIMI_BINARY: fakeKimiBin,
    FAKE_KIMI_STATE: immediateCancelStatePath,
    FAKE_KIMI_MODE: "resume",
    FAKE_KIMI_NEW_IDS: "cancel-race-01",
  });
  try {
    const newRace = await kimiImmediateCancel.rpc("session/new", { cwd: tmpHome, mcpServers: [] });
    assert.equal(newRace.result.sessionId, "kimi_cancel-race-01");

    kimiImmediateCancel.clearUpdates();
    const cancelledRes = await kimiImmediateCancel.rpcAndNotify(
      "session/prompt",
      { sessionId: "kimi_cancel-race-01", prompt: [{ text: "must-not-execute" }] },
      "session/cancel",
      { sessionId: "kimi_cancel-race-01" },
    );
    assert.equal(cancelledRes.result?.stopReason, "cancelled");
    assert.equal(kimiImmediateCancel.updates.length, 0);

    const stateAfterImmediateCancel = JSON.parse(fs.readFileSync(immediateCancelStatePath, "utf8"));
    assert.equal(
      stateAfterImmediateCancel.methods.filter((m) => m === "session/prompt").length,
      0,
      "Child process must receive 0 session/prompt calls when cancelled before dispatch",
    );
    assert.equal(stateAfterImmediateCancel.sessions["cancel-race-01"].turns.length, 0);

    // Next turn on the same session must execute normally
    kimiImmediateCancel.clearUpdates();
    const nextTurnRes = await kimiImmediateCancel.rpc("session/prompt", {
      sessionId: "kimi_cancel-race-01",
      prompt: [{ text: "after-immediate-cancel" }],
    });
    assert.equal(nextTurnRes.result?.stopReason, "end_turn");
    assert.equal(kimiImmediateCancel.updates.length, 2);
    assert.equal(kimiImmediateCancel.updates[0].sessionId, "kimi_cancel-race-01");
    assert.equal(kimiImmediateCancel.updates[0].update.content.text, "thought-1:after-immediate-cancel");
    assert.equal(kimiImmediateCancel.updates[1].sessionId, "kimi_cancel-race-01");
    assert.equal(kimiImmediateCancel.updates[1].update.content.text, "answer-1:after-immediate-cancel");

    const stateAfterNextTurn = JSON.parse(fs.readFileSync(immediateCancelStatePath, "utf8"));
    assert.equal(
      stateAfterNextTurn.methods.filter((m) => m === "session/prompt").length,
      1,
      "Child process must receive exactly 1 session/prompt call after the next normal turn",
    );
    assert.equal(stateAfterNextTurn.sessions["cancel-race-01"].turns.length, 1);
  } finally {
    kimiImmediateCancel.close();
  }
  console.log("PASS: kimi_cli ACP plugin fixture test");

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
  const { resolveSpawnSpec: resolveKimiSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/kimi-cli/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveKimiSpawn]) {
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
