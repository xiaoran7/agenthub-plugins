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
  const { resolveSpawnSpec: resolveOpenClawSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/openclaw/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveOpenClawSpawn]) {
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

  // 5. OpenClaw local ACP bridge plugin isolated fake-CLI fixture tests
  const openclawEntry = registry.plugins.find((p) => p.id === "openclaw");
  assert.ok(openclawEntry, "openclaw plugin must be present in registry.json");
  assert.equal(openclawEntry.session_prefix, "openclaw_");
  assert.equal(openclawEntry.capabilities?.discover, true);
  assert.equal(openclawEntry.capabilities?.launch, true);
  assert.equal(openclawEntry.capabilities?.resume, true);
  assert.equal(openclawEntry.capabilities?.models, false);
  assert.equal(openclawEntry.capabilities?.history, false);
  assert.equal(openclawEntry.capabilities?.approvals, true);

  const openclawDir = path.join(rootDir, "plugins/openclaw");
  const fakeOcScript = path.join(tmpHome, "fake-openclaw.mjs");
  const fakeOcSpawnCountFile = path.join(tmpHome, "fake-openclaw-spawns.txt");
  const fakeOcPromptLogFile = path.join(tmpHome, "fake-openclaw-prompts.jsonl");
  fs.writeFileSync(
    fakeOcScript,
    `import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
if (process.env.OPENCLAW_HIDE_BANNER !== "1" || process.env.OPENCLAW_SUPPRESS_NOTES !== "1") {
  process.stderr.write("Missing OPENCLAW_HIDE_BANNER=1 or OPENCLAW_SUPPRESS_NOTES=1\\n");
  process.exit(2);
}

if (args.includes("--version")) {
  process.stdout.write("openclaw 2026.12.21\\n");
  process.exit(0);
}

if (args[0] !== "acp") {
  process.stderr.write("Unexpected subcommand: " + args.join(" ") + "\\n");
  process.exit(2);
}

const countFile = process.env.FAKE_OC_SPAWN_COUNT_FILE;
if (countFile) {
  const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim() || "0") : 0;
  fs.writeFileSync(countFile, String(prev + 1), "utf8");
}

const mode = process.env.FAKE_OC_MODE || "online";
if (mode === "offline") {
  const rlOff = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rlOff.on("line", () => {
    process.stderr.write("SYNTHETIC_PRE_INIT_STDERR_MARKER /home/fixture/sample.log\\n");
    process.stderr.write("Gateway offline: ECONNREFUSED 127.0.0.1:18789\\n");
    process.exit(1);
  });
  setTimeout(() => {
    process.stderr.write("SYNTHETIC_PRE_INIT_STDERR_MARKER /home/fixture/sample.log\\n");
    process.exit(1);
  }, 1500);
} else {
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let nextServerReqId = 100;
const pendingPermissions = new Map();
const activeCancellable = new Map();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingPermissions.get(String(msg.id));
    if (resolver) {
      pendingPermissions.delete(String(msg.id));
      resolver(msg);
    }
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = msg.params?.sessionId;
    const cancelFn = activeCancellable.get(sid);
    if (cancelFn) {
      activeCancellable.delete(sid);
      cancelFn(sid);
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    write({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params.protocolVersion ?? 1,
        agentInfo: { name: "openclaw-acp-fake", version: "2026.12.21" },
      },
    });
    return;
  }

  if (method === "session/list") {
    if (!path.isAbsolute(String(params.cwd || ""))) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "cwd must be absolute" } });
      return;
    }
    write({
      jsonrpc: "2.0",
      id,
      result: {
        sessions: [
          {
            sessionId: "oc_native_1",
            cwd: params.cwd,
            title: "Existing OpenClaw Session",
            updatedAt: "2026-12-21T10:00:00.000Z",
          },
        ],
      },
    });
    return;
  }

  if (method === "session/new" || method === "session/load" || method === "session/resume") {
    if (!path.isAbsolute(String(params.cwd || ""))) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "cwd must be absolute" } });
      return;
    }
    if (!Array.isArray(params.mcpServers) || params.mcpServers.length !== 0) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "mcpServers must be empty" } });
      return;
    }
    const nativeSid = method === "session/new" ? "oc_sess_42" : String(params.sessionId || "");
    if (nativeSid.startsWith("openclaw_")) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "sessionId must not include openclaw_ prefix" } });
      return;
    }
    write({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: nativeSid,
        cwd: params.cwd,
        echoMeta: params._meta ?? null,
      },
    });
    return;
  }

  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    if (sid.startsWith("openclaw_")) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "sessionId must not include openclaw_ prefix" } });
      return;
    }
    const text = Array.isArray(params.prompt) ? String(params.prompt[0]?.text || "") : "";
    const promptLogFile = process.env.FAKE_OC_PROMPT_LOG_FILE;
    if (promptLogFile) {
      fs.appendFileSync(promptLogFile, JSON.stringify({ sessionId: sid, text }) + "\\n", "utf8");
    }

    if (text === "turn1-approval") {
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn 1 start" } },
        },
      });
      const permId = nextServerReqId++;
      pendingPermissions.set(String(permId), (reply) => {
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Approved: " + String(reply.result?.outcome?.optionId || "") },
            },
          },
        });
        write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", approvalOutcome: reply.result } });
      });
      write({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { title: "Run shell command", toolCallId: "tc_1" },
          options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
        },
      });
      return;
    }

    if (text === "turn2-cancel") {
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn 2 streaming..." } },
        },
      });
      activeCancellable.set(sid, (cancelledSid) => {
        write({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", cancelledSid } });
      });
      return;
    }

    if (text === "trigger-midrun-exit") {
      process.stderr.write("SYNTHETIC_MIDRUN_STDERR_MARKER /home/fixture/runtime-secret.log\\n");
      process.exit(1);
      return;
    }

    if (text === "trigger-disconnect") {
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "[OpenClaw interruption] Gateway connection lost" },
          },
        },
      });
      write({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "Gateway disconnected: local gateway closed (1006)" },
      });
      setTimeout(() => process.exit(1), 20);
      return;
    }

    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Echo: " + text } },
      },
    });
    write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method: " + method } });
});
}
`,
    "utf8",
  );

  const fakeOcBin = path.join(
    tmpHome,
    process.platform === "win32" ? "fake-openclaw.cmd" : "fake-openclaw",
  );
  if (process.platform === "win32") {
    fs.writeFileSync(
      fakeOcBin,
      `@echo off\r\n"${process.execPath}" "${fakeOcScript}" %*\r\n`,
      "utf8",
    );
  } else {
    fs.writeFileSync(
      fakeOcBin,
      `#!/bin/sh\nexec "${process.execPath}" "${fakeOcScript}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(fakeOcBin, 0o755);
  }

  // 5a. Missing CLI probe and graceful offline discovery
  const [ocMissingInit, ocMissingProbe, ocMissingDisc] = await callAdapter(
    openclawDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      OPENCLAW_BINARY: path.join(tmpHome, "does-not-exist-openclaw"),
    },
    [
      ["initialize", { protocolVersion: 1 }],
      ["agenthub/probe", {}],
      ["agenthub/discover", { cwd: "." }],
    ],
  );
  assert.equal(ocMissingInit.protocolVersion, 1);
  assert.equal(ocMissingInit.capabilities?.models, false);
  assert.equal(ocMissingInit.capabilities?.history, false);
  assert.equal(ocMissingProbe.available, false);
  assert.equal(ocMissingProbe.binary_path, null);
  assert.equal(ocMissingProbe.version, null);
  assert.ok(typeof ocMissingProbe.error === "string" && ocMissingProbe.error.length > 0);
  assert.deepEqual(ocMissingDisc.sessions, []);

  // 5b. Gateway-offline startup diagnostics (sanitized: no raw stderr or local paths) & graceful offline discovery
  const [ocOffProbe, ocOffDisc, ocOffList, ocOffNew] = await callAdapterRaw(
    openclawDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCLAW_BINARY: fakeOcBin,
      FAKE_OC_MODE: "offline",
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", { cwd: "." }],
      ["session/list", { cwd: "." }],
      ["session/new", { cwd: ".", mcpServers: [] }],
    ],
  );
  assert.equal(ocOffProbe.result?.available, true);
  assert.equal(ocOffProbe.result?.binary_path, fakeOcBin);
  assert.equal(ocOffProbe.result?.version, "openclaw 2026.12.21");
  assert.deepEqual(ocOffDisc.result?.sessions, []);
  for (const [label, resp] of [
    ["session/list", ocOffList],
    ["session/new", ocOffNew],
  ]) {
    assert.ok(resp.error, `${label} should fail when Gateway is offline`);
    assert.match(resp.error.message, /^openclaw_acp_startup_failed:/);
    assert.match(resp.error.message, /exit code 1 before initialize/i);
    assert.match(resp.error.message, /local OpenClaw Gateway is running/i);
    const serialized = JSON.stringify(resp);
    assert.ok(
      !serialized.includes("SYNTHETIC_PRE_INIT_STDERR_MARKER"),
      `${label} must not leak raw child stderr marker`,
    );
    assert.ok(
      !serialized.includes("/home/fixture/sample.log"),
      `${label} must not leak raw local path from child stderr`,
    );
    assert.ok(
      !serialized.includes("ECONNREFUSED"),
      `${label} must not leak raw stderr text`,
    );
  }

  // 5b2. Spawn error sanitization (non-executable binary on POSIX must not leak local binary path)
  if (process.platform !== "win32") {
    const nonExecBin = path.join(tmpHome, "non-exec-openclaw-fixture");
    fs.writeFileSync(nonExecBin, "#!/bin/sh\nexit 0\n", "utf8");
    fs.chmodSync(nonExecBin, 0o644);
    const [ocSpawnErrList] = await callAdapterRaw(
      openclawDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        OPENCLAW_BINARY: nonExecBin,
      },
      [["session/list", { cwd: "." }]],
    );
    assert.ok(ocSpawnErrList.error, "non-executable binary should fail with spawn error");
    assert.match(ocSpawnErrList.error.message, /^openclaw_acp_spawn_error \(EACCES\):/);
    assert.match(ocSpawnErrList.error.message, /local OpenClaw Gateway is running/i);
    const serializedSpawnErr = JSON.stringify(ocSpawnErrList);
    assert.ok(
      !serializedSpawnErr.includes(nonExecBin) && !serializedSpawnErr.includes("non-exec-openclaw-fixture"),
      "spawn error response must not leak local binary path",
    );
  }

  // 5c. Interactive session: discovery, normalization, two-turn streaming, approval, cancel, disconnect & respawn
  async function withOpenClawSession(envOverrides, fn) {
    const manifest = JSON.parse(fs.readFileSync(path.join(openclawDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: openclawDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const updates = [];
    const permissionRequests = [];
    let onPermission = null;
    let onUpdate = null;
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
      if (msg.method === "session/update") {
        updates.push(msg.params);
        if (onUpdate) onUpdate(msg.params);
        return;
      }
      if (msg.method === "session/request_permission") {
        permissionRequests.push(msg);
        if (onPermission) {
          const reply = onPermission(msg);
          if (reply !== undefined) {
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: reply }) + "\n");
          }
        }
      }
    });

    const rpcRaw = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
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
    const writeBatch = (items) => {
      const promises = [];
      const lines = [];
      for (const item of items) {
        if (item.request) {
          const id = nextId++;
          promises.push(
            new Promise((resolve) => {
              pending.set(id, { resolve });
            }),
          );
          lines.push(
            JSON.stringify({ jsonrpc: "2.0", id, method: item.method, params: item.params ?? {} }),
          );
        } else {
          lines.push(
            JSON.stringify({ jsonrpc: "2.0", method: item.method, params: item.params ?? {} }),
          );
        }
      }
      child.stdin.write(lines.join("\n") + "\n");
      return promises;
    };

    try {
      return await fn({
        rpc,
        rpcRaw,
        notify,
        writeBatch,
        updates,
        permissionRequests,
        setOnPermission(handler) {
          onPermission = handler;
        },
        setOnUpdate(handler) {
          onUpdate = handler;
        },
      });
    } finally {
      child.kill();
    }
  }

  await withOpenClawSession(
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCLAW_BINARY: fakeOcBin,
      FAKE_OC_MODE: "online",
      FAKE_OC_SPAWN_COUNT_FILE: fakeOcSpawnCountFile,
      FAKE_OC_PROMPT_LOG_FILE: fakeOcPromptLogFile,
    },
    async ({
      rpc,
      rpcRaw,
      notify,
      writeBatch,
      updates,
      permissionRequests,
      setOnPermission,
      setOnUpdate,
    }) => {
      // Online discovery with relative cwd
      const disc = await rpc("agenthub/discover", { cwd: "." });
      assert.equal(disc.sessions.length, 1);
      assert.equal(disc.sessions[0].id, "openclaw_oc_native_1");
      assert.equal(disc.sessions[0].title, "Existing OpenClaw Session");
      assert.ok(path.isAbsolute(disc.sessions[0].cwd));

      // session/new with relative cwd, non-empty mcpServers (must be forced to []), and explicit _meta routing
      const created = await rpc("session/new", {
        cwd: ".",
        mcpServers: [{ name: "should-be-stripped" }],
        _meta: {
          sessionKey: "custom-key",
          sessionLabel: "Custom Label",
          resetSession: true,
          requireExisting: false,
        },
      });
      assert.equal(created.sessionId, "openclaw_oc_sess_42");
      assert.ok(path.isAbsolute(created.cwd));
      assert.deepEqual(created.echoMeta, {
        sessionKey: "custom-key",
        sessionLabel: "Custom Label",
        resetSession: true,
        requireExisting: false,
      });

      // Turn 1: streaming + bidirectional session/request_permission round-trip
      setOnPermission((req) => {
        assert.equal(req.params.sessionId, "openclaw_oc_sess_42");
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      });
      const turn1 = await rpc("session/prompt", {
        sessionId: "openclaw_oc_sess_42",
        prompt: [{ type: "text", text: "turn1-approval" }],
      });
      assert.equal(turn1.stopReason, "end_turn");
      assert.equal(permissionRequests.length, 1);
      assert.ok(
        updates.some(
          (u) =>
            u.sessionId === "openclaw_oc_sess_42" &&
            u.update?.content?.text === "Approved: allow_once",
        ),
      );

      // Turn 2: streaming + in-flight session/cancel
      let cancelSent = false;
      setOnUpdate((u) => {
        if (!cancelSent && u.update?.content?.text === "Turn 2 streaming...") {
          cancelSent = true;
          notify("session/cancel", { sessionId: "openclaw_oc_sess_42" });
        }
      });
      const turn2 = await rpc("session/prompt", {
        sessionId: "openclaw_oc_sess_42",
        prompt: [{ type: "text", text: "turn2-cancel" }],
      });
      assert.equal(turn2.stopReason, "cancelled");
      assert.equal(turn2.cancelledSid, "oc_sess_42");
      setOnUpdate(null);

      // Same-batch immediate cancel: session/prompt + notification session/cancel in a single stdin.write
      const [sameBatchRespPromise] = writeBatch([
        {
          request: true,
          method: "session/prompt",
          params: {
            sessionId: "openclaw_oc_sess_42",
            prompt: [{ type: "text", text: "same-batch-cancel" }],
          },
        },
        {
          request: false,
          method: "session/cancel",
          params: { sessionId: "openclaw_oc_sess_42" },
        },
      ]);
      const sameBatchResp = await sameBatchRespPromise;
      assert.equal(sameBatchResp.error, undefined);
      assert.equal(sameBatchResp.result?.stopReason, "cancelled");

      // Next turn on the same session must still dispatch and complete normally
      const afterImmediateCancel = await rpc("session/prompt", {
        sessionId: "openclaw_oc_sess_42",
        prompt: [{ type: "text", text: "after-same-batch-cancel" }],
      });
      assert.equal(afterImmediateCancel.stopReason, "end_turn");
      assert.ok(
        updates.some(
          (u) =>
            u.sessionId === "openclaw_oc_sess_42" &&
            u.update?.content?.text === "Echo: after-same-batch-cancel",
        ),
      );
      const dispatchedPrompts = fs
        .readFileSync(fakeOcPromptLogFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      assert.ok(
        !dispatchedPrompts.some((p) => p.text === "same-batch-cancel"),
        "same-batch cancelled prompt must not be dispatched to openclaw CLI",
      );
      assert.ok(
        dispatchedPrompts.some((p) => p.text === "after-same-batch-cancel"),
        "subsequent prompt after same-batch cancel must be dispatched normally",
      );

      // session/load and session/resume normalization
      const loaded = await rpc("session/load", {
        sessionId: "openclaw_oc_sess_42",
        cwd: ".",
        mcpServers: [{ name: "strip-me" }],
      });
      assert.equal(loaded.sessionId, "openclaw_oc_sess_42");
      assert.ok(path.isAbsolute(loaded.cwd));

      const resumed = await rpc("session/resume", {
        sessionId: "openclaw_oc_sess_42",
        cwd: ".",
        mcpServers: [{ name: "strip-me" }],
      });
      assert.equal(resumed.sessionId, "openclaw_oc_sess_42");
      assert.ok(path.isAbsolute(resumed.cwd));

      // Gateway disconnect interruption + error verbatim + child exit -> automatic respawn recovery
      assert.equal(Number(fs.readFileSync(fakeOcSpawnCountFile, "utf8").trim()), 1);
      const discResp = await rpcRaw("session/prompt", {
        sessionId: "openclaw_oc_sess_42",
        prompt: [{ type: "text", text: "trigger-disconnect" }],
      });
      assert.ok(discResp.error, "disconnect prompt should return upstream error verbatim");
      assert.match(discResp.error.message, /^Gateway disconnected: local gateway closed \(1006\)$/);
      assert.ok(
        updates.some(
          (u) =>
            u.sessionId === "openclaw_oc_sess_42" &&
            String(u.update?.content?.text || "").includes("[OpenClaw interruption]"),
        ),
      );

      // Wait briefly for fake child exit so adapter resets child state, then verify clean respawn
      await new Promise((r) => setTimeout(r, 80));
      const recovered = await rpc("session/new", { cwd: ".", mcpServers: [] });
      assert.equal(recovered.sessionId, "openclaw_oc_sess_42");
      const recoveredPrompt = await rpc("session/prompt", {
        sessionId: recovered.sessionId,
        prompt: [{ type: "text", text: "after-respawn" }],
      });
      assert.equal(recoveredPrompt.stopReason, "end_turn");
      assert.equal(
        Number(fs.readFileSync(fakeOcSpawnCountFile, "utf8").trim()),
        2,
        "adapter must respawn a fresh openclaw acp child after unexpected exit",
      );

      // Mid-run unexpected exit with synthetic stderr marker must not leak raw stderr or local paths
      const midrunCrashResp = await rpcRaw("session/prompt", {
        sessionId: recovered.sessionId,
        prompt: [{ type: "text", text: "trigger-midrun-exit" }],
      });
      assert.ok(midrunCrashResp.error, "mid-run child exit should reject pending RPC");
      assert.match(midrunCrashResp.error.message, /^openclaw_acp_exited:/);
      assert.match(midrunCrashResp.error.message, /exited unexpectedly with exit code 1/i);
      assert.match(midrunCrashResp.error.message, /local OpenClaw Gateway is running/i);
      const serializedMidrun = JSON.stringify(midrunCrashResp);
      assert.ok(
        !serializedMidrun.includes("SYNTHETIC_MIDRUN_STDERR_MARKER"),
        "mid-run exit error must not leak raw child stderr marker",
      );
      assert.ok(
        !serializedMidrun.includes("/home/fixture/runtime-secret.log"),
        "mid-run exit error must not leak raw local path from child stderr",
      );

      // Verify clean respawn after mid-run crash as well
      const afterCrashNew = await rpc("session/new", { cwd: ".", mcpServers: [] });
      assert.equal(afterCrashNew.sessionId, "openclaw_oc_sess_42");
      assert.equal(
        Number(fs.readFileSync(fakeOcSpawnCountFile, "utf8").trim()),
        3,
        "adapter must respawn cleanly after mid-run unexpected exit",
      );
    },
  );

  // 5d. Env session routing defaults (AGENTHUB_OPENCLAW_SESSION & AGENTHUB_OPENCLAW_SESSION_LABEL)
  const [ocEnvDefaultNew, ocEnvOverrideNew] = await callAdapter(
    openclawDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCLAW_BINARY: fakeOcBin,
      FAKE_OC_MODE: "online",
      AGENTHUB_OPENCLAW_SESSION: "env-session-key",
      AGENTHUB_OPENCLAW_SESSION_LABEL: "Env Session Label",
    },
    [
      ["session/new", { cwd: ".", mcpServers: [] }],
      ["session/new", { cwd: ".", mcpServers: [], _meta: { sessionKey: "explicit-override" } }],
    ],
  );
  assert.deepEqual(ocEnvDefaultNew.echoMeta, {
    sessionKey: "env-session-key",
    sessionLabel: "Env Session Label",
  });
  assert.deepEqual(ocEnvOverrideNew.echoMeta, {
    sessionKey: "explicit-override",
    sessionLabel: "Env Session Label",
  });
  console.log("PASS: openclaw ACP plugin fixture test");
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
