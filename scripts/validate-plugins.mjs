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
  assert.ok(!zEntry?.aliases?.includes("opencode"), "zcode must no longer claim opencode alias");
  assert.ok(zEntry?.aliases?.includes("z_code"));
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

  // 3b. OpenCode native ACP fake-CLI fixture tests
  const ocEntry = registry.plugins.find((p) => p.id === "opencode");
  assert.ok(ocEntry, "opencode plugin must be present in registry.json");
  assert.equal(ocEntry.session_prefix, "opencode_");
  assert.deepEqual(ocEntry.aliases, ["opencode_cli"]);
  assert.deepEqual(ocEntry.capabilities, {
    discover: true,
    launch: true,
    resume: true,
    models: true,
    history: true,
    approvals: true,
  });
  const ocIconSvg = fs.readFileSync(path.join(rootDir, "plugins/opencode/icon.svg"), "utf8");
  assert.doesNotMatch(ocIconSvg, /<script|javascript:|xlink:href|href\s*=\s*["']https?:|on\w+\s*=/i);

  const fakeOcDir = path.join(tmpHome, "fake-opencode");
  fs.mkdirSync(fakeOcDir, { recursive: true });
  const fakeOcScript = path.join(fakeOcDir, "fake-opencode.mjs");
  const fakeCancelLog = path.join(fakeOcDir, "cancel.log");
  fs.writeFileSync(
    fakeOcScript,
    `import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("opencode 2.6.7\\n");
  process.exit(0);
}
if (args[0] !== "acp") {
  process.stderr.write("unexpected args: " + args.join(" ") + "\\n");
  process.exit(2);
}

const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const pendingPerms = new Map();
let nextPermId = 100;
let nextSessionNum = 1;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  if (msg.id !== undefined && msg.method === undefined) {
    const waiter = pendingPerms.get(String(msg.id));
    if (waiter) {
      pendingPerms.delete(String(msg.id));
      waiter(msg);
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    if (typeof params.protocolVersion !== "number" || !Number.isInteger(params.protocolVersion) || params.protocolVersion !== 1) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "protocolVersion must be integer 1" } });
      return;
    }
    write({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "opencode", version: "2.6.7" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (method === "session/new") {
    if (!params.cwd || !path.isAbsolute(String(params.cwd))) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "cwd must be absolute" } });
      return;
    }
    if (!Array.isArray(params.mcpServers)) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "mcpServers must be an array" } });
      return;
    }
    const configOptions =
      process.env.FAKE_OPENCODE_NO_MODELS === "1"
        ? []
        : [
            {
              configId: "model",
              name: "Model",
              currentValue: "anthropic/claude-sonnet-4-5",
              options: [
                { value: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
                { value: "openai/gpt-5", name: "GPT-5" },
              ],
            },
            {
              configId: "mode",
              name: "Mode",
              currentValue: "code",
              options: [{ value: "code", name: "Code" }],
            },
          ];
    const newSid = "ses_new_" + nextSessionNum++;
    write({ jsonrpc: "2.0", id, result: { sessionId: newSid, configOptions } });
    return;
  }

  if (method === "session/list") {
    write({
      jsonrpc: "2.0",
      id,
      result: {
        sessions: [
          {
            sessionId: "ses_existing_1",
            cwd: "/tmp/ocproj",
            title: "Refactor ACP",
            model: "anthropic/claude-sonnet-4-5",
            updatedAt: "2026-12-22T12:00:00Z",
          },
        ],
      },
    });
    return;
  }

  if (method === "session/load") {
    if (!params.cwd || !path.isAbsolute(String(params.cwd)) || !Array.isArray(params.mcpServers)) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "invalid load params" } });
      return;
    }
    const sid = String(params.sessionId || "");
    if (sid.startsWith("ses_new_")) {
      setTimeout(() => {
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "PAST" } },
          },
        });
        write({ jsonrpc: "2.0", id, result: { sessionId: sid } });
      }, 180);
      return;
    }
    setTimeout(() => {
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "inspect opencode acp" } },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "checking files" } },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", toolCallId: "tc_1", title: "git status", status: "running" },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: "completed", content: { type: "text", text: "clean" } },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All good." } },
        },
      });
      write({ jsonrpc: "2.0", id, result: { sessionId: sid } });
    }, 15);
    return;
  }

  if (method === "session/resume") {
    const sid = String(params.sessionId || "");
    write({ jsonrpc: "2.0", id, result: { sessionId: sid, resumed: true } });
    return;
  }

  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    const text = Array.isArray(params.prompt) ? params.prompt.map((p) => p?.text || "").join("") : "";
    if (text.startsWith("approve:")) {
      const reqId = nextPermId++;
      pendingPerms.set(String(reqId), (resp) => {
        const optionId = resp?.result?.outcome?.optionId || "cancelled";
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm=" + optionId } },
          },
        });
        write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", permissionOption: optionId } });
      });
      write({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc_perm", title: "run shell" },
          options: [
            { optionId: "once", name: "Allow once", kind: "allow_once" },
            { optionId: "always", name: "Always allow", kind: "allow_always" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      return;
    }
    if (text.startsWith("delayed:")) {
      const payload = text.slice("delayed:".length);
      setTimeout(() => {
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: payload } },
          },
        });
        write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }, 70);
      return;
    }
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello from opencode" } },
      },
    });
    write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (method === "session/cancel") {
    if (process.env.FAKE_OPENCODE_CANCEL_LOG) {
      fs.appendFileSync(process.env.FAKE_OPENCODE_CANCEL_LOG, String(params.sessionId || "") + "\\n");
    }
    return;
  }

  if (id !== undefined) {
    write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
  }
});
`,
  );

  let fakeOcBin;
  if (process.platform === "win32") {
    fakeOcBin = path.join(fakeOcDir, "opencode.cmd");
    fs.writeFileSync(fakeOcBin, `@echo off\r\n"${process.execPath}" "%dp0%\\fake-opencode.mjs" %*\r\n`);
  } else {
    fakeOcBin = path.join(fakeOcDir, "opencode");
    fs.writeFileSync(fakeOcBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeOcScript}" "$@"\n`);
    fs.chmodSync(fakeOcBin, 0o755);
  }

  // 3b-i. Missing binary probe & graceful empty metadata fallbacks
  const [ocMissInit, ocMissProbe, ocMissDisc, ocMissModels, ocMissHist] = await callAdapter(
    path.join(rootDir, "plugins/opencode"),
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: path.join(tmpHome, "does-not-exist-opencode") },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "opencode_ses_existing_1" }],
    ],
  );
  assert.equal(ocMissInit.protocolVersion, "1.0");
  assert.equal(ocMissInit.capabilities.approvals, true);
  assert.equal(ocMissProbe.available, false);
  assert.equal(ocMissProbe.binary_path, null);
  assert.ok(typeof ocMissProbe.error === "string" && ocMissProbe.error.length > 0);
  assert.deepEqual(ocMissDisc.sessions, []);
  assert.deepEqual(ocMissModels.models, []);
  assert.deepEqual(ocMissHist.items, []);

  // 3b-ii. Interactive fake-CLI ACP lifecycle (probe, launch/stream, permissions, cancel, load/resume, discover/history/models)
  const ocManifest = JSON.parse(fs.readFileSync(path.join(rootDir, "plugins/opencode/plugin.json"), "utf8"));
  const ocChild = spawn(process.execPath, ocManifest.runtime.args, {
    cwd: path.join(rootDir, "plugins/opencode"),
    env: {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCODE_BINARY: fakeOcBin,
      FAKE_OPENCODE_CANCEL_LOG: fakeCancelLog,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const ocRl = readline.createInterface({ input: ocChild.stdout, crlfDelay: Infinity });
    const ocPending = new Map();
    const ocUpdates = [];
    const ocPermRequests = [];
    let ocNextId = 1;
    let nextPermDecision = "once";

    ocRl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.method === "session/update") {
        ocUpdates.push(msg.params);
        return;
      }
      if (msg.method === "session/request_permission") {
        ocPermRequests.push(msg.params);
        ocChild.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: { outcome: "selected", optionId: nextPermDecision } },
          }) + "\n",
        );
        return;
      }
      if (msg.id !== undefined && ocPending.has(msg.id)) {
        const p = ocPending.get(msg.id);
        ocPending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    });

    const ocRpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ocNextId++;
        ocPending.set(id, { resolve, reject });
        ocChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const ocInit = await ocRpc("initialize", { protocolVersion: "1.0" });
    assert.equal(ocInit.protocolVersion, "1.0");
    assert.deepEqual(ocInit.capabilities, ocEntry.capabilities);

    const ocProbe = await ocRpc("agenthub/probe", {});
    assert.equal(ocProbe.available, true);
    assert.equal(ocProbe.binary_path, fakeOcBin);
    assert.equal(ocProbe.version, "opencode 2.6.7");
    assert.equal(ocProbe.error, null);

    // Launch with relative cwd and omitted mcpServers -> adapter normalizes to absolute cwd and []
    const ocNew = await ocRpc("session/new", { cwd: "." });
    assert.equal(ocNew.sessionId, "opencode_ses_new_1");

    // Streaming prompt with opencode_ prefix rewriting
    const ocPrompt = await ocRpc("session/prompt", {
      sessionId: "opencode_ses_new_1",
      prompt: [{ type: "text", text: "say hello" }],
    });
    assert.equal(ocPrompt.stopReason, "end_turn");
    assert.ok(
      ocUpdates.some(
        (u) => u.sessionId === "opencode_ses_new_1" && u.update?.content?.text === "hello from opencode",
      ),
      "expected prefixed streaming session/update",
    );

    // Bidirectional permission round-trip for once, always, reject
    for (const decision of ["once", "always", "reject"]) {
      nextPermDecision = decision;
      const permRes = await ocRpc("session/prompt", {
        sessionId: "opencode_ses_new_1",
        prompt: [{ type: "text", text: `approve:${decision}` }],
      });
      assert.equal(permRes.permissionOption, decision);
    }
    assert.equal(ocPermRequests.length, 3);
    assert.ok(ocPermRequests.every((p) => p.sessionId === "opencode_ses_new_1"));

    // Cancel notification forwards native session ID
    ocChild.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "opencode_ses_new_1" },
      }) + "\n",
    );

    // Resume & load
    const ocResumed = await ocRpc("session/resume", { sessionId: "opencode_ses_existing_1", cwd: "." });
    assert.equal(ocResumed.sessionId, "opencode_ses_existing_1");
    assert.equal(ocResumed.resumed, true);
    const ocLoaded = await ocRpc("session/load", { sessionId: "opencode_ses_existing_1", cwd: "." });
    assert.equal(ocLoaded.sessionId, "opencode_ses_existing_1");

    // Verify cancel log received native ID
    const cancelLines = fs.readFileSync(fakeCancelLog, "utf8").trim().split(/\r?\n/);
    assert.ok(cancelLines.includes("ses_new_1"), "expected session/cancel with native sessionId");

    // Metadata RPCs: discover, history (buffered without leaking live updates), models
    const ocDisc = await ocRpc("agenthub/discover", {});
    assert.equal(ocDisc.sessions.length, 1);
    assert.equal(ocDisc.sessions[0].id, "opencode_ses_existing_1");
    assert.equal(ocDisc.sessions[0].cwd, "/tmp/ocproj");
    assert.equal(ocDisc.sessions[0].title, "Refactor ACP");

    const updatesBeforeHist = ocUpdates.length;
    const ocHist = await ocRpc("agenthub/history", { sessionId: "opencode_ses_existing_1" });
    assert.equal(ocUpdates.length, updatesBeforeHist, "agenthub/history replay must not leak live session/update");
    assert.deepEqual(
      ocHist.items.map((i) => i.type),
      ["userMessage", "thinking", "commandExecution", "agentMessage"],
    );
    assert.equal(ocHist.items[0].text, "inspect opencode acp");
    assert.equal(ocHist.items[2].command, "git status");
    assert.equal(ocHist.items[2].output, "clean");
    assert.equal(ocHist.items[3].text, "All good.");

    // Concurrent same-session history reads must share in-flight load, return identical items, and leak no live updates
    const updatesBeforeConcurrentHist = ocUpdates.length;
    const [ocHistA, ocHistB] = await Promise.all([
      ocRpc("agenthub/history", { sessionId: "opencode_ses_existing_1" }),
      ocRpc("agenthub/history", { sessionId: "opencode_ses_existing_1" }),
    ]);
    assert.deepEqual(ocHistA.items, ocHist.items);
    assert.deepEqual(ocHistB.items, ocHist.items);
    assert.equal(
      ocUpdates.length,
      updatesBeforeConcurrentHist,
      "concurrent agenthub/history must not leak live session/update",
    );

    // Subsequent serial read after concurrent load completes must still work cleanly
    const ocHistAfter = await ocRpc("agenthub/history", { sessionId: "opencode_ses_existing_1" });
    assert.deepEqual(ocHistAfter.items, ocHist.items);
    assert.equal(
      ocUpdates.length,
      updatesBeforeConcurrentHist,
      "post-concurrent agenthub/history must not leak live session/update",
    );

    // Concurrent same-session session/prompt (70ms -> LIVE) and agenthub/history (180ms -> PAST):
    // Order 1: prompt sent first, then history
    const updatesBeforeOrder1 = ocUpdates.length;
    const [order1Prompt, order1Hist] = await Promise.all([
      ocRpc("session/prompt", {
        sessionId: "opencode_ses_new_1",
        prompt: [{ type: "text", text: "delayed:LIVE" }],
      }),
      ocRpc("agenthub/history", { sessionId: "opencode_ses_new_1" }),
    ]);
    assert.equal(order1Prompt.stopReason, "end_turn");
    const order1LiveUpdates = ocUpdates.slice(updatesBeforeOrder1);
    assert.deepEqual(
      order1LiveUpdates.map((u) => ({ sid: u.sessionId, text: u.update?.content?.text })),
      [{ sid: "opencode_ses_new_1", text: "LIVE" }],
      "order 1 (prompt then history): host must receive LIVE exactly once and no PAST",
    );
    assert.deepEqual(
      order1Hist.items.map((i) => ({ type: i.type, text: i.text })),
      [{ type: "userMessage", text: "PAST" }],
      "order 1 (prompt then history): history must contain only PAST and no LIVE",
    );

    // Order 2: history sent first, then prompt
    const updatesBeforeOrder2 = ocUpdates.length;
    const [order2Hist, order2Prompt] = await Promise.all([
      ocRpc("agenthub/history", { sessionId: "opencode_ses_new_1" }),
      ocRpc("session/prompt", {
        sessionId: "opencode_ses_new_1",
        prompt: [{ type: "text", text: "delayed:LIVE" }],
      }),
    ]);
    assert.equal(order2Prompt.stopReason, "end_turn");
    const order2LiveUpdates = ocUpdates.slice(updatesBeforeOrder2);
    assert.deepEqual(
      order2LiveUpdates.map((u) => ({ sid: u.sessionId, text: u.update?.content?.text })),
      [{ sid: "opencode_ses_new_1", text: "LIVE" }],
      "order 2 (history then prompt): host must receive LIVE exactly once and no PAST",
    );
    assert.deepEqual(
      order2Hist.items.map((i) => ({ type: i.type, text: i.text })),
      [{ type: "userMessage", text: "PAST" }],
      "order 2 (history then prompt): history must contain only PAST and no LIVE",
    );

    // Cross-session concurrency + non-blocking approval & cancel while history is in flight
    const ocNew2 = await ocRpc("session/new", { cwd: "." });
    assert.equal(ocNew2.sessionId, "opencode_ses_new_2");
    nextPermDecision = "once";
    const updatesBeforeCross = ocUpdates.length;
    const crossHistPromise = ocRpc("agenthub/history", { sessionId: "opencode_ses_new_1" });
    const crossPermPromise = ocRpc("session/prompt", {
      sessionId: "opencode_ses_new_1",
      prompt: [{ type: "text", text: "approve:once" }],
    });
    const crossOtherPromptPromise = ocRpc("session/prompt", {
      sessionId: "opencode_ses_new_2",
      prompt: [{ type: "text", text: "delayed:OTHER_LIVE" }],
    });
    ocChild.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "opencode_ses_new_2" },
      }) + "\n",
    );
    const [crossHist, crossPerm, crossOtherPrompt] = await Promise.all([
      crossHistPromise,
      crossPermPromise,
      crossOtherPromptPromise,
    ]);
    assert.deepEqual(
      crossHist.items.map((i) => ({ type: i.type, text: i.text })),
      [{ type: "userMessage", text: "PAST" }],
      "cross-session: history must contain only PAST",
    );
    assert.equal(crossPerm.permissionOption, "once", "approval must not be blocked by in-flight history");
    assert.equal(crossOtherPrompt.stopReason, "end_turn");
    const crossLiveUpdates = ocUpdates.slice(updatesBeforeCross);
    assert.ok(
      crossLiveUpdates.some(
        (u) => u.sessionId === "opencode_ses_new_2" && u.update?.content?.text === "OTHER_LIVE",
      ),
      "cross-session: second session must stream concurrently",
    );
    assert.ok(
      !crossLiveUpdates.some((u) => u.update?.content?.text === "PAST"),
      "cross-session: history replay must not leak to host",
    );
    const cancelLinesAfterCross = fs.readFileSync(fakeCancelLog, "utf8").trim().split(/\r?\n/);
    assert.ok(
      cancelLinesAfterCross.includes("ses_new_2"),
      "session/cancel must forward without being blocked by history",
    );

    const ocModels = await ocRpc("agenthub/models", {});
    assert.deepEqual(
      ocModels.models.map((m) => m.id),
      ["anthropic/claude-sonnet-4-5", "openai/gpt-5"],
    );
  } finally {
    ocChild.kill();
  }

  // 3b-iii. Graceful empty models fallback when configOptions omits model
  const [ocEmptyModels] = await callAdapter(
    path.join(rootDir, "plugins/opencode"),
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: fakeOcBin, FAKE_OPENCODE_NO_MODELS: "1" },
    [["agenthub/models", {}]],
  );
  assert.deepEqual(ocEmptyModels.models, []);
  console.log("PASS: opencode ACP plugin fake-CLI fixture test");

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
  const { resolveSpawnSpec: resolveOpencodeSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/opencode/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveOpencodeSpawn]) {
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
