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

  // 4. ccusage read-only utility plugin fake-CLI tests
  const ccEntry = registry.plugins.find((p) => p.id === "ccusage");
  assert.ok(ccEntry, "registry.json must contain ccusage plugin");
  assert.equal(ccEntry.category, "tool");
  assert.equal(ccEntry.session_prefix, "ccusage_");
  assert.deepEqual(ccEntry.capabilities, {
    discover: true,
    launch: false,
    resume: false,
    models: false,
    history: true,
    approvals: false,
  });

  const ccFakeDir = path.join(tmpHome, "fake-ccusage");
  fs.mkdirSync(ccFakeDir, { recursive: true });
  const ccLogPath = path.join(ccFakeDir, "invocations.jsonl");
  const ccPidPath = path.join(ccFakeDir, "slow.pid");
  const ccScriptPath = path.join(ccFakeDir, "fake-ccusage.mjs");
  fs.writeFileSync(
    ccScriptPath,
    `import fs from "node:fs";
const args = process.argv.slice(2);
const mode = process.env.FAKE_CCUSAGE_MODE || "ok";
const logPath = process.env.FAKE_CCUSAGE_LOG;
if (logPath) {
  fs.appendFileSync(logPath, JSON.stringify({
    args,
    env: {
      DO_NOT_TRACK: process.env.DO_NOT_TRACK,
      CCUSAGE_TELEMETRY_DISABLED: process.env.CCUSAGE_TELEMETRY_DISABLED,
      LOG_LEVEL: process.env.LOG_LEVEL,
      NO_COLOR: process.env.NO_COLOR,
    },
  }) + "\\n");
}
if (args.includes("--version")) {
  if (mode === "probe_exit_2") {
    process.stdout.write("stdout-secret-leak " + process.env.HOME + "/probe-stdout-secret\\n");
    process.stderr.write(
      "stderr-secret-leak " +
        process.env.HOME +
        "/probe-stderr-secret/config.json /data/probe-secret/file.log 550e8400-e29b-41d4-a716-446655440000\\n",
    );
    process.exit(2);
  } else if (mode === "probe_hang") {
    if (process.env.FAKE_CCUSAGE_PID) {
      fs.writeFileSync(process.env.FAKE_CCUSAGE_PID, String(process.pid));
    }
    process.stdout.write("hang-stdout-leak " + process.env.HOME + "/probe-hang-secret\\n");
    process.stderr.write("hang-stderr-leak /data/probe-hang-dir/err.log\\n");
    setTimeout(() => {
      process.stdout.write("20.1.4\\n");
      process.exit(0);
    }, 15000);
  } else {
    process.stdout.write("20.1.4\\n");
    process.exit(0);
  }
} else if (mode === "empty") {
  process.stdout.end(JSON.stringify({ daily: [], totals: { totalTokens: 0, totalCost: 0 } }));
} else if (mode === "large") {
  const big = "x".repeat(320 * 1024);
  process.stdout.end(JSON.stringify({ daily: [{ date: "2026-12-26", note: big }] }));
} else if (mode === "malformed") {
  process.stdout.end("{ not valid json [[[");
} else if (mode === "drift") {
  process.stdout.end(JSON.stringify({ unexpectedSchema: { foo: "bar" } }));
} else if (mode === "row_drift_no_metrics") {
  process.stdout.end(JSON.stringify({ daily: [{ unexpected: "new-schema" }] }));
} else if (mode === "row_valid_zero") {
  process.stdout.end(JSON.stringify({
    daily: [
      { period: "2026-12-26", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, totalCost: 0 },
    ],
    totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, totalCost: 0 },
  }));
} else if (mode === "row_mixed_drift") {
  process.stdout.end(JSON.stringify({
    daily: [
      { period: "2026-12-26", inputTokens: 1200, outputTokens: 300, totalTokens: 1500, totalCost: 0.0425 },
      { unexpected: "new-schema" },
    ],
  }));
} else if (mode === "exit_error") {
  process.stderr.write(
    [
      "failed reading " + process.env.HOME + "/secret-home-dir/usage-ledger.jsonl",
      "also checked /data/secret-data-dir/session-dump.json",
      "and C:/secret-win-dir/nested/report.log",
      "for raw_secret_session_err_12345 550e8400-e29b-41d4-a716-446655440000 sess_secretToken999",
    ].join("\\n") + "\\n",
  );
  process.exit(1);
} else if (mode === "exit_error_unknown_opt") {
  process.stderr.write(
    "error: unknown option '--bad' while loading " + process.env.HOME + "/opt-secret/config.json\\n",
  );
  process.exit(1);
} else if (mode === "slow") {
  if (process.env.FAKE_CCUSAGE_PID) {
    fs.writeFileSync(process.env.FAKE_CCUSAGE_PID, String(process.pid));
  }
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ daily: [] }));
    process.exit(0);
  }, 15000);
} else {
  const sub = args[0];
  if (sub === "session" && args.includes("--last")) {
    process.stderr.write("error: unknown option '--last' for command 'session'\\n");
    process.exit(1);
  }
  if (mode === "v20_unified") {
    if (sub === "daily") {
      process.stdout.write(JSON.stringify({
        data: [
          { period: "2026-12-26", inputTokens: 1200, outputTokens: 300, cacheReadTokens: 100, cacheCreationTokens: 50, totalTokens: 1650, totalCost: 0.0425, modelsUsed: ["claude-sonnet-4"] },
        ],
        totals: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 100, cacheCreationTokens: 50, totalTokens: 1650, totalCost: 0.0425 },
      }));
    } else if (sub === "weekly") {
      process.stdout.write(JSON.stringify({
        data: [
          { period: "2026-W52", inputTokens: 5000, outputTokens: 1500, cacheReadTokens: 400, cacheCreationTokens: 100, totalTokens: 7000, totalCost: 0.185, modelsUsed: ["gpt-5"] },
        ],
        totals: { inputTokens: 5000, outputTokens: 1500, cacheReadTokens: 400, cacheCreationTokens: 100, totalTokens: 7000, totalCost: 0.185 },
      }));
    } else if (sub === "monthly") {
      process.stdout.write(JSON.stringify({
        data: [
          { period: "2026-12", inputTokens: 20000, outputTokens: 8000, cacheReadTokens: 2000, cacheCreationTokens: 500, totalTokens: 30500, totalCost: 1.25, modelsUsed: ["gemini-2.5-pro"] },
        ],
        totals: { inputTokens: 20000, outputTokens: 8000, cacheReadTokens: 2000, cacheCreationTokens: 500, totalTokens: 30500, totalCost: 1.25 },
      }));
    } else if (sub === "session") {
      // Returned in default cost-descending order; adapter must sort by metadata.lastActivity desc and cap at 10.
      const rows = [
        { period: "raw_secret_session_oldest_high_cost", metadata: { lastActivity: "2026-12-01T08:00:00Z", projectPath: "/Users/alice/secret-oldest" }, inputTokens: 9000, outputTokens: 3000, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 12000, totalCost: 9.99, modelsUsed: ["claude-opus-4"] },
        { period: "raw_secret_session_second_oldest", metadata: { lastActivity: "2026-12-02T09:00:00Z", projectPath: "/Users/alice/secret-second-oldest" }, inputTokens: 8000, outputTokens: 2000, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 10000, totalCost: 8.5, modelsUsed: ["claude-opus-4"] },
        { period: "raw_secret_session_mid_05", metadata: { lastActivity: "2026-12-15T10:00:00Z", projectPath: "/Users/alice/secret-p5" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 3.1, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_06", metadata: { lastActivity: "2026-12-16T10:00:00Z", projectPath: "/Users/alice/secret-p6" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 2.9, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_07", metadata: { lastActivity: "2026-12-17T10:00:00Z", projectPath: "/Users/alice/secret-p7" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 2.5, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_08", metadata: { lastActivity: "2026-12-18T10:00:00Z", projectPath: "/Users/alice/secret-p8" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 2.2, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_09", metadata: { lastActivity: "2026-12-19T10:00:00Z", projectPath: "/Users/alice/secret-p9" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 1.9, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_10", metadata: { lastActivity: "2026-12-20T10:00:00Z", projectPath: "/Users/alice/secret-p10" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 1.6, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_11", metadata: { lastActivity: "2026-12-21T10:00:00Z", projectPath: "/Users/alice/secret-p11" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 1.3, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_12", metadata: { lastActivity: "2026-12-22T10:00:00Z", projectPath: "/Users/alice/secret-p12" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 1.0, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_second_newest", metadata: { lastActivity: "2026-12-25T12:00:00Z", projectPath: "/Users/alice/secret-second-newest" }, inputTokens: 700, outputTokens: 200, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 900, totalCost: 0.4, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_newest_low_cost", metadata: { lastActivity: "2026-12-26T15:30:00Z", projectPath: "/Users/alice/secret-project" }, inputTokens: 900, outputTokens: 200, cacheReadTokens: 50, cacheCreationTokens: 0, totalTokens: 1150, totalCost: 0.05, modelsUsed: ["claude-sonnet-4", "550e8400-e29b-41d4-a716-446655440000"] },
      ];
      process.stdout.write(JSON.stringify({
        data: rows,
        totals: { inputTokens: 22600, outputTokens: 6200, cacheReadTokens: 50, cacheCreationTokens: 0, totalTokens: 28850, totalCost: 35.44 },
      }));
    } else {
      process.stderr.write("unknown subcommand " + process.env.HOME + "/secret\\n");
      process.exit(1);
    }
  } else if (sub === "daily") {
    process.stdout.write(JSON.stringify({
      daily: [
        { date: "2026-12-26", inputTokens: 1200, outputTokens: 300, cacheReadTokens: 100, cacheCreationTokens: 50, totalTokens: 1650, totalCost: 0.0425, modelsUsed: ["claude-sonnet-4"] },
      ],
      totals: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 100, cacheCreationTokens: 50, totalTokens: 1650, totalCost: 0.0425 },
    }));
  } else if (sub === "weekly") {
    process.stdout.write(JSON.stringify({
      weekly: [
        { week: "2026-W52", inputTokens: 5000, outputTokens: 1500, cacheReadTokens: 400, cacheCreationTokens: 100, totalTokens: 7000, totalCost: 0.185, modelsUsed: ["gpt-5"] },
      ],
      totals: { inputTokens: 5000, outputTokens: 1500, cacheReadTokens: 400, cacheCreationTokens: 100, totalTokens: 7000, totalCost: 0.185 },
    }));
  } else if (sub === "monthly") {
    process.stdout.write(JSON.stringify({
      monthly: [
        { month: "2026-12", inputTokens: 20000, outputTokens: 8000, cacheReadTokens: 2000, cacheCreationTokens: 500, totalTokens: 30500, totalCost: 1.25, modelsUsed: ["gemini-2.5-pro"] },
      ],
      totals: { inputTokens: 20000, outputTokens: 8000, cacheReadTokens: 2000, cacheCreationTokens: 500, totalTokens: 30500, totalCost: 1.25 },
    }));
  } else if (sub === "session") {
    process.stdout.write(JSON.stringify({
      sessions: [
        {
          sessionId: "raw_secret_session_987654321",
          projectPath: "/Users/alice/secret-project",
          lastActivity: "2026-12-26T10:00:00Z",
          inputTokens: 900,
          outputTokens: 200,
          cacheReadTokens: 50,
          cacheCreationTokens: 0,
          totalTokens: 1150,
          totalCost: 0.021,
          modelsUsed: ["claude-sonnet-4", "550e8400-e29b-41d4-a716-446655440000"],
        },
      ],
      totals: { inputTokens: 900, outputTokens: 200, cacheReadTokens: 50, cacheCreationTokens: 0, totalTokens: 1150, totalCost: 0.021 },
    }));
  } else {
    process.stderr.write("unknown subcommand " + process.env.HOME + "/secret\\n");
    process.exit(1);
  }
}
`,
  );

  const ccFakeBin =
    process.platform === "win32"
      ? path.join(ccFakeDir, "ccusage.cmd")
      : path.join(ccFakeDir, "ccusage");
  if (process.platform === "win32") {
    fs.writeFileSync(ccFakeBin, `@echo off\r\n"${process.execPath}" "${ccScriptPath}" %*\r\n`);
  } else {
    fs.writeFileSync(ccFakeBin, `#!/bin/sh\nexec "${process.execPath}" "${ccScriptPath}" "$@"\n`);
    fs.chmodSync(ccFakeBin, 0o755);
  }

  // 4a. Discover must NOT spawn ccusage
  const [ccInit, ccDisc] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_LOG: ccLogPath },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(ccInit.protocolVersion, "1.0");
  assert.equal(ccInit.capabilities.launch, false);
  assert.equal(ccInit.capabilities.resume, false);
  assert.equal(ccInit.capabilities.discover, true);
  assert.equal(ccInit.capabilities.history, true);
  assert.deepEqual(
    ccDisc.sessions.map((s) => s.id),
    ["ccusage_daily_7d", "ccusage_weekly_4w", "ccusage_monthly_3m", "ccusage_sessions_10"],
  );
  for (const view of ccDisc.sessions) {
    assert.equal(view.resumable, false, `Expected resumable=false for ${view.id}`);
  }
  assert.equal(fs.existsSync(ccLogPath), false, "agenthub/discover must not spawn ccusage");

  // 4b. Probe + daily/weekly/monthly/session JSON success + env/flag + redaction + invalid sessionId
  const [ccProbe, ccDaily, ccWeekly, ccMonthly, ccSessions, ccInvalidHist] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_LOG: ccLogPath },
    [
      ["agenthub/probe", {}],
      ["agenthub/history", { sessionId: "ccusage_daily_7d" }],
      ["agenthub/history", { sessionId: "ccusage_weekly_4w" }],
      ["agenthub/history", { sessionId: "ccusage_monthly_3m" }],
      ["agenthub/history", { sessionId: "ccusage_sessions_10" }],
      ["agenthub/history", { sessionId: "ccusage_../etc/passwd" }],
    ],
  );
  assert.equal(ccProbe.available, true);
  assert.equal(ccProbe.binary_path, ccFakeBin);
  assert.equal(ccProbe.version, "20.1.4");
  assert.equal(ccProbe.error, null);
  assert.match(ccDaily.items[0].text, /2026-12-26/);
  assert.match(ccDaily.items[0].text, /1,650/);
  assert.match(ccWeekly.items[0].text, /2026-W52/);
  assert.match(ccMonthly.items[0].text, /2026-12/);
  assert.match(ccSessions.items[0].text, /Session #1/);
  assert.ok(!ccSessions.items[0].text.includes("raw_secret_session_987654321"));
  assert.ok(!ccSessions.items[0].text.includes("/Users/alice/secret-project"));
  assert.ok(!ccSessions.items[0].text.includes("550e8400-e29b-41d4-a716-446655440000"));
  assert.ok(!ccSessions.items[0].text.includes(tmpHome));
  assert.deepEqual(ccInvalidHist.items, []);

  const invocations = fs
    .readFileSync(ccLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(invocations.length, 5); // probe + 4 valid views (invalid sessionId must not invoke CLI)
  for (const inv of invocations) {
    assert.equal(inv.env.DO_NOT_TRACK, "1");
    assert.equal(inv.env.CCUSAGE_TELEMETRY_DISABLED, "1");
    assert.equal(inv.env.LOG_LEVEL, "0");
    assert.equal(inv.env.NO_COLOR, "1");
  }
  assert.deepEqual(invocations[1].args, ["daily", "--last", "7", "--json", "--offline"]);
  assert.deepEqual(invocations[2].args, ["weekly", "--last", "4", "--json", "--offline"]);
  assert.deepEqual(invocations[3].args, ["monthly", "--last", "3", "--json", "--offline"]);
  assert.deepEqual(invocations[4].args, ["session", "--json", "--offline"]);

  // 4b2. ccusage v20.1.4 unified JSON contract (period + metadata.lastActivity) & session recent-activity sort/cap
  const [ccV20Daily, ccV20Weekly, ccV20Monthly, ccV20Sessions] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CCUSAGE_BINARY: ccFakeBin,
      FAKE_CCUSAGE_MODE: "v20_unified",
    },
    [
      ["agenthub/history", { sessionId: "ccusage_daily_7d" }],
      ["agenthub/history", { sessionId: "ccusage_weekly_4w" }],
      ["agenthub/history", { sessionId: "ccusage_monthly_3m" }],
      ["agenthub/history", { sessionId: "ccusage_sessions_10" }],
    ],
  );
  assert.match(ccV20Daily.items[0].text, /\| 2026-12-26 \|/);
  assert.ok(!ccV20Daily.items[0].text.includes("Row #1"), "Unified daily row must display period, not Row #1");
  assert.match(ccV20Weekly.items[0].text, /\| 2026-W52 \|/);
  assert.ok(!ccV20Weekly.items[0].text.includes("Row #1"), "Unified weekly row must display period, not Row #1");
  assert.match(ccV20Monthly.items[0].text, /\| 2026-12 \|/);
  assert.ok(!ccV20Monthly.items[0].text.includes("Row #1"), "Unified monthly row must display period, not Row #1");

  const v20SessText = ccV20Sessions.items[0].text;
  assert.match(v20SessText, /\| Session #1 \| 2026-12-26T15:30:00Z \|/);
  assert.match(v20SessText, /\| Session #2 \| 2026-12-25T12:00:00Z \|/);
  assert.match(v20SessText, /\| Session #10 \| 2026-12-15T10:00:00Z \|/);
  assert.ok(!v20SessText.includes("Session #11"), "Recent Sessions must be capped at 10 rows");
  assert.ok(!v20SessText.includes("2026-12-01T08:00:00Z"), "Oldest high-cost session must be excluded after recent-activity sort/cap");
  assert.ok(!v20SessText.includes("2026-12-02T09:00:00Z"), "Second-oldest session must be excluded after recent-activity sort/cap");
  assert.match(v20SessText, /Showing 10 of 12 rows/);
  assert.match(
    v20SessText,
    /\*\*Totals \(shown rows\)\*\*: 6,850 tokens \(in: 5,600, out: 1,200, cache: 50\) · \*\*Cost\*\*: \$16\.95/,
    "Recent Sessions (>10 rows with payload.totals) must aggregate Totals from the 10 shown rows",
  );
  assert.ok(
    !v20SessText.includes("28,850") && !v20SessText.includes("$35.44"),
    "Recent Sessions must not display full-history payload.totals when capped to 10 rows",
  );
  assert.ok(!v20SessText.includes("raw_secret_session_"), "Session IDs must remain anonymous");
  assert.ok(!v20SessText.includes("/Users/alice/secret"), "Session project paths must not leak");
  assert.ok(!v20SessText.includes("550e8400-e29b-41d4-a716-446655440000"), "UUIDs must be redacted");

  // 4c. Empty data, large output truncation, malformed JSON, schema drift
  const [ccEmpty] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "empty" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  assert.match(ccEmpty.items[0].text, /No local usage records/i);

  const [ccLarge] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "large" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  assert.match(ccLarge.items[0].text, /256 KiB|truncated/i);

  const [ccMalformed] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "malformed" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  assert.match(ccMalformed.items[0].text, /malformed JSON/i);

  const [ccDrift] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "drift" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  assert.match(ccDrift.items[0].text, /schema drift|Unexpected/i);

  // 4c1. Row-level schema drift regressions: no-metric rows, valid zero-usage rows, and mixed rows
  const [ccRowNoMetrics] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "row_drift_no_metrics" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const rowNoMetricsText = ccRowNoMetrics.items[0].text;
  assert.match(rowNoMetricsText, /schema drift/i, "Rows lacking parseable usage metrics must report schema drift");
  assert.match(rowNoMetricsText, /1 of 1 row\(s\) missing recognizable usage metrics/);
  assert.ok(!rowNoMetricsText.includes("Row #1"), "Drifted row must not render as Row #1");
  assert.ok(!rowNoMetricsText.includes("$0.0000"), "Drifted row must not render fake $0.0000 usage");

  const [ccRowValidZero] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "row_valid_zero" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const rowValidZeroText = ccRowValidZero.items[0].text;
  assert.ok(!/schema drift/i.test(rowValidZeroText), "Legitimate zero-usage row must not trigger schema drift");
  assert.match(rowValidZeroText, /\| 2026-12-26 \| 0 \| 0 \| 0 \| 0 \| \$0\.0000 \| - \|/);
  assert.match(
    rowValidZeroText,
    /\*\*Totals\*\*: 0 tokens \(in: 0, out: 0, cache: 0\) · \*\*Cost\*\*: \$0\.0000/,
  );

  const [ccRowMixed] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "row_mixed_drift" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const rowMixedText = ccRowMixed.items[0].text;
  assert.match(rowMixedText, /schema drift/i, "Mixed valid and no-metric rows must report schema drift");
  assert.match(rowMixedText, /1 of 2 row\(s\) missing recognizable usage metrics/);
  assert.ok(!rowMixedText.includes("Row #2"), "Mixed drifted row must not render as Row #2");
  assert.ok(!rowMixedText.includes("$0.0000"), "Mixed drifted row must not render fake $0.0000 usage");

  // 4c2. Non-zero exit failure branch must only return exit status + controlled category (never raw stderr/paths/IDs)
  const [ccExitErr] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "exit_error" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const exitErrText = ccExitErr.items[0].text;
  assert.match(exitErrText, /exited with status 1 \(command execution failed\)/);
  for (const forbidden of [
    tmpHome,
    "secret-home-dir",
    "usage-ledger.jsonl",
    "/data",
    "secret-data-dir",
    "session-dump.json",
    "C:/",
    "secret-win-dir",
    "report.log",
    "raw_secret_session_err_12345",
    "550e8400-e29b-41d4-a716-446655440000",
    "sess_secretToken999",
  ]) {
    assert.ok(
      !exitErrText.includes(forbidden),
      `Non-zero exit message must not leak "${forbidden}": ${exitErrText}`,
    );
  }

  const [ccExitOptErr] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CCUSAGE_BINARY: ccFakeBin,
      FAKE_CCUSAGE_MODE: "exit_error_unknown_opt",
    },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const exitOptText = ccExitOptErr.items[0].text;
  assert.match(exitOptText, /exited with status 1 \(unsupported CLI option or subcommand\)/);
  for (const forbidden of [tmpHome, "opt-secret", "config.json", "--bad"]) {
    assert.ok(
      !exitOptText.includes(forbidden),
      `Classified exit message must not leak "${forbidden}": ${exitOptText}`,
    );
  }

  // 4d. Missing binary, probe failure modes (exit 2 & hang timeout), & read-only method rejection
  const [ccProbeExit2] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "probe_exit_2" },
    [["agenthub/probe", {}]],
  );
  assert.equal(ccProbeExit2.available, false);
  assert.equal(ccProbeExit2.binary_path, null);
  assert.equal(ccProbeExit2.version, null);
  assert.match(ccProbeExit2.error || "", /exited with status 2 \(command execution failed\)/);
  for (const forbidden of [
    tmpHome,
    "stdout-secret-leak",
    "probe-stdout-secret",
    "stderr-secret-leak",
    "probe-stderr-secret",
    "config.json",
    "/data/probe-secret",
    "550e8400-e29b-41d4-a716-446655440000",
  ]) {
    assert.ok(
      !(ccProbeExit2.error || "").includes(forbidden),
      `Probe exit-2 error must not echo raw output "${forbidden}": ${ccProbeExit2.error}`,
    );
  }

  const probeHangPidPath = path.join(ccFakeDir, "probe-hang.pid");
  const probeHangStartMs = Date.now();
  const [ccProbeHang] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CCUSAGE_BINARY: ccFakeBin,
      FAKE_CCUSAGE_MODE: "probe_hang",
      FAKE_CCUSAGE_PID: probeHangPidPath,
    },
    [["agenthub/probe", {}]],
  );
  const probeHangElapsedMs = Date.now() - probeHangStartMs;
  assert.ok(probeHangElapsedMs < 5000, `Expected hanging probe to time out promptly, took ${probeHangElapsedMs}ms`);
  assert.equal(ccProbeHang.available, false);
  assert.equal(ccProbeHang.binary_path, null);
  assert.equal(ccProbeHang.version, null);
  assert.match(ccProbeHang.error || "", /timed out after 2500 ms/);
  for (const forbidden of [tmpHome, "hang-stdout-leak", "probe-hang-secret", "hang-stderr-leak", "/data/probe-hang-dir"]) {
    assert.ok(
      !(ccProbeHang.error || "").includes(forbidden),
      `Probe timeout error must not echo raw output "${forbidden}": ${ccProbeHang.error}`,
    );
  }
  if (fs.existsSync(probeHangPidPath)) {
    const hangPid = Number(fs.readFileSync(probeHangPidPath, "utf8").trim());
    let hangAlive = false;
    try {
      process.kill(hangPid, 0);
      hangAlive = true;
    } catch {
      hangAlive = false;
    }
    assert.equal(hangAlive, false, `Expected timed-out probe process ${hangPid} to exit`);
  }

  const ccMissingResps = await callAdapterRaw(
    path.join(rootDir, "plugins/ccusage"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CCUSAGE_BINARY: path.join(tmpHome, "does-not-exist-ccusage"),
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/history", { sessionId: "ccusage_daily_7d" }],
      ["session/new", { cwd: tmpHome }],
      ["session/load", { sessionId: "ccusage_daily_7d", cwd: tmpHome }],
      ["session/prompt", { sessionId: "ccusage_daily_7d", prompt: [{ text: "hi" }] }],
    ],
  );
  assert.equal(ccMissingResps[0].result?.available, false);
  assert.equal(ccMissingResps[0].result?.binary_path, null);
  assert.match(ccMissingResps[1].result?.items?.[0]?.text || "", /not installed|could not be found/i);
  for (const idx of [2, 3, 4]) {
    assert.ok(ccMissingResps[idx].error, `Expected JSON-RPC error for read-only request index ${idx}`);
    assert.match(ccMissingResps[idx].error.message, /read-only/i);
  }

  // 4e. session/cancel on slow fake CLI
  {
    const ccPluginDir = path.join(rootDir, "plugins/ccusage");
    const ccChild = spawn(process.execPath, ["adapter.mjs"], {
      cwd: ccPluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CCUSAGE_BINARY: ccFakeBin,
        FAKE_CCUSAGE_MODE: "slow",
        FAKE_CCUSAGE_PID: ccPidPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: ccChild.stdout, crlfDelay: Infinity });
    const pending = new Map();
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
    try {
      const startMs = Date.now();
      const histPromise = new Promise((resolve) => {
        pending.set(1, { resolve });
        ccChild.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "agenthub/history",
            params: { sessionId: "ccusage_daily_7d" },
          }) + "\n",
        );
      });
      // Wait until the slow fake CLI has started (PID file written), then send session/cancel notification
      const waitDeadline = Date.now() + 2000;
      while (!fs.existsSync(ccPidPath) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(fs.existsSync(ccPidPath), "Expected slow fake CLI to write PID file before cancel");
      const slowPid = Number(fs.readFileSync(ccPidPath, "utf8").trim());
      assert.ok(Number.isInteger(slowPid) && slowPid > 0, "Expected valid slow fake CLI PID");
      ccChild.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "ccusage_daily_7d" },
        }) + "\n",
      );
      const cancelResp = await histPromise;
      const elapsedMs = Date.now() - startMs;
      assert.ok(elapsedMs < 3500, `Expected session/cancel to resolve promptly, took ${elapsedMs}ms`);
      assert.match(cancelResp.result?.items?.[0]?.text || "", /cancelled/i);
      let stillAlive = false;
      try {
        process.kill(slowPid, 0);
        stillAlive = true;
      } catch {
        stillAlive = false;
      }
      assert.equal(stillAlive, false, `Expected cancelled slow fake CLI process ${slowPid} to exit`);
    } finally {
      ccChild.kill();
    }
  }
  console.log("PASS: ccusage read-only utility plugin fixture test");

  // 5. Version bump and Windows npm .cmd shim resolution checks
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
  const { resolveSpawnSpec: resolveCcusageSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/ccusage/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveCcusageSpawn]) {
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
