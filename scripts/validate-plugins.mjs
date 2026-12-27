import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildRegistry } from "./build-registry.mjs";
import {
  FORBIDDEN_NODE_FLAG_PREFIXES,
  FORBIDDEN_NODE_FLAGS,
  FORBIDDEN_RUNTIME_ENV_KEYS,
  MAX_PLUGIN_FILE_BYTES,
  MAX_PLUGIN_FILES,
  MAX_PLUGIN_TOTAL_BYTES,
  RESERVED_NATIVE_AGENT_IDS,
  validatePluginManifest,
  validateRegistryEntry,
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

  for (const plugin of reg.plugins) {
    assert.match(plugin.id, /^[a-z][a-z0-9_-]{1,63}$/);
    assert.ok(Array.isArray(plugin.files) && plugin.files.length >= 2);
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
const registry = validateRegistryOnDisk(rootDir, { minPlugins: 3 });
console.log("PASS: registry.json SHA-256, contract & deterministic rebuild validation");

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

  // Helper to create isolated temporary plugin repositories under tmpHome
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
  const [gwInit, gwProbe, gwModels, gwNew, gwLoad, gwPrompt] = await callAdapterRaw(
    path.join(gatewayRepoDir, "plugins", "model-gateway"),
    { HOME: tmpHome, USERPROFILE: tmpHome },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/models", {}],
      ["session/new", { cwd: tmpHome }],
      ["session/load", { sessionId: "gateway_001" }],
      ["session/prompt", { sessionId: "gateway_001", prompt: [{ text: "hi" }] }],
    ],
  );
  assert.equal(gwInit.result?.protocolVersion, "1.0");
  assert.equal(gwProbe.result?.available, true);
  assert.equal(gwModels.result?.models?.[0]?.id, "gateway-pro-1");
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
  for (const badCaps of [{ discover: "yes" }, { launch: 1 }, { approvals: "false" }, "invalid"]) {
    const repo = createFixtureRepo([
      {
        folder: "bad-caps",
        manifest: makeValidManifest({ capabilities: badCaps }),
        files: { "adapter.mjs": "export {};\n" },
      },
    ]);
    assert.throws(() => buildRegistry({ rootDir: repo, write: false }), /capabilities/);
  }

  // G03: tool / gateway missing explicit launch: false and resume: false
  for (const nonSessionCat of ["tool", "gateway"]) {
    for (const badCaps of [
      undefined,
      {},
      { discover: true, resume: false },
      { discover: true, launch: false },
      { discover: true, launch: true, resume: false },
      { discover: true, launch: false, resume: true },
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
        /requires explicit capabilities\.(launch|resume) === false/,
      );
    }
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

  // G07: Forbidden runtime.env keys (all 16 keys, case-insensitive)
  assert.equal(FORBIDDEN_RUNTIME_ENV_KEYS.length, 16);
  for (const envKey of FORBIDDEN_RUNTIME_ENV_KEYS) {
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

  // G08: Forbidden Node runtime flags (all 10 flags + all 6 '=' prefix variants)
  assert.equal(FORBIDDEN_NODE_FLAGS.length, 10);
  assert.equal(FORBIDDEN_NODE_FLAG_PREFIXES.length, 6);
  for (const flag of [
    ...FORBIDDEN_NODE_FLAGS,
    ...FORBIDDEN_NODE_FLAG_PREFIXES.map((prefix) => `${prefix}payload`),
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

  // G09: Duplicate manifest.id across folders
  const dupIdRepo = createFixtureRepo([
    {
      folder: "folder-a",
      manifest: makeValidManifest({ id: "dup_plugin", session_prefix: "dup_a_" }),
      files: { "adapter.mjs": "export {};\n" },
    },
    {
      folder: "folder-b",
      manifest: makeValidManifest({ id: "dup_plugin", session_prefix: "dup_b_" }),
      files: { "adapter.mjs": "export {};\n" },
    },
  ]);
  assert.throws(() => buildRegistry({ rootDir: dupIdRepo, write: false }), /Duplicate plugin id/);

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
      manifest: makeValidManifest({ id: "alpha_plugin", session_prefix: "alpha_" }),
      files: { "adapter.mjs": "export {};\n" },
    },
    {
      folder: "Z_plugin",
      manifest: makeValidManifest({ id: "zulu_plugin", session_prefix: "zulu_" }),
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
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
