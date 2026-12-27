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
  const { resolveSpawnSpec: resolveCopilotSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/copilot-cli/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveCopilotSpawn]) {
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

  // 5. GitHub Copilot CLI isolated fake-CLI tests (no real tokens or paid backend calls)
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
    const notificationWaiters = [];
    const requestWaiters = [];
    let nextId = 1;

    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      const hasId = msg.id !== undefined && msg.id !== null;
      if (hasId && msg.method === undefined) {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          p.resolve(msg);
        }
        return;
      }
      if (hasId && typeof msg.method === "string") {
        incomingRequests.push(msg);
        while (requestWaiters.length > 0) {
          requestWaiters.shift()(msg);
        }
        return;
      }
      if (!hasId && typeof msg.method === "string") {
        notifications.push(msg);
        while (notificationWaiters.length > 0) {
          notificationWaiters.shift()(msg);
        }
      }
    });

    const rpcRaw = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const notify = (method, params = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    };

    const rpcRawAndNotifyInBatch = (method, params, notifyMethod, notifyParams) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        const payload =
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) +
          "\n" +
          JSON.stringify({ jsonrpc: "2.0", method: notifyMethod, params: notifyParams }) +
          "\n";
        child.stdin.write(payload);
      });

    const respond = (id, result) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    };

    const waitForNotification = (predicate, timeoutMs = 4000) =>
      new Promise((resolve, reject) => {
        const existing = notifications.find(predicate);
        if (existing) {
          resolve(existing);
          return;
        }
        const timer = setTimeout(() => {
          reject(new Error("Timed out waiting for adapter notification"));
        }, timeoutMs);
        const onMsg = (msg) => {
          if (predicate(msg)) {
            clearTimeout(timer);
            resolve(msg);
          } else {
            notificationWaiters.push(onMsg);
          }
        };
        notificationWaiters.push(onMsg);
      });

    const waitForRequest = (predicate, timeoutMs = 4000) =>
      new Promise((resolve, reject) => {
        const existing = incomingRequests.find(predicate);
        if (existing) {
          resolve(existing);
          return;
        }
        const timer = setTimeout(() => {
          reject(new Error("Timed out waiting for adapter request"));
        }, timeoutMs);
        const onMsg = (msg) => {
          if (predicate(msg)) {
            clearTimeout(timer);
            resolve(msg);
          } else {
            requestWaiters.push(onMsg);
          }
        };
        requestWaiters.push(onMsg);
      });

    const close = () => {
      rl.close();
      child.kill();
    };

    return {
      rpcRaw,
      notify,
      rpcRawAndNotifyInBatch,
      respond,
      notifications,
      incomingRequests,
      waitForNotification,
      waitForRequest,
      close,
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
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } }) + "\\n");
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
  console.log("PASS: copilot_cli ACP plugin isolated fake-CLI tests");
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
