import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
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

  const seenPrefixes = new Map();
  for (const plugin of reg.plugins) {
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

async function callAdapterRaw(pluginDir, envOverrides, requests) {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
  const child = spawn(process.execPath, manifest.runtime.args, {
    cwd: pluginDir,
    env: { ...process.env, ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let adapterStderr = "";
  child.stderr.on("data", (chunk) => {
    if (adapterStderr.length < 4096) adapterStderr += chunk.toString("utf8");
  });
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
  child.on("exit", (code, signal) => {
    for (const [, p] of pending.entries()) {
      p.reject(
        new Error(
          `Adapter exited unexpectedly (code=${code}, signal=${signal}): ${adapterStderr.trim()}`,
        ),
      );
    }
    pending.clear();
  });
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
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
  const { resolveSpawnSpec: resolveDshSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/dsh-acp/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveKiroSpawn, resolveDshSpawn]) {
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

  // 5. DSH ACP (dsh_acp) isolated fake-CLI tests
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
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const notifications = [];
    const notificationWaiters = [];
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
      if (msg.id !== undefined && msg.method) {
        if (onServerRequest) {
          onServerRequest(msg, (responsePayload) => {
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...responsePayload }) + "\n");
          });
        }
        return;
      }
      if (msg.method) {
        notifications.push(msg);
        for (let i = notificationWaiters.length - 1; i >= 0; i -= 1) {
          const waiter = notificationWaiters[i];
          if (waiter.predicate(msg)) {
            notificationWaiters.splice(i, 1);
            waiter.resolve(msg);
          }
        }
      }
    });
    return {
      notifications,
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
      waitForNotification(predicate, timeoutMs = 5000) {
        const existing = notifications.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            const idx = notificationWaiters.findIndex((w) => w.resolve === onMatch);
            if (idx >= 0) notificationWaiters.splice(idx, 1);
            reject(new Error("Timed out waiting for notification"));
          }, timeoutMs);
          const onMatch = (msg) => {
            clearTimeout(timer);
            resolve(msg);
          };
          notificationWaiters.push({ predicate, resolve: onMatch });
        });
      },
      close() {
        child.kill();
      },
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

  // 5. Child process & probe diagnostics hardening tests
  const diagDir = path.join(tmpHome, "diag-fixtures");
  fs.mkdirSync(diagDir, { recursive: true });
  const missingGeminiPath = path.join(diagDir, "missing-gemini-bin");
  const missingGrokPath = path.join(diagDir, "missing-grok-bin");
  const missingZcodePath = path.join(diagDir, "missing-zcode.cjs");

  // 5a. Invalid override probes (missing path and directory path)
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
  assert.equal(zcodeProbeMissing.version, null);
  assert.ok(zcodeProbeMissing.error.includes("ZCODE_APP_SERVER_PATH"));
  assert.ok(zcodeProbeMissing.error.includes(missingZcodePath));
  console.log("PASS: invalid override probe diagnostics tests");

  // 5b. grok-build resumable gating when grok is missing vs present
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

  // 5c. Spawn EACCES handling (no uncaught crash; adapter stays responsive)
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
    console.log("PASS: spawn EACCES handling tests");
  }

  // 5d. Non-zero exit diagnostics: classify exit reason without leaking raw stderr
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
  }
  console.log("PASS: non-zero exit sanitized diagnostics tests");

  // 5e. Bounded request & prompt timeouts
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
  }
  console.log("PASS: bounded request and prompt timeout tests");

  // 5f. Probe executability, non-zero exit, timeout, signal, and healthy control fixtures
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
      },
      {
        name: "grok-build",
        dir: path.join(rootDir, "plugins/grok-build"),
        baseEnv: { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: path.join(tmpHome, ".grok") },
        binEnv: "GROK_BINARY",
        timeoutEnv: "GROK_PROBE_TIMEOUT_MS",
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
      assert.equal(probeEacces.binary_path, probeNonExecFile);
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
      assert.equal(probeExit2.binary_path, genericFailingScript);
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
      assert.equal(probeTimeout.binary_path, hangingScript);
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
      assert.equal(probeSignal.binary_path, probeSignalScript);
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
    console.log("PASS: probe executability, exit/signal/timeout, and healthy control tests");
  }

  // 6. Helper to create isolated temporary plugin repositories under tmpHome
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
