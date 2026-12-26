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

function createAdapterClient(pluginDir, envOverrides) {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
  const child = spawn(process.execPath, manifest.runtime.args, {
    cwd: pluginDir,
    env: { ...process.env, ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  const notifications = [];
  let nextId = 1;
  rl.on("line", (line) => {
    const t = line.trim();
    if (!t.startsWith("{")) return;
    const msg = JSON.parse(t);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      p.resolve(msg);
    } else if (msg.method) {
      notifications.push(msg);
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
  const close = () => {
    rl.close();
    child.kill();
  };
  return { rpc, notify, notifications, close };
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
  const { resolveSpawnSpec: resolveCcsSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/ccs/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveCcsSpawn]) {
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

  // 5. CCS account-profile ACP plugin isolated fake-CLI tests
  const ccsEntry = registry.plugins.find((p) => p.id === "ccs");
  assert.ok(ccsEntry, "Missing ccs entry in registry.json");
  assert.equal(ccsEntry.session_prefix, "ccs_");
  assert.deepEqual(ccsEntry.capabilities, {
    discover: true,
    launch: true,
    resume: true,
    models: false,
    history: false,
    approvals: false,
  });

  const ccsPluginDir = path.join(rootDir, "plugins/ccs");
  const ccsFakeBinDir = path.join(tmpHome, "ccs-fake-bin");
  fs.mkdirSync(ccsFakeBinDir, { recursive: true });
  const ccsInvocationLog = path.join(tmpHome, "ccs-invocations.jsonl");
  const fakeCcsScript = path.join(ccsFakeBinDir, "ccs");
  const fakeCcsBody = [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'const logPath = process.env.CCS_TEST_LOG;',
    'if (logPath) {',
    '  fs.appendFileSync(logPath, JSON.stringify({ args, noPreDispatch: process.env.CCS_NO_PRE_DISPATCH || null }) + "\\n");',
    '}',
    'if (args.includes("--version")) {',
    '  process.stdout.write("ccs 8.11.1-fake\\n");',
    '  process.exit(0);',
    '}',
    'const profile = args[0] || "";',
    'const pIdx = args.indexOf("-p");',
    'const prompt = pIdx >= 0 ? (args[pIdx + 1] || "") : "";',
    'const rIdx = args.indexOf("--resume");',
    'const resumeId = rIdx >= 0 ? (args[rIdx + 1] || "") : null;',
    'if (prompt.includes("SLEEP_FOR_CANCEL")) {',
    '  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cancel_sess_1" }) + "\\n");',
    '  const timer = setInterval(() => {}, 1000);',
    '  process.on("SIGTERM", () => { clearInterval(timer); process.exit(143); });',
    '  return;',
    '}',
    'if (prompt.includes("DELAY_NORMAL_EXIT")) {',
    '  const sessId = resumeId || ("native_" + profile + "_delayed");',
    '  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sessId }) + "\\n");',
    '  setTimeout(() => {',
    '    process.stdout.write(JSON.stringify({',
    '      type: "assistant",',
    '      message: { content: [{ type: "text", text: "profile=" + profile + ";resume=" + (resumeId || "new") + ";prompt=" + prompt }] }',
    '    }) + "\\n");',
    '    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: sessId, result: "done" }) + "\\n");',
    '    process.exit(0);',
    '  }, 350);',
    '  return;',
    '}',
    'const sessId = resumeId || ("native_" + profile + "_001");',
    'process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sessId }) + "\\n");',
    'process.stdout.write(JSON.stringify({',
    '  type: "assistant",',
    '  message: { content: [{ type: "text", text: "profile=" + profile + ";resume=" + (resumeId || "new") + ";prompt=" + prompt }] }',
    '}) + "\\n");',
    'process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: sessId, result: "done" }) + "\\n");',
  ].join("\n") + "\n";
  fs.writeFileSync(fakeCcsScript, fakeCcsBody, "utf8");
  fs.chmodSync(fakeCcsScript, 0o755);
  if (process.platform === "win32") {
    fs.writeFileSync(
      path.join(ccsFakeBinDir, "ccs.cmd"),
      `@echo off\r\n"${process.execPath}" "${fakeCcsScript}" %*\r\n`,
      "utf8",
    );
  }

  // 5a. Missing CLI check
  const ccsMissingCliHome = path.join(tmpHome, "ccs-missing-cli-home");
  fs.mkdirSync(ccsMissingCliHome, { recursive: true });
  const [ccsNoCliInit, ccsNoCliProbe, ccsNoCliDisc] = await callAdapter(
    ccsPluginDir,
    {
      HOME: ccsMissingCliHome,
      USERPROFILE: ccsMissingCliHome,
      PATH: "",
      CCS_BINARY: "",
      CCS_HOME: "",
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(ccsNoCliInit.protocolVersion, "1.0");
  assert.deepEqual(ccsNoCliInit.capabilities, ccsEntry.capabilities);
  assert.equal(ccsNoCliProbe.available, false);
  assert.ok(typeof ccsNoCliProbe.error === "string" && ccsNoCliProbe.error.length > 0);
  assert.deepEqual(ccsNoCliDisc.profiles, []);
  assert.deepEqual(ccsNoCliDisc.sessions, []);
  assert.equal(fs.existsSync(path.join(ccsMissingCliHome, ".ccs")), false);

  // 5b. Missing config check (CLI present, no ~/.ccs/)
  const ccsEmptyHome = path.join(tmpHome, "ccs-empty-home");
  fs.mkdirSync(ccsEmptyHome, { recursive: true });
  const ccsPathEnv = `${ccsFakeBinDir}${path.delimiter}${path.dirname(process.execPath)}`;
  const [ccsEmptyProbe, ccsEmptyDisc, ccsEmptyNewRaw] = await callAdapterRaw(
    ccsPluginDir,
    {
      HOME: ccsEmptyHome,
      USERPROFILE: ccsEmptyHome,
      PATH: ccsPathEnv,
      CCS_TEST_LOG: ccsInvocationLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["session/new", { cwd: ccsEmptyHome }],
    ],
  );
  assert.equal(ccsEmptyProbe.result?.available, true);
  assert.equal(ccsEmptyProbe.result?.version, "ccs 8.11.1-fake");
  assert.deepEqual(ccsEmptyDisc.result?.profiles, []);
  assert.equal(ccsEmptyNewRaw.error?.code, -32602);
  assert.equal(fs.existsSync(path.join(ccsEmptyHome, ".ccs")), false);

  // Verify probe set CCS_NO_PRE_DISPATCH=1 and discover did NOT spawn ccs
  const probeLogs = fs.readFileSync(ccsInvocationLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(probeLogs.length, 1);
  assert.deepEqual(probeLogs[0].args, ["--version"]);
  assert.equal(probeLogs[0].noPreDispatch, "1");

  // 5c. Populated config: account discovery (non-secret, non-mutating), dual-profile isolation, resume, rejection, cancel
  const ccsHome = path.join(tmpHome, "ccs-full-home");
  const ccsCfgDir = path.join(ccsHome, ".ccs");
  fs.mkdirSync(ccsCfgDir, { recursive: true });
  const configYamlPath = path.join(ccsCfgDir, "config.yaml");
  const profilesJsonPath = path.join(ccsCfgDir, "profiles.json");
  const configYamlContent = [
    "version: 2",
    "default: work",
    "accounts:",
    "  work:",
    '    created: "2026-10-01T00:00:00Z"',
    "    context_mode: isolated",
    '    oauth_token: "SECRET_SHOULD_NEVER_LEAK_YAML"',
    "  personal: {}",
    "profiles:",
    "  glm:",
    "    type: api",
    "    settings: ~/.ccs/glm.settings.json",
    "cliproxy:",
    "  variants:",
    "    myproxy:",
    "      provider: gemini",
  ].join("\n") + "\n";
  const profilesJsonContent = JSON.stringify(
    {
      default: "work",
      profiles: {
        work: {
          type: "account",
          created: "2026-10-01T00:00:00Z",
          api_key: "SECRET_SHOULD_NEVER_LEAK_JSON",
        },
        staging: {
          type: "account",
          created: "2026-10-02T00:00:00Z",
        },
      },
    },
    null,
    2,
  ) + "\n";
  fs.writeFileSync(configYamlPath, configYamlContent, "utf8");
  fs.writeFileSync(profilesJsonPath, profilesJsonContent, "utf8");
  fs.writeFileSync(ccsInvocationLog, "", "utf8");

  const ccsClient = createAdapterClient(ccsPluginDir, {
    HOME: ccsHome,
    USERPROFILE: ccsHome,
    PATH: ccsPathEnv,
    CCS_TEST_LOG: ccsInvocationLog,
  });
  try {
    const discResp = await ccsClient.rpc("agenthub/discover", {});
    assert.ok(!discResp.error);
    const discoveredNames = discResp.result.profiles.map((p) => p.name);
    assert.deepEqual(discoveredNames, ["personal", "staging", "work"]);
    const discSerialized = JSON.stringify(discResp.result);
    assert.equal(discSerialized.includes("SECRET_SHOULD_NEVER_LEAK"), false);
    assert.equal(discSerialized.includes("glm"), false);
    assert.equal(discSerialized.includes("myproxy"), false);
    // Discovery must not spawn ccs or mutate ~/.ccs/
    assert.equal(fs.readFileSync(ccsInvocationLog, "utf8"), "");
    assert.deepEqual(fs.readdirSync(ccsCfgDir).sort(), ["config.yaml", "profiles.json"]);
    assert.equal(fs.readFileSync(configYamlPath, "utf8"), configYamlContent);
    assert.equal(fs.readFileSync(profilesJsonPath, "utf8"), profilesJsonContent);

    // Reject settings and cliproxy profiles on session/new and session/load
    const settingsNew = await ccsClient.rpc("session/new", { cwd: ccsHome, _meta: { profile: "glm" } });
    assert.equal(settingsNew.error?.code, -32602);
    assert.match(settingsNew.error?.message || "", /settings/i);
    assert.match(settingsNew.error?.message || "", /account/i);

    const cliproxyVariantNew = await ccsClient.rpc("session/new", { cwd: ccsHome, _meta: { profile: "myproxy" } });
    assert.equal(cliproxyVariantNew.error?.code, -32602);
    assert.match(cliproxyVariantNew.error?.message || "", /cliproxy/i);

    const cliproxyBuiltinNew = await ccsClient.rpc("session/new", { cwd: ccsHome, _meta: { profile: "gemini" } });
    assert.equal(cliproxyBuiltinNew.error?.code, -32602);
    assert.match(cliproxyBuiltinNew.error?.message || "", /cliproxy/i);

    const settingsLoad = await ccsClient.rpc("session/load", { sessionId: "ccs_glm__sess1", cwd: ccsHome });
    assert.equal(settingsLoad.error?.code, -32602);
    const cliproxyLoad = await ccsClient.rpc("session/load", { sessionId: "ccs_myproxy__sess1", cwd: ccsHome });
    assert.equal(cliproxyLoad.error?.code, -32602);

    // Dual-profile isolation: work vs personal
    const workNew = await ccsClient.rpc("session/new", { cwd: ccsHome, _meta: { profile: "work" } });
    const personalNew = await ccsClient.rpc("session/new", { cwd: ccsHome, _meta: { profile: "personal" } });
    assert.ok(workNew.result?.sessionId?.startsWith("ccs_work__"));
    assert.ok(personalNew.result?.sessionId?.startsWith("ccs_personal__"));

    const workPrompt = await ccsClient.rpc("session/prompt", {
      sessionId: workNew.result.sessionId,
      prompt: [{ text: "hello work" }],
    });
    assert.equal(workPrompt.result?.stopReason, "end_turn");

    const personalPrompt = await ccsClient.rpc("session/prompt", {
      sessionId: personalNew.result.sessionId,
      prompt: [{ text: "hello personal" }],
    });
    assert.equal(personalPrompt.result?.stopReason, "end_turn");

    const workUpdates = ccsClient.notifications.filter(
      (n) => n.method === "session/update" && n.params?.sessionId === workNew.result.sessionId,
    );
    const personalUpdates = ccsClient.notifications.filter(
      (n) => n.method === "session/update" && n.params?.sessionId === personalNew.result.sessionId,
    );
    assert.ok(workUpdates.some((u) => u.params?.update?.content?.text?.includes("profile=work;resume=new;prompt=hello work")));
    assert.ok(
      personalUpdates.some((u) => u.params?.update?.content?.text?.includes("profile=personal;resume=new;prompt=hello personal")),
    );

    // Resume on owning profile works, cross-profile mismatch is rejected
    const resumeId = "ccs_work__existing_sess_42";
    const mismatchLoad = await ccsClient.rpc("session/load", {
      sessionId: resumeId,
      cwd: ccsHome,
      _meta: { profile: "personal" },
    });
    assert.equal(mismatchLoad.error?.code, -32602);
    assert.match(mismatchLoad.error?.message || "", /mismatch/i);

    const mismatchPrompt = await ccsClient.rpc("session/prompt", {
      sessionId: resumeId,
      prompt: [{ text: "leak check" }],
      _meta: { profile: "personal" },
    });
    assert.equal(mismatchPrompt.error?.code, -32602);
    assert.match(mismatchPrompt.error?.message || "", /mismatch/i);

    // Malformed / unsafe session IDs rejected
    for (const badId of [
      "ccs_../evil__abc",
      "ccs_work__../evil",
      "work__abc",
      "ccs_-flag__abc",
      "ccs_work__",
      "ccs___abc",
    ]) {
      const badLoad = await ccsClient.rpc("session/load", { sessionId: badId, cwd: ccsHome });
      assert.equal(badLoad.error?.code, -32602, `Expected -32602 for bad sessionId ${badId}`);
    }

    const validLoad = await ccsClient.rpc("session/load", { sessionId: resumeId, cwd: ccsHome });
    assert.equal(validLoad.result?.sessionId, resumeId);
    assert.equal(validLoad.result?.profile, "work");

    const resumedPrompt = await ccsClient.rpc("session/prompt", {
      sessionId: resumeId,
      prompt: [{ text: "continue work" }],
    });
    assert.equal(resumedPrompt.result?.stopReason, "end_turn");

    const spawnLogs = fs.readFileSync(ccsInvocationLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(spawnLogs.length, 3);
    assert.deepEqual(spawnLogs[0], {
      args: ["work", "-p", "hello work", "--output-format", "stream-json", "--verbose"],
      noPreDispatch: "1",
    });
    assert.deepEqual(spawnLogs[1], {
      args: ["personal", "-p", "hello personal", "--output-format", "stream-json", "--verbose"],
      noPreDispatch: "1",
    });
    assert.deepEqual(spawnLogs[2], {
      args: ["work", "--resume", "existing_sess_42", "-p", "continue work", "--output-format", "stream-json", "--verbose"],
      noPreDispatch: "1",
    });

    // session/cancel terminates in-flight child cleanly
    const cancelNew = await ccsClient.rpc("session/new", { cwd: ccsHome, _meta: { profile: "staging" } });
    const cancelSid = cancelNew.result.sessionId;
    const cancelPromptPromise = ccsClient.rpc("session/prompt", {
      sessionId: cancelSid,
      prompt: [{ text: "SLEEP_FOR_CANCEL" }],
    });
    await new Promise((r) => setTimeout(r, 150));
    const cancelAck = await ccsClient.rpc("session/cancel", { sessionId: cancelSid });
    assert.equal(cancelAck.result?.stopReason, "cancelled");
    const cancelledPrompt = await cancelPromptPromise;
    assert.equal(cancelledPrompt.result?.stopReason, "cancelled");

    // session/load during an in-flight prompt preserves the same state object so next turn succeeds
    const reloadNew = await ccsClient.rpc("session/new", { cwd: ccsHome, _meta: { profile: "work" } });
    const reloadSid = reloadNew.result.sessionId;
    const reloadFirstPromptPromise = ccsClient.rpc("session/prompt", {
      sessionId: reloadSid,
      prompt: [{ text: "DELAY_NORMAL_EXIT" }],
    });
    await new Promise((r) => setTimeout(r, 80));
    const midFlightLoad = await ccsClient.rpc("session/load", { sessionId: reloadSid, cwd: ccsHome });
    assert.ok(!midFlightLoad.error, `Unexpected error on mid-flight session/load: ${midFlightLoad.error?.message}`);
    assert.equal(midFlightLoad.result?.sessionId, reloadSid);
    const reloadFirstPrompt = await reloadFirstPromptPromise;
    assert.equal(reloadFirstPrompt.result?.stopReason, "end_turn");

    const reloadSecondPrompt = await ccsClient.rpc("session/prompt", {
      sessionId: reloadSid,
      prompt: [{ text: "after mid-flight load" }],
    });
    assert.ok(
      !reloadSecondPrompt.error,
      `Unexpected error on prompt after mid-flight load: ${reloadSecondPrompt.error?.message}`,
    );
    assert.equal(reloadSecondPrompt.result?.stopReason, "end_turn");
    const reloadUpdates = ccsClient.notifications.filter(
      (n) => n.method === "session/update" && n.params?.sessionId === reloadSid,
    );
    assert.ok(
      reloadUpdates.some((u) =>
        u.params?.update?.content?.text?.includes("profile=work;resume=native_work_delayed;prompt=after mid-flight load"),
      ),
    );

    // session/load during an in-flight prompt preserves cancel semantics and allows subsequent turns
    const reloadCancelNew = await ccsClient.rpc("session/new", { cwd: ccsHome, _meta: { profile: "staging" } });
    const reloadCancelSid = reloadCancelNew.result.sessionId;
    const reloadCancelPromptPromise = ccsClient.rpc("session/prompt", {
      sessionId: reloadCancelSid,
      prompt: [{ text: "SLEEP_FOR_CANCEL" }],
    });
    await new Promise((r) => setTimeout(r, 80));
    const midFlightCancelLoad = await ccsClient.rpc("session/load", { sessionId: reloadCancelSid, cwd: ccsHome });
    assert.ok(!midFlightCancelLoad.error);
    const midFlightCancelAck = await ccsClient.rpc("session/cancel", { sessionId: reloadCancelSid });
    assert.equal(midFlightCancelAck.result?.cancelled, true);
    assert.equal(midFlightCancelAck.result?.stopReason, "cancelled");
    const midFlightCancelledPrompt = await reloadCancelPromptPromise;
    assert.equal(midFlightCancelledPrompt.result?.stopReason, "cancelled");
    const postCancelPrompt = await ccsClient.rpc("session/prompt", {
      sessionId: reloadCancelSid,
      prompt: [{ text: "after reload and cancel" }],
    });
    assert.ok(!postCancelPrompt.error);
    assert.equal(postCancelPrompt.result?.stopReason, "end_turn");

    // Verify ~/.ccs/ still untouched after all operations
    assert.deepEqual(fs.readdirSync(ccsCfgDir).sort(), ["config.yaml", "profiles.json"]);
  } finally {
    ccsClient.close();
  }
  console.log("PASS: ccs ACP plugin isolated fake-CLI tests");
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
