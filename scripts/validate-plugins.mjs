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

function startAdapterSession(pluginDir, envOverrides = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
  const child = spawn(process.execPath, manifest.runtime.args, {
    cwd: pluginDir,
    env: { ...process.env, ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  const notifications = [];
  const notificationHandlers = [];
  const incomingRequests = [];
  const requestHandlers = [];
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
      for (const handler of requestHandlers) {
        handler(msg);
      }
      return;
    }
    if (msg.method) {
      notifications.push(msg);
      for (const handler of notificationHandlers) {
        handler(msg);
      }
    }
  });

  const rpcRaw = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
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

  const onRequest = (fn) => {
    requestHandlers.push(fn);
  };

  const onNotification = (fn) => {
    notificationHandlers.push(fn);
  };

  const close = () => {
    rl.close();
    if (!child.killed) child.kill();
  };

  return {
    rpc,
    rpcRaw,
    notify,
    respond,
    onRequest,
    onNotification,
    notifications,
    incomingRequests,
    close,
  };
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
  const { resolveSpawnSpec: resolveAugmentSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/augment-code/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveAugmentSpawn]) {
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

  // 5. Augment Code ACP plugin offline fake-CLI & local discovery contract tests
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
  assert.equal(augEntry.capabilities?.slash_commands, false);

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
      process.exit(1);
    }
    turnCount += 1;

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
    assert.match(crashResp.error.message, /auggie_acp_exited/);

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
  } finally {
    augSess.close();
  }
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
