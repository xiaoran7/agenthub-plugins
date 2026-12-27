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

  // 4. Mistral Vibe synthetic fixture, fake vibe-acp stdio tests, security & reaping checks
  const vibeEmptyHome = path.join(tmpHome, "vibe-empty-home");
  fs.mkdirSync(vibeEmptyHome, { recursive: true });
  const [vMissingProbe, vFallbackModels] = await callAdapter(
    path.join(rootDir, "plugins/mistral-vibe"),
    {
      HOME: vibeEmptyHome,
      USERPROFILE: vibeEmptyHome,
      VIBE_HOME: path.join(vibeEmptyHome, ".vibe"),
      VIBE_ACP_BIN: "",
      PATH: "",
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/models", {}],
    ],
  );
  assert.equal(vMissingProbe.available, false);
  assert.equal(vMissingProbe.binary_path, null);
  assert.equal(vMissingProbe.version, null);
  assert.ok(typeof vMissingProbe.error === "string" && vMissingProbe.error.length > 0);
  assert.equal(vFallbackModels.models[0].id, "mistral-large-4-0");

  // 4b. Local session discovery, history, config.toml, path traversal & symlink escape tests
  const vibeHomeDir = path.join(tmpHome, "vibe-home");
  const vibeSessRoot = path.join(vibeHomeDir, "logs", "session");
  const vibeSessDir = path.join(vibeSessRoot, "session_20261226_abc");
  fs.mkdirSync(vibeSessDir, { recursive: true });
  fs.writeFileSync(
    path.join(vibeHomeDir, "config.toml"),
    [
      '# Mistral Vibe config',
      'active_model = "devstral-2" # active alias',
      '',
      '[[models]]',
      'name = "devstral-small-2505"',
      'alias = "devstral-2"',
      'provider = "mistral"',
      '',
      '[[models]]',
      'name = "mistral-large-4-0"',
      'provider = "mistral"',
      '',
      '[tools]',
      'name = "should-not-be-a-model"',
      '',
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(vibeSessDir, "meta.json"),
    JSON.stringify({
      session_id: "sess_vibe_001",
      title: "Refactor parser",
      start_time: "2026-12-26T10:00:00Z",
      end_time: "2026-12-26T10:05:00Z",
      environment: { working_directory: "/tmp/vibeproj" },
      config: { active_model: "devstral-2" },
      stats: {
        session_prompt_tokens: 200,
        session_completion_tokens: 80,
        session_total_llm_tokens: 280,
        steps: 2,
      },
    }),
  );
  fs.writeFileSync(
    path.join(vibeSessDir, "messages.jsonl"),
    [
      JSON.stringify({ role: "system", content: "system prompt" }),
      JSON.stringify({ role: "user", content: "hello mistral vibe" }),
      JSON.stringify({
        role: "assistant",
        reasoning_content: "checking files first",
        tool_calls: [{ id: "call_1", function: { name: "read_file", arguments: "{}" } }],
        content: "I will inspect the file.",
      }),
      JSON.stringify({ role: "tool", tool_call_id: "call_1", name: "read_file", content: "file contents" }),
    ].join("\n") + "\n",
  );

  const outsideVibeDir = path.join(tmpHome, "outside-vibe");
  fs.mkdirSync(outsideVibeDir, { recursive: true });
  fs.writeFileSync(
    path.join(outsideVibeDir, "meta.json"),
    JSON.stringify({ session_id: "outside_vibe", title: "CANARY_OUTSIDE_TITLE" }),
  );
  fs.writeFileSync(
    path.join(outsideVibeDir, "messages.jsonl"),
    JSON.stringify({ role: "user", content: "CANARY_VIBE_ESCAPE" }) + "\n",
  );
  const vibeSymlinkDir = path.join(vibeSessRoot, "vibe_sym_escape");
  let vibeSymlinkCreated = false;
  try {
    fs.symlinkSync(outsideVibeDir, vibeSymlinkDir, "dir");
    vibeSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  // Create fake vibe-acp Node CLI executable
  const fakeVibeDir = path.join(tmpHome, "fake-vibe-bin");
  fs.mkdirSync(fakeVibeDir, { recursive: true });
  const fakeVibeStatePath = path.join(tmpHome, "fake-vibe-state.json");
  const fakeVibeScript = path.join(fakeVibeDir, "vibe-acp.mjs");
  fs.writeFileSync(
    fakeVibeScript,
    `import fs from "node:fs";
import readline from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write("vibe-acp 3.2.9\\n");
  process.exit(0);
}

const statePath = process.env.FAKE_VIBE_STATE;
const state = {
  initProtocolVersion: null,
  setConfigCalls: [],
  permissionDecisions: [],
  cancelledSessions: [],
  turns: 0,
};
const save = () => {
  if (statePath) fs.writeFileSync(statePath, JSON.stringify(state));
};

let permWaiter = null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.id !== undefined && msg.method === undefined && permWaiter && msg.id === permWaiter.id) {
    const w = permWaiter;
    permWaiter = null;
    w.resolve(msg);
    return;
  }

  if (msg.method === "session/cancel") {
    state.cancelledSessions.push(msg.params?.sessionId || null);
    save();
    return;
  }

  if (msg.method === "initialize") {
    state.initProtocolVersion = msg.params?.protocolVersion;
    save();
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }

  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "native_vibe_99",
        configOptions: [{ id: "model", currentValue: "devstral-2" }],
      },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    state.setConfigCalls.push(msg.params);
    save();
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "model", currentValue: msg.params?.value }] } });
    return;
  }

  if (msg.method === "session/prompt") {
    state.turns += 1;
    const turn = state.turns;
    const sid = msg.params?.sessionId;
    save();

    if (turn === 1) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking turn 1" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc_1", title: "run_shell", status: "in_progress" } } });
      const permId = 9001;
      permWaiter = {
        id: permId,
        resolve: (resp) => {
          state.permissionDecisions.push({ turn, resp });
          save();
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: "completed" } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn 1 done" } } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 120, size: 128000 } } });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        },
      };
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc_1", title: "run_shell" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
          ],
        },
      });
      return;
    }

    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc_2", title: "write_file", status: "in_progress" } } });
    const permId = 9002;
    permWaiter = {
      id: permId,
      resolve: (resp) => {
        state.permissionDecisions.push({ turn, resp });
        save();
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_2", status: "failed" } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn 2 rejected tool" } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      },
    };
    send({
      jsonrpc: "2.0",
      id: permId,
      method: "session/request_permission",
      params: {
        sessionId: sid,
        toolCall: { toolCallId: "tc_2", title: "write_file" },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        ],
      },
    });
  }
});
`,
  );
  const fakeVibeBin =
    process.platform === "win32"
      ? path.join(fakeVibeDir, "vibe-acp.cmd")
      : path.join(fakeVibeDir, "vibe-acp");
  if (process.platform === "win32") {
    fs.writeFileSync(fakeVibeBin, `@echo off\r\n"${process.execPath}" "${fakeVibeScript}" %*\r\n`);
  } else {
    fs.writeFileSync(fakeVibeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeVibeScript}" "$@"\n`);
    fs.chmodSync(fakeVibeBin, 0o755);
  }

  // Interactive session test with fake vibe-acp
  {
    const pluginDir = path.join(rootDir, "plugins/mistral-vibe");
    const adapter = spawn(process.execPath, ["adapter.mjs"], {
      cwd: pluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        VIBE_HOME: vibeHomeDir,
        VIBE_ACP_BIN: fakeVibeBin,
        FAKE_VIBE_STATE: fakeVibeStatePath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: adapter.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const updates = [];
    const permRequests = [];
    let nextId = 1;

    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.method === "session/update") {
        updates.push(msg.params);
        return;
      }
      if (msg.method === "session/request_permission") {
        permRequests.push(msg);
        const optionId = permRequests.length === 1 ? "allow_once" : "reject_once";
        adapter.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: { outcome: "selected", optionId } },
          }) + "\n",
        );
        return;
      }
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
        adapter.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      const vInit = await rpc("initialize", { protocolVersion: "1.0" });
      assert.equal(vInit.result?.protocolVersion, "1.0");
      assert.equal(vInit.result?.capabilities?.approvals, true);

      const vProbe = await rpc("agenthub/probe", {});
      assert.equal(vProbe.result?.available, true);
      assert.equal(vProbe.result?.binary_path, fakeVibeBin);
      assert.equal(vProbe.result?.version, "vibe-acp 3.2.9");

      const vModels = await rpc("agenthub/models", {});
      assert.equal(vModels.result?.models?.length, 2);
      assert.equal(vModels.result?.models?.[0]?.id, "devstral-2");
      assert.equal(vModels.result?.models?.[1]?.id, "mistral-large-4-0");

      const vDisc = await rpc("agenthub/discover", {});
      assert.equal(vDisc.result?.sessions?.length, 1);
      assert.equal(vDisc.result?.sessions?.[0]?.id, "vibe_sess_vibe_001");
      assert.equal(vDisc.result?.sessions?.[0]?.cwd, "/tmp/vibeproj");
      assert.equal(vDisc.result?.sessions?.[0]?.title, "Refactor parser");
      assert.equal(vDisc.result?.sessions?.[0]?.model, "devstral-2");
      assert.equal(vDisc.result?.sessions?.[0]?.total_tokens, 280);

      const vHist = await rpc("agenthub/history", { sessionId: "vibe_sess_vibe_001" });
      assert.equal(vHist.result?.items?.length, 4);
      assert.equal(vHist.result?.items?.[0]?.type, "userMessage");
      assert.equal(vHist.result?.items?.[1]?.type, "thinking");
      assert.equal(vHist.result?.items?.[2]?.type, "commandExecution");
      assert.equal(vHist.result?.items?.[2]?.output, "file contents");
      assert.equal(vHist.result?.items?.[3]?.type, "agentMessage");

      // Path traversal & invalid sessionId rejection (-32602)
      for (const badId of ["vibe_../../../outside-vibe", "../outside-vibe", "vibe_-flag"]) {
        const hErr = await rpc("agenthub/history", { sessionId: badId });
        assert.equal(hErr.error?.code, -32602);
        const lErr = await rpc("session/load", { sessionId: badId });
        assert.equal(lErr.error?.code, -32602);
        const pErr = await rpc("session/prompt", { sessionId: badId, prompt: [{ text: "x" }] });
        assert.equal(pErr.error?.code, -32602);
      }
      if (vibeSymlinkCreated) {
        const symHist = await rpc("agenthub/history", { sessionId: "vibe_vibe_sym_escape" });
        assert.deepEqual(symHist.result?.items, []);
      }

      // session/new + initial model via session/set_config_option
      const vNew = await rpc("session/new", {
        cwd: tmpHome,
        mcpServers: [],
        _meta: { model: "devstral-2" },
      });
      assert.equal(vNew.result?.sessionId, "vibe_native_vibe_99");

      // Turn 1: streaming + tool_call + permission allow_once + usage_update
      const turn1 = await rpc("session/prompt", {
        sessionId: "vibe_native_vibe_99",
        prompt: [{ type: "text", text: "run turn 1" }],
      });
      assert.equal(turn1.result?.stopReason, "end_turn");

      // Turn 2: model switch via _meta.model + permission reject_once
      const turn2 = await rpc("session/prompt", {
        sessionId: "vibe_native_vibe_99",
        prompt: [{ type: "text", text: "run turn 2" }],
        _meta: { model: "mistral-large-4-0" },
      });
      assert.equal(turn2.result?.stopReason, "end_turn");

      // session/cancel notification forwarding
      adapter.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "vibe_native_vibe_99" },
        }) + "\n",
      );
      await new Promise((r) => setTimeout(r, 150));

      assert.equal(permRequests.length, 2);
      assert.equal(permRequests[0].params.sessionId, "vibe_native_vibe_99");
      assert.equal(permRequests[1].params.sessionId, "vibe_native_vibe_99");
      assert.ok(updates.every((u) => u.sessionId === "vibe_native_vibe_99"));
      const updateKinds = updates.map((u) => u.update?.sessionUpdate);
      assert.ok(updateKinds.includes("agent_thought_chunk"));
      assert.ok(updateKinds.includes("tool_call"));
      assert.ok(updateKinds.includes("tool_call_update"));
      assert.ok(updateKinds.includes("agent_message_chunk"));
      assert.ok(updateKinds.includes("usage_update"));

      const childState = JSON.parse(fs.readFileSync(fakeVibeStatePath, "utf8"));
      assert.strictEqual(childState.initProtocolVersion, 1);
      assert.deepEqual(childState.setConfigCalls, [
        { sessionId: "native_vibe_99", configId: "model", value: "devstral-2" },
        { sessionId: "native_vibe_99", configId: "model", value: "mistral-large-4-0" },
      ]);
      assert.equal(childState.permissionDecisions[0].resp.result.outcome.optionId, "allow_once");
      assert.equal(childState.permissionDecisions[1].resp.result.outcome.optionId, "reject_once");
      assert.deepEqual(childState.cancelledSessions, ["native_vibe_99"]);
    } finally {
      adapter.stdin.end();
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          adapter.kill("SIGKILL");
          resolve();
        }, 3000);
        adapter.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  // 4c. Child process reaping test (SIGTERM-ignoring fake child escalated to SIGKILL)
  if (process.platform !== "win32") {
    const stubbornPidPath = path.join(tmpHome, "stubborn-vibe.pid");
    const stubbornScript = path.join(fakeVibeDir, "stubborn-vibe-acp.mjs");
    fs.writeFileSync(
      stubbornScript,
      `import fs from "node:fs";
import readline from "node:readline";

process.on("SIGTERM", () => {
  // Intentionally ignore SIGTERM to test SIGKILL escalation
});
fs.writeFileSync(process.env.STUBBORN_PID_FILE, String(process.pid));
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "stubborn_1" } });
  }
});
setInterval(() => {}, 10000);
`,
    );
    const stubbornBin = path.join(fakeVibeDir, "stubborn-vibe-acp");
    fs.writeFileSync(stubbornBin, `#!/bin/sh\nexec "${process.execPath}" "${stubbornScript}" "$@"\n`);
    fs.chmodSync(stubbornBin, 0o755);

    const adapter = spawn(process.execPath, ["adapter.mjs"], {
      cwd: path.join(rootDir, "plugins/mistral-vibe"),
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        VIBE_HOME: vibeHomeDir,
        VIBE_ACP_BIN: stubbornBin,
        STUBBORN_PID_FILE: stubbornPidPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: adapter.stdout, crlfDelay: Infinity });
    const waitResp = new Promise((resolve) => {
      rl.on("line", (line) => {
        const t = line.trim();
        if (!t.startsWith("{")) return;
        const msg = JSON.parse(t);
        if (msg.id === 1) resolve(msg);
      });
    });
    adapter.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: tmpHome } }) + "\n",
    );
    const newResp = await waitResp;
    assert.equal(newResp.result?.sessionId, "vibe_stubborn_1");
    const stubbornPid = Number(fs.readFileSync(stubbornPidPath, "utf8").trim());
    assert.ok(Number.isInteger(stubbornPid) && stubbornPid > 0);

    const startedReap = Date.now();
    const exitCode = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        adapter.kill("SIGKILL");
        resolve(-1);
      }, 5000);
      adapter.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      adapter.stdin.end();
    });
    const elapsedMs = Date.now() - startedReap;
    assert.equal(exitCode, 0);
    assert.ok(elapsedMs >= 1300, `Expected SIGTERM grace window before SIGKILL, got ${elapsedMs}ms`);
    let stillAlive = false;
    try {
      process.kill(stubbornPid, 0);
      stillAlive = true;
    } catch {
      stillAlive = false;
    }
    assert.equal(stillAlive, false, `Stubborn child PID ${stubbornPid} was not reaped`);
  }

  // 4d. Child stderr sanitization & exit-reason distinction regression tests
  {
    const syntheticEmail = "alice.synthetic@example.invalid";
    const syntheticNote = "PRIVATE_NOTE_SYNTHETIC_9F3A";
    const leakyScript = path.join(fakeVibeDir, "leaky-vibe-acp.mjs");
    fs.writeFileSync(
      leakyScript,
      `import readline from "node:readline";

const email = ${JSON.stringify(syntheticEmail)};
const note = ${JSON.stringify(syntheticNote)};
const mode = process.env.LEAKY_MODE || "exit_1";

if (process.argv.includes("--version")) {
  process.stderr.write(\`diag user=\${email} note=\${note}\\n\`);
  if (mode === "probe_ok_stderr") {
    process.exit(0);
  }
  process.stdout.write(\`stdout_diag user=\${email} note=\${note}\\n\`);
  process.exit(2);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    process.stderr.write(\`fatal user=\${email} private_note=\${note}\\n\`);
    if (mode === "signal_term" && process.platform !== "win32") {
      process.kill(process.pid, "SIGTERM");
      return;
    }
    process.exit(1);
  }
});
`,
    );
    const leakyBin =
      process.platform === "win32"
        ? path.join(fakeVibeDir, "leaky-vibe-acp.cmd")
        : path.join(fakeVibeDir, "leaky-vibe-acp");
    if (process.platform === "win32") {
      fs.writeFileSync(leakyBin, `@echo off\r\n"${process.execPath}" "${leakyScript}" %*\r\n`);
    } else {
      fs.writeFileSync(leakyBin, `#!/bin/sh\nexec "${process.execPath}" "${leakyScript}" "$@"\n`);
      fs.chmodSync(leakyBin, 0o755);
    }

    const runLeakyRpc = async (mode, method, params = {}) => {
      const adapter = spawn(process.execPath, ["adapter.mjs"], {
        cwd: path.join(rootDir, "plugins/mistral-vibe"),
        env: {
          ...process.env,
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          VIBE_HOME: vibeHomeDir,
          VIBE_ACP_BIN: leakyBin,
          LEAKY_MODE: mode,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const rl = readline.createInterface({ input: adapter.stdout, crlfDelay: Infinity });
      const waitResp = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method} (${mode})`)), 5000);
        rl.on("line", (line) => {
          const t = line.trim();
          if (!t.startsWith("{")) return;
          const msg = JSON.parse(t);
          if (msg.id === 1) {
            clearTimeout(timer);
            resolve(msg);
          }
        });
      });
      try {
        adapter.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n");
        return await waitResp;
      } finally {
        adapter.stdin.end();
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            adapter.kill("SIGKILL");
            resolve();
          }, 3000);
          adapter.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    };

    const probeFail = await runLeakyRpc("probe_fail", "agenthub/probe");
    assert.equal(probeFail.result?.available, false);
    assert.match(probeFail.result?.error || "", /category=probe_exit/);
    assert.match(probeFail.result?.error || "", /code=2/);
    assert.ok(!JSON.stringify(probeFail).includes(syntheticEmail));
    assert.ok(!JSON.stringify(probeFail).includes(syntheticNote));

    const probeOkStderr = await runLeakyRpc("probe_ok_stderr", "agenthub/probe");
    assert.equal(probeOkStderr.result?.available, true);
    assert.equal(probeOkStderr.result?.version, null);
    assert.ok(!JSON.stringify(probeOkStderr).includes(syntheticEmail));
    assert.ok(!JSON.stringify(probeOkStderr).includes(syntheticNote));

    const exitResp = await runLeakyRpc("exit_1", "session/new", { cwd: tmpHome });
    assert.equal(exitResp.error?.code, -32000);
    assert.match(exitResp.error?.message || "", /category=process_exit/);
    assert.match(exitResp.error?.message || "", /code=1/);
    assert.ok(!JSON.stringify(exitResp).includes(syntheticEmail));
    assert.ok(!JSON.stringify(exitResp).includes(syntheticNote));

    if (process.platform !== "win32") {
      const sigResp = await runLeakyRpc("signal_term", "session/new", { cwd: tmpHome });
      assert.equal(sigResp.error?.code, -32000);
      assert.match(sigResp.error?.message || "", /category=process_signal/);
      assert.match(sigResp.error?.message || "", /signal=SIGTERM/);
      assert.notEqual(sigResp.error?.message, exitResp.error?.message);
      assert.ok(!JSON.stringify(sigResp).includes(syntheticEmail));
      assert.ok(!JSON.stringify(sigResp).includes(syntheticNote));
    }
  }

  // 4e. Delayed preparation cancellation regression test (cancel during session/set_config_option)
  {
    const delayedStatePath = path.join(tmpHome, "delayed-vibe-state.json");
    const delayedScript = path.join(fakeVibeDir, "delayed-vibe-acp.mjs");
    fs.writeFileSync(
      delayedScript,
      `import fs from "node:fs";
import readline from "node:readline";

const stateFile = process.env.DELAYED_VIBE_STATE;
const state = {
  setConfigReceived: false,
  promptHeld: false,
  promptCount: 0,
  cancelledSessions: [],
};
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
save();

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let heldSetConfig = null;
let heldPrompt = null;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "delayed_sess_1" } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    state.setConfigReceived = true;
    save();
    heldSetConfig = msg;
    return;
  }
  if (msg.method === "session/cancel") {
    state.cancelledSessions.push(msg.params?.sessionId || "");
    save();
    if (heldSetConfig) {
      const pendingCfg = heldSetConfig;
      heldSetConfig = null;
      send({ jsonrpc: "2.0", id: pendingCfg.id, result: {} });
    }
    if (heldPrompt) {
      const pendingPrompt = heldPrompt;
      heldPrompt = null;
      send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (msg.method === "session/prompt") {
    state.promptCount += 1;
    const text = msg.params?.prompt?.[0]?.text || "";
    if (text === "hold_prompt") {
      state.promptHeld = true;
      save();
      heldPrompt = msg;
      return;
    }
    save();
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );
    const delayedBin =
      process.platform === "win32"
        ? path.join(fakeVibeDir, "delayed-vibe-acp.cmd")
        : path.join(fakeVibeDir, "delayed-vibe-acp");
    if (process.platform === "win32") {
      fs.writeFileSync(delayedBin, `@echo off\r\n"${process.execPath}" "${delayedScript}" %*\r\n`);
    } else {
      fs.writeFileSync(delayedBin, `#!/bin/sh\nexec "${process.execPath}" "${delayedScript}" "$@"\n`);
      fs.chmodSync(delayedBin, 0o755);
    }

    const adapter = spawn(process.execPath, ["adapter.mjs"], {
      cwd: path.join(rootDir, "plugins/mistral-vibe"),
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        VIBE_HOME: vibeHomeDir,
        VIBE_ACP_BIN: delayedBin,
        DELAYED_VIBE_STATE: delayedStatePath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: adapter.stdout, crlfDelay: Infinity });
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
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timeout waiting for ${method} (id=${id})`));
        }, 5000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
        adapter.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    const waitForState = async (predicate, label) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (fs.existsSync(delayedStatePath)) {
          try {
            const st = JSON.parse(fs.readFileSync(delayedStatePath, "utf8"));
            if (predicate(st)) return st;
          } catch {
            // retry on partial write
          }
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for delayed vibe state: ${label}`);
    };

    try {
      const newResp = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
      assert.equal(newResp.result?.sessionId, "vibe_delayed_sess_1");

      // Turn 1: switch model via _meta.model, cancel while session/set_config_option is held
      const cancelledTurnPromise = rpc("session/prompt", {
        sessionId: "vibe_delayed_sess_1",
        prompt: [{ type: "text", text: "should not dispatch" }],
        _meta: { model: "mistral-large-4-0" },
      });
      await waitForState((st) => st.setConfigReceived === true, "setConfigReceived");

      adapter.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "vibe_delayed_sess_1" },
        }) + "\n",
      );

      const cancelledTurnResp = await cancelledTurnPromise;
      assert.equal(cancelledTurnResp.result?.stopReason, "cancelled");
      const stateAfterCancel = JSON.parse(fs.readFileSync(delayedStatePath, "utf8"));
      assert.equal(stateAfterCancel.promptCount, 0);
      assert.deepEqual(stateAfterCancel.cancelledSessions, ["delayed_sess_1"]);

      // Turn 2: subsequent turn on the same session completes normally
      const nextTurnResp = await rpc("session/prompt", {
        sessionId: "vibe_delayed_sess_1",
        prompt: [{ type: "text", text: "normal next turn" }],
      });
      assert.equal(nextTurnResp.result?.stopReason, "end_turn");
      const stateAfterNext = JSON.parse(fs.readFileSync(delayedStatePath, "utf8"));
      assert.equal(stateAfterNext.promptCount, 1);

      // Turn 3: already-dispatched prompt still forwards session/cancel to child
      const inflightPromptPromise = rpc("session/prompt", {
        sessionId: "vibe_delayed_sess_1",
        prompt: [{ type: "text", text: "hold_prompt" }],
      });
      await waitForState((st) => st.promptHeld === true, "promptHeld");
      adapter.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "vibe_delayed_sess_1" },
        }) + "\n",
      );
      const inflightResp = await inflightPromptPromise;
      assert.equal(inflightResp.result?.stopReason, "cancelled");
      const finalState = JSON.parse(fs.readFileSync(delayedStatePath, "utf8"));
      assert.equal(finalState.promptCount, 2);
      assert.deepEqual(finalState.cancelledSessions, ["delayed_sess_1", "delayed_sess_1"]);
    } finally {
      adapter.stdin.end();
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          adapter.kill("SIGKILL");
          resolve();
        }, 3000);
        adapter.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
  console.log("PASS: mistral_vibe ACP plugin fixture, security & reaping tests");

  // 5. Version bump and Windows npm .cmd shim resolution checks
  const gemEntry = registry.plugins.find((p) => p.id === "gemini_cli");
  const grokEntry = registry.plugins.find((p) => p.id === "grok_build");
  const vibeEntry = registry.plugins.find((p) => p.id === "mistral_vibe");
  assert.equal(gemEntry?.version, "1.0.1");
  assert.equal(grokEntry?.version, "1.0.1");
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
  const { resolveSpawnSpec: resolveGemSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/gemini-cli/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveGrokSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/grok-build/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveVibeSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/mistral-vibe/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveVibeSpawn]) {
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
  const vibeExe = resolveVibeSpawn("C:\\Users\\dev\\.local\\bin\\vibe-acp.exe", ["--version"], "win32");
  assert.equal(vibeExe.command, "C:\\Users\\dev\\.local\\bin\\vibe-acp.exe");
  assert.deepEqual(vibeExe.args, ["--version"]);
  assert.equal(vibeExe.options.shell, undefined);
  assert.equal(vibeExe.options.windowsHide, true);
  console.log("PASS: Windows .cmd npm shim resolver tests");
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
