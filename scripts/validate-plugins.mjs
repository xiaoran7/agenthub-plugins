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

  // 5. Magpie gateway plugin & isolated local HTTP security harness
  const magpieDir = path.join(rootDir, "plugins/magpie");
  const magpieManifest = JSON.parse(fs.readFileSync(path.join(magpieDir, "plugin.json"), "utf8"));
  assert.equal(magpieManifest.schema_version, 1);
  assert.equal(magpieManifest.id, "magpie");
  assert.equal(magpieManifest.category, "gateway");
  assert.deepEqual(magpieManifest.capabilities, {
    discover: false,
    launch: false,
    resume: false,
    models: true,
    history: false,
    approvals: false,
  });
  assert.equal("permissions" in magpieManifest, false, "Speculative A3 permissions key must not exist");
  const magpieEntry = registry.plugins.find((p) => p.id === "magpie");
  assert.ok(magpieEntry, "magpie must be registered in registry.json");
  assert.equal(magpieEntry.category, "gateway");

  const startLocalServer = (handler) =>
    new Promise((resolve, reject) => {
      const server = http.createServer(handler);
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        resolve({
          server,
          origin: `http://127.0.0.1:${addr.port}`,
          close: () =>
            new Promise((done) => {
              server.closeAllConnections?.();
              server.close(() => done());
            }),
        });
      });
    });

  let primaryHits = 0;
  let redirectTrapHits = 0;
  let flip403Count = 0;
  const primaryAuthHeaders = [];
  const crossOriginAuthHeaders = [];

  const primaryServer = await startLocalServer((req, res) => {
    primaryHits += 1;
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    primaryAuthHeaders.push({
      path: reqUrl.pathname,
      authorization: req.headers.authorization,
      apiKey: req.headers["x-api-key"],
    });

    if (reqUrl.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", version: "2.1.0" }));
      return;
    }
    if (reqUrl.pathname === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "claude-opus-4-6",
              display_name: "Claude Opus 4.6",
              context_length: 200000,
              max_output_tokens: 32000,
              owned_by: "anthropic",
            },
            {
              id: "gpt-4o-mini",
              display_name: "GPT-4o Mini",
              context_length: 128000,
              owned_by: "openai",
            },
            {
              id: "text-embedding-3-large",
              owned_by: "openai",
            },
          ],
        }),
      );
      return;
    }
    if (reqUrl.pathname === "/forbidden") {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden" }));
      return;
    }
    if (reqUrl.pathname === "/flaky-403-then-ok") {
      flip403Count += 1;
      if (flip403Count === 1) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "forbidden" }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", version: "2.1.0" }));
      }
      return;
    }
    if (reqUrl.pathname === "/stall") {
      // Intentionally leave connection open to verify timeout abort.
      return;
    }
    if (reqUrl.pathname === "/redirect") {
      res.writeHead(302, { Location: `${primaryServer.origin}/redirect-trap` });
      res.end();
      return;
    }
    if (reqUrl.pathname === "/redirect-trap") {
      redirectTrapHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "trapped" }));
      return;
    }
    if (reqUrl.pathname === "/oversized") {
      // Stream > 512 KiB without Content-Length to verify streaming byte cap.
      res.writeHead(200, { "Content-Type": "application/json" });
      const chunk = Buffer.alloc(64 * 1024, "a");
      for (let i = 0; i < 10; i += 1) {
        res.write(chunk);
      }
      res.end();
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  const crossOriginServer = await startLocalServer((req, res) => {
    crossOriginAuthHeaders.push({
      path: req.url,
      authorization: req.headers.authorization,
      apiKey: req.headers["x-api-key"],
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        data: [
          {
            id: "claude-sonnet-4-6",
            display_name: "Claude Sonnet 4.6",
            context_length: 200000,
          },
        ],
      }),
    );
  });

  try {
    const cleanMagpieEnv = {
      MAGPIE_ENABLED: "",
      MAGPIE_BASE_URL: "",
      MAGPIE_ENDPOINT: "",
      MAGPIE_HEALTH_URL: "",
      MAGPIE_MODELS_URL: "",
      MAGPIE_API_KEY: "",
      MAGPIE_AUTH_TOKEN: "",
      MAGPIE_CREDENTIAL_ORIGIN: "",
      MAGPIE_TIMEOUT_MS: "",
      MAGPIE_MAX_BODY_BYTES: "",
    };

    // 5a. Disabled & unconfigured states must issue ZERO outbound HTTP requests
    primaryHits = 0;
    const [disProbe, disModels] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_ENABLED: "false",
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_API_KEY: "magpie-test-token",
      },
      [
        ["agenthub/probe", {}],
        ["agenthub/models", {}],
      ],
    );
    assert.equal(disProbe.available, false);
    assert.equal(disProbe.code, "disabled");
    assert.deepEqual(disModels.models, []);
    assert.equal(disModels.code, "disabled");
    assert.equal(primaryHits, 0, "Disabled plugin must issue zero outbound HTTP requests");

    const [uncProbe, uncModels] = await callAdapter(magpieDir, cleanMagpieEnv, [
      ["agenthub/probe", {}],
      ["agenthub/models", {}],
    ]);
    assert.equal(uncProbe.available, false);
    assert.equal(uncProbe.code, "not_configured");
    assert.deepEqual(uncModels.models, []);
    assert.equal(uncModels.code, "not_configured");
    assert.equal(primaryHits, 0, "Unconfigured plugin must issue zero outbound HTTP requests");

    // 5b. Happy-path initialize, probe, models (capability tiering + route metadata), and session rejection
    const happyResps = await callAdapterRaw(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_ENABLED: "true",
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_API_KEY: "magpie-test-token",
        MAGPIE_ROUTE_ID: "magpie-local-fixture",
      },
      [
        ["initialize", { protocolVersion: "1.0" }],
        ["agenthub/probe", {}],
        ["agenthub/models", {}],
        ["session/new", { cwd: "/tmp" }],
        ["session/load", { sessionId: "magpie_1" }],
        ["session/prompt", { sessionId: "magpie_1", prompt: [{ text: "hi" }] }],
      ],
    );
    const [mInitResp, mProbeResp, mModelsResp, mSessNew, mSessLoad, mSessPrompt] = happyResps;
    assert.equal(mInitResp.result?.protocolVersion, "1.0");
    assert.deepEqual(mInitResp.result?.capabilities, magpieManifest.capabilities);
    assert.equal(mProbeResp.result?.available, true);
    assert.equal(mProbeResp.result?.version, "2.1.0");
    assert.equal(mProbeResp.result?.route?.route_id, "magpie-local-fixture");
    assert.equal(mProbeResp.result?.route?.read_only, true);
    assert.equal(mProbeResp.result?.route?.origin, primaryServer.origin);

    const models = mModelsResp.result?.models || [];
    assert.equal(models.length, 2, "Non-chat embedding model must be filtered out");
    const opus = models.find((m) => m.id === "claude-opus-4-6");
    const mini = models.find((m) => m.id === "gpt-4o-mini");
    assert.ok(opus && mini);
    assert.equal(opus.tier, "flagship");
    assert.equal(opus.context_length, 200000);
    assert.equal(opus.context_window_str, "200K");
    assert.equal(opus.max_output_tokens, 32000);
    assert.equal(opus.supports_reasoning, true);
    assert.equal(opus.supports_tools, true);
    assert.equal(opus.supports_vision, true);
    assert.deepEqual(opus.input_modalities, ["text", "image"]);
    assert.deepEqual(opus.output_modalities, ["text"]);
    assert.equal(opus.route?.route_id, "magpie-local-fixture");
    assert.equal(mini.tier, "fast");

    // Same-origin requests must carry configured credentials
    const healthAuth = primaryAuthHeaders.find((h) => h.path === "/health");
    assert.equal(healthAuth?.authorization, "Bearer magpie-test-token");
    assert.equal(healthAuth?.apiKey, "magpie-test-token");

    // Session lifecycle RPCs must be rejected with -32601
    assert.equal(mSessNew.error?.code, -32601);
    assert.equal(mSessLoad.error?.code, -32601);
    assert.equal(mSessPrompt.error?.code, -32601);

    // 5c. HTTP 403 fail-closed & non-cached verification
    const [forbidProbe, forbidModels] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_HEALTH_URL: `${primaryServer.origin}/forbidden`,
        MAGPIE_MODELS_URL: `${primaryServer.origin}/forbidden`,
        MAGPIE_API_KEY: "magpie-test-token",
      },
      [
        ["agenthub/probe", {}],
        ["agenthub/models", {}],
      ],
    );
    assert.equal(forbidProbe.available, false);
    assert.equal(forbidProbe.code, "forbidden");
    assert.equal(forbidProbe.status, 403);
    assert.deepEqual(forbidModels.models, []);
    assert.equal(forbidModels.code, "forbidden");
    assert.equal(forbidModels.status, 403);

    const [flaky1, flaky2] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_HEALTH_URL: `${primaryServer.origin}/flaky-403-then-ok`,
      },
      [
        ["agenthub/probe", {}],
        ["agenthub/probe", {}],
      ],
    );
    assert.equal(flaky1.available, false);
    assert.equal(flaky1.status, 403);
    assert.equal(flaky2.available, true, "HTTP 403 must not be cached across requests");

    // 5d. Timeout abort on stalled responses
    const [timeoutProbe] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_HEALTH_URL: `${primaryServer.origin}/stall`,
        MAGPIE_TIMEOUT_MS: "150",
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(timeoutProbe.available, false);
    assert.equal(timeoutProbe.code, "timeout");

    // 5e. HTTP 3xx redirect rejection (never followed)
    redirectTrapHits = 0;
    const [redirProbe] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_HEALTH_URL: `${primaryServer.origin}/redirect`,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(redirProbe.available, false);
    assert.equal(redirProbe.code, "redirect_rejected");
    assert.equal(redirProbe.status, 302);
    assert.equal(redirectTrapHits, 0, "HTTP 3xx redirect target must never be contacted");

    // 5f. Cross-origin credential stripping
    const [crossModels] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_MODELS_URL: `${crossOriginServer.origin}/v1/models`,
        MAGPIE_API_KEY: "magpie-test-token",
      },
      [["agenthub/models", {}]],
    );
    assert.equal(crossModels.models.length, 1);
    assert.equal(crossOriginAuthHeaders.length, 1);
    assert.equal(crossOriginAuthHeaders[0].authorization, undefined);
    assert.equal(crossOriginAuthHeaders[0].apiKey, undefined);

    // 5g. Response size cap enforcement (> 512 KiB default cap)
    const [oversizedModels] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_MODELS_URL: `${primaryServer.origin}/oversized`,
      },
      [["agenthub/models", {}]],
    );
    assert.deepEqual(oversizedModels.models, []);
    assert.equal(oversizedModels.code, "response_too_large");

    // 5h. Cleartext public WAN HTTP must be rejected fail-closed without network traffic
    const [insecureProbe] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: "http://example.com",
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(insecureProbe.available, false);
    assert.equal(insecureProbe.code, "insecure_url");

    // 5i. MAGPIE_CREDENTIAL_ORIGIN scoping: unset vs valid different origin vs invalid non-empty
    const { loadMagpieConfig, createReadOnlyHttpClient } = await import(
      pathToFileURL(path.join(magpieDir, "adapter.mjs")).href
    );
    const synthKey = "magpie-synthetic-credential-key";

    // Group 1: MAGPIE_CREDENTIAL_ORIGIN omitted -> inherits base origin and sends credentials
    const unsetCredCfg = loadMagpieConfig({
      ...cleanMagpieEnv,
      MAGPIE_BASE_URL: primaryServer.origin,
      MAGPIE_API_KEY: synthKey,
    });
    assert.equal(unsetCredCfg.configError, null);
    assert.equal(unsetCredCfg.credentialOrigin, primaryServer.origin);
    primaryAuthHeaders.length = 0;
    const unsetCredRes = await createReadOnlyHttpClient(unsetCredCfg).getJson(
      unsetCredCfg.healthUrl,
    );
    assert.equal(unsetCredRes.ok, true);
    assert.equal(unsetCredRes.credentialsStripped, false);
    assert.equal(primaryAuthHeaders.length, 1);
    assert.equal(primaryAuthHeaders[0].authorization, `Bearer ${synthKey}`);
    assert.equal(primaryAuthHeaders[0].apiKey, synthKey);

    // Group 2: Explicit valid different origin -> strips Authorization and x-api-key
    const otherOriginCfg = loadMagpieConfig({
      ...cleanMagpieEnv,
      MAGPIE_BASE_URL: primaryServer.origin,
      MAGPIE_CREDENTIAL_ORIGIN: crossOriginServer.origin,
      MAGPIE_API_KEY: synthKey,
    });
    assert.equal(otherOriginCfg.configError, null);
    assert.equal(otherOriginCfg.credentialOrigin, crossOriginServer.origin);
    primaryAuthHeaders.length = 0;
    const otherOriginRes = await createReadOnlyHttpClient(otherOriginCfg).getJson(
      otherOriginCfg.healthUrl,
    );
    assert.equal(otherOriginRes.ok, true);
    assert.equal(otherOriginRes.credentialsStripped, true);
    assert.equal(primaryAuthHeaders.length, 1);
    assert.equal(primaryAuthHeaders[0].authorization, undefined);
    assert.equal(primaryAuthHeaders[0].apiKey, undefined);

    // Group 3: Explicit non-empty invalid origin -> never falls back to base origin, strips credentials, and RPCs fail closed with invalid_config
    const badOriginCfg = loadMagpieConfig({
      ...cleanMagpieEnv,
      MAGPIE_BASE_URL: primaryServer.origin,
      MAGPIE_CREDENTIAL_ORIGIN: "bad-origin",
      MAGPIE_API_KEY: synthKey,
    });
    assert.ok(
      badOriginCfg.configError,
      "Invalid MAGPIE_CREDENTIAL_ORIGIN must report configError",
    );
    assert.equal(
      badOriginCfg.credentialOrigin,
      "",
      "Invalid MAGPIE_CREDENTIAL_ORIGIN must never fall back to base origin",
    );
    primaryAuthHeaders.length = 0;
    const badOriginRes = await createReadOnlyHttpClient(badOriginCfg).getJson(
      badOriginCfg.healthUrl,
    );
    assert.equal(badOriginRes.ok, true);
    assert.equal(badOriginRes.credentialsStripped, true);
    assert.equal(primaryAuthHeaders.length, 1);
    assert.equal(primaryAuthHeaders[0].authorization, undefined);
    assert.equal(primaryAuthHeaders[0].apiKey, undefined);

    const hitsBeforeBadOriginRpc = primaryHits;
    const [badOriginProbe, badOriginModels] = await callAdapter(
      magpieDir,
      {
        ...cleanMagpieEnv,
        MAGPIE_BASE_URL: primaryServer.origin,
        MAGPIE_CREDENTIAL_ORIGIN: "bad-origin",
        MAGPIE_API_KEY: synthKey,
      },
      [
        ["agenthub/probe", {}],
        ["agenthub/models", {}],
      ],
    );
    assert.equal(badOriginProbe.available, false);
    assert.equal(badOriginProbe.code, "invalid_config");
    assert.ok(badOriginProbe.error);
    assert.deepEqual(badOriginModels.models, []);
    assert.equal(badOriginModels.code, "invalid_config");
    assert.ok(badOriginModels.error);
    assert.equal(
      primaryHits,
      hitsBeforeBadOriginRpc,
      "Invalid MAGPIE_CREDENTIAL_ORIGIN RPCs must issue zero outbound HTTP requests",
    );

    console.log("PASS: magpie gateway plugin & local HTTP security harness tests");
  } finally {
    await primaryServer.close();
    await crossOriginServer.close();
  }
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
