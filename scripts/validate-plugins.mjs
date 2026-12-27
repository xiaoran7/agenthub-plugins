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

  // 5. JetBrains Junie ACP plugin fixture & Windows shim tests
  const junieEntry = registry.plugins.find((p) => p.id === "jetbrains_junie");
  assert.ok(junieEntry, "jetbrains_junie missing from registry.json");
  assert.equal(junieEntry.session_prefix, "junie_");
  assert.deepEqual(junieEntry.aliases, ["junie"]);
  assert.equal(junieEntry.category, "agent");
  assert.equal(junieEntry.min_runner_version, "2.8.0");
  assert.deepEqual(junieEntry.capabilities, {
    discover: false,
    launch: true,
    resume: false,
    models: true,
    history: false,
    approvals: true,
  });

  // 5a. Missing binary probe & empty models fallback
  const emptyJunieHome = path.join(tmpHome, "junie-empty-home");
  fs.mkdirSync(emptyJunieHome, { recursive: true });
  const [jMissingInit, jMissingProbe, jMissingModels] = await callAdapter(
    path.join(rootDir, "plugins/jetbrains-junie"),
    { HOME: emptyJunieHome, USERPROFILE: emptyJunieHome, PATH: "", JUNIE_BINARY: "" },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/models", {}],
    ],
  );
  assert.equal(jMissingInit.protocolVersion, "1.0");
  assert.equal(jMissingInit.agentCapabilities?.loadSession, false);
  assert.deepEqual(jMissingInit.capabilities, {
    discover: false,
    launch: true,
    resume: false,
    models: true,
    history: false,
    approvals: true,
  });
  assert.equal(jMissingProbe.available, false);
  assert.equal(jMissingProbe.binary_path, null);
  assert.equal(jMissingProbe.version, null);
  assert.ok(typeof jMissingProbe.error === "string" && jMissingProbe.error.length > 0);
  assert.deepEqual(jMissingModels.models, []);

  // 5b. Binary discovery checks (~/.local/share/junie/current and AppData/Roaming/npm/junie.cmd)
  const {
    discoverJunieBinary,
    resolveSpawnSpec: resolveJunieSpawn,
  } = await import(
    pathToFileURL(path.join(rootDir, "plugins/jetbrains-junie/adapter.mjs")).href
  );

  const managedHome = path.join(tmpHome, "junie-managed-home");
  const managedExe = path.join(
    managedHome,
    ".local",
    "share",
    "junie",
    "versions",
    "4327.12",
    "junie",
    "junie.exe",
  );
  fs.mkdirSync(path.dirname(managedExe), { recursive: true });
  fs.writeFileSync(managedExe, "fake-exe");
  fs.writeFileSync(path.join(managedHome, ".local", "share", "junie", "current"), "4327.12\n");
  assert.equal(
    discoverJunieBinary({ HOME: managedHome, USERPROFILE: managedHome, PATH: "" }, "win32"),
    managedExe,
  );

  const npmHome = path.join(tmpHome, "junie-npm-home");
  const npmJunieCmd = path.join(npmHome, "AppData", "Roaming", "npm", "junie.cmd");
  fs.mkdirSync(path.dirname(npmJunieCmd), { recursive: true });
  fs.writeFileSync(npmJunieCmd, "@ECHO off\r\n");
  assert.equal(
    discoverJunieBinary({ HOME: npmHome, USERPROFILE: npmHome, PATH: "" }, "win32"),
    npmJunieCmd,
  );

  // 5c. Isolated fake-CLI (IDE-off probe, ACP session lifecycle, models JSON & fallback)
  const junieHome = path.join(tmpHome, "junie-fake-home");
  const junieLocalBin = path.join(junieHome, ".local", "bin");
  fs.mkdirSync(junieLocalBin, { recursive: true });
  const fakeJunieScript = path.join(junieHome, "fake-junie.mjs");
  fs.writeFileSync(
    fakeJunieScript,
    `#!${process.execPath}
import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("4327.12\\n");
  process.exit(0);
}
if (args[0] === "list-models") {
  if (process.env.FAKE_JUNIE_MODELS_MODE === "invalid") {
    process.stdout.write("not-valid-json");
    process.exit(0);
  }
  if (process.env.FAKE_JUNIE_MODELS_MODE === "fail") {
    process.stderr.write("error");
    process.exit(1);
  }
  process.stdout.write(
    JSON.stringify({
      models: [
        { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic", context_window: 200000 },
        { id: "gpt-5", displayName: "GPT-5", provider: "openai" },
      ],
    }) + "\\n",
  );
  process.exit(0);
}
if (args[0] === "--acp" && args[1] === "true") {
  if (args.includes("--trust-project") || args.includes("--brave") || process.env.JUNIE_TRUST_PROJECT === "true") {
    process.exit(2);
  }
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  let turnCount = 0;
  let pendingPerm = null;
  let inflightCancelPromptId = null;

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    const msg = JSON.parse(trimmed);

    if (msg.id !== undefined && msg.method === undefined) {
      if (pendingPerm && msg.id === pendingPerm.permReqId) {
        const { promptId, sessionId } = pendingPerm;
        pendingPerm = null;
        const chosen = msg.result?.outcome?.optionId || "none";
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "approved:" + chosen } },
          },
        });
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn", turn: turnCount, approval: chosen } });
      }
      return;
    }

    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-junie", version: "4327.12" } } });
      return;
    }
    if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "native_42",
          echoCwd: msg.params?.cwd,
          echoMcpCount: Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers.length : -1,
        },
      });
      return;
    }
    if (msg.method === "session/prompt") {
      const sid = msg.params?.sessionId;
      if (sid !== "native_42") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unexpected sessionId: " + sid } });
        return;
      }
      turnCount += 1;
      const text = msg.params?.prompt?.[0]?.text || "";
      if (text === "wait-for-cancel") {
        inflightCancelPromptId = msg.id;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } },
          },
        });
        return;
      }
      if (turnCount === 1) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn1-chunk" } },
          },
        });
        pendingPerm = { permReqId: 99, promptId: msg.id, sessionId: sid };
        send({
          jsonrpc: "2.0",
          id: 99,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc_1", title: "Run shell command" },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
        return;
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn2-chunk:" + text } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", turn: turnCount } });
      return;
    }
    if (msg.method === "session/cancel") {
      if (msg.params?.sessionId === "native_42" && inflightCancelPromptId !== null) {
        const pid = inflightCancelPromptId;
        inflightCancelPromptId = null;
        send({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled", cancelledNativeId: msg.params.sessionId } });
      }
      return;
    }
  });
} else {
  process.exit(1);
}
`,
    "utf8",
  );
  fs.chmodSync(fakeJunieScript, 0o755);

  let fakeJunieBin = path.join(junieLocalBin, "junie");
  if (process.platform === "win32") {
    fakeJunieBin = path.join(junieLocalBin, "junie.cmd");
    fs.writeFileSync(
      fakeJunieBin,
      `@ECHO off\r\n"${process.execPath}" "${fakeJunieScript}" %*\r\n`,
    );
  } else {
    fs.copyFileSync(fakeJunieScript, fakeJunieBin);
    fs.chmodSync(fakeJunieBin, 0o755);
  }

  // Probe (IDE-off) & models JSON parsing
  const [jProbe, jModels] = await callAdapter(
    path.join(rootDir, "plugins/jetbrains-junie"),
    { HOME: junieHome, USERPROFILE: junieHome, PATH: "", JUNIE_BINARY: "" },
    [
      ["agenthub/probe", {}],
      ["agenthub/models", {}],
    ],
  );
  assert.equal(jProbe.available, true);
  assert.equal(jProbe.binary_path, fakeJunieBin);
  assert.equal(jProbe.version, "4327.12");
  assert.equal(jProbe.error, null);
  assert.equal(jModels.models.length, 2);
  assert.equal(jModels.models[0].id, "claude-sonnet-4-5");
  assert.equal(jModels.models[0].context_window_tokens, 200000);
  assert.equal(jModels.models[1].id, "gpt-5");
  assert.equal(jModels.models[1].display_name, "GPT-5");

  // Models defensive fallback on invalid JSON and non-zero exit
  const [jModelsInvalid] = await callAdapter(
    path.join(rootDir, "plugins/jetbrains-junie"),
    { HOME: junieHome, USERPROFILE: junieHome, PATH: "", JUNIE_BINARY: "", FAKE_JUNIE_MODELS_MODE: "invalid" },
    [["agenthub/models", {}]],
  );
  assert.deepEqual(jModelsInvalid.models, []);
  const [jModelsFail] = await callAdapter(
    path.join(rootDir, "plugins/jetbrains-junie"),
    { HOME: junieHome, USERPROFILE: junieHome, PATH: "", JUNIE_BINARY: "", FAKE_JUNIE_MODELS_MODE: "fail" },
    [["agenthub/models", {}]],
  );
  assert.deepEqual(jModelsFail.models, []);

  // Full interactive ACP lifecycle: session/new cwd, 2-turn session/prompt, session/update, bidirectional session/request_permission, session/cancel
  const junieManifest = JSON.parse(
    fs.readFileSync(path.join(rootDir, "plugins/jetbrains-junie/plugin.json"), "utf8"),
  );
  const junieChild = spawn(process.execPath, junieManifest.runtime.args, {
    cwd: path.join(rootDir, "plugins/jetbrains-junie"),
    env: { ...process.env, HOME: junieHome, USERPROFILE: junieHome, PATH: "", JUNIE_BINARY: fakeJunieBin },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const jRl = readline.createInterface({ input: junieChild.stdout, crlfDelay: Infinity });
    const jPending = new Map();
    const jUpdates = [];
    const jPermRequests = [];
    let jNextId = 1;

    jRl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.method === "session/update") {
        jUpdates.push(msg.params);
        return;
      }
      if (msg.method === "session/request_permission") {
        jPermRequests.push(msg);
        junieChild.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: { outcome: "selected", optionId: "allow_once" } },
          }) + "\n",
        );
        return;
      }
      if (msg.id !== undefined && jPending.has(msg.id)) {
        const p = jPending.get(msg.id);
        jPending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    });

    const jRpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = jNextId++;
        jPending.set(id, { resolve, reject });
        junieChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const projRoot = path.join(tmpHome, "junie-project-root");
    fs.mkdirSync(projRoot, { recursive: true });

    const newRes = await jRpc("session/new", { cwd: projRoot, mcpServers: [] });
    assert.equal(newRes.sessionId, "junie_native_42");
    assert.equal(newRes.echoCwd, projRoot);
    assert.equal(newRes.echoMcpCount, 0);

    const turn1Res = await jRpc("session/prompt", {
      sessionId: "junie_native_42",
      prompt: [{ type: "text", text: "first turn" }],
    });
    assert.equal(turn1Res.stopReason, "end_turn");
    assert.equal(turn1Res.turn, 1);
    assert.equal(turn1Res.approval, "allow_once");
    assert.equal(jPermRequests.length, 1);
    assert.equal(jPermRequests[0].params.sessionId, "junie_native_42");
    assert.notEqual(jPermRequests[0].id, 99);
    assert.ok(String(jPermRequests[0].id).startsWith("junieperm_"));

    const turn2Res = await jRpc("session/prompt", {
      sessionId: "junie_native_42",
      prompt: [{ type: "text", text: "second turn" }],
    });
    assert.equal(turn2Res.stopReason, "end_turn");
    assert.equal(turn2Res.turn, 2);

    assert.ok(jUpdates.length >= 3);
    assert.ok(jUpdates.every((u) => u.sessionId === "junie_native_42"));
    assert.ok(jUpdates.some((u) => u.update?.content?.text === "turn1-chunk"));
    assert.ok(jUpdates.some((u) => u.update?.content?.text === "approved:allow_once"));
    assert.ok(jUpdates.some((u) => u.update?.content?.text === "turn2-chunk:second turn"));

    // In-flight prompt + session/cancel
    const cancelPromptPromise = jRpc("session/prompt", {
      sessionId: "junie_native_42",
      prompt: [{ type: "text", text: "wait-for-cancel" }],
    });
    await new Promise((r) => setTimeout(r, 80));
    junieChild.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "junie_native_42" },
      }) + "\n",
    );
    const cancelRes = await cancelPromptPromise;
    assert.equal(cancelRes.stopReason, "cancelled");
    assert.equal(cancelRes.cancelledNativeId, "native_42");
  } finally {
    junieChild.kill();
  }

  // 5d. Windows junie.bat + npm junie.cmd shim resolution with metacharacter rejection
  const junieShimDir = path.join(tmpHome, "junie-win-shims");
  const junieJsDir = path.join(junieShimDir, "node_modules", "@jetbrains", "junie", "dist");
  fs.mkdirSync(junieJsDir, { recursive: true });
  const junieJsTarget = path.join(junieJsDir, "index.js");
  fs.writeFileSync(junieJsTarget, "console.log('4327.12');\n");
  const junieNpmCmd = path.join(junieShimDir, "junie.cmd");
  fs.writeFileSync(
    junieNpmCmd,
    '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@jetbrains\\junie\\dist\\index.js" %*\r\n',
  );
  const junieResolvedNpm = resolveJunieSpawn(junieNpmCmd, ["--acp", "true"], "win32");
  assert.equal(junieResolvedNpm.command, process.execPath);
  assert.deepEqual(junieResolvedNpm.args, [junieJsTarget, "--acp", "true"]);
  assert.equal(junieResolvedNpm.options.shell, undefined);
  assert.equal(junieResolvedNpm.options.windowsHide, true);

  const junieBat = path.join(junieShimDir, "junie.bat");
  fs.writeFileSync(
    junieBat,
    '@echo off\r\n"%USERPROFILE%\\.local\\share\\junie\\versions\\4327.12\\junie\\junie.exe" %*\r\n',
  );
  const junieResolvedBat = resolveJunieSpawn(junieBat, ["--acp", "true"], "win32");
  assert.equal(junieResolvedBat.command, junieBat);
  assert.deepEqual(junieResolvedBat.args, ["--acp", "true"]);
  assert.equal(junieResolvedBat.options.shell, true);
  assert.equal(junieResolvedBat.options.windowsHide, true);
  assert.throws(() => resolveJunieSpawn(junieBat, ["--acp", "true&calc"], "win32"));
  assert.throws(() => resolveJunieSpawn(junieBat, ["--version|whoami"], "win32"));
  assert.throws(() => resolveJunieSpawn(junieBat, ["--version\ncalc"], "win32"));

  // 5e. Concurrent cold-start session/new shares a single initialize handshake and cleans up on failure/exit
  const slowInitFixtureScript = path.join(junieHome, "fake-junie-slow-init.mjs");
  fs.writeFileSync(
    slowInitFixtureScript,
    `#!${process.execPath}
import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] !== "--acp" || args[1] !== "true") {
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let initAttempts = 0;
let initInFlight = false;
let initialized = false;
let sessionSeq = 0;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  if (msg.method === "initialize") {
    if (initInFlight || initialized) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "duplicate initialize" } });
      return;
    }
    initAttempts += 1;
    initInFlight = true;
    const failOnce = process.env.FAKE_JUNIE_FAIL_INIT_ONCE === "1" && initAttempts === 1;
    const delayMs = failOnce ? 50 : 150;
    setTimeout(() => {
      initInFlight = false;
      if (failOnce) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "transient_init_failure" } });
        return;
      }
      initialized = true;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "1.0", agentInfo: { name: "fake-junie-slow", version: "4327.12" } },
      });
    }, delayMs);
    return;
  }

  if (msg.method === "session/new") {
    if (!initialized) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "not initialized" } });
      return;
    }
    if (msg.params?.cwd === "__trigger_exit__") {
      process.exit(1);
    }
    sessionSeq += 1;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "concurrent_" + sessionSeq,
        initAttempts,
        pid: process.pid,
      },
    });
  }
});
`,
    "utf8",
  );
  fs.chmodSync(slowInitFixtureScript, 0o755);

  let slowInitFixtureBin = slowInitFixtureScript;
  if (process.platform === "win32") {
    slowInitFixtureBin = path.join(junieHome, "fake-junie-slow-init.cmd");
    fs.writeFileSync(
      slowInitFixtureBin,
      `@ECHO off\r\n"${process.execPath}" "${slowInitFixtureScript}" %*\r\n`,
    );
  }

  const spawnSlowJunieAdapter = (extraEnv = {}) => {
    const proc = spawn(process.execPath, junieManifest.runtime.args, {
      cwd: path.join(rootDir, "plugins/jetbrains-junie"),
      env: {
        ...process.env,
        HOME: junieHome,
        USERPROFILE: junieHome,
        PATH: "",
        JUNIE_BINARY: slowInitFixtureBin,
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
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    });
    const rpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    return { proc, rpc };
  };

  // 5e-1: Two concurrent session/new on cold start -> single initialize, distinct sessionIds
  const concurrentAdapter = spawnSlowJunieAdapter();
  try {
    const [r1, r2] = await Promise.all([
      concurrentAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
      concurrentAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
    ]);
    assert.equal(r1.initAttempts, 1);
    assert.equal(r2.initAttempts, 1);
    assert.equal(r1.pid, r2.pid);
    assert.ok(r1.sessionId.startsWith("junie_"));
    assert.ok(r2.sessionId.startsWith("junie_"));
    assert.notEqual(r1.sessionId, r2.sessionId);

    // Trigger child exit, then verify fresh child spawns and re-initializes cleanly
    await assert.rejects(
      () => concurrentAdapter.rpc("session/new", { cwd: "__trigger_exit__", mcpServers: [] }),
      /junie_acp_exited/,
    );
    const [r3, r4] = await Promise.all([
      concurrentAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
      concurrentAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
    ]);
    assert.equal(r3.initAttempts, 1);
    assert.equal(r4.initAttempts, 1);
    assert.notEqual(r3.pid, r1.pid);
    assert.equal(r3.pid, r4.pid);
    assert.notEqual(r3.sessionId, r4.sessionId);
  } finally {
    concurrentAdapter.proc.kill();
  }

  // 5e-2: Failed initialize cleans up shared promise so subsequent concurrent retries succeed
  const retryAdapter = spawnSlowJunieAdapter({ FAKE_JUNIE_FAIL_INIT_ONCE: "1" });
  try {
    const firstAttempt = await Promise.allSettled([
      retryAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
      retryAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
    ]);
    assert.equal(firstAttempt[0].status, "rejected");
    assert.equal(firstAttempt[1].status, "rejected");
    assert.match(firstAttempt[0].reason.message, /transient_init_failure/);
    assert.match(firstAttempt[1].reason.message, /transient_init_failure/);

    const [retry1, retry2] = await Promise.all([
      retryAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
      retryAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
    ]);
    assert.equal(retry1.initAttempts, 2);
    assert.equal(retry2.initAttempts, 2);
    assert.ok(retry1.sessionId.startsWith("junie_"));
    assert.ok(retry2.sessionId.startsWith("junie_"));
    assert.notEqual(retry1.sessionId, retry2.sessionId);
  } finally {
    retryAdapter.proc.kill();
  }

  // 5f. Immediate same-batch session/prompt + session/cancel, in-flight cancel, and next-turn recovery
  const cancelRaceFixtureScript = path.join(junieHome, "fake-junie-cancel-race.mjs");
  fs.writeFileSync(
    cancelRaceFixtureScript,
    `#!${process.execPath}
import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] !== "--acp" || args[1] !== "true") {
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const receivedEvents = [];
const receivedPrompts = [];
let activePrompt = null;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "1.0", agentInfo: { name: "fake-junie-cancel", version: "4327.12" } },
    });
    return;
  }

  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "cancel_native_1" },
    });
    return;
  }

  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text || "";
    receivedPrompts.push(text);
    receivedEvents.push("prompt:" + text);
    if (text === "inflight-cancel") {
      const timer = setTimeout(() => {
        if (activePrompt && activePrompt.id === msg.id) {
          activePrompt = null;
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", text } });
        }
      }, 500);
      activePrompt = { id: msg.id, sessionId: msg.params?.sessionId, timer };
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        text,
        receivedPrompts: [...receivedPrompts],
        receivedEvents: [...receivedEvents],
      },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = msg.params?.sessionId || "";
    receivedEvents.push("cancel:" + sid);
    if (activePrompt && activePrompt.sessionId === sid) {
      clearTimeout(activePrompt.timer);
      const pid = activePrompt.id;
      activePrompt = null;
      send({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled", cancelledNativeId: sid } });
    }
    return;
  }
});
`,
    "utf8",
  );
  fs.chmodSync(cancelRaceFixtureScript, 0o755);

  let cancelRaceFixtureBin = cancelRaceFixtureScript;
  if (process.platform === "win32") {
    cancelRaceFixtureBin = path.join(junieHome, "fake-junie-cancel-race.cmd");
    fs.writeFileSync(
      cancelRaceFixtureBin,
      `@ECHO off\r\n"${process.execPath}" "${cancelRaceFixtureScript}" %*\r\n`,
    );
  }

  const cancelRaceChild = spawn(process.execPath, junieManifest.runtime.args, {
    cwd: path.join(rootDir, "plugins/jetbrains-junie"),
    env: {
      ...process.env,
      HOME: junieHome,
      USERPROFILE: junieHome,
      PATH: "",
      JUNIE_BINARY: cancelRaceFixtureBin,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const crRl = readline.createInterface({ input: cancelRaceChild.stdout, crlfDelay: Infinity });
    const crPending = new Map();
    let crNextId = 1;
    crRl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && crPending.has(msg.id)) {
        const p = crPending.get(msg.id);
        crPending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    });
    const crRpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = crNextId++;
        crPending.set(id, { resolve, reject });
        cancelRaceChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const crSession = await crRpc("session/new", { cwd: junieHome, mcpServers: [] });
    assert.equal(crSession.sessionId, "junie_cancel_native_1");

    // 5f-1: Same-batch two lines (session/prompt + notification session/cancel) in one stdin.write
    const batchPromptId = crNextId++;
    const batchPromptPromise = new Promise((resolve, reject) => {
      crPending.set(batchPromptId, { resolve, reject });
    });
    cancelRaceChild.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: batchPromptId,
        method: "session/prompt",
        params: {
          sessionId: crSession.sessionId,
          prompt: [{ type: "text", text: "same-batch-cancel" }],
        },
      }) +
        "\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: crSession.sessionId },
        }) +
        "\n",
    );
    const batchCancelRes = await batchPromptPromise;
    assert.equal(batchCancelRes.stopReason, "cancelled");

    // 5f-2: In-flight cancel (75ms after prompt) forwards session/cancel to CLI and settles cancelled
    const inflightPromise = crRpc("session/prompt", {
      sessionId: crSession.sessionId,
      prompt: [{ type: "text", text: "inflight-cancel" }],
    });
    await new Promise((r) => setTimeout(r, 75));
    cancelRaceChild.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: crSession.sessionId },
      }) + "\n",
    );
    const inflightCancelRes = await inflightPromise;
    assert.equal(inflightCancelRes.stopReason, "cancelled");
    assert.equal(inflightCancelRes.cancelledNativeId, "cancel_native_1");

    // 5f-3: Subsequent turn runs normally and confirms same-batch cancelled prompt was never dispatched
    const nextTurnRes = await crRpc("session/prompt", {
      sessionId: crSession.sessionId,
      prompt: [{ type: "text", text: "after-cancel-turn" }],
    });
    assert.equal(nextTurnRes.stopReason, "end_turn");
    assert.equal(nextTurnRes.text, "after-cancel-turn");
    assert.deepEqual(nextTurnRes.receivedPrompts, ["inflight-cancel", "after-cancel-turn"]);
    assert.deepEqual(nextTurnRes.receivedEvents, [
      "prompt:inflight-cancel",
      "cancel:cancel_native_1",
      "prompt:after-cancel-turn",
    ]);
  } finally {
    cancelRaceChild.kill();
  }

  console.log("PASS: jetbrains_junie ACP plugin fixture & Windows shim tests");
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
