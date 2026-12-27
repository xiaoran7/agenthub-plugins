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

function startAdapterSession(pluginDir, envOverrides) {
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
  const close = () => {
    rl.close();
    child.kill();
  };
  return { rpc, rpcRaw, close };
}

async function callAdapterRaw(pluginDir, envOverrides, requests) {
  const session = startAdapterSession(pluginDir, envOverrides);
  try {
    const results = [];
    for (const [method, params] of requests) {
      results.push(await session.rpcRaw(method, params));
    }
    return results;
  } finally {
    session.close();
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

  // 3b. Gemini CLI async cache, invalidation, history fallback, and concurrent initialize tests
  const gemProj2Dir = path.join(tmpHome, ".gemini", "tmp", "hash2");
  const gemChats2Dir = path.join(gemProj2Dir, "chats");
  fs.mkdirSync(gemChats2Dir, { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, ".gemini", "projects.json"),
    JSON.stringify({ projects: { "/tmp/gemproj2": "hash2" } }),
  );
  const gemSess2Path = path.join(gemChats2Dir, "session-002.json");
  fs.writeFileSync(
    gemSess2Path,
    JSON.stringify({
      sessionId: "gem_def",
      messages: [
        { type: "user", timestamp: "2026-11-20T00:00:05Z", content: "second session" },
        {
          type: "gemini",
          timestamp: "2026-11-20T00:00:06Z",
          model: "gemini-2.5-pro",
          content: "second reply",
          tokens: { input: 80, cached: 10, output: 20, thoughts: 0 },
        },
      ],
    }),
  );
  // Malformed transcript must be safely ignored without failing discovery or history
  fs.writeFileSync(path.join(gemChatsDir, "session-corrupt.json"), "{not valid json");

  const gemEnv = { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome };
  const gemSession = startAdapterSession(path.join(rootDir, "plugins/gemini-cli"), gemEnv);
  try {
    const d1 = await gemSession.rpc("agenthub/discover", {});
    assert.deepEqual(
      d1.sessions.map((s) => s.id),
      ["gemini_gem_def", "gemini_gem_abc"],
    );
    assert.equal(d1.sessions[0].cwd, "/tmp/gemproj2");
    assert.equal(d1.sessions[1].cwd, "/tmp/gemproj");

    // Repeat discover cache hit must still compute fresh cwd from .project_root and projects.json
    fs.writeFileSync(path.join(gemProjDir, ".project_root"), "/tmp/gemproj-updated");
    fs.writeFileSync(
      path.join(tmpHome, ".gemini", "projects.json"),
      JSON.stringify({ projects: { "/tmp/gemproj2-updated": "hash2" } }),
    );
    const d2 = await gemSession.rpc("agenthub/discover", {});
    assert.deepEqual(
      d2.sessions.map((s) => s.id),
      ["gemini_gem_def", "gemini_gem_abc"],
    );
    assert.equal(d2.sessions[0].cwd, "/tmp/gemproj2-updated");
    assert.equal(d2.sessions[1].cwd, "/tmp/gemproj-updated");
    assert.equal(d2.sessions[1].prompt_tokens, 100);
    assert.equal(d2.sessions[1].completion_tokens, 50);

    // Transcript update must invalidate cached summary and update sort order + tokens
    const gemSess1Path = path.join(gemChatsDir, "session-001.json");
    fs.writeFileSync(
      gemSess1Path,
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
          {
            type: "gemini",
            timestamp: "2026-11-20T00:01:00Z",
            model: "gemini-2.5-flash",
            content: "Follow-up turn.",
            tokens: { input: 60, cached: 10, output: 30, thoughts: 5 },
          },
        ],
      }),
    );
    const futureTime = new Date(Date.now() + 2000);
    fs.utimesSync(gemSess1Path, futureTime, futureTime);

    const d3 = await gemSession.rpc("agenthub/discover", {});
    assert.deepEqual(
      d3.sessions.map((s) => s.id),
      ["gemini_gem_abc", "gemini_gem_def"],
    );
    assert.equal(d3.sessions[0].model, "gemini-2.5-flash");
    assert.equal(d3.sessions[0].prompt_tokens, 150);
    assert.equal(d3.sessions[0].completion_tokens, 85);
    assert.equal(d3.sessions[0].request_count, 2);

    // Indexed history hit (prefixed and unprefixed) reflects latest transcript
    const hIndexed = await gemSession.rpc("agenthub/history", { sessionId: "gemini_gem_abc" });
    assert.equal(hIndexed.items.length, 3);
    assert.equal(hIndexed.items[2].text, "Follow-up turn.");
    const hUnprefixed = await gemSession.rpc("agenthub/history", { sessionId: "gem_abc" });
    assert.equal(hUnprefixed.items.length, 3);

    // Moved transcript after discovery: stale index falls back to async scan and finds moved file
    const gemSess2MovedPath = path.join(gemChats2Dir, "session-002-moved.json");
    fs.renameSync(gemSess2Path, gemSess2MovedPath);
    const hMoved = await gemSession.rpc("agenthub/history", { sessionId: "gemini_gem_def" });
    assert.equal(hMoved.items.length, 2);
    assert.equal(hMoved.items[0].text, "second session");

    // Deleted transcript: history returns empty and next discover prunes deleted session
    fs.unlinkSync(gemSess2MovedPath);
    const hDeleted = await gemSession.rpc("agenthub/history", { sessionId: "gemini_gem_def" });
    assert.deepEqual(hDeleted.items, []);
    const d4 = await gemSession.rpc("agenthub/discover", {});
    assert.deepEqual(
      d4.sessions.map((s) => s.id),
      ["gemini_gem_abc"],
    );
    const hMissing = await gemSession.rpc("agenthub/history", { sessionId: "gemini_does_not_exist" });
    assert.deepEqual(hMissing.items, []);
  } finally {
    gemSession.close();
  }

  // Cold history lookup before any discover on a fresh adapter process
  const [coldHist] = await callAdapter(
    path.join(rootDir, "plugins/gemini-cli"),
    gemEnv,
    [["agenthub/history", { sessionId: "gemini_gem_abc" }]],
  );
  assert.equal(coldHist.items.length, 3);

  // Cold history lookup for a valid session must not fail when an unrelated transcript has non-object messages
  const corruptHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-gem-corrupt-"));
  try {
    const corruptChatsDir = path.join(corruptHome, ".gemini", "tmp", "proj_mix", "chats");
    fs.mkdirSync(corruptChatsDir, { recursive: true });
    fs.writeFileSync(
      path.join(corruptChatsDir, "session-001-bad.json"),
      JSON.stringify({ sessionId: "bad", messages: [null] }),
    );
    fs.writeFileSync(
      path.join(corruptChatsDir, "session-002-good.json"),
      JSON.stringify({ sessionId: "good", messages: [{ type: "user", content: "ok" }] }),
    );
    const corruptEnv = { HOME: corruptHome, USERPROFILE: corruptHome, GEMINI_CLI_HOME: corruptHome };
    const [goodColdHist, corruptDisc] = await callAdapter(
      path.join(rootDir, "plugins/gemini-cli"),
      corruptEnv,
      [
        ["agenthub/history", { sessionId: "gemini_good" }],
        ["agenthub/discover", {}],
      ],
    );
    assert.deepEqual(goodColdHist.items, [{ id: "gem_hist_1", type: "userMessage", text: "ok" }]);
    assert.ok(corruptDisc.sessions.some((s) => s.id === "gemini_good"));
  } finally {
    fs.rmSync(corruptHome, { recursive: true, force: true });
  }

  // Duplicate sessionId transcripts: missing-ID query after touching older duplicate must not revert history to older file
  const dupHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-gem-dup-"));
  try {
    const dupChatsDir = path.join(dupHome, ".gemini", "tmp", "proj_dup", "chats");
    fs.mkdirSync(dupChatsDir, { recursive: true });
    const dupOldPath = path.join(dupChatsDir, "session-001-old.json");
    const dupNewPath = path.join(dupChatsDir, "session-002-new.json");
    fs.writeFileSync(
      dupOldPath,
      JSON.stringify({
        sessionId: "dup_sess",
        messages: [{ type: "user", content: "old duplicate body" }],
      }),
    );
    fs.writeFileSync(
      dupNewPath,
      JSON.stringify({
        sessionId: "dup_sess",
        messages: [{ type: "user", content: "new duplicate body" }],
      }),
    );
    fs.utimesSync(dupNewPath, new Date(5000), new Date(5000));
    fs.utimesSync(dupOldPath, new Date(3000), new Date(3000));

    const dupEnv = { HOME: dupHome, USERPROFILE: dupHome, GEMINI_CLI_HOME: dupHome };

    // Cold history lookup before discover must also pick the newer duplicate matching discover's selection rule
    const [coldDupHist] = await callAdapter(
      path.join(rootDir, "plugins/gemini-cli"),
      dupEnv,
      [["agenthub/history", { sessionId: "gemini_dup_sess" }]],
    );
    assert.deepEqual(coldDupHist.items, [{ id: "gem_hist_1", type: "userMessage", text: "new duplicate body" }]);

    // Warm session: discover + history hit new file, touch old file (3000 -> 3001), query missing ID, history must stay consistent
    const dupSession = startAdapterSession(path.join(rootDir, "plugins/gemini-cli"), dupEnv);
    try {
      const dupDiscBefore = await dupSession.rpc("agenthub/discover", {});
      assert.equal(dupDiscBefore.sessions.length, 1);
      assert.equal(dupDiscBefore.sessions[0].id, "gemini_dup_sess");
      assert.equal(dupDiscBefore.sessions[0].title, "new duplicate body");

      const dupHistBefore = await dupSession.rpc("agenthub/history", { sessionId: "gemini_dup_sess" });
      assert.deepEqual(dupHistBefore.items, [{ id: "gem_hist_1", type: "userMessage", text: "new duplicate body" }]);

      fs.utimesSync(dupOldPath, new Date(3001), new Date(3001));
      if (fs.statSync(dupOldPath).mtimeMs === 3000) {
        fs.utimesSync(dupOldPath, new Date(4000), new Date(4000));
      }

      const dupMissing = await dupSession.rpc("agenthub/history", { sessionId: "gemini_missing_unrelated" });
      assert.deepEqual(dupMissing.items, []);

      const dupHistAfter = await dupSession.rpc("agenthub/history", { sessionId: "gemini_dup_sess" });
      assert.deepEqual(dupHistAfter.items, dupHistBefore.items);

      const dupDiscAfter = await dupSession.rpc("agenthub/discover", {});
      assert.equal(dupDiscAfter.sessions.length, 1);
      assert.equal(dupDiscAfter.sessions[0].title, "new duplicate body");
    } finally {
      dupSession.close();
    }
  } finally {
    fs.rmSync(dupHome, { recursive: true, force: true });
  }

  // Concurrent initialize must not stall behind a multi-transcript cold discover
  const concHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-gem-conc-"));
  try {
    const padding = "p".repeat(3000);
    for (let p = 0; p < 4; p += 1) {
      const chatsDir = path.join(concHome, ".gemini", "tmp", `proj_${p}`, "chats");
      fs.mkdirSync(chatsDir, { recursive: true });
      fs.writeFileSync(path.join(concHome, ".gemini", "tmp", `proj_${p}`, ".project_root"), `/tmp/conc_${p}`);
      for (let i = 0; i < 20; i += 1) {
        const idx = p * 20 + i;
        const messages = Array.from({ length: 12 }, (_, t) => [
          { type: "user", timestamp: "2026-11-20T00:00:00Z", content: `q${idx}-${t} ${padding}` },
          {
            type: "gemini",
            timestamp: "2026-11-20T00:00:01Z",
            model: "gemini-2.5-pro",
            content: `a${idx}-${t} ${padding}`,
            tokens: { input: 100, cached: 10, output: 50, thoughts: 5 },
          },
        ]).flat();
        fs.writeFileSync(
          path.join(chatsDir, `session-${String(idx).padStart(3, "0")}.json`),
          JSON.stringify({ sessionId: `conc_${idx}`, messages }),
        );
      }
    }
    const concSession = startAdapterSession(path.join(rootDir, "plugins/gemini-cli"), {
      HOME: concHome,
      USERPROFILE: concHome,
      GEMINI_CLI_HOME: concHome,
    });
    try {
      await concSession.rpc("initialize", { protocolVersion: "1.0" });
      const completionOrder = [];
      const discP = concSession.rpc("agenthub/discover", {}).then((res) => {
        completionOrder.push("discover");
        return res;
      });
      const initP = concSession.rpc("initialize", { protocolVersion: "1.0" }).then((res) => {
        completionOrder.push("initialize");
        return res;
      });
      const [concDisc, concInit] = await Promise.all([discP, initP]);
      assert.equal(concDisc.sessions.length, 80);
      assert.equal(concInit.protocolVersion, "1.0");
      assert.equal(
        completionOrder[0],
        "initialize",
        `Expected concurrent initialize to complete before cold discover, got order: ${completionOrder.join(" -> ")}`,
      );
    } finally {
      concSession.close();
    }
  } finally {
    fs.rmSync(concHome, { recursive: true, force: true });
  }
  // Transient readFile EIO must not cache null summaries for unchanged mtime/size files
  const retryHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-gem-retry-"));
  const prevGeminiHome = process.env.GEMINI_CLI_HOME;
  const origReadFile = fs.promises.readFile;
  const origStat = fs.promises.stat;
  try {
    const retryChatsDir = path.join(retryHome, ".gemini", "tmp", "proj_retry", "chats");
    fs.mkdirSync(retryChatsDir, { recursive: true });
    const retryDiscoverFile = path.join(retryChatsDir, "session-retry-discover.json");
    const retryHistoryFile = path.join(retryChatsDir, "session-retry-history.json");
    fs.writeFileSync(
      retryDiscoverFile,
      JSON.stringify({
        sessionId: "retry_disc",
        messages: [{ type: "user", timestamp: "2026-11-20T00:00:00Z", content: "recovered discover" }],
      }),
    );
    fs.writeFileSync(
      retryHistoryFile,
      JSON.stringify({
        sessionId: "retry_hist",
        messages: [{ type: "user", timestamp: "2026-11-20T00:00:01Z", content: "recovered history" }],
      }),
    );

    const { discoverSessions: gemDiscoverSessions, loadHistory: gemLoadHistory } = await import(
      pathToFileURL(path.join(rootDir, "plugins/gemini-cli/adapter.mjs")).href
    );
    process.env.GEMINI_CLI_HOME = retryHome;

    // Reset any cached entries from prior imports
    await gemDiscoverSessions();

    const readCounts = new Map();
    const failOnce = new Set([retryDiscoverFile, retryHistoryFile]);
    const failStatOnce = new Set();
    fs.promises.readFile = async function patchedReadFile(filePath, ...rest) {
      const key = String(filePath);
      readCounts.set(key, (readCounts.get(key) || 0) + 1);
      if (failOnce.has(key)) {
        failOnce.delete(key);
        const err = new Error("transient read failure");
        err.code = "EIO";
        throw err;
      }
      return origReadFile.call(this, filePath, ...rest);
    };
    fs.promises.stat = async function patchedStat(filePath, ...rest) {
      const key = String(filePath);
      if (failStatOnce.has(key)) {
        failStatOnce.delete(key);
        const err = new Error("transient stat failure");
        err.code = "EIO";
        throw err;
      }
      return origStat.call(this, filePath, ...rest);
    };

    // 1) Transient EIO during indexed loadHistory must not poison cache for subsequent discover/history
    const histAfterIndexedEio = await gemLoadHistory("gemini_retry_hist");
    assert.deepEqual(histAfterIndexedEio, []);
    const histRecovered = await gemLoadHistory("gemini_retry_hist");
    assert.deepEqual(histRecovered, [{ id: "gem_hist_1", type: "userMessage", text: "recovered history" }]);
    assert.equal(readCounts.get(retryHistoryFile), 2);

    // 2) Transient EIO during discoverSessions (after clearing cache via missing dir) must retry on next call
    const emptyHome = path.join(retryHome, "nonexistent");
    process.env.GEMINI_CLI_HOME = emptyHome;
    assert.deepEqual(await gemDiscoverSessions(), []);
    process.env.GEMINI_CLI_HOME = retryHome;
    readCounts.clear();
    failOnce.add(retryDiscoverFile);

    const firstDisc = await gemDiscoverSessions();
    assert.ok(!firstDisc.some((s) => s.id === "gemini_retry_disc"));
    assert.equal(readCounts.get(retryDiscoverFile), 1);

    const secondDisc = await gemDiscoverSessions();
    assert.ok(secondDisc.some((s) => s.id === "gemini_retry_disc" && s.title === "recovered discover"));
    assert.equal(readCounts.get(retryDiscoverFile), 2);

    // 3) Once validly parsed, unchanged file hits summary cache without re-reading
    const thirdDisc = await gemDiscoverSessions();
    assert.ok(thirdDisc.some((s) => s.id === "gemini_retry_disc"));
    assert.equal(readCounts.get(retryDiscoverFile), 2);

    // 4) Cold loadHistory fallback scan transient EIO must not poison cache
    process.env.GEMINI_CLI_HOME = emptyHome;
    assert.deepEqual(await gemDiscoverSessions(), []);
    process.env.GEMINI_CLI_HOME = retryHome;
    readCounts.clear();
    failOnce.add(retryHistoryFile);

    const coldEioHist = await gemLoadHistory("gemini_retry_hist");
    assert.deepEqual(coldEioHist, []);
    assert.equal(readCounts.get(retryHistoryFile), 1);

    const coldRetryHist = await gemLoadHistory("gemini_retry_hist");
    assert.deepEqual(coldRetryHist, [{ id: "gem_hist_1", type: "userMessage", text: "recovered history" }]);
    assert.equal(readCounts.get(retryHistoryFile), 2);

    // 5) Duplicate sessionId hot-cache update without intervening discover, plus single transient EIO recovery
    const dupRetryChatsDir = path.join(retryHome, ".gemini", "tmp", "proj_dup_retry", "chats");
    fs.mkdirSync(dupRetryChatsDir, { recursive: true });
    const dupA = path.join(dupRetryChatsDir, "session-001-a.json");
    const dupB = path.join(dupRetryChatsDir, "session-002-b.json");
    const uniqueFile = path.join(dupRetryChatsDir, "session-003-unique.json");
    fs.writeFileSync(
      dupA,
      JSON.stringify({
        sessionId: "dup_hot",
        messages: [{ type: "user", content: "dup body A v1" }],
      }),
    );
    fs.writeFileSync(
      dupB,
      JSON.stringify({
        sessionId: "dup_hot",
        messages: [{ type: "user", content: "dup body B" }],
      }),
    );
    fs.writeFileSync(
      uniqueFile,
      JSON.stringify({
        sessionId: "unique_fast",
        messages: [{ type: "user", content: "unique fast body" }],
      }),
    );
    fs.utimesSync(dupA, new Date(30_000), new Date(30_000));
    fs.utimesSync(dupB, new Date(50_000), new Date(50_000));
    fs.utimesSync(uniqueFile, new Date(40_000), new Date(40_000));

    process.env.GEMINI_CLI_HOME = emptyHome;
    assert.deepEqual(await gemDiscoverSessions(), []);
    process.env.GEMINI_CLI_HOME = retryHome;
    readCounts.clear();
    failOnce.clear();

    const dupHotDisc = await gemDiscoverSessions();
    const dupHotEntry = dupHotDisc.find((s) => s.id === "gemini_dup_hot");
    assert.equal(dupHotEntry?.title, "dup body B");
    assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
      { id: "gem_hist_1", type: "userMessage", text: "dup body B" },
    ]);

    // Update only A (mtime 30s -> 60s) without calling discover; history must immediately switch to A
    fs.writeFileSync(
      dupA,
      JSON.stringify({
        sessionId: "dup_hot",
        messages: [{ type: "user", content: "dup body A v2" }],
      }),
    );
    fs.utimesSync(dupA, new Date(60_000), new Date(60_000));
    assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
      { id: "gem_hist_1", type: "userMessage", text: "dup body A v2" },
    ]);

    // Inject a single transient EIO on A (both readFile and stat paths):
    // must follow new -> old -> new -> new -> (after discover) new
    for (const faultTarget of ["readFile", "stat"]) {
      assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
        { id: "gem_hist_1", type: "userMessage", text: "dup body A v2" },
      ]);
      if (faultTarget === "readFile") {
        failOnce.add(dupA);
      } else {
        failStatOnce.add(dupA);
      }
      assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
        { id: "gem_hist_1", type: "userMessage", text: "dup body B" },
      ]);
      assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
        { id: "gem_hist_1", type: "userMessage", text: "dup body A v2" },
      ]);
      assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
        { id: "gem_hist_1", type: "userMessage", text: "dup body A v2" },
      ]);
      const redisp = await gemDiscoverSessions();
      assert.equal(redisp.find((s) => s.id === "gemini_dup_hot")?.title, "dup body A v2");
      assert.deepEqual(await gemLoadHistory("gemini_dup_hot"), [
        { id: "gem_hist_1", type: "userMessage", text: "dup body A v2" },
      ]);
    }

    // Unique sessionId retains O(1) fast path: reads only its own file without re-reading other transcripts
    readCounts.clear();
    assert.deepEqual(await gemLoadHistory("gemini_unique_fast"), [
      { id: "gem_hist_1", type: "userMessage", text: "unique fast body" },
    ]);
    assert.equal(readCounts.get(uniqueFile), 1);
    assert.equal(readCounts.size, 1);
  } finally {
    fs.promises.readFile = origReadFile;
    fs.promises.stat = origStat;
    if (prevGeminiHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = prevGeminiHome;
    fs.rmSync(retryHome, { recursive: true, force: true });
  }

  console.log("PASS: gemini_cli async cache, history fallback & concurrent initialize tests");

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
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
