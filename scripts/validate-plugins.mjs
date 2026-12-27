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

  // 4. Version bump and Windows npm .cmd shim resolution checks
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
  const { resolveSpawnSpec: resolveGooseSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/goose/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveGooseSpawn]) {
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

  // 5. Goose native ACP plugin isolated fake-CLI tests
  const gooseEntry = registry.plugins.find((p) => p.id === "goose");
  assert.equal(gooseEntry?.session_prefix, "goose_");
  assert.ok(gooseEntry?.session_prefixes?.includes("goose_"));
  const prefixes = registry.plugins.map((p) => p.session_prefix);
  assert.equal(new Set(prefixes).size, prefixes.length, "Duplicate session_prefix in registry.json");

  // 5a. Missing CLI probe & graceful metadata fallbacks
  const missingBinPath = path.join(tmpHome, "nonexistent-goose-bin");
  const [gMissingInit, gMissingProbe, gMissingDisc, gMissingModels, gMissingHist] =
    await callAdapter(
      path.join(rootDir, "plugins/goose"),
      { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", GOOSE_BINARY: missingBinPath },
      [
        ["initialize", { protocolVersion: 1 }],
        ["agenthub/probe", {}],
        ["agenthub/discover", {}],
        ["agenthub/models", {}],
        ["agenthub/history", { sessionId: "goose_sess_1" }],
      ],
    );
  assert.equal(gMissingInit.protocolVersion, 1);
  assert.equal(gMissingProbe.available, false);
  assert.equal(gMissingProbe.binary_path, null);
  assert.deepEqual(gMissingDisc.sessions, []);
  assert.deepEqual(gMissingModels.models, []);
  assert.deepEqual(gMissingHist.items, []);
  console.log("PASS: goose missing CLI probe & fallback test");

  // 5b. Create isolated fake goose CLI (implements --version and `acp` stdio server)
  const fakeGooseScript = path.join(tmpHome, "fake-goose.mjs");
  fs.writeFileSync(
    fakeGooseScript,
    `import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("goose 1.64.0-fake\\n");
  process.exit(0);
}
if (args[0] !== "acp") {
  process.stderr.write("Expected acp subcommand\\n");
  process.exit(2);
}

const initDelayMs = Number(process.env.FAKE_GOOSE_INIT_DELAY_MS || 0);
const loadDelayMs = Number(process.env.FAKE_GOOSE_LOAD_DELAY_MS || 0);
const loadTextOverride = process.env.FAKE_GOOSE_LOAD_TEXT || "";
const promptDelayMs = Number(process.env.FAKE_GOOSE_PROMPT_DELAY_MS || 0);
const loadLogFile = process.env.FAKE_GOOSE_LOAD_LOG || "";
const promptLogFile = process.env.FAKE_GOOSE_PROMPT_LOG || "";

const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let nextSession = 1;
let nextPermId = 100;
const sessions = new Map();
const pendingPerms = new Map();
const activeTurns = new Map();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.id !== undefined && msg.method === undefined) {
    const p = pendingPerms.get(String(msg.id));
    if (p) {
      pendingPerms.delete(String(msg.id));
      p.resolve(msg.result);
    }
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = String(msg.params?.sessionId || "");
    const turn = activeTurns.get(sid);
    if (turn) {
      turn.cancelled = true;
      if (turn.timer) clearTimeout(turn.timer);
      if (!turn.waitingPermission) {
        activeTurns.delete(sid);
        out({ jsonrpc: "2.0", id: turn.reqId, result: { stopReason: "cancelled" } });
      }
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    if (params.protocolVersion !== 1) {
      out({ jsonrpc: "2.0", id, error: { code: -32602, message: "Expected integer protocolVersion 1" } });
      return;
    }
    const sendInit = () => {
      out({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "goose", version: "1.64.0-fake" },
          agentCapabilities: { loadSession: true },
        },
      });
    };
    if (initDelayMs > 0) {
      setTimeout(sendInit, initDelayMs);
    } else {
      sendInit();
    }
    return;
  }

  if (method === "session/new") {
    const sid = "native_s" + nextSession++;
    const rec = {
      sessionId: sid,
      cwd: params.cwd || ".",
      title: "Fake Goose Session " + sid,
      updatedAt: "2026-12-17T12:00:00.000Z",
      enabledExtensions: params._meta?.enabledExtensions,
      mcpServers: params.mcpServers,
      mode: "auto",
      model: "claude-sonnet-4",
    };
    sessions.set(sid, rec);
    out({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: sid,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "claude-sonnet-4",
            options: [
              { value: "claude-sonnet-4", name: "Claude Sonnet 4" },
              { value: "gpt-4.1", name: "GPT-4.1" },
            ],
          },
        ],
        _meta: {
          receivedEnabledExtensions: params._meta?.enabledExtensions,
          receivedMcpServers: params.mcpServers,
        },
      },
    });
    return;
  }

  if (method === "session/list") {
    out({
      jsonrpc: "2.0",
      id,
      result: {
        sessions: Array.from(sessions.values()).map((s) => ({
          sessionId: s.sessionId,
          cwd: s.cwd,
          title: s.title,
          updatedAt: s.updatedAt,
          _meta: { model: s.model },
        })),
      },
    });
    return;
  }

  if (method === "session/load") {
    const sid = String(params.sessionId || "");
    if (!Array.isArray(params.mcpServers) || params.mcpServers.length !== 0) {
      out({ jsonrpc: "2.0", id, error: { code: -32602, message: "Expected empty mcpServers on session/load" } });
      return;
    }
    if (loadLogFile) {
      fs.appendFileSync(loadLogFile, sid + "|" + String(params.cwd || "") + "\\n");
    }
    const emitLoad = () => {
      if (loadTextOverride) {
        out({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: loadTextOverride } },
          },
        });
      } else {
        out({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "history user prompt" } },
          },
        });
        out({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } },
          },
        });
        out({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "history reply" } },
          },
        });
      }
      out({
        jsonrpc: "2.0",
        id,
        result: {
          sessionId: sid,
          configOptions: [
            { id: "model", category: "model", currentValue: "claude-sonnet-4", options: [{ value: "claude-sonnet-4", name: "Claude Sonnet 4" }] },
          ],
          _meta: { receivedMcpServers: params.mcpServers },
        },
      });
    };
    if (loadDelayMs > 0) {
      setTimeout(emitLoad, loadDelayMs);
    } else {
      emitLoad();
    }
    return;
  }

  if (method === "session/set_mode") {
    out({ jsonrpc: "2.0", id, result: { modeId: params.modeId } });
    return;
  }

  if (method === "session/set_config_option") {
    out({ jsonrpc: "2.0", id, result: { configId: params.configId, value: params.value } });
    return;
  }

  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    const text = String(params.prompt?.[0]?.text || "");
    if (promptLogFile) {
      fs.appendFileSync(promptLogFile, sid + "|" + text + "\\n");
    }

    if (text === "crash") {
      process.exit(1);
    }

    if (text === "stream_cancel") {
      out({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial stream..." } },
        },
      });
      const turn = { reqId: id, cancelled: false, waitingPermission: false, timer: null };
      turn.timer = setTimeout(() => {
        if (!turn.cancelled) {
          activeTurns.delete(sid);
          out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        }
      }, 4000);
      activeTurns.set(sid, turn);
      return;
    }

    if (text === "need_perm" || text === "perm_cancel") {
      const permId = nextPermId++;
      const turn = { reqId: id, cancelled: false, waitingPermission: true, timer: null };
      activeTurns.set(sid, turn);
      new Promise((resolve) => {
        pendingPerms.set(String(permId), { resolve });
      }).then((permResult) => {
        activeTurns.delete(sid);
        const outcome = permResult?.outcome?.outcome;
        const optionId = permResult?.outcome?.optionId || "";
        if (outcome === "cancelled" || turn.cancelled) {
          out({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
          return;
        }
        const status = optionId.startsWith("allow") ? "completed" : "rejected";
        out({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc_1",
              title: "shell",
              status,
              content: { type: "text", text: "decision:" + optionId },
            },
          },
        });
        out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      });
      out({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc_1", title: "shell", kind: "execute" },
          options: [
            { optionId: "allow_always", name: "Allow Always", kind: "allow_always" },
            { optionId: "allow_once", name: "Allow Once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject Once", kind: "reject_once" },
            { optionId: "reject_always", name: "Reject Always", kind: "reject_always" },
          ],
        },
      });
      return;
    }

    if (text === "delayed_live" || text === "other_live") {
      const delay = text === "other_live" ? 30 : promptDelayMs || 70;
      const chunkText = text === "other_live" ? "OTHER_LIVE" : "LIVE";
      const turn = { reqId: id, cancelled: false, waitingPermission: false, timer: null };
      turn.timer = setTimeout(() => {
        if (!turn.cancelled) {
          activeTurns.delete(sid);
          out({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunkText } },
            },
          });
          out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        }
      }, delay);
      activeTurns.set(sid, turn);
      return;
    }

    out({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thought:" + text } },
      },
    });
    out({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo:" + text } },
      },
    });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  out({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method " + method } });
});
`,
  );

  let fakeGooseBin;
  if (process.platform === "win32") {
    fakeGooseBin = path.join(tmpHome, "goose.cmd");
    fs.writeFileSync(
      fakeGooseBin,
      `@echo off\r\n"${process.execPath}" "${fakeGooseScript}" %*\r\n`,
    );
  } else {
    fakeGooseBin = path.join(tmpHome, "goose");
    fs.writeFileSync(
      fakeGooseBin,
      `#!/bin/sh\nexec "${process.execPath}" "${fakeGooseScript}" "$@"\n`,
    );
    fs.chmodSync(fakeGooseBin, 0o755);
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
    const notifications = [];
    const incomingRequests = [];
    const notifWaiters = [];
    const reqWaiters = [];
    let nextId = 1;

    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined) {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          p.resolve(msg);
        }
        return;
      }
      if (msg.id !== undefined && msg.method) {
        incomingRequests.push(msg);
        while (reqWaiters.length > 0) {
          const w = reqWaiters.shift();
          w(msg);
        }
        return;
      }
      if (msg.method) {
        notifications.push(msg);
        for (let i = notifWaiters.length - 1; i >= 0; i -= 1) {
          if (notifWaiters[i].pred(msg)) {
            const w = notifWaiters.splice(i, 1)[0];
            w.resolve(msg);
          }
        }
      }
    });

    const rpcRaw = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timed out: ${method}`));
        }, 5000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const rpc = async (method, params = {}) => {
      const msg = await rpcRaw(method, params);
      if (msg.error) throw new Error(msg.error.message);
      return msg.result;
    };

    const notify = (method, params = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    };

    const respond = (id, result) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    };

    const waitNotification = (pred) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for notification")), 4000);
        notifWaiters.push({
          pred,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
      });

    const waitIncomingRequest = () =>
      new Promise((resolve, reject) => {
        if (incomingRequests.length > 0) {
          resolve(incomingRequests.shift());
          return;
        }
        const timer = setTimeout(() => reject(new Error("Timed out waiting for incoming request")), 4000);
        reqWaiters.push((m) => {
          clearTimeout(timer);
          incomingRequests.shift();
          resolve(m);
        });
      });

    const close = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    };

    return { rpc, rpcRaw, notify, respond, notifications, waitNotification, waitIncomingRequest, close };
  }

  const gooseDir = path.join(rootDir, "plugins/goose");
  const gooseSession = startInteractiveAdapter(gooseDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    GOOSE_BINARY: fakeGooseBin,
  });

  try {
    // Initialize with "1.0"
    const initRes = await gooseSession.rpc("initialize", { protocolVersion: "1.0" });
    assert.equal(initRes.protocolVersion, "1.0");
    assert.equal(initRes.capabilities.approvals, true);

    // Valid CLI probe
    const probeRes = await gooseSession.rpc("agenthub/probe", {});
    assert.equal(probeRes.available, true);
    assert.equal(probeRes.binary_path, fakeGooseBin);
    assert.equal(probeRes.version, "goose 1.64.0-fake");

    // session/new asserts _meta.enabledExtensions === [] and mcpServers === []
    const newRes = await gooseSession.rpc("session/new", { cwd: tmpHome });
    assert.ok(newRes.sessionId.startsWith("goose_"), `Expected goose_ prefix, got ${newRes.sessionId}`);
    assert.deepEqual(newRes._meta?.receivedEnabledExtensions, []);
    assert.deepEqual(newRes._meta?.receivedMcpServers, []);
    const sid = newRes.sessionId;

    // Two-round streaming session/prompt
    gooseSession.notifications.length = 0;
    const round1 = await gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "round-1" }],
    });
    assert.equal(round1.stopReason, "end_turn");
    const round2 = await gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "round-2" }],
    });
    assert.equal(round2.stopReason, "end_turn");
    const streamedTexts = gooseSession.notifications
      .filter((n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "agent_message_chunk")
      .map((n) => ({ sid: n.params.sessionId, text: n.params.update.content.text }));
    assert.deepEqual(streamedTexts, [
      { sid, text: "echo:round-1" },
      { sid, text: "echo:round-2" },
    ]);

    // Bidirectional session/request_permission: allow_once
    gooseSession.notifications.length = 0;
    const allowPromptPromise = gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "need_perm" }],
    });
    const permReqAllow = await gooseSession.waitIncomingRequest();
    assert.equal(permReqAllow.method, "session/request_permission");
    assert.equal(permReqAllow.params.sessionId, sid);
    assert.deepEqual(
      permReqAllow.params.options.map((o) => o.optionId),
      ["allow_always", "allow_once", "reject_once", "reject_always"],
    );
    gooseSession.respond(permReqAllow.id, {
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    const allowRes = await allowPromptPromise;
    assert.equal(allowRes.stopReason, "end_turn");
    assert.ok(
      gooseSession.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.status === "completed" &&
          n.params?.update?.content?.text === "decision:allow_once",
      ),
    );

    // Bidirectional session/request_permission: reject_once
    gooseSession.notifications.length = 0;
    const rejectPromptPromise = gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "need_perm" }],
    });
    const permReqReject = await gooseSession.waitIncomingRequest();
    assert.equal(permReqReject.method, "session/request_permission");
    gooseSession.respond(permReqReject.id, {
      outcome: { outcome: "selected", optionId: "reject_once" },
    });
    const rejectRes = await rejectPromptPromise;
    assert.equal(rejectRes.stopReason, "end_turn");
    assert.ok(
      gooseSession.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.status === "rejected" &&
          n.params?.update?.content?.text === "decision:reject_once",
      ),
    );

    // session/cancel during streaming -> stopReason: "cancelled" + recovery turn
    const partialPromise = gooseSession.waitNotification(
      (n) => n.method === "session/update" && n.params?.update?.content?.text === "partial stream...",
    );
    const streamCancelPromise = gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "stream_cancel" }],
    });
    await partialPromise;
    gooseSession.notify("session/cancel", { sessionId: sid });
    const streamCancelRes = await streamCancelPromise;
    assert.equal(streamCancelRes.stopReason, "cancelled");
    const afterStreamRecovery = await gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "recovered-after-stream" }],
    });
    assert.equal(afterStreamRecovery.stopReason, "end_turn");

    // session/cancel during pending permission -> cancels waiter, converges, recovery turn succeeds
    const permCancelPromise = gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "perm_cancel" }],
    });
    const permReqCancel = await gooseSession.waitIncomingRequest();
    assert.equal(permReqCancel.method, "session/request_permission");
    gooseSession.notify("session/cancel", { sessionId: sid });
    const permCancelRes = await permCancelPromise;
    assert.equal(permCancelRes.stopReason, "cancelled");
    const afterPermRecovery = await gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "recovered-after-perm" }],
    });
    assert.equal(afterPermRecovery.stopReason, "end_turn");

    // session/load, session/set_mode, session/set_config_option
    const loadRes = await gooseSession.rpc("session/load", {
      sessionId: sid,
      cwd: tmpHome,
      mcpServers: [{ name: "should-be-stripped" }],
    });
    assert.equal(loadRes.sessionId, sid);
    assert.deepEqual(loadRes._meta?.receivedMcpServers, []);
    const modeRes = await gooseSession.rpc("session/set_mode", { sessionId: sid, modeId: "approve" });
    assert.equal(modeRes.modeId, "approve");
    const cfgRes = await gooseSession.rpc("session/set_config_option", {
      sessionId: sid,
      configId: "model",
      value: "gpt-4.1",
    });
    assert.equal(cfgRes.value, "gpt-4.1");

    // agenthub/discover, agenthub/models, agenthub/history
    const discRes = await gooseSession.rpc("agenthub/discover", {});
    assert.ok(discRes.sessions.some((s) => s.id === sid));
    const modelsRes = await gooseSession.rpc("agenthub/models", {});
    assert.ok(modelsRes.models.some((m) => m.id === "claude-sonnet-4"));
    assert.ok(modelsRes.models.some((m) => m.id === "gpt-4.1"));
    gooseSession.notifications.length = 0;
    const histRes = await gooseSession.rpc("agenthub/history", { sessionId: sid, cwd: tmpHome });
    assert.equal(histRes.items.length, 3);
    assert.equal(histRes.items[0].type, "userMessage");
    assert.equal(histRes.items[0].text, "history user prompt");
    assert.equal(histRes.items[1].type, "thinking");
    assert.equal(histRes.items[2].type, "agentMessage");
    assert.equal(gooseSession.notifications.length, 0, "agenthub/history must not leak session/update");

    // Unexpected child exit clears busy state and allows clean respawn
    const crashResp = await gooseSession.rpcRaw("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "crash" }],
    });
    assert.equal(crashResp.error?.code, -32000);
    const respawnNew = await gooseSession.rpc("session/new", { cwd: tmpHome });
    assert.ok(respawnNew.sessionId.startsWith("goose_"));
    const respawnPrompt = await gooseSession.rpc("session/prompt", {
      sessionId: respawnNew.sessionId,
      prompt: [{ type: "text", text: "after-crash" }],
    });
    assert.equal(respawnPrompt.stopReason, "end_turn");
  } finally {
    gooseSession.close();
  }

  // 5c. Explicit opt-in via GOOSE_ACP_ENABLED_EXTENSIONS
  const [, optInNew] = await callAdapter(
    gooseDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GOOSE_BINARY: fakeGooseBin,
      GOOSE_ACP_ENABLED_EXTENSIONS: "developer, memory",
    },
    [
      ["initialize", { protocolVersion: 1 }],
      ["session/new", { cwd: tmpHome }],
    ],
  );
  assert.deepEqual(optInNew._meta?.receivedEnabledExtensions, ["developer", "memory"]);

  // 5d. Concurrent agenthub/history on same session (delayed session/load replay must not lose items or leak session/update)
  const loadLogFile = path.join(tmpHome, "goose-load.log");
  const histConcurrencySession = startInteractiveAdapter(gooseDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    GOOSE_BINARY: fakeGooseBin,
    FAKE_GOOSE_LOAD_DELAY_MS: "60",
    FAKE_GOOSE_LOAD_LOG: loadLogFile,
  });
  try {
    await histConcurrencySession.rpc("initialize", { protocolVersion: 1 });
    histConcurrencySession.notifications.length = 0;

    const [h1, h2] = await Promise.all([
      histConcurrencySession.rpc("agenthub/history", { sessionId: "goose_hist_conc", cwd: tmpHome }),
      histConcurrencySession.rpc("agenthub/history", { sessionId: "goose_hist_conc", cwd: tmpHome }),
    ]);
    assert.equal(h1.items.length, 3, "First concurrent history call must receive all items");
    assert.equal(h2.items.length, 3, "Second concurrent history call must receive all items");
    assert.equal(
      histConcurrencySession.notifications.length,
      0,
      "Concurrent agenthub/history with same params must not leak session/update",
    );
    const sameParamLoads = fs.readFileSync(loadLogFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
    assert.equal(sameParamLoads.length, 1, "Identical concurrent agenthub/history calls should coalesce");

    const altCwd = path.join(tmpHome, "alt-cwd");
    const [h3, h4] = await Promise.all([
      histConcurrencySession.rpc("agenthub/history", { sessionId: "goose_hist_conc", cwd: tmpHome }),
      histConcurrencySession.rpc("agenthub/history", { sessionId: "goose_hist_conc", cwd: altCwd }),
    ]);
    assert.equal(h3.items.length, 3, "Serialized history call 1 must receive all items");
    assert.equal(h4.items.length, 3, "Serialized history call 2 must receive all items");
    assert.equal(
      histConcurrencySession.notifications.length,
      0,
      "Serialized agenthub/history with different cwd must not leak session/update",
    );
    const allLoads = fs.readFileSync(loadLogFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
    assert.equal(allLoads.length, 3, "Different-cwd concurrent history calls should serialize into separate loads");
  } finally {
    histConcurrencySession.close();
  }

  // 5e. Cold-start concurrent session/prompt on same session (delayed initialize must still enforce mutex & preserve cancel target)
  const promptLogFile = path.join(tmpHome, "goose-prompt.log");
  const coldPromptSession = startInteractiveAdapter(gooseDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    GOOSE_BINARY: fakeGooseBin,
    FAKE_GOOSE_INIT_DELAY_MS: "100",
    FAKE_GOOSE_PROMPT_LOG: promptLogFile,
  });
  try {
    await coldPromptSession.rpc("initialize", { protocolVersion: 1 });
    const coldSid = "goose_cold_s1";
    const coldPartialPromise = coldPromptSession.waitNotification(
      (n) => n.method === "session/update" && n.params?.update?.content?.text === "partial stream...",
    );
    const firstColdPrompt = coldPromptSession.rpc("session/prompt", {
      sessionId: coldSid,
      prompt: [{ type: "text", text: "stream_cancel" }],
    });
    const secondColdPrompt = coldPromptSession.rpcRaw("session/prompt", {
      sessionId: coldSid,
      prompt: [{ type: "text", text: "concurrent-second" }],
    });

    const secondResp = await secondColdPrompt;
    assert.equal(secondResp.error?.code, -32000, "Second concurrent prompt during cold start must fail as busy");
    assert.match(secondResp.error?.message || "", /active prompt/i);

    await coldPartialPromise;
    const promptEntriesBeforeCancel = fs
      .readFileSync(promptLogFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    assert.deepEqual(
      promptEntriesBeforeCancel,
      ["cold_s1|stream_cancel"],
      "Child must execute session/prompt only once during cold-start concurrency",
    );

    coldPromptSession.notify("session/cancel", { sessionId: coldSid });
    const firstColdRes = await firstColdPrompt;
    assert.equal(firstColdRes.stopReason, "cancelled", "Cancel must still target the active running prompt");

    const coldRecoveryRes = await coldPromptSession.rpc("session/prompt", {
      sessionId: coldSid,
      prompt: [{ type: "text", text: "after-cold-cancel" }],
    });
    assert.equal(coldRecoveryRes.stopReason, "end_turn");
  } finally {
    coldPromptSession.close();
  }

  // 5f. Same-session concurrency between session/prompt and agenthub/history (both orders),
  // plus cross-session concurrency and non-blocking cancel/approval
  const mutexSession = startInteractiveAdapter(gooseDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    GOOSE_BINARY: fakeGooseBin,
    FAKE_GOOSE_PROMPT_DELAY_MS: "70",
    FAKE_GOOSE_LOAD_DELAY_MS: "180",
    FAKE_GOOSE_LOAD_TEXT: "PAST",
  });
  try {
    await mutexSession.rpc("initialize", { protocolVersion: 1 });
    const sA = (await mutexSession.rpc("session/new", { cwd: tmpHome })).sessionId;
    const sB = (await mutexSession.rpc("session/new", { cwd: tmpHome })).sessionId;

    // Order 1: session/prompt first, then agenthub/history on same session sA; sB runs concurrently
    mutexSession.notifications.length = 0;
    const [prompt1Res, hist1Res, other1Res] = await Promise.all([
      mutexSession.rpc("session/prompt", { sessionId: sA, prompt: [{ type: "text", text: "delayed_live" }] }),
      mutexSession.rpc("agenthub/history", { sessionId: sA, cwd: tmpHome }),
      mutexSession.rpc("session/prompt", { sessionId: sB, prompt: [{ type: "text", text: "other_live" }] }),
    ]);
    assert.equal(prompt1Res.stopReason, "end_turn");
    assert.equal(other1Res.stopReason, "end_turn");
    const liveUpdates1 = mutexSession.notifications
      .filter((n) => n.method === "session/update" && n.params?.sessionId === sA)
      .map((n) => n.params?.update?.content?.text);
    const otherUpdates1 = mutexSession.notifications
      .filter((n) => n.method === "session/update" && n.params?.sessionId === sB)
      .map((n) => n.params?.update?.content?.text);
    assert.deepEqual(liveUpdates1, ["LIVE"], "Order 1 (prompt->history): host must receive LIVE exactly once");
    assert.deepEqual(otherUpdates1, ["OTHER_LIVE"], "Order 1: other session must stream concurrently");
    assert.deepEqual(
      hist1Res.items.map((it) => ({ type: it.type, text: it.text })),
      [{ type: "userMessage", text: "PAST" }],
      "Order 1 (prompt->history): history must contain only PAST",
    );

    // Order 2: agenthub/history first, then session/prompt on same session sA; sB runs concurrently
    mutexSession.notifications.length = 0;
    const completionOrder = [];
    const hist2Promise = mutexSession
      .rpc("agenthub/history", { sessionId: sA, cwd: tmpHome })
      .then((res) => {
        completionOrder.push("sA_history");
        return res;
      });
    const prompt2Promise = mutexSession
      .rpc("session/prompt", { sessionId: sA, prompt: [{ type: "text", text: "delayed_live" }] })
      .then((res) => {
        completionOrder.push("sA_prompt");
        return res;
      });
    const other2Promise = mutexSession
      .rpc("session/prompt", { sessionId: sB, prompt: [{ type: "text", text: "other_live" }] })
      .then((res) => {
        completionOrder.push("sB_prompt");
        return res;
      });
    const [hist2Res, prompt2Res, other2Res] = await Promise.all([
      hist2Promise,
      prompt2Promise,
      other2Promise,
    ]);
    assert.equal(prompt2Res.stopReason, "end_turn");
    assert.equal(other2Res.stopReason, "end_turn");
    assert.equal(
      completionOrder[0],
      "sB_prompt",
      "Order 2: other session sB (30ms) must not be blocked by sA history (180ms)",
    );
    const liveUpdates2 = mutexSession.notifications
      .filter((n) => n.method === "session/update" && n.params?.sessionId === sA)
      .map((n) => n.params?.update?.content?.text);
    const otherUpdates2 = mutexSession.notifications
      .filter((n) => n.method === "session/update" && n.params?.sessionId === sB)
      .map((n) => n.params?.update?.content?.text);
    assert.deepEqual(liveUpdates2, ["LIVE"], "Order 2 (history->prompt): host must receive LIVE exactly once");
    assert.deepEqual(otherUpdates2, ["OTHER_LIVE"], "Order 2: other session must stream concurrently");
    assert.deepEqual(
      hist2Res.items.map((it) => ({ type: it.type, text: it.text })),
      [{ type: "userMessage", text: "PAST" }],
      "Order 2 (history->prompt): history must contain only PAST",
    );

    // Non-blocking cancel while prompt is queued behind history
    mutexSession.notifications.length = 0;
    const cancelOrder = [];
    const hist3Promise = mutexSession
      .rpc("agenthub/history", { sessionId: sA, cwd: tmpHome })
      .then((res) => {
        cancelOrder.push("history");
        return res;
      });
    const queuedPromptPromise = mutexSession
      .rpc("session/prompt", { sessionId: sA, prompt: [{ type: "text", text: "delayed_live" }] })
      .then((res) => {
        cancelOrder.push("prompt_cancelled");
        return res;
      });
    mutexSession.notify("session/cancel", { sessionId: sA });
    const [hist3Res, queuedPromptRes] = await Promise.all([hist3Promise, queuedPromptPromise]);
    assert.equal(queuedPromptRes.stopReason, "cancelled");
    assert.equal(
      cancelOrder[0],
      "prompt_cancelled",
      "Cancelling a queued prompt must settle immediately without waiting for history",
    );
    assert.deepEqual(
      hist3Res.items.map((it) => ({ type: it.type, text: it.text })),
      [{ type: "userMessage", text: "PAST" }],
    );
    assert.equal(
      mutexSession.notifications.length,
      0,
      "Cancelled queued prompt must not emit live updates or leak history replay",
    );

    // Non-blocking approval when agenthub/history arrives while prompt awaits permission
    mutexSession.notifications.length = 0;
    const permPromptPromise = mutexSession.rpc("session/prompt", {
      sessionId: sA,
      prompt: [{ type: "text", text: "need_perm" }],
    });
    const permReq = await mutexSession.waitIncomingRequest();
    assert.equal(permReq.method, "session/request_permission");
    const histDuringPermPromise = mutexSession.rpc("agenthub/history", { sessionId: sA, cwd: tmpHome });
    mutexSession.respond(permReq.id, {
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    const [permPromptRes, histDuringPermRes] = await Promise.all([
      permPromptPromise,
      histDuringPermPromise,
    ]);
    assert.equal(permPromptRes.stopReason, "end_turn");
    assert.ok(
      mutexSession.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.sessionId === sA &&
          n.params?.update?.content?.text === "decision:allow_once",
      ),
      "Approval decision update must reach host even when history was requested concurrently",
    );
    assert.deepEqual(
      histDuringPermRes.items.map((it) => ({ type: it.type, text: it.text })),
      [{ type: "userMessage", text: "PAST" }],
      "History queued behind approval prompt must contain only PAST",
    );
  } finally {
    mutexSession.close();
  }

  console.log("PASS: goose native ACP fake-CLI end-to-end test");
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
