import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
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

  // 4. Factory Droid isolated fake-CLI fixture tests
  const droidEntry = registry.plugins.find((p) => p.id === "factory_droid");
  assert.ok(droidEntry, "Missing factory_droid entry in registry.json");
  assert.equal(droidEntry.session_prefix, "droid_");
  assert.deepEqual(droidEntry.aliases, ["droid", "factory"]);
  assert.equal(droidEntry.runtime?.transport, "acp_stdio");
  assert.deepEqual(droidEntry.capabilities, {
    discover: false,
    launch: true,
    resume: true,
    models: true,
    history: false,
    approvals: true,
    images: false,
    cancel: true,
  });

  const factoryHome = path.join(tmpHome, ".factory");
  fs.mkdirSync(factoryHome, { recursive: true });
  fs.writeFileSync(
    path.join(factoryHome, "settings.json"),
    JSON.stringify({
      model: "claude-opus-4-6",
      customModels: [
        { id: "custom-droid-fast", displayName: "Custom Droid Fast", provider: "custom" },
      ],
    }),
  );

  const fakeDroidLog = path.join(tmpHome, "fake-droid-events.jsonl");
  const fakeDroidScript = path.join(tmpHome, "fake-droid.mjs");
  fs.writeFileSync(
    fakeDroidScript,
    `#!/usr/bin/env node
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("droid 1.42.0\\n");
  process.exit(0);
}

const logFile = process.env.FAKE_DROID_LOG || "";
const logEvent = (obj) => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(obj) + "\\n");
};

let currentSessionId = "fd_sess_001";
const writeMsg = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
};

const decoder = new StringDecoder("utf8");
let buf = "";
let pendingPerm = null;

const handleLine = (raw) => {
  const line = raw.endsWith("\\r") ? raw.slice(0, -1) : raw;
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  // Response to our droid.request_permission
  if (msg.id !== undefined && msg.method === undefined && pendingPerm && msg.id === pendingPerm.id) {
    const fn = pendingPerm.resolve;
    pendingPerm = null;
    fn(msg);
    return;
  }

  // Verify required Factory envelope fields on every request
  if (
    msg.jsonrpc !== "2.0" ||
    msg.factoryApiVersion !== "1.0.0" ||
    msg.factoryProtocolVersion !== "1.509.0"
  ) {
    writeMsg({ id: msg.id, error: { code: -32600, message: "Missing Factory protocol headers" } });
    return;
  }

  logEvent({ method: msg.method, params: msg.params });

  if (msg.method === "droid.initialize_session") {
    if (process.env.FAKE_DROID_INIT_EXIT_CODE) {
      if (process.env.FAKE_DROID_INIT_STDERR) {
        process.stderr.write(process.env.FAKE_DROID_INIT_STDERR + "\\n");
      }
      process.exit(Number(process.env.FAKE_DROID_INIT_EXIT_CODE));
    }
    writeMsg({ id: msg.id, result: { sessionId: currentSessionId } });
    return;
  }
  if (msg.method === "droid.load_session") {
    currentSessionId = String(msg.params?.sessionId || currentSessionId);
    writeMsg({ id: msg.id, result: { sessionId: currentSessionId } });
    return;
  }
  if (msg.method === "droid.list_models") {
    writeMsg({
      id: msg.id,
      result: {
        models: [
          { id: "droid-live-model", displayName: "Droid Live Model", provider: "factory" },
        ],
      },
    });
    return;
  }
  if (msg.method === "droid.close_session") {
    writeMsg({ id: msg.id, result: { closed: true } });
    return;
  }
  if (msg.method === "droid.interrupt_session") {
    if (globalThis.__ignoreInterrupt) {
      return;
    }
    writeMsg({
      id: msg.id,
      error: { code: -32800, message: "REQUEST_CANCELLED" },
    });
    writeMsg({
      method: "droid.session_notification",
      params: { notification: { type: "droid_working_state_changed", newState: "idle" } },
    });
    return;
  }
  if (msg.method === "droid.add_user_message") {
    const text = String(msg.params?.text || "");
    if (text.startsWith("rpc_err_")) {
      const code = Number(text.slice("rpc_err_".length));
      writeMsg({ id: msg.id, error: { code, message: "simulated " + code } });
      return;
    }
    if (text === "exit_1") {
      process.stderr.write("owner=alice.synthetic@example.invalid note=PRIVATE_NOTE_DO_NOT_LEAK_9482 runtime failure\\n");
      process.exit(1);
    }
    if (text === "exit_2") {
      process.stderr.write("owner=alice.synthetic@example.invalid note=PRIVATE_NOTE_DO_NOT_LEAK_9482 invalid args\\n");
      process.exit(2);
    }
    if (text === "exit_143") {
      process.stderr.write("owner=alice.synthetic@example.invalid note=PRIVATE_NOTE_DO_NOT_LEAK_9482 sigterm exit\\n");
      process.exit(143);
    }

    writeMsg({ id: msg.id, result: { accepted: true } });

    if (text === "turn1") {
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "assistant_text_delta",
            textDelta: "Hello\\u2028Line2\\u2029End",
          },
        },
      });
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "tool_progress_update",
            toolUseId: "tu_1",
            toolName: "Read",
            status: "running",
          },
        },
      });
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "tool_result",
            toolUseId: "tu_1",
            isError: false,
          },
        },
      });
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "droid_working_state_changed",
            newState: "idle",
          },
        },
      });
      return;
    }
    if (text === "turn2") {
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "assistant_text_delta",
            textDelta: "Turn2:" + currentSessionId,
          },
        },
      });
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "droid_working_state_changed",
            newState: "idle",
          },
        },
      });
      return;
    }
    if (text === "mutate_readonly") {
      pendingPerm = {
        id: "perm_1",
        resolve: (resp) => {
          logEvent({ permissionResponse: resp.result });
          writeMsg({
            method: "droid.session_notification",
            params: {
              notification: {
                type: "assistant_text_delta",
                textDelta: "perm=" + resp.result?.selectedOption + ":" + (resp.result?.reason || ""),
              },
            },
          });
          writeMsg({
            method: "droid.session_notification",
            params: {
              notification: {
                type: "droid_working_state_changed",
                newState: "idle",
              },
            },
          });
        },
      };
      writeMsg({
        id: "perm_1",
        method: "droid.request_permission",
        params: {
          toolName: "Edit",
          input: { file_path: "README.md" },
          options: ["proceed_once", "cancel"],
        },
      });
      return;
    }
    if (text === "slow_cancel_rpc") {
      globalThis.__ignoreInterrupt = false;
      return;
    }
    if (text === "slow_cancel_sigterm") {
      globalThis.__ignoreInterrupt = true;
      return;
    }
  }
};

process.stdin.on("data", (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    handleLine(line);
    idx = buf.indexOf("\\n");
  }
});
`,
    "utf8",
  );
  fs.chmodSync(fakeDroidScript, 0o755);

  let fakeDroidBin = fakeDroidScript;
  if (process.platform === "win32") {
    fakeDroidBin = path.join(tmpHome, "fake-droid.cmd");
    fs.writeFileSync(
      fakeDroidBin,
      `@echo off\r\n"${process.execPath}" "${fakeDroidScript}" %*\r\n`,
      "utf8",
    );
  }

  function openAdapterClient(pluginDir, envOverrides, onServerRequest = null) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const decoder = new StringDecoder("utf8");
    let stdoutBuf = "";
    const pending = new Map();
    const notifications = [];
    let nextId = 1;
    const onLine = (rawLine) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
      } else if (msg.id !== undefined && msg.method) {
        notifications.push(msg);
        if (onServerRequest) {
          const result = onServerRequest(msg);
          if (result !== undefined) {
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
          }
        }
      } else if (msg.method) {
        notifications.push(msg);
      }
    };
    child.stdout.on("data", (chunk) => {
      stdoutBuf += decoder.write(chunk);
      let idx = stdoutBuf.indexOf("\n");
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        onLine(line);
        idx = stdoutBuf.indexOf("\n");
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
    const rpcAndNotifyBatch = (rpcMethod, rpcParams, notifyMethod, notifyParams) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        const line1 = JSON.stringify({ jsonrpc: "2.0", id, method: rpcMethod, params: rpcParams });
        const line2 = JSON.stringify({ jsonrpc: "2.0", method: notifyMethod, params: notifyParams });
        child.stdin.write(line1 + "\n" + line2 + "\n");
      });
    const close = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    };
    return { rpc, notify, rpcAndNotifyBatch, notifications, close };
  }

  const droidDir = path.join(rootDir, "plugins/factory-droid");
  const droidBaseEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    FACTORY_HOME: factoryHome,
    FAKE_DROID_LOG: fakeDroidLog,
    DROID_CANCEL_GRACE_MS: "150",
  };

  // 4a. Missing binary probe + structured error on session/new + settings.json models fallback
  const [dInitMiss, dProbeMiss, dModelsFallback, dNewMiss] = await callAdapterRaw(
    droidDir,
    { ...droidBaseEnv, DROID_BINARY: path.join(tmpHome, "nonexistent-droid-bin") },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/models", {}],
      ["session/new", { cwd: tmpHome }],
    ],
  );
  assert.equal(dInitMiss.result?.protocolVersion, "1.0");
  assert.equal(dInitMiss.result?.capabilities?.discover, false);
  assert.equal(dInitMiss.result?.capabilities?.history, false);
  assert.equal(dProbeMiss.result?.available, false);
  assert.match(dProbeMiss.result?.error || "", /droid/i);
  assert.deepEqual(
    dModelsFallback.result?.models?.map((m) => m.id),
    ["claude-opus-4-6", "custom-droid-fast"],
  );
  assert.equal(dNewMiss.error?.code, -32004);
  assert.equal(dNewMiss.error?.data?.reason, "binary_not_found");

  // 4b. Present binary probe, live models, 2-turn streaming (with U+2028/U+2029), read-only refusal, resume
  const client = openAdapterClient(droidDir, { ...droidBaseEnv, DROID_BINARY: fakeDroidBin });
  try {
    const initRes = await client.rpc("initialize", { protocolVersion: "1.0" });
    assert.equal(initRes.result?.capabilities?.cancel, true);

    const probeRes = await client.rpc("agenthub/probe", {});
    assert.equal(probeRes.result?.available, true);
    assert.equal(probeRes.result?.version, "droid 1.42.0");

    const newRes = await client.rpc("session/new", { cwd: tmpHome });
    assert.equal(newRes.result?.sessionId, "droid_fd_sess_001");

    // Live droid.list_models when session is active
    const liveModelsRes = await client.rpc("agenthub/models", {});
    assert.equal(liveModelsRes.result?.models?.[0]?.id, "droid-live-model");

    // Turn 1 streaming with U+2028/U+2029 + tool progress + tool result
    const turn1Res = await client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "turn1" }],
    });
    assert.equal(turn1Res.result?.stopReason, "end_turn");
    const msgChunks = client.notifications.filter(
      (n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "agent_message_chunk",
    );
    assert.ok(
      msgChunks.some((n) => n.params?.update?.content?.text === "Hello\u2028Line2\u2029End"),
      "Expected U+2028/U+2029 payload to stay intact in LF-only framing",
    );
    assert.ok(
      client.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.sessionUpdate === "tool_call" &&
          n.params?.update?.toolCallId === "tu_1",
      ),
    );
    assert.ok(
      client.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.sessionUpdate === "tool_call_update" &&
          n.params?.update?.toolCallId === "tu_1" &&
          n.params?.update?.status === "completed",
      ),
    );

    // Turn 2 reusing same session ID
    const turn2Res = await client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "turn2" }],
    });
    assert.equal(turn2Res.result?.stopReason, "end_turn");
    assert.ok(
      client.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.content?.text === "Turn2:fd_sess_001",
      ),
    );

    // Read-only default permission refusal
    const permTurnRes = await client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "mutate_readonly" }],
    });
    assert.equal(permTurnRes.result?.stopReason, "end_turn");
    assert.ok(
      client.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.content?.text === "perm=cancel:user_declined",
      ),
    );

    // Verify droid.initialize_session received read-only defaults
    const loggedEvents = fs
      .readFileSync(fakeDroidLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const initEvent = loggedEvents.find((e) => e.method === "droid.initialize_session");
    assert.equal(initEvent?.params?.interactionMode, "auto");
    assert.equal(initEvent?.params?.autonomyLevel, "off");

    // JSON-RPC error code mapping (-32001, -32004, -32005, -32006)
    for (const code of [-32001, -32004, -32005, -32006]) {
      const errRes = await client.rpc("session/prompt", {
        sessionId: "droid_fd_sess_001",
        prompt: [{ text: `rpc_err_${code}` }],
      });
      assert.equal(errRes.error?.code, code);
    }

    // Same-batch immediate cancellation (session/prompt + notification session/cancel in one stdin.write)
    const loggedBeforeBatchCancel = fs
      .readFileSync(fakeDroidLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean).length;
    const immediateCancelRes = await client.rpcAndNotifyBatch(
      "session/prompt",
      {
        sessionId: "droid_fd_sess_001",
        prompt: [{ text: "turn2_must_not_dispatch" }],
      },
      "session/cancel",
      { sessionId: "droid_fd_sess_001" },
    );
    assert.equal(immediateCancelRes.result?.stopReason, "cancelled");
    await new Promise((r) => setTimeout(r, 40));
    const loggedAfterBatchCancel = fs
      .readFileSync(fakeDroidLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(loggedBeforeBatchCancel)
      .map((l) => JSON.parse(l));
    assert.equal(
      loggedAfterBatchCancel.some((e) => e.method === "droid.add_user_message"),
      false,
      "Same-batch immediate cancel must not dispatch droid.add_user_message to CLI",
    );
    assert.equal(
      loggedAfterBatchCancel.some((e) => e.method === "droid.interrupt_session"),
      false,
      "Same-batch immediate cancel must not send droid.interrupt_session when nothing was dispatched",
    );

    // Subsequent normal turn after same-batch cancel still works on the same session
    const postBatchCancelTurn = await client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "turn2" }],
    });
    assert.equal(postBatchCancelTurn.result?.stopReason, "end_turn");

    // In-flight cancellation via droid.interrupt_session (-32800)
    const loggedBeforeInflightCancel = fs
      .readFileSync(fakeDroidLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean).length;
    const cancelRpcPrompt = client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "slow_cancel_rpc" }],
    });
    await new Promise((r) => setTimeout(r, 75));
    client.notify("session/cancel", { sessionId: "droid_fd_sess_001" });
    const cancelRpcRes = await cancelRpcPrompt;
    assert.equal(cancelRpcRes.result?.stopReason, "cancelled");
    const loggedAfterInflightCancel = fs
      .readFileSync(fakeDroidLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(loggedBeforeInflightCancel)
      .map((l) => JSON.parse(l));
    assert.ok(
      loggedAfterInflightCancel.some(
        (e) => e.method === "droid.add_user_message" && e.params?.text === "slow_cancel_rpc",
      ),
      "In-flight cancel test must have dispatched droid.add_user_message",
    );
    assert.ok(
      loggedAfterInflightCancel.some((e) => e.method === "droid.interrupt_session"),
      "In-flight cancel must forward droid.interrupt_session to CLI",
    );

    // Subsequent normal turn after in-flight cancel still works on the same session
    const postInflightCancelTurn = await client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "turn2" }],
    });
    assert.equal(postInflightCancelTurn.result?.stopReason, "end_turn");

    // Cancellation escalation to SIGTERM when child ignores droid.interrupt_session
    const cancelTermPrompt = client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "slow_cancel_sigterm" }],
    });
    await new Promise((r) => setTimeout(r, 40));
    client.notify("session/cancel", { sessionId: "droid_fd_sess_001" });
    const cancelTermRes = await cancelTermPrompt;
    assert.equal(cancelTermRes.result?.stopReason, "cancelled");

    // Resume via session/load (spawns fresh child and calls droid.load_session)
    const loadRes = await client.rpc("session/load", {
      sessionId: "droid_fd_sess_resumed",
      cwd: tmpHome,
      _meta: { permissionMode: "acceptEdits" },
    });
    assert.equal(loadRes.result?.sessionId, "droid_fd_sess_resumed");
    const resumedTurn = await client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_resumed",
      prompt: [{ text: "turn2" }],
    });
    assert.equal(resumedTurn.result?.stopReason, "end_turn");
    const loggedAfterResume = fs
      .readFileSync(fakeDroidLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const loadEvent = loggedAfterResume.find((e) => e.method === "droid.load_session");
    assert.equal(loadEvent?.params?.sessionId, "fd_sess_resumed");
    assert.equal(loadEvent?.params?.autonomyLevel, "low");
  } finally {
    client.close();
  }

  // 4c. Exit-code mapping and raw stderr redaction regression (session/new + session/prompt)
  const syntheticEmail = "alice.synthetic@example.invalid";
  const syntheticPrivateNote = "PRIVATE_NOTE_DO_NOT_LEAK_9482";
  const [, initExitR] = await callAdapterRaw(
    droidDir,
    {
      ...droidBaseEnv,
      DROID_BINARY: fakeDroidBin,
      FAKE_DROID_INIT_EXIT_CODE: "1",
      FAKE_DROID_INIT_STDERR: `user=${syntheticEmail} private_note=${syntheticPrivateNote}`,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["session/new", { cwd: tmpHome }],
    ],
  );
  assert.equal(initExitR.error?.code, -32000);
  assert.equal(initExitR.error?.data?.exitCode, 1);
  assert.equal(initExitR.error?.data?.category, "runtime_error");
  const initExitSerialized = JSON.stringify(initExitR);
  assert.ok(!initExitSerialized.includes(syntheticEmail), "Synthetic email must not leak into JSON-RPC error");
  assert.ok(!initExitSerialized.includes(syntheticPrivateNote), "Synthetic private note must not leak into JSON-RPC error");

  for (const [exitCode, expectedRpcCode, expectedCategory, expectedSignal] of [
    [1, -32000, "runtime_error", undefined],
    [2, -32602, "invalid_arguments", undefined],
    [143, -32800, "signal_terminated", "SIGTERM"],
  ]) {
    const [, newR, exitR] = await callAdapterRaw(
      droidDir,
      { ...droidBaseEnv, DROID_BINARY: fakeDroidBin },
      [
        ["initialize", { protocolVersion: "1.0" }],
        ["session/new", { cwd: tmpHome }],
        ["session/prompt", { sessionId: "droid_fd_sess_001", prompt: [{ text: `exit_${exitCode}` }] }],
      ],
    );
    assert.equal(newR.result?.sessionId, "droid_fd_sess_001");
    assert.equal(exitR.error?.code, expectedRpcCode);
    assert.equal(exitR.error?.data?.exitCode, exitCode);
    assert.equal(exitR.error?.data?.category, expectedCategory);
    if (expectedSignal) {
      assert.equal(exitR.error?.data?.signal, expectedSignal);
    }
    const serialized = JSON.stringify(exitR);
    assert.ok(!serialized.includes(syntheticEmail), `Synthetic email leaked on exit ${exitCode}`);
    assert.ok(!serialized.includes(syntheticPrivateNote), `Synthetic private note leaked on exit ${exitCode}`);
  }
  // 4d. Interactive ACP permission approval bridging (session/request_permission)
  let receivedPermRequest = null;
  const approvalClient = openAdapterClient(
    droidDir,
    { ...droidBaseEnv, DROID_BINARY: fakeDroidBin },
    (req) => {
      if (req.method === "session/request_permission") {
        receivedPermRequest = req;
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      }
      return undefined;
    },
  );
  try {
    await approvalClient.rpc("initialize", {
      protocolVersion: "1.0",
      clientCapabilities: { approvals: true },
    });
    const newR = await approvalClient.rpc("session/new", { cwd: tmpHome });
    assert.equal(newR.result?.sessionId, "droid_fd_sess_001");
    const approvedTurn = await approvalClient.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "mutate_readonly" }],
    });
    assert.equal(approvedTurn.result?.stopReason, "end_turn");
    assert.ok(receivedPermRequest, "Expected session/request_permission to be sent to ACP host");
    assert.ok(
      approvalClient.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.content?.text === "perm=proceed_once:",
      ),
    );
  } finally {
    approvalClient.close();
  }
  console.log("PASS: factory_droid ACP plugin fixture test");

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
  const {
    resolveSpawnSpec: resolveDroidSpawn,
    mapPermissionModeToAutonomyLevel,
    mapExitCodeToError,
  } = await import(
    pathToFileURL(path.join(rootDir, "plugins/factory-droid/adapter.mjs")).href
  );
  assert.equal(mapPermissionModeToAutonomyLevel(undefined), "off");
  assert.equal(mapPermissionModeToAutonomyLevel("readOnly"), "off");
  assert.equal(mapPermissionModeToAutonomyLevel("acceptEdits"), "low");
  assert.equal(mapPermissionModeToAutonomyLevel("bypassPermissions"), "medium");
  assert.equal(mapPermissionModeToAutonomyLevel("high"), "high");

  for (const [code, signal, expectedRpcCode, expectedCategory] of [
    [1, null, -32000, "runtime_error"],
    [2, null, -32602, "invalid_arguments"],
    [129, "SIGHUP", -32800, "signal_terminated"],
    [130, "SIGINT", -32800, "signal_terminated"],
    [143, "SIGTERM", -32800, "signal_terminated"],
    [42, null, -32000, "process_exit"],
  ]) {
    const mapped = mapExitCodeToError(code, signal, `${syntheticEmail} ${syntheticPrivateNote}`);
    assert.equal(mapped.code, expectedRpcCode);
    assert.equal(mapped.data?.category, expectedCategory);
    assert.equal(mapped.data?.exitCode, code);
    assert.ok(!mapped.message.includes(syntheticEmail));
    assert.ok(!mapped.message.includes(syntheticPrivateNote));
  }

  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveDroidSpawn]) {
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
