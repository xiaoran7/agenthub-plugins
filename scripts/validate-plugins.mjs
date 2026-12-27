import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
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
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn]) {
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

  // 5. CC Switch read-only tool plugin fixtures
  const ccEntry = registry.plugins.find((p) => p.id === "cc_switch");
  assert.ok(ccEntry, "registry.json must include cc_switch");
  assert.equal(ccEntry.category, "tool");
  assert.equal(ccEntry.session_prefix, "ccswitch_");
  assert.deepEqual(ccEntry.capabilities, {
    discover: true,
    launch: false,
    resume: false,
    models: false,
    history: true,
    approvals: false,
  });

  // 5a. Missing ~/.cc-switch graceful degradation
  const missingCcDir = path.join(tmpHome, "nonexistent-cc-switch");
  const [ccMissInit, ccMissProbe, ccMissDisc, ccMissHist] = await callAdapter(
    path.join(rootDir, "plugins/cc-switch"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: missingCcDir },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/history", { sessionId: "ccswitch_overview" }],
    ],
  );
  assert.equal(ccMissInit.protocolVersion, "1.0");
  assert.equal(ccMissInit.capabilities.launch, false);
  assert.equal(ccMissInit.capabilities.resume, false);
  assert.equal(ccMissProbe.available, false);
  assert.equal(ccMissProbe.binary_path, null);
  assert.deepEqual(ccMissDisc.sessions, []);
  assert.deepEqual(ccMissHist.items, []);

  // 5b. Synthetic WAL SQLite DB with secret canaries + loopback mock proxy + non-loopback rejection
  const ccDir = path.join(tmpHome, "cc-switch-fixture");
  fs.mkdirSync(ccDir, { recursive: true });
  const seenProxyRequests = [];
  const mockProxyServer = http.createServer((req, res) => {
    seenProxyRequests.push({
      method: req.method,
      url: req.url,
      origin: req.headers.origin ?? null,
    });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/health") {
      res.end(JSON.stringify({ status: "ok", timestamp: "2026-12-26T12:00:00Z" }));
      return;
    }
    if (req.url === "/status") {
      res.end(
        JSON.stringify({
          running: true,
          port: mockProxyPort,
          total_requests: 42,
          success_requests: 40,
          failed_requests: 2,
          active_targets: [
            { app_type: "claude", provider_id: "prov_1", provider_name: "Anthropic Primary" },
          ],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not_found" }));
  });
  await new Promise((resolve) => mockProxyServer.listen(0, "127.0.0.1", resolve));
  const mockProxyPort = mockProxyServer.address().port;

  const SECRET_CANARIES = [
    "CANARY_PROVIDER_SETTINGS_API_KEY_991",
    "CANARY_PROVIDER_META_TOKEN_992",
    "CANARY_PROVIDER_NOTES_SECRET_993",
    "CANARY_MCP_SERVER_CONFIG_SECRET_994",
    "CANARY_LIVE_BACKUP_ORIGINAL_CONFIG_995",
    "CANARY_WEBDAV_PASSWORD_996",
    "CANARY_S3_SECRET_ACCESS_KEY_997",
    "CANARY_UNKNOWN_SETTINGS_TOKEN_998",
  ];

  try {
    const ccDbPath = path.join(ccDir, "cc-switch.db");
    const ccDb = new DatabaseSync(ccDbPath);
    ccDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA user_version = 31;
      CREATE TABLE providers (
        id TEXT NOT NULL,
        app_type TEXT NOT NULL,
        name TEXT NOT NULL,
        settings_config TEXT NOT NULL,
        category TEXT,
        meta TEXT NOT NULL DEFAULT '{}',
        notes TEXT,
        is_current BOOLEAN NOT NULL DEFAULT 0,
        in_failover_queue BOOLEAN NOT NULL DEFAULT 0,
        PRIMARY KEY (id, app_type)
      );
      CREATE TABLE proxy_config (
        app_type TEXT PRIMARY KEY,
        proxy_enabled INTEGER NOT NULL DEFAULT 0,
        listen_address TEXT NOT NULL DEFAULT '127.0.0.1',
        listen_port INTEGER NOT NULL DEFAULT 15721,
        enabled INTEGER NOT NULL DEFAULT 0,
        auto_failover_enabled INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE provider_health (
        provider_id TEXT NOT NULL,
        app_type TEXT NOT NULL,
        is_healthy INTEGER NOT NULL DEFAULT 1,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_success_at TEXT,
        last_failure_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (provider_id, app_type)
      );
      CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, server_config TEXT NOT NULL);
      CREATE TABLE prompts (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE skills (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE proxy_live_backup (app_type TEXT PRIMARY KEY, original_config TEXT NOT NULL);

      INSERT INTO providers VALUES (
        'prov_1', 'claude', 'Anthropic Primary',
        '{"env":{"ANTHROPIC_AUTH_TOKEN":"${SECRET_CANARIES[0]}"}}',
        'official', '{"secret":"${SECRET_CANARIES[1]}"}', '${SECRET_CANARIES[2]}', 1, 1
      );
      INSERT INTO providers VALUES (
        'prov_2', 'codex', 'OpenAI Backup',
        '{"api_key":"${SECRET_CANARIES[0]}"}',
        'third_party', '{}', NULL, 1, 0
      );
      INSERT INTO proxy_config VALUES ('claude', 1, '127.0.0.1', ${mockProxyPort}, 1, 1);
      INSERT INTO proxy_config VALUES ('codex', 1, '192.168.1.50', 15721, 1, 0);
      INSERT INTO provider_health VALUES ('prov_1', 'claude', 1, 0, '2026-12-26T11:50:00Z', NULL, '2026-12-26T11:55:00Z');
      INSERT INTO mcp_servers VALUES ('mcp_1', '{"env":{"TOKEN":"${SECRET_CANARIES[3]}"}}');
      INSERT INTO prompts VALUES ('prompt_1', 'Code Review');
      INSERT INTO skills VALUES ('skill_1', 'Refactor');
      INSERT INTO proxy_live_backup VALUES ('claude', '{"apiKey":"${SECRET_CANARIES[4]}"}');
    `);
    ccDb.close();

    fs.writeFileSync(
      path.join(ccDir, "settings.json"),
      JSON.stringify({
        visibleApps: { claude: true, codex: true, gemini: false },
        enableLocalProxy: true,
        enableStackMode: false,
        minimizeToTrayOnClose: true,
        silentStartup: false,
        language: "en",
        webdavSync: { password: SECRET_CANARIES[5], url: "https://dav.example.com" },
        s3Sync: { secretAccessKey: SECRET_CANARIES[6], bucket: "private" },
        customUnknownSecret: SECRET_CANARIES[7],
      }),
    );

    const beforeStat = fs.statSync(ccDbPath);
    const beforeSha = crypto.createHash("sha256").update(fs.readFileSync(ccDbPath)).digest("hex");

    // Two-turn RPC roundtrip: initialize -> probe -> discover -> history (overview & per-app)
    const [ccInit, ccProbe, ccDisc, ccHistOverview, ccHistClaude, ccHistInvalid] = await callAdapter(
      path.join(rootDir, "plugins/cc-switch"),
      { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: ccDir },
      [
        ["initialize", { protocolVersion: "1.0" }],
        ["agenthub/probe", {}],
        ["agenthub/discover", {}],
        ["agenthub/history", { sessionId: "ccswitch_overview" }],
        ["agenthub/history", { sessionId: "ccswitch_app_claude" }],
        ["agenthub/history", { sessionId: "ccswitch_../../../etc/passwd" }],
      ],
    );

    const afterStat = fs.statSync(ccDbPath);
    const afterSha = crypto.createHash("sha256").update(fs.readFileSync(ccDbPath)).digest("hex");
    assert.equal(afterSha, beforeSha, "cc-switch.db SHA-256 must not change");
    assert.equal(afterStat.size, beforeStat.size, "cc-switch.db size must not change");
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, "cc-switch.db mtime must not change");

    assert.equal(ccInit.protocolVersion, "1.0");
    assert.equal(ccProbe.available, true);
    assert.equal(ccProbe.version, "schema-v31");
    assert.equal(ccProbe.diagnostics.schema_version, 31);
    assert.equal(ccProbe.diagnostics.proxy_reachable, true);
    assert.deepEqual(ccProbe.diagnostics.counts, {
      mcp_servers: 1,
      prompts: 1,
      skills: 1,
      proxy_live_backup: 1,
    });
    assert.equal(ccProbe.diagnostics.settings.language, "en");
    assert.equal(ccProbe.diagnostics.settings.enableLocalProxy, true);
    assert.equal("webdavSync" in ccProbe.diagnostics.settings, false);
    assert.equal("s3Sync" in ccProbe.diagnostics.settings, false);
    assert.equal("customUnknownSecret" in ccProbe.diagnostics.settings, false);

    // Verify loopback probe sent GET /health and GET /status with NO Origin header
    assert.ok(seenProxyRequests.some((r) => r.method === "GET" && r.url === "/health" && r.origin === null));
    assert.ok(seenProxyRequests.some((r) => r.method === "GET" && r.url === "/status" && r.origin === null));
    // Verify non-loopback host was rejected
    const rejectedProbe = ccProbe.diagnostics.proxy_probes.find((p) => p.host === "192.168.1.50");
    assert.equal(rejectedProbe?.skipped, true);
    assert.equal(rejectedProbe?.reason, "non_loopback_address_rejected");

    assert.equal(ccDisc.sessions.length, 3);
    assert.ok(ccDisc.sessions.every((s) => s.resumable === false));
    assert.ok(ccDisc.sessions.some((s) => s.id === "ccswitch_overview"));
    assert.ok(ccDisc.sessions.some((s) => s.id === "ccswitch_app_claude"));
    assert.ok(ccDisc.sessions.some((s) => s.id === "ccswitch_app_codex"));
    assert.equal(ccHistOverview.items.length, 1);
    assert.match(ccHistOverview.items[0].text, /Anthropic Primary/);
    assert.match(ccHistOverview.items[0].text, /schema v31/);
    assert.equal(ccHistClaude.items.length, 1);
    assert.match(ccHistClaude.items[0].text, /\[claude\]/);
    assert.deepEqual(ccHistInvalid.items, []);

    const serializedAll = JSON.stringify([ccInit, ccProbe, ccDisc, ccHistOverview, ccHistClaude]);
    for (const canary of SECRET_CANARIES) {
      assert.equal(
        serializedAll.includes(canary),
        false,
        `Secret canary leaked in CC Switch RPC output: ${canary}`,
      );
    }

    // 5c. Unsupported agent method rejection
    const unsupportedResps = await callAdapterRaw(
      path.join(rootDir, "plugins/cc-switch"),
      { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: ccDir },
      [
        ["session/new", { cwd: "/tmp" }],
        ["session/load", { sessionId: "ccswitch_overview" }],
        ["session/prompt", { sessionId: "ccswitch_overview", prompt: [{ text: "hi" }] }],
        ["session/cancel", { sessionId: "ccswitch_overview" }],
        ["agenthub/models", {}],
      ],
    );
    for (const resp of unsupportedResps) {
      assert.ok(
        resp.error?.code === -32601 || resp.error?.code === -32602,
        `Expected -32601/-32602 for unsupported method, got ${JSON.stringify(resp)}`,
      );
    }
  } finally {
    await new Promise((resolve) => mockProxyServer.close(resolve));
  }

  // 5d. Corrupt DB graceful degradation without leaking raw file contents
  const corruptCcDir = path.join(tmpHome, "cc-switch-corrupt");
  fs.mkdirSync(corruptCcDir, { recursive: true });
  const corruptCanary = "CANARY_CORRUPT_DB_RAW_CONTENT_999";
  fs.writeFileSync(path.join(corruptCcDir, "cc-switch.db"), `NOT_A_SQLITE_DB_${corruptCanary}`);
  const [ccCorruptProbe, ccCorruptDisc, ccCorruptHist] = await callAdapter(
    path.join(rootDir, "plugins/cc-switch"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: corruptCcDir },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/history", { sessionId: "ccswitch_overview" }],
    ],
  );
  assert.equal(ccCorruptProbe.available, false);
  assert.equal(ccCorruptProbe.error, "database_corrupt_or_unreadable");
  assert.equal(ccCorruptDisc.sessions.length, 1);
  assert.equal(ccCorruptDisc.sessions[0].resumable, false);
  assert.equal(ccCorruptHist.items.length, 1);
  assert.equal(
    JSON.stringify([ccCorruptProbe, ccCorruptDisc, ccCorruptHist]).includes(corruptCanary),
    false,
  );

  // 5e. Windows path handling & loopback host guard unit checks
  const {
    resolveConfigDir: resolveCcConfigDir,
    isLoopbackHost: isCcLoopbackHost,
    probeLocalProxy: probeCcLocalProxy,
    collectDiagnostics: collectCcDiagnostics,
  } = await import(pathToFileURL(path.join(rootDir, "plugins/cc-switch/adapter.mjs")).href);
  assert.equal(
    resolveCcConfigDir({ USERPROFILE: "C:\\Users\\Alice" }, "win32"),
    "C:\\Users\\Alice\\.cc-switch",
  );
  assert.equal(
    resolveCcConfigDir(
      { CC_SWITCH_CONFIG_DIR: "\\\\?\\D:\\Tools\\cc-switch", USERPROFILE: "C:\\Users\\Alice" },
      "win32",
    ),
    "D:\\Tools\\cc-switch",
  );
  for (const okHost of ["127.0.0.1", "::1", "[::1]", "localhost", "LOCALHOST"]) {
    assert.equal(isCcLoopbackHost(okHost), true, `Expected loopback: ${okHost}`);
  }
  for (const badHost of ["0.0.0.0", "192.168.1.10", "example.com", "::", "127.0.0.2", ""]) {
    assert.equal(isCcLoopbackHost(badHost), false, `Expected non-loopback: ${badHost}`);
  }

  // 5f. Proxy response discrimination fixtures: HTML, empty 204, unrelated JSON, and single-endpoint valid
  async function withLoopbackServer(handler, fn) {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await fn(server.address().port);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  function createProxyOnlyConfigDir(name, port) {
    const dir = path.join(tmpHome, name);
    fs.mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, "cc-switch.db"));
    db.exec(`
      PRAGMA user_version = 31;
      CREATE TABLE proxy_config (
        app_type TEXT PRIMARY KEY,
        proxy_enabled INTEGER NOT NULL DEFAULT 0,
        listen_address TEXT NOT NULL DEFAULT '127.0.0.1',
        listen_port INTEGER NOT NULL DEFAULT 15721,
        enabled INTEGER NOT NULL DEFAULT 0,
        auto_failover_enabled INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO proxy_config VALUES ('claude', 1, '127.0.0.1', ${port}, 1, 0);
    `);
    db.close();
    return dir;
  }

  // 200 + HTML on both /health and /status must not be misreported as a healthy proxy
  await withLoopbackServer(
    (_req, res) => {
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end("<!doctype html><html><body>Other Local Service</body></html>");
    },
    async (port) => {
      const probe = await probeCcLocalProxy("127.0.0.1", port);
      assert.equal(probe.portReachable, true);
      assert.equal(probe.reachable, false);
      assert.equal(probe.health, null);
      assert.equal(probe.status, null);
      assert.equal(probe.reason, "unrecognized_proxy_response");

      const htmlDir = createProxyOnlyConfigDir("cc-switch-html-proxy", port);
      const diag = await collectCcDiagnostics({ CC_SWITCH_CONFIG_DIR: htmlDir });
      assert.equal(diag.proxyReachable, false);
      const [histRes] = await callAdapter(
        path.join(rootDir, "plugins/cc-switch"),
        { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: htmlDir },
        [["agenthub/history", { sessionId: "ccswitch_overview" }]],
      );
      assert.equal(histRes.items.length, 1);
      assert.match(histRes.items[0].text, /port reachable, unrecognized proxy/);
      assert.equal(histRes.items[0].text.includes("health=ok"), false);
    },
  );

  // Empty 204 No Content on both endpoints
  await withLoopbackServer(
    (_req, res) => {
      res.statusCode = 204;
      res.end();
    },
    async (port) => {
      const probe = await probeCcLocalProxy("127.0.0.1", port);
      assert.equal(probe.portReachable, true);
      assert.equal(probe.reachable, false);
      assert.equal(probe.health, null);
      assert.equal(probe.status, null);
      assert.equal(probe.reason, "unrecognized_proxy_response");
    },
  );

  // 200 + unrelated JSON on both endpoints
  await withLoopbackServer(
    (_req, res) => {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ service: "unrelated-app", ok: true, version: "9.9.9" }));
    },
    async (port) => {
      const probe = await probeCcLocalProxy("127.0.0.1", port);
      assert.equal(probe.portReachable, true);
      assert.equal(probe.reachable, false);
      assert.equal(probe.health, null);
      assert.equal(probe.status, null);
      assert.equal(probe.reason, "unrecognized_proxy_response");
    },
  );

  // Generic single-field /health responses (/status fixed 404) must stay unconfirmed (not proxy online)
  for (const [fixtureName, healthPayload] of [
    ["cc-switch-timestamp-only", { timestamp: "2026-01-01T00:00:00Z" }],
    ["cc-switch-maintenance-only", { status: "maintenance" }],
  ]) {
    await withLoopbackServer(
      (req, res) => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/health") {
          res.statusCode = 200;
          res.end(JSON.stringify(healthPayload));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not_found" }));
      },
      async (port) => {
        const probe = await probeCcLocalProxy("127.0.0.1", port);
        assert.equal(probe.portReachable, true);
        assert.equal(probe.reachable, false);
        assert.equal(probe.health, null);
        assert.equal(probe.status, null);
        assert.equal(probe.reason, "unrecognized_proxy_response");

        const dir = createProxyOnlyConfigDir(fixtureName, port);
        const diag = await collectCcDiagnostics({ CC_SWITCH_CONFIG_DIR: dir });
        assert.equal(diag.proxyReachable, false);
        const [discRes, histRes] = await callAdapter(
          path.join(rootDir, "plugins/cc-switch"),
          { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: dir },
          [
            ["agenthub/discover", {}],
            ["agenthub/history", { sessionId: "ccswitch_overview" }],
          ],
        );
        assert.equal(discRes.sessions[0].title.includes("proxy online"), false);
        assert.match(discRes.sessions[0].title, /proxy offline/);
        assert.match(histRes.items[0].text, /port reachable, unrecognized proxy/);
      },
    );
  }

  // Generic single-field /status response (/health fixed 404) must also stay unconfirmed
  await withLoopbackServer(
    (req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/status") {
        res.statusCode = 200;
        res.end(JSON.stringify({ running: true }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found" }));
    },
    async (port) => {
      const probe = await probeCcLocalProxy("127.0.0.1", port);
      assert.equal(probe.portReachable, true);
      assert.equal(probe.reachable, false);
      assert.equal(probe.health, null);
      assert.equal(probe.status, null);
      assert.equal(probe.reason, "unrecognized_proxy_response");
    },
  );

  // Only /status valid (/health returns 200 HTML) -> confirmed proxy, health must be "unknown" (not "ok")
  await withLoopbackServer(
    (req, res) => {
      if (req.url === "/status") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ running: true, total_requests: 7 }));
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html");
      res.end("<html>not health json</html>");
    },
    async (port) => {
      const probe = await probeCcLocalProxy("127.0.0.1", port);
      assert.equal(probe.portReachable, true);
      assert.equal(probe.reachable, true);
      assert.equal(probe.reason, null);
      assert.equal(probe.health, null);
      assert.equal(probe.status?.running, true);
      assert.equal(probe.status?.total_requests, 7);

      const statusOnlyDir = createProxyOnlyConfigDir("cc-switch-status-only", port);
      const [probeRes, histRes] = await callAdapter(
        path.join(rootDir, "plugins/cc-switch"),
        { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: statusOnlyDir },
        [
          ["agenthub/probe", {}],
          ["agenthub/history", { sessionId: "ccswitch_overview" }],
        ],
      );
      assert.equal(probeRes.diagnostics.proxy_reachable, true);
      assert.match(histRes.items[0].text, /health=unknown, running=true, total_requests=7/);
      assert.equal(histRes.items[0].text.includes("health=ok"), false);
    },
  );

  // Only /health valid (/status returns empty 204) -> confirmed proxy
  await withLoopbackServer(
    (req, res) => {
      if (req.url === "/health") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ status: "healthy", timestamp: "2026-12-26T12:00:00Z" }));
        return;
      }
      res.statusCode = 204;
      res.end();
    },
    async (port) => {
      const probe = await probeCcLocalProxy("127.0.0.1", port);
      assert.equal(probe.portReachable, true);
      assert.equal(probe.reachable, true);
      assert.equal(probe.reason, null);
      assert.deepEqual(probe.health, { status: "healthy", timestamp: "2026-12-26T12:00:00Z" });
      assert.equal(probe.status, null);
    },
  );
  console.log("PASS: cc_switch read-only tool plugin fixture tests");
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
