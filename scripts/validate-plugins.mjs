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
  const { resolveSpawnSpec: resolveDshSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/dsh-acp/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveClineSpawn, assertSafeClineArgs } = await import(
    pathToFileURL(path.join(rootDir, "plugins/cline-cli/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveDshSpawn, resolveClineSpawn]) {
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
  // Cline-specific extensionless npm bin shim: node_modules/cline/bin/cline
  const clineBinDir = path.join(shimDir, "node_modules", "cline", "bin");
  fs.mkdirSync(clineBinDir, { recursive: true });
  const clineBinTarget = path.join(clineBinDir, "cline");
  fs.writeFileSync(clineBinTarget, "#!/usr/bin/env node\nconsole.log('3.0.77');\n");
  const clineCmdShim = path.join(shimDir, "cline.cmd");
  fs.writeFileSync(
    clineCmdShim,
    '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\cline\\bin\\cline" %*\r\n',
  );
  const resolvedCline = resolveClineSpawn(clineCmdShim, ["--acp"], "win32");
  assert.equal(resolvedCline.command, process.execPath);
  assert.deepEqual(resolvedCline.args, [clineBinTarget, "--acp"]);
  assert.equal(resolvedCline.options.shell, undefined);
  assert.equal(resolvedCline.options.windowsHide, true);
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

  // 6. Cline CLI plugin manifest, storage, security, and isolated fake-CLI ACP tests
  {
  const clineEntry = registry.plugins.find((p) => p.id === "cline_cli");
  assert.ok(clineEntry, "Missing cline_cli entry in registry.json");
  assert.equal(clineEntry.session_prefix, "cline_");
  assert.ok(clineEntry.aliases.includes("cline"));
  assert.equal(clineEntry.runtime?.protocol, "acp");
  for (const cap of ["discover", "launch", "resume", "models", "history", "approvals"]) {
    assert.equal(clineEntry.capabilities?.[cap], true, `cline_cli capability ${cap} must be true`);
  }

  for (const badFlag of ["-y", "--yolo", "--auto-approve", "--autoapprove", "-z", "--zen", "--auto-approve=true"]) {
    assert.throws(() => assertSafeClineArgs(["--acp", badFlag]), /Forbidden auto-approve flag/);
  }

  // 5a. Standalone ~/.cline/data/ synthetic fixture (SQLite + directory fallback + models + history)
  const clineDataDir = path.join(tmpHome, ".cline", "data");
  const clineDbDir = path.join(clineDataDir, "db");
  const clineSessionsDir = path.join(clineDataDir, "sessions");
  const clineSettingsDir = path.join(clineDataDir, "settings");
  fs.mkdirSync(clineDbDir, { recursive: true });
  fs.mkdirSync(path.join(clineSessionsDir, "csess_001"), { recursive: true });
  fs.mkdirSync(path.join(clineSessionsDir, "csess_002"), { recursive: true });
  fs.mkdirSync(clineSettingsDir, { recursive: true });

  const clineDbPath = path.join(clineDbDir, "sessions.db");
  const clineDb = new DatabaseSync(clineDbPath);
  clineDb.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      cwd TEXT,
      model TEXT,
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      total_tokens INTEGER,
      cache_read_tokens INTEGER,
      updated_at INTEGER
    );
    INSERT INTO sessions VALUES ('csess_001', 'Refactor auth', '/tmp/clineproj1', 'claude-sonnet-4-5', 120, 80, 200, 30, 1734300002000);
  `);
  clineDb.close();

  fs.writeFileSync(
    path.join(clineSessionsDir, "csess_001", "messages.json"),
    JSON.stringify([
      { role: "user", content: "Refactor auth middleware" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Inspecting auth flow" },
          { type: "tool_use", name: "read_file", input: { path: "auth.ts" } },
          { type: "text", text: "Auth middleware refactored." },
        ],
      },
    ]),
  );
  // Fallback session present only in data/sessions/ (not in sessions.db)
  fs.writeFileSync(
    path.join(clineSessionsDir, "csess_002", "metadata.json"),
    JSON.stringify({
      title: "Fallback session",
      cwd: "/tmp/clineproj2",
      model: "gpt-4.1",
      updatedAt: 1734300001000,
    }),
  );
  fs.writeFileSync(
    path.join(clineSettingsDir, "global-settings.json"),
    JSON.stringify({
      planModeApiModelId: "claude-sonnet-4-5",
      actModeApiModelId: "claude-3-7-sonnet",
    }),
  );
  fs.writeFileSync(
    path.join(clineSettingsDir, "providers.json"),
    JSON.stringify({
      providers: {
        anthropic: { models: ["claude-sonnet-4-5", "claude-opus-4-1"] },
        openai: { defaultModel: "gpt-4.1" },
      },
    }),
  );

  // Isolated fake cline CLI (zero real credentials / network calls)
  const fakeClineDir = path.join(tmpHome, "fake-cline");
  fs.mkdirSync(fakeClineDir, { recursive: true });
  const fakeClineLogPath = path.join(fakeClineDir, "events.jsonl");
  const fakeClineJs = path.join(fakeClineDir, "fake-cline.mjs");
  fs.writeFileSync(
    fakeClineJs,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'const argv = process.argv.slice(2);',
      'const logPath = process.env.FAKE_CLINE_LOG;',
      'const log = (obj) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(obj) + "\\n"); };',
      'if (argv.includes("--version")) { process.stdout.write("3.0.77\\n"); process.exit(0); }',
      'log({ event: "spawn", argv });',
      'const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
      'let nextSess = 1;',
      'let nextPermId = 100;',
      'const pendingPerms = new Map();',
      'const pendingCancels = new Map();',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  const trimmed = line.trim();',
      '  if (!trimmed.startsWith("{")) return;',
      '  const msg = JSON.parse(trimmed);',
      '  if (msg.id !== undefined && msg.method === undefined) {',
      '    const p = pendingPerms.get(String(msg.id));',
      '    if (p) {',
      '      pendingPerms.delete(String(msg.id));',
      '      log({ event: "permission_reply", result: msg.result });',
      '      write({ jsonrpc: "2.0", id: p.promptReqId, result: { stopReason: "end_turn", permissionResult: msg.result } });',
      '    }',
      '    return;',
      '  }',
      '  if (msg.method === "session/cancel") {',
      '    log({ event: "rpc", method: msg.method, sessionId: msg.params?.sessionId });',
      '    const reqId = pendingCancels.get(String(msg.params?.sessionId || ""));',
      '    if (reqId !== undefined) {',
      '      pendingCancels.delete(String(msg.params?.sessionId || ""));',
      '      write({ jsonrpc: "2.0", id: reqId, result: { stopReason: "cancelled" } });',
      '    }',
      '    return;',
      '  }',
      '  log({ event: "rpc", method: msg.method, params: msg.params });',
      '  if (msg.method === "initialize") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-cline", version: "3.0.77" } } });',
      '  } else if (msg.method === "session/new") {',
      '    const sessionId = `native_${nextSess++}`;',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions: [{ id: "auto_approve", value: false }, { id: "model", value: "claude-sonnet-4-5" }] } });',
      '  } else if (msg.method === "session/load") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: [{ id: "auto_approve", value: false }] } });',
      '  } else if (msg.method === "session/set_mode") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { modeId: msg.params.modeId } });',
      '  } else if (msg.method === "session/set_config_option") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });',
      '  } else if (msg.method === "session/prompt") {',
      '    const sid = String(msg.params.sessionId || "");',
      '    const text = (msg.params.prompt || []).map((p) => p?.text || "").join(" ");',
      '    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `echo:${text}` } } } });',
      '    if (text.includes("NEED_PERM:")) {',
      '      const permId = `perm_${nextPermId++}`;',
      '      pendingPerms.set(permId, { promptReqId: msg.id });',
      '      write({ jsonrpc: "2.0", id: permId, method: "session/request_permission", params: { sessionId: sid, toolCall: { title: "write_to_file" }, options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "allow_always", kind: "allow_always" }, { optionId: "reject_once", kind: "reject_once" }] } });',
      '      return;',
      '    }',
      '    if (text.includes("WAIT_CANCEL")) {',
      '      pendingCancels.set(sid, msg.id);',
      '      return;',
      '    }',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
      '  }',
      '});',
      '',
    ].join("\n"),
  );
  const fakeClineBin =
    process.platform === "win32"
      ? path.join(fakeClineDir, "cline.cmd")
      : path.join(fakeClineDir, "cline");
  if (process.platform === "win32") {
    fs.writeFileSync(fakeClineBin, `@ECHO off\r\n"${process.execPath}" "${fakeClineJs}" %*\r\n`);
  } else {
    fs.writeFileSync(fakeClineBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeClineJs}" "$@"\n`);
    fs.chmodSync(fakeClineBin, 0o755);
  }

  // 5b. Probe (available + missing), discover, models, history
  const clinePluginDir = path.join(rootDir, "plugins/cline-cli");
  const [cInit, cProbeAvail, cDisc, cModels, cHist] = await callAdapter(
    clinePluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CLINE_DIR: path.join(tmpHome, ".cline"),
      CLINE_DATA_DIR: "",
      CLINE_BINARY: fakeClineBin,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "cline_csess_001" }],
    ],
  );
  assert.equal(cInit.protocolVersion, "1.0");
  assert.equal(cProbeAvail.available, true);
  assert.equal(cProbeAvail.binary_path, fakeClineBin);
  assert.equal(cProbeAvail.version, "3.0.77");
  assert.equal(cProbeAvail.error, null);
  assert.equal(cDisc.sessions.length, 2);
  assert.deepEqual(
    cDisc.sessions.map((s) => s.id),
    ["cline_csess_001", "cline_csess_002"],
  );
  assert.equal(cDisc.sessions[0].title, "Refactor auth");
  assert.equal(cDisc.sessions[0].total_tokens, 200);
  assert.equal(cDisc.sessions[0].cache_read_tokens, 30);
  assert.equal(cDisc.sessions[1].title, "Fallback session");
  assert.equal(cDisc.sessions[1].model, "gpt-4.1");
  const modelIds = cModels.models.map((m) => m.id);
  assert.ok(modelIds.includes("claude-sonnet-4-5"));
  assert.ok(modelIds.includes("claude-3-7-sonnet"));
  assert.ok(modelIds.includes("claude-opus-4-1"));
  assert.ok(modelIds.includes("gpt-4.1"));
  assert.equal(cHist.items.length, 4);
  assert.deepEqual(
    cHist.items.map((i) => i.type),
    ["userMessage", "thinking", "commandExecution", "agentMessage"],
  );

  // Missing binary probe
  const emptyHome = path.join(tmpHome, "empty-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  const [cProbeMissing] = await callAdapter(
    clinePluginDir,
    {
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      PATH: "",
      NPM_CONFIG_PREFIX: "",
      CLINE_BINARY: "",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(cProbeMissing.available, false);
  assert.equal(cProbeMissing.binary_path, null);
  assert.match(String(cProbeMissing.error || ""), /cline CLI not found/i);

  // 5c. Path-traversal & symlink-escape security guards
  const clineOutsideDir = path.join(tmpHome, "cline-outside");
  fs.mkdirSync(clineOutsideDir, { recursive: true });
  fs.writeFileSync(
    path.join(clineOutsideDir, "messages.json"),
    JSON.stringify([{ role: "user", content: "CANARY_CLINE_ESCAPE" }]),
  );
  const clineSymDir = path.join(clineSessionsDir, "sym_escape");
  let clineSymlinkCreated = false;
  try {
    fs.symlinkSync(clineOutsideDir, clineSymDir, "dir");
    clineSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }
  const clineSecReqs = [
    ["agenthub/history", { sessionId: "cline_../../../cline-outside" }],
    ["agenthub/history", { sessionId: "../cline-outside" }],
    ["agenthub/history", { sessionId: "cline_-flag" }],
    ["session/load", { sessionId: "cline_../../../cline-outside" }],
    ["session/load", { sessionId: "-flag" }],
    ["session/prompt", { sessionId: "cline_../../../cline-outside", prompt: [{ text: "hi" }] }],
    ["session/prompt", { sessionId: "cline_-flag", prompt: [{ text: "hi" }] }],
  ];
  if (clineSymlinkCreated) {
    clineSecReqs.push(["agenthub/history", { sessionId: "cline_sym_escape" }]);
  }
  const clineSecResps = await callAdapterRaw(
    clinePluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CLINE_DATA_DIR: clineDataDir,
      CLINE_BINARY: fakeClineBin,
    },
    clineSecReqs,
  );
  assert.deepEqual(clineSecResps[0].result?.items, []);
  assert.deepEqual(clineSecResps[1].result?.items, []);
  assert.deepEqual(clineSecResps[2].result?.items, []);
  assert.equal(clineSecResps[3].error?.code, -32602);
  assert.equal(clineSecResps[4].error?.code, -32602);
  assert.equal(clineSecResps[5].error?.code, -32602);
  assert.equal(clineSecResps[6].error?.code, -32602);
  if (clineSymlinkCreated) {
    assert.deepEqual(clineSecResps[7].result?.items, []);
  }

  // 5d. Interactive fake-CLI ACP lifecycle: streaming, Plan/Act mode, turn-1 guard,
  // bidirectional session/request_permission, no-auto-approve config guard, session/cancel, resume
  const clineManifest = JSON.parse(fs.readFileSync(path.join(clinePluginDir, "plugin.json"), "utf8"));
  const clineAdapter = spawn(process.execPath, clineManifest.runtime.args, {
    cwd: clinePluginDir,
    env: {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CLINE_DATA_DIR: clineDataDir,
      CLINE_BINARY: fakeClineBin,
      FAKE_CLINE_LOG: fakeClineLogPath,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const clineRl = readline.createInterface({ input: clineAdapter.stdout, crlfDelay: Infinity });
  const clinePending = new Map();
  const clineUpdates = [];
  const seenPermRequests = [];
  let clineNextId = 1;
  let nextPermDecision = "allow_once";
  let onWaitCancelReady = null;

  clineRl.on("line", (line) => {
    const t = line.trim();
    if (!t.startsWith("{")) return;
    const msg = JSON.parse(t);
    if (msg.id !== undefined && msg.method === undefined && clinePending.has(msg.id)) {
      const p = clinePending.get(msg.id);
      clinePending.delete(msg.id);
      p.resolve(msg);
      return;
    }
    if (msg.method === "session/update") {
      clineUpdates.push(msg.params);
      if (msg.params?.update?.content?.text === "echo:WAIT_CANCEL" && onWaitCancelReady) {
        const cb = onWaitCancelReady;
        onWaitCancelReady = null;
        cb();
      }
      return;
    }
    if (msg.method === "session/request_permission") {
      seenPermRequests.push(msg);
      clineAdapter.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { outcome: { outcome: "selected", optionId: nextPermDecision } },
        }) + "\n",
      );
    }
  });
  const clineRpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = clineNextId++;
      clinePending.set(id, { resolve });
      clineAdapter.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    // Launch session in Plan mode
    const newResp = await clineRpc("session/new", {
      cwd: "/tmp/clineproj1",
      _meta: { mode: "plan" },
    });
    assert.equal(newResp.result?.sessionId, "cline_native_1");
    assert.ok(
      !(newResp.result?.configOptions || []).some((o) => o.id === "auto_approve"),
      "auto_approve configOption must be stripped",
    );

    // Block auto_approve config option
    const autoApproveBlocked = await clineRpc("session/set_config_option", {
      sessionId: "cline_native_1",
      configId: "auto_approve",
      value: true,
    });
    assert.equal(autoApproveBlocked.error?.code, -32602);

    // Turn 1 streaming prompt
    const turn1 = await clineRpc("session/prompt", {
      sessionId: "cline_native_1",
      prompt: [{ type: "text", text: "turn 1 plan" }],
    });
    assert.equal(turn1.result?.stopReason, "end_turn");
    assert.ok(
      clineUpdates.some(
        (u) => u.sessionId === "cline_native_1" && u.update?.content?.text === "echo:turn 1 plan",
      ),
    );

    // Mid-session mode switch after turn 1 must be guarded (cli-v3.0.77 sessionManager caveat)
    const midSwitch = await clineRpc("session/set_mode", {
      sessionId: "cline_native_1",
      modeId: "act",
    });
    assert.equal(midSwitch.error?.code, -32002);

    // Turn 2 with bidirectional session/request_permission (allow_once, allow_always, reject_once)
    for (const decision of ["allow_once", "allow_always", "reject_once"]) {
      nextPermDecision = decision;
      const permTurn = await clineRpc("session/prompt", {
        sessionId: "cline_native_1",
        prompt: [{ type: "text", text: `NEED_PERM:${decision}` }],
      });
      assert.equal(permTurn.result?.stopReason, "end_turn");
      assert.equal(permTurn.result?.permissionResult?.outcome?.optionId, decision);
    }
    assert.equal(seenPermRequests.length, 3);
    assert.ok(seenPermRequests.every((r) => r.params?.sessionId === "cline_native_1"));

    // session/load resume with Act mode forwarded before turn 1
    const loadResp = await clineRpc("session/load", {
      sessionId: "cline_csess_001",
      cwd: "/tmp/clineproj1",
      permissionMode: "act",
    });
    assert.equal(loadResp.result?.sessionId, "cline_csess_001");
    const resumedTurn = await clineRpc("session/prompt", {
      sessionId: "cline_csess_001",
      prompt: [{ type: "text", text: "resumed act turn" }],
    });
    assert.equal(resumedTurn.result?.stopReason, "end_turn");

    // session/cancel notification during in-flight prompt
    const waitCancelReady = new Promise((resolve) => {
      onWaitCancelReady = resolve;
    });
    const cancelPromise = clineRpc("session/prompt", {
      sessionId: "cline_csess_001",
      prompt: [{ type: "text", text: "WAIT_CANCEL" }],
    });
    await waitCancelReady;
    clineAdapter.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "cline_csess_001" },
      }) + "\n",
    );
    const cancelledResp = await cancelPromise;
    assert.equal(cancelledResp.result?.stopReason, "cancelled");
  } finally {
    clineAdapter.kill();
  }

  // Verify fake-CLI event log: exact args, mode ordering, zero auto_approve, cancel forwarded
  const events = fs
    .readFileSync(fakeClineLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  const spawnEvent = events.find((e) => e.event === "spawn");
  assert.deepEqual(spawnEvent?.argv, ["--acp"]);
  const rpcEvents = events.filter((e) => e.event === "rpc");
  assert.ok(
    !rpcEvents.some((e) => e.method === "session/set_config_option"),
    "blocked auto_approve set_config_option must never reach child",
  );
  const firstSetModeIdx = rpcEvents.findIndex(
    (e) => e.method === "session/set_mode" && e.params?.sessionId === "native_1" && e.params?.modeId === "plan",
  );
  const firstPromptIdx = rpcEvents.findIndex(
    (e) => e.method === "session/prompt" && e.params?.sessionId === "native_1",
  );
  assert.ok(firstSetModeIdx >= 0 && firstPromptIdx > firstSetModeIdx, "plan set_mode must precede turn 1 prompt");
  assert.ok(
    !rpcEvents.some(
      (e) => e.method === "session/set_mode" && e.params?.sessionId === "native_1" && e.params?.modeId === "act",
    ),
    "post-turn-1 mode switch must not be forwarded to child",
  );
  assert.ok(
    rpcEvents.some(
      (e) => e.method === "session/set_mode" && e.params?.sessionId === "csess_001" && e.params?.modeId === "act",
    ),
    "act mode on session/load must be forwarded before turn 1",
  );
  assert.ok(
    rpcEvents.some((e) => e.method === "session/cancel" && e.sessionId === "csess_001"),
    "session/cancel must be forwarded with native sessionId",
  );

  // 5e. Concurrent cold-start session/new regression: single initialize handshake,
  // distinct sessionIds, retry after initialize failure, and fresh handshake after child exit
  const fakeInitJs = path.join(fakeClineDir, "fake-cline-init.mjs");
  fs.writeFileSync(
    fakeInitJs,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'const logPath = process.env.FAKE_CLINE_LOG || "";',
      'const initDelayMs = Number(process.env.FAKE_CLINE_INIT_DELAY_MS || "150");',
      'const failFirstInit = process.env.FAKE_CLINE_FAIL_FIRST_INIT === "1";',
      'const log = (entry) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n"); };',
      'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'log({ event: "spawn", pid: process.pid, argv: process.argv.slice(2) });',
      'let initAttempts = 0;',
      'let initInFlight = false;',
      'let initialized = false;',
      'let nextSession = 1;',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  const trimmed = line.trim();',
      '  if (!trimmed.startsWith("{")) return;',
      '  const msg = JSON.parse(trimmed);',
      '  log({ event: "rpc", pid: process.pid, method: msg.method, id: msg.id });',
      '  if (msg.method === "initialize") {',
      '    if (initialized || initInFlight) {',
      '      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "duplicate initialize" } });',
      '      return;',
      '    }',
      '    initInFlight = true;',
      '    initAttempts += 1;',
      '    const shouldFail = failFirstInit && initAttempts === 1;',
      '    setTimeout(() => {',
      '      initInFlight = false;',
      '      if (shouldFail) {',
      '        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "transient_init_failure" } });',
      '        return;',
      '      }',
      '      initialized = true;',
      '      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0" } });',
      '    }, initDelayMs);',
      '    return;',
      '  }',
      '  if (msg.method === "session/new") {',
      '    if (!initialized) {',
      '      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "not_initialized" } });',
      '      return;',
      '    }',
      '    const sessionId = `concurrent_${nextSession++}`;',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/prompt") {',
      '    const text = (msg.params?.prompt || []).map((p) => p?.text || "").join(" ");',
      '    if (text.includes("EXIT_CHILD")) {',
      '      process.exit(1);',
      '    }',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
      '  }',
      '});',
      '',
    ].join("\n"),
  );
  const fakeInitBin =
    process.platform === "win32"
      ? path.join(fakeClineDir, "cline-init.cmd")
      : path.join(fakeClineDir, "cline-init");
  if (process.platform === "win32") {
    fs.writeFileSync(fakeInitBin, `@ECHO off\r\n"${process.execPath}" "${fakeInitJs}" %*\r\n`);
  } else {
    fs.writeFileSync(fakeInitBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeInitJs}" "$@"\n`);
    fs.chmodSync(fakeInitBin, 0o755);
  }

  const spawnInitAdapter = (extraEnv) => {
    const proc = spawn(process.execPath, clineManifest.runtime.args, {
      cwd: clinePluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CLINE_DATA_DIR: clineDataDir,
        CLINE_BINARY: fakeInitBin,
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    const pending = new Map();
    let nextId = 1;
    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
      }
    });
    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    return { proc, rpc };
  };

  // Case 1: Two concurrent cold-start session/new requests share one initialize handshake
  const concurrentLogPath = path.join(tmpHome, "fake-cline-concurrent.log");
  const concurrentHarness = spawnInitAdapter({
    FAKE_CLINE_LOG: concurrentLogPath,
    FAKE_CLINE_INIT_DELAY_MS: "150",
    FAKE_CLINE_FAIL_FIRST_INIT: "0",
  });
  try {
    const [resp1, resp2] = await Promise.all([
      concurrentHarness.rpc("session/new", { cwd: "/tmp/cline-concurrent-1" }),
      concurrentHarness.rpc("session/new", { cwd: "/tmp/cline-concurrent-2" }),
    ]);
    assert.equal(resp1.error, undefined, `first concurrent session/new failed: ${resp1.error?.message}`);
    assert.equal(resp2.error, undefined, `second concurrent session/new failed: ${resp2.error?.message}`);
    assert.ok(resp1.result?.sessionId?.startsWith("cline_concurrent_"));
    assert.ok(resp2.result?.sessionId?.startsWith("cline_concurrent_"));
    assert.notEqual(resp1.result.sessionId, resp2.result.sessionId);
  } finally {
    concurrentHarness.proc.kill();
  }
  const concurrentEvents = fs
    .readFileSync(concurrentLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(
    concurrentEvents.filter((e) => e.event === "spawn").length,
    1,
    "concurrent cold-start session/new must spawn only one child process",
  );
  assert.equal(
    concurrentEvents.filter((e) => e.event === "rpc" && e.method === "initialize").length,
    1,
    "concurrent cold-start session/new must send initialize exactly once",
  );
  assert.equal(
    concurrentEvents.filter((e) => e.event === "rpc" && e.method === "session/new").length,
    2,
    "concurrent cold-start session/new must forward both session/new requests",
  );

  // Case 2: Failed initialize cleans up shared Promise so retry succeeds; child exit re-initializes
  const retryLogPath = path.join(tmpHome, "fake-cline-retry.log");
  const retryHarness = spawnInitAdapter({
    FAKE_CLINE_LOG: retryLogPath,
    FAKE_CLINE_INIT_DELAY_MS: "80",
    FAKE_CLINE_FAIL_FIRST_INIT: "1",
  });
  try {
    const [fail1, fail2] = await Promise.all([
      retryHarness.rpc("session/new", { cwd: "/tmp/cline-retry-1" }),
      retryHarness.rpc("session/new", { cwd: "/tmp/cline-retry-2" }),
    ]);
    assert.equal(fail1.error?.code, -32000);
    assert.match(String(fail1.error?.message || ""), /transient_init_failure/);
    assert.equal(fail2.error?.code, -32000);
    assert.match(String(fail2.error?.message || ""), /transient_init_failure/);

    // Retry on the same child instance must re-send initialize and succeed
    const retryOk = await retryHarness.rpc("session/new", { cwd: "/tmp/cline-retry-3" });
    assert.equal(retryOk.error, undefined, `retry session/new failed: ${retryOk.error?.message}`);
    assert.equal(retryOk.result?.sessionId, "cline_concurrent_1");

    // Force child exit and verify subsequent session/new respawns and re-initializes cleanly
    const exitResp = await retryHarness.rpc("session/prompt", {
      sessionId: retryOk.result.sessionId,
      prompt: [{ type: "text", text: "EXIT_CHILD" }],
    });
    assert.equal(exitResp.error?.code, -32000);
    assert.match(String(exitResp.error?.message || ""), /cline_acp_exited/);

    // Respawned child still has FAKE_CLINE_FAIL_FIRST_INIT=1, so first init on new child fails, then retry succeeds
    const respawnFail = await retryHarness.rpc("session/new", { cwd: "/tmp/cline-respawn-1" });
    assert.equal(respawnFail.error?.code, -32000);
    assert.match(String(respawnFail.error?.message || ""), /transient_init_failure/);

    const respawnOk = await retryHarness.rpc("session/new", { cwd: "/tmp/cline-respawn-2" });
    assert.equal(respawnOk.error, undefined, `respawn retry session/new failed: ${respawnOk.error?.message}`);
    assert.equal(respawnOk.result?.sessionId, "cline_concurrent_1");
  } finally {
    retryHarness.proc.kill();
  }
  const retryEvents = fs
    .readFileSync(retryLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(
    retryEvents.filter((e) => e.event === "spawn").length,
    2,
    "child exit must trigger respawn on subsequent request",
  );
  assert.equal(
    retryEvents.filter((e) => e.event === "rpc" && e.method === "initialize").length,
    4,
    "each child instance should fail first init once and succeed on retry",
  );
  assert.equal(
    retryEvents.filter((e) => e.event === "rpc" && e.method === "session/new").length,
    2,
    "only successful retries after initialize should forward session/new",
  );

  // 5f. Delayed-preparation cancellation regression: cancel during in-flight session/set_mode
  // must abort prompt dispatch with stopReason=cancelled (0 child prompts) while allowing next turn
  const fakePrepCancelJs = path.join(fakeClineDir, "fake-cline-prep-cancel.mjs");
  fs.writeFileSync(
    fakePrepCancelJs,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'const logPath = process.env.FAKE_CLINE_LOG || "";',
      'const log = (entry) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n"); };',
      'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'const heldSetModes = new Map();',
      'let nextSession = 1;',
      'let heldOnce = false;',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  const trimmed = line.trim();',
      '  if (!trimmed.startsWith("{")) return;',
      '  const msg = JSON.parse(trimmed);',
      '  if (msg.method === "initialize") {',
      '    log({ event: "rpc", method: "initialize" });',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0" } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/new") {',
      '    const sessionId = `prep_${nextSession++}`;',
      '    log({ event: "rpc", method: "session/new", sessionId });',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/set_mode") {',
      '    const sid = String(msg.params?.sessionId || "");',
      '    const modeId = String(msg.params?.modeId || "");',
      '    log({ event: "rpc", method: "session/set_mode", sessionId: sid, modeId });',
      '    if (!heldOnce && modeId === "plan") {',
      '      heldOnce = true;',
      '      heldSetModes.set(sid, { id: msg.id, modeId });',
      '      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SET_MODE_HELD" } } } });',
      '      return;',
      '    }',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { modeId } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/cancel") {',
      '    const sid = String(msg.params?.sessionId || "");',
      '    log({ event: "rpc", method: "session/cancel", sessionId: sid });',
      '    const held = heldSetModes.get(sid);',
      '    if (held) {',
      '      heldSetModes.delete(sid);',
      '      write({ jsonrpc: "2.0", id: held.id, result: { modeId: held.modeId } });',
      '    }',
      '    return;',
      '  }',
      '  if (msg.method === "session/prompt") {',
      '    const sid = String(msg.params?.sessionId || "");',
      '    const text = (msg.params?.prompt || []).map((p) => p?.text || "").join(" ");',
      '    log({ event: "rpc", method: "session/prompt", sessionId: sid, text });',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
      '  }',
      '});',
      '',
    ].join("\n"),
  );
  const fakePrepCancelBin =
    process.platform === "win32"
      ? path.join(fakeClineDir, "cline-prep-cancel.cmd")
      : path.join(fakeClineDir, "cline-prep-cancel");
  if (process.platform === "win32") {
    fs.writeFileSync(fakePrepCancelBin, `@ECHO off\r\n"${process.execPath}" "${fakePrepCancelJs}" %*\r\n`);
  } else {
    fs.writeFileSync(fakePrepCancelBin, `#!/bin/sh\nexec "${process.execPath}" "${fakePrepCancelJs}" "$@"\n`);
    fs.chmodSync(fakePrepCancelBin, 0o755);
  }

  const prepCancelLogPath = path.join(tmpHome, "fake-cline-prep-cancel.log");
  const prepCancelProc = spawn(process.execPath, clineManifest.runtime.args, {
    cwd: clinePluginDir,
    env: {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CLINE_DATA_DIR: clineDataDir,
      CLINE_BINARY: fakePrepCancelBin,
      FAKE_CLINE_LOG: prepCancelLogPath,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const prepCancelRl = readline.createInterface({ input: prepCancelProc.stdout, crlfDelay: Infinity });
  const prepCancelPending = new Map();
  let prepCancelNextId = 1;
  let onSetModeHeld = null;
  prepCancelRl.on("line", (line) => {
    const t = line.trim();
    if (!t.startsWith("{")) return;
    const msg = JSON.parse(t);
    if (msg.id !== undefined && msg.method === undefined && prepCancelPending.has(msg.id)) {
      const p = prepCancelPending.get(msg.id);
      prepCancelPending.delete(msg.id);
      p.resolve(msg);
      return;
    }
    if (
      msg.method === "session/update" &&
      msg.params?.update?.content?.text === "SET_MODE_HELD" &&
      onSetModeHeld
    ) {
      const cb = onSetModeHeld;
      onSetModeHeld = null;
      cb();
    }
  });
  const prepCancelRpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = prepCancelNextId++;
      prepCancelPending.set(id, { resolve });
      prepCancelProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const readPrepCancelLog = () =>
    fs
      .readFileSync(prepCancelLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));

  try {
    const prepNew = await prepCancelRpc("session/new", { cwd: "/tmp/cline-prep-cancel" });
    assert.equal(prepNew.result?.sessionId, "cline_prep_1");

    const setModeHeld = new Promise((resolve) => {
      onSetModeHeld = resolve;
    });
    const cancelledPromptPromise = prepCancelRpc("session/prompt", {
      sessionId: "cline_prep_1",
      _meta: { mode: "plan" },
      prompt: [{ type: "text", text: "cancelled during prep" }],
    });
    await setModeHeld;

    prepCancelProc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "cline_prep_1" },
      }) + "\n",
    );

    const cancelledPromptResp = await cancelledPromptPromise;
    assert.equal(cancelledPromptResp.error, undefined);
    assert.equal(cancelledPromptResp.result?.stopReason, "cancelled");

    const afterCancelEvents = readPrepCancelLog();
    assert.ok(
      afterCancelEvents.some((e) => e.method === "session/set_mode" && e.sessionId === "prep_1" && e.modeId === "plan"),
      "preparation session/set_mode should have reached child",
    );
    assert.ok(
      afterCancelEvents.some((e) => e.method === "session/cancel" && e.sessionId === "prep_1"),
      "session/cancel notification should have reached child",
    );
    assert.equal(
      afterCancelEvents.filter((e) => e.method === "session/prompt").length,
      0,
      "cancelled turn during preparation must dispatch 0 session/prompt calls to child",
    );

    const nextTurnResp = await prepCancelRpc("session/prompt", {
      sessionId: "cline_prep_1",
      prompt: [{ type: "text", text: "next turn after prep cancel" }],
    });
    assert.equal(nextTurnResp.error, undefined);
    assert.equal(nextTurnResp.result?.stopReason, "end_turn");

    const afterNextTurnEvents = readPrepCancelLog();
    const promptEvents = afterNextTurnEvents.filter((e) => e.method === "session/prompt");
    assert.equal(promptEvents.length, 1, "subsequent turn after prep cancel should dispatch exactly 1 prompt");
    assert.equal(promptEvents[0].text, "next turn after prep cancel");
  } finally {
    prepCancelProc.kill();
  }
  console.log("PASS: cline_cli ACP plugin fixture, security, and fake-CLI tests");
  }

  // 7. Helper to create isolated temporary plugin repositories under tmpHome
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
