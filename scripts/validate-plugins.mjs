import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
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

  const seenPrefixes = new Set();
  for (const plugin of reg.plugins) {
    assert.match(plugin.id, /^[a-z][a-z0-9_-]{1,63}$/);
    assert.ok(plugin.session_prefix, `Missing session_prefix for ${plugin.id}`);
    assert.ok(!seenPrefixes.has(plugin.session_prefix), `Duplicate session_prefix ${plugin.session_prefix}`);
    seenPrefixes.add(plugin.session_prefix);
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
const registry = validateRegistryOnDisk(rootDir, { minPlugins: 4 });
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

  // 4. Qwen Code isolated fake-CLI, streaming, model switching, tool result & ~/.qwen isolation tests
  const qwenEntry = registry.plugins.find((p) => p.id === "qwen_code");
  assert.ok(qwenEntry, "Missing qwen_code entry in registry.json");
  assert.equal(qwenEntry.session_prefix, "qwen_");
  assert.deepEqual(qwenEntry.aliases, ["qwen", "qwencode"]);
  assert.equal(qwenEntry.runtime?.transport, "acp_stdio");
  assert.deepEqual(qwenEntry.runtime?.binary_hints, ["qwen"]);

  // 4a. History & sidecars under ~/.qwen + negative isolation check against ~/.gemini (already created in step 3)
  const qwenProjChats = path.join(tmpHome, ".qwen", "projects", "tmp-qwenproj", "chats");
  fs.mkdirSync(qwenProjChats, { recursive: true });
  fs.writeFileSync(path.join(qwenProjChats, "sess_001.cwd.json"), JSON.stringify({ cwd: "/tmp/qwenproj" }));
  fs.writeFileSync(path.join(qwenProjChats, "sess_001.title.json"), JSON.stringify({ title: "通义千问测试会话" }));
  fs.writeFileSync(
    path.join(qwenProjChats, "sess_001.jsonl"),
    [
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-26T00:00:00Z",
        message: { role: "user", parts: [{ text: "请运行单元测试" }] },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-26T00:00:01Z",
        model: "qwen-route:v1:qwen3-coder-plus",
        usageMetadata: {
          promptTokenCount: 200,
          cachedContentTokenCount: 50,
          candidatesTokenCount: 60,
          thoughtsTokenCount: 20,
        },
        message: {
          role: "model",
          parts: [
            { thought: true, text: "先执行测试命令" },
            { functionCall: { id: "call_1", name: "run_shell_command", args: { command: "npm test" } } },
          ],
        },
      }),
      JSON.stringify({
        type: "tool_result",
        timestamp: "2026-12-26T00:00:02Z",
        toolCallResult: {
          callId: "call_1",
          name: "run_shell_command",
          status: "completed",
          resultDisplay: "PASS 4/4 tests",
          rawOutput: { exitCode: 0, passed: 4 },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-26T00:00:03Z",
        model: "qwen-route:v1:qwen3-coder-plus",
        message: { role: "model", parts: [{ text: "所有测试已通过。" }] },
      }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(tmpHome, ".qwen", "settings.json"),
    JSON.stringify({
      model: { name: "qwen-route:v1:qwen3-coder-plus" },
      models: ["qwen-route:v1:qwen3-max"],
    }),
  );

  // Symlink escape guard test under ~/.qwen
  const qwenOutsideFile = path.join(tmpHome, "outside-qwen.jsonl");
  fs.writeFileSync(qwenOutsideFile, JSON.stringify({ type: "user", text: "CANARY_QWEN_ESCAPE" }) + "\n");
  const qwenSymlinkFile = path.join(qwenProjChats, "sym_escape.jsonl");
  let qwenSymlinkCreated = false;
  try {
    fs.symlinkSync(qwenOutsideFile, qwenSymlinkFile);
    qwenSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  // 4b. Missing CLI check + isolation from ~/.gemini
  const qwenMissingEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    GEMINI_CLI_HOME: tmpHome,
    QWEN_BINARY: path.join(tmpHome, "does-not-exist", "qwen"),
    PATH: "",
  };
  const qwenMissingResps = await callAdapterRaw(path.join(rootDir, "plugins/qwen-code"), qwenMissingEnv, [
    ["initialize", { protocolVersion: "1.0" }],
    ["agenthub/probe", {}],
    ["agenthub/discover", {}],
    ["agenthub/models", {}],
    ["agenthub/history", { sessionId: "qwen_sess_001" }],
    ["agenthub/history", { sessionId: "qwen_gem_abc" }],
    ["agenthub/history", { sessionId: "qwen_../../../outside-qwen" }],
    ["agenthub/history", { sessionId: "qwen_-flag" }],
    ...(qwenSymlinkCreated ? [["agenthub/history", { sessionId: "qwen_sym_escape" }]] : []),
    ["session/new", { cwd: "/tmp/qwenproj", mcpServers: [] }],
  ]);
  const [
    qInit,
    qMissingProbe,
    qDisc,
    qModels,
    qHist,
    qHistGem,
    qHistTrav,
    qHistDash,
    ...qRest
  ] = qwenMissingResps;
  const qHistSymlink = qwenSymlinkCreated ? qRest[0] : null;
  const qMissingNew = qwenSymlinkCreated ? qRest[1] : qRest[0];

  assert.equal(qInit.result?.protocolVersion, "1.0");
  assert.equal(qMissingProbe.result?.available, false);
  assert.equal(qMissingProbe.result?.binary_path, null);
  assert.ok(typeof qMissingProbe.result?.error === "string" && qMissingProbe.result.error.length > 0);
  assert.equal(qMissingNew.error?.code, -32000);
  assert.equal(qMissingNew.error?.data?.code, "QWEN_CLI_NOT_FOUND");

  // Isolation: ~/.gemini session (gem_abc) must NEVER appear in qwen_code discover or history
  assert.equal(qDisc.result?.sessions?.length, 1);
  assert.equal(qDisc.result.sessions[0].id, "qwen_sess_001");
  assert.equal(qDisc.result.sessions[0].cwd, "/tmp/qwenproj");
  assert.equal(qDisc.result.sessions[0].title, "通义千问测试会话");
  assert.equal(qDisc.result.sessions[0].model, "qwen-route:v1:qwen3-coder-plus");
  assert.equal(qDisc.result.sessions[0].prompt_tokens, 150);
  assert.equal(qDisc.result.sessions[0].completion_tokens, 80);
  assert.equal(qDisc.result.sessions[0].cache_read_tokens, 50);
  assert.ok(!qDisc.result.sessions.some((s) => s.id.includes("gem_abc")));
  assert.deepEqual(
    qModels.result?.models?.map((m) => m.id),
    ["qwen-route:v1:qwen3-coder-plus", "qwen-route:v1:qwen3-max"],
  );
  assert.equal(qHist.result?.items?.length, 4);
  assert.equal(qHist.result.items[0].type, "userMessage");
  assert.equal(qHist.result.items[1].type, "thinking");
  assert.equal(qHist.result.items[2].type, "commandExecution");
  assert.equal(qHist.result.items[2].toolCallId, "call_1");
  assert.equal(qHist.result.items[2].output, "PASS 4/4 tests");
  assert.equal(qHist.result.items[2].status, "completed");
  assert.deepEqual(qHist.result.items[2].rawOutput, { exitCode: 0, passed: 4 });
  assert.equal(qHist.result.items[3].type, "agentMessage");
  assert.equal(qHist.result.items[3].text, "所有测试已通过。");
  assert.deepEqual(qHistGem.result?.items, []);
  assert.deepEqual(qHistTrav.result?.items, []);
  assert.deepEqual(qHistDash.result?.items, []);
  if (qwenSymlinkCreated) {
    assert.deepEqual(qHistSymlink.result?.items, []);
  }

  // 4c. QWEN_RUNTIME_DIR override isolation check
  const runtimeDir = path.join(tmpHome, "custom-qwen-runtime");
  const rtChats = path.join(runtimeDir, "projects", "rt-proj", "chats");
  fs.mkdirSync(rtChats, { recursive: true });
  fs.writeFileSync(path.join(rtChats, "rt_sess_1.cwd.json"), JSON.stringify("/tmp/rt-proj"));
  fs.writeFileSync(
    path.join(rtChats, "rt_sess_1.jsonl"),
    JSON.stringify({ type: "user", text: "runtime dir session" }) + "\n",
  );
  const [qRtDisc] = await callAdapter(
    path.join(rootDir, "plugins/qwen-code"),
    { HOME: tmpHome, USERPROFILE: tmpHome, QWEN_RUNTIME_DIR: runtimeDir, QWEN_BINARY: path.join(tmpHome, "none") },
    [["agenthub/discover", {}]],
  );
  assert.equal(qRtDisc.sessions.length, 1);
  assert.equal(qRtDisc.sessions[0].id, "qwen_rt_sess_1");
  assert.equal(qRtDisc.sessions[0].cwd, "/tmp/rt-proj");

  // 4d. Isolated fake qwen --acp CLI interactive session tests
  const fakeBinDir = path.join(tmpHome, "fake-qwen-bin");
  fs.mkdirSync(fakeBinDir, { recursive: true });
  const fakeQwenPath = path.join(fakeBinDir, "qwen");
  const chinesePayload = "你好，通义千问！多字节分片\u2028行分隔与\u2029段分隔完成";
  const fakeQwenScript = `#!${process.execPath}
import { StringDecoder } from "node:string_decoder";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("0.32.0\\n");
  process.exit(0);
}
if (!args.includes("--acp")) {
  process.stderr.write("Expected --acp flag\\n");
  process.exit(2);
}

let currentModel = "qwen3-coder-default";
let currentMode = "default";
const pendingPrompts = new Map();
const pendingPermissions = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const decoder = new StringDecoder("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    let line = buf.slice(0, idx);
    if (line.endsWith("\\r")) line = line.slice(0, -1);
    buf = buf.slice(idx + 1);
    handleLine(line);
    idx = buf.indexOf("\\n");
  }
});

function handleLine(line) {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.id !== undefined && msg.method === undefined) {
    const perm = pendingPermissions.get(String(msg.id));
    if (perm) {
      pendingPermissions.delete(String(msg.id));
      perm(msg.result);
    }
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = String(msg.params?.sessionId || "");
    const active = pendingPrompts.get(sid);
    if (active) {
      clearTimeout(active.timer);
      pendingPrompts.delete(sid);
      send({ jsonrpc: "2.0", id: active.id, result: { stopReason: "cancelled", activeModel: currentModel } });
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-qwen", version: "0.32.0" } } });
    return;
  }
  if (method === "session/new") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: "live_001",
        models: { currentModelId: currentModel, availableModels: [{ modelId: currentModel }] },
        modes: { currentModeId: currentMode, availableModes: [{ id: "default" }, { id: "yolo" }] },
      },
    });
    return;
  }
  if (method === "session/load") {
    send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, cwd: params.cwd || "/tmp/qwenproj" } });
    return;
  }
  if (method === "session/set_model") {
    if (params.modelId === "qwen-route:v1:fallback-config-model") {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: session/set_model" } });
      return;
    }
    currentModel = String(params.modelId || "");
    send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, modelId: currentModel } });
    return;
  }
  if (method === "session/set_config_option") {
    if (params.configId === "model") currentModel = String(params.value || "");
    send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, configId: params.configId, value: params.value } });
    return;
  }
  if (method === "session/set_mode") {
    currentMode = String(params.modeId || "");
    send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, modeId: currentMode } });
    return;
  }
  if (method === "session/prompt") {
    const text = String(params.prompt?.[0]?.text || "");
    const sid = String(params.sessionId || "");
    if (text === "turn1" || text === "turn2") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text + ":" + currentModel + ":" + currentMode } },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", activeModel: currentModel, activeMode: currentMode } });
      return;
    }
    if (text === "chinese_split") {
      const frame = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ${JSON.stringify(chinesePayload)} } },
        },
      }) + "\\n";
      const raw = Buffer.from(frame, "utf8");
      const targetBytes = Buffer.from("通", "utf8");
      const splitAt = raw.indexOf(targetBytes) + 1;
      process.stdout.write(raw.subarray(0, splitAt));
      setTimeout(() => {
        process.stdout.write(raw.subarray(splitAt));
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }, 15);
      return;
    }
    if (text === "tool_flow") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_qwen_1",
            title: "Run unit tests",
            kind: "execute",
            status: "in_progress",
            locations: [{ path: "src/app.ts", line: 12 }],
            rawInput: { command: "npm test" },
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
            toolCallId: "tc_qwen_1",
            title: "Run unit tests",
            kind: "execute",
            status: "completed",
            locations: [{ path: "src/app.ts", line: 12 }],
            rawInput: { command: "npm test" },
            content: [{ type: "content", content: { type: "text", text: "All 4 tests passed" } }],
            rawOutput: { exitCode: 0, stdout: "All 4 tests passed" },
          },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text === "need_permission") {
      const permId = "child_perm_1";
      pendingPermissions.set(permId, (permRes) => {
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", permissionOutcome: permRes?.outcome || null } });
      });
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc_perm_1", title: "Write config" },
          options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
        },
      });
      return;
    }
    if (text === "slow_cancel") {
      const timer = setTimeout(() => {
        pendingPrompts.delete(sid);
        send({ jsonrpc: "2.0", id, result: { stopReason: "timeout" } });
      }, 5000);
      pendingPrompts.set(sid, { id, timer });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "in_flight_for_cancel" } },
        },
      });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method " + method } });
}
`;
  fs.writeFileSync(fakeQwenPath, fakeQwenScript, { mode: 0o755 });

  // Interactive adapter session with strict UTF-8 \n reader
  const qwenPluginDir = path.join(rootDir, "plugins/qwen-code");
  const qwenManifest = JSON.parse(fs.readFileSync(path.join(qwenPluginDir, "plugin.json"), "utf8"));
  const qwenChild = spawn(process.execPath, qwenManifest.runtime.args, {
    cwd: qwenPluginDir,
    env: {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GEMINI_CLI_HOME: tmpHome,
      QWEN_BINARY: fakeQwenPath,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const qPending = new Map();
  const qNotifications = [];
  const qPermissionRequests = [];
  let qNextId = 1;
  let onThoughtInFlight = null;

  const qDecoder = new StringDecoder("utf8");
  let qOutBuf = "";
  qwenChild.stdout.on("data", (chunk) => {
    qOutBuf += qDecoder.write(chunk);
    let nl = qOutBuf.indexOf("\n");
    while (nl !== -1) {
      let line = qOutBuf.slice(0, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      qOutBuf = qOutBuf.slice(nl + 1);
      const t = line.trim();
      if (t.startsWith("{")) {
        const msg = JSON.parse(t);
        if (msg.id !== undefined && msg.method === undefined && qPending.has(msg.id)) {
          const p = qPending.get(msg.id);
          qPending.delete(msg.id);
          p.resolve(msg);
        } else if (msg.method === "session/request_permission") {
          qPermissionRequests.push(msg);
          qwenChild.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { outcome: { outcome: "selected", optionId: "allow_once" } },
            }) + "\n",
          );
        } else if (msg.method === "session/update") {
          qNotifications.push(msg);
          if (msg.params?.update?.content?.text === "in_flight_for_cancel" && onThoughtInFlight) {
            const cb = onThoughtInFlight;
            onThoughtInFlight = null;
            cb();
          }
        }
      }
      nl = qOutBuf.indexOf("\n");
    }
  });

  const qRpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = qNextId++;
      qPending.set(id, { resolve });
      qwenChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    const probeRes = await qRpc("agenthub/probe", {});
    assert.equal(probeRes.result?.available, true);
    assert.equal(probeRes.result?.binary_path, fakeQwenPath);
    assert.equal(probeRes.result?.version, "0.32.0");
    assert.equal(probeRes.result?.error, null);

    // Session new with _meta.model preserving qwen-route:v1:
    const newRes = await qRpc("session/new", {
      cwd: "/tmp/qwenproj",
      mcpServers: [],
      _meta: { model: "qwen-route:v1:qwen3-coder-plus" },
    });
    assert.equal(newRes.result?.sessionId, "qwen_live_001");
    assert.equal(newRes.result?.models?.currentModelId, "qwen-route:v1:qwen3-coder-plus");

    // Session load with prefix rewriting
    const loadRes = await qRpc("session/load", {
      sessionId: "qwen_live_001",
      cwd: "/tmp/qwenproj",
      mcpServers: [],
    });
    assert.equal(loadRes.result?.sessionId, "qwen_live_001");
    assert.equal(loadRes.result?.cwd, "/tmp/qwenproj");

    // Set mode
    const modeRes = await qRpc("session/set_mode", { sessionId: "qwen_live_001", modeId: "yolo" });
    assert.equal(modeRes.result?.modeId, "yolo");

    // Turn 1
    const turn1Res = await qRpc("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "turn1" }],
    });
    assert.equal(turn1Res.result?.stopReason, "end_turn");
    assert.equal(turn1Res.result?.activeModel, "qwen-route:v1:qwen3-coder-plus");
    assert.equal(turn1Res.result?.activeMode, "yolo");

    // Turn 2 with _meta.model switch
    const turn2Res = await qRpc("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "turn2" }],
      _meta: { model: "qwen-route:v1:qwen3-max" },
    });
    assert.equal(turn2Res.result?.stopReason, "end_turn");
    assert.equal(turn2Res.result?.activeModel, "qwen-route:v1:qwen3-max");

    // session/set_model fallback to session/set_config_option (configId: "model")
    const fallbackModelRes = await qRpc("session/set_model", {
      sessionId: "qwen_live_001",
      modelId: "qwen-route:v1:fallback-config-model",
    });
    assert.equal(fallbackModelRes.result?.configId, "model");
    assert.equal(fallbackModelRes.result?.value, "qwen-route:v1:fallback-config-model");

    // Chinese multi-byte UTF-8 chunk splitting + U+2028 / U+2029 preservation
    const zhRes = await qRpc("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "chinese_split" }],
    });
    assert.equal(zhRes.result?.stopReason, "end_turn");
    const zhUpdate = qNotifications.find((n) => n.params?.update?.content?.text === chinesePayload);
    assert.ok(zhUpdate, "Expected intact multi-byte Chinese UTF-8 + U+2028/U+2029 chunk");
    assert.equal(zhUpdate.params.sessionId, "qwen_live_001");

    // Tool call & tool_call_update field preservation
    const toolRes = await qRpc("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "tool_flow" }],
    });
    assert.equal(toolRes.result?.stopReason, "end_turn");
    const tcStart = qNotifications.find((n) => n.params?.update?.sessionUpdate === "tool_call");
    const tcEnd = qNotifications.find((n) => n.params?.update?.sessionUpdate === "tool_call_update");
    assert.equal(tcStart?.params?.sessionId, "qwen_live_001");
    assert.equal(tcStart?.params?.update?.toolCallId, "tc_qwen_1");
    assert.equal(tcStart?.params?.update?.title, "Run unit tests");
    assert.equal(tcStart?.params?.update?.kind, "execute");
    assert.deepEqual(tcStart?.params?.update?.locations, [{ path: "src/app.ts", line: 12 }]);
    assert.deepEqual(tcStart?.params?.update?.rawInput, { command: "npm test" });
    assert.equal(tcEnd?.params?.update?.status, "completed");
    assert.deepEqual(tcEnd?.params?.update?.content, [
      { type: "content", content: { type: "text", text: "All 4 tests passed" } },
    ]);
    assert.deepEqual(tcEnd?.params?.update?.rawOutput, { exitCode: 0, stdout: "All 4 tests passed" });

    // Permission prompt bridging
    const permRes = await qRpc("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "need_permission" }],
    });
    assert.equal(permRes.result?.stopReason, "end_turn");
    assert.deepEqual(permRes.result?.permissionOutcome, { outcome: "selected", optionId: "allow_once" });
    assert.equal(qPermissionRequests.length, 1);
    assert.equal(qPermissionRequests[0].params?.sessionId, "qwen_live_001");

    // Cancel forwarding
    const inFlightReady = new Promise((resolve) => {
      onThoughtInFlight = resolve;
    });
    const cancelPromptPromise = qRpc("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "slow_cancel" }],
    });
    await inFlightReady;
    qwenChild.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "qwen_live_001" } }) + "\n",
    );
    const cancelRes = await cancelPromptPromise;
    assert.equal(cancelRes.result?.stopReason, "cancelled");
  } finally {
    qwenChild.kill();
  }

  // Concurrent cold-start initialize deduplication & failure retry regression tests
  const createConcurrencyFixture = (fileName, failFirstInit) => {
    const fixturePath = path.join(tmpHome, fileName);
    const script = `#!${process.execPath}
import { StringDecoder } from "node:string_decoder";
const args = process.argv.slice(2);
if (!args.includes("--acp")) process.exit(2);

let initCount = 0;
let initSuccessCount = 0;
let sessionSeq = 0;
const failFirst = ${failFirstInit ? "true" : "false"};

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const decoder = new StringDecoder("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    let line = buf.slice(0, idx);
    if (line.endsWith("\\r")) line = line.slice(0, -1);
    buf = buf.slice(idx + 1);
    const t = line.trim();
    if (t.startsWith("{")) {
      const msg = JSON.parse(t);
      if (msg.method === "initialize") {
        initCount += 1;
        if (failFirst && initCount === 1) {
          setTimeout(() => {
            send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "transient_init_failure" } });
          }, 50);
        } else if (initSuccessCount >= 1) {
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "duplicate initialize" } });
        } else {
          const attempt = initCount;
          setTimeout(() => {
            if (initSuccessCount >= 1) {
              send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "duplicate initialize" } });
              return;
            }
            initSuccessCount += 1;
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: "1.0", agentInfo: { name: "fake-qwen-concurrent", version: "0.32.0" }, attempt },
            });
          }, 150);
        }
      } else if (msg.method === "session/new") {
        sessionSeq += 1;
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            sessionId: "conc_" + sessionSeq,
            initCount,
            initSuccessCount,
          },
        });
      }
    }
    idx = buf.indexOf("\\n");
  }
});
`;
    fs.writeFileSync(fixturePath, script, { mode: 0o755 });
    return fixturePath;
  };

  const spawnQwenAdapter = (binaryPath) => {
    const child = spawn(process.execPath, qwenManifest.runtime.args, {
      cwd: qwenPluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        QWEN_BINARY: binaryPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const pending = new Map();
    let nextId = 1;
    const dec = new StringDecoder("utf8");
    let outBuf = "";
    child.stdout.on("data", (chunk) => {
      outBuf += dec.write(chunk);
      let nl = outBuf.indexOf("\n");
      while (nl !== -1) {
        let line = outBuf.slice(0, nl);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        outBuf = outBuf.slice(nl + 1);
        const t = line.trim();
        if (t.startsWith("{")) {
          const msg = JSON.parse(t);
          if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            p.resolve(msg);
          }
        }
        nl = outBuf.indexOf("\n");
      }
    });
    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    return { child, rpc };
  };

  // 4a. Concurrent cold-start session/new sends initialize only once and returns distinct sessionIds
  const concBin = createConcurrencyFixture("fake-qwen-concurrent.mjs", false);
  const concHarness = spawnQwenAdapter(concBin);
  try {
    const [resA, resB] = await Promise.all([
      concHarness.rpc("session/new", { cwd: "/tmp/qwen-conc-a", mcpServers: [] }),
      concHarness.rpc("session/new", { cwd: "/tmp/qwen-conc-b", mcpServers: [] }),
    ]);
    assert.equal(resA.error, undefined, `Expected no error on first concurrent session/new: ${JSON.stringify(resA.error)}`);
    assert.equal(resB.error, undefined, `Expected no error on second concurrent session/new: ${JSON.stringify(resB.error)}`);
    assert.ok(resA.result?.sessionId?.startsWith("qwen_conc_"));
    assert.ok(resB.result?.sessionId?.startsWith("qwen_conc_"));
    assert.notEqual(resA.result.sessionId, resB.result.sessionId);
    assert.equal(resA.result.initCount, 1);
    assert.equal(resB.result.initCount, 1);
  } finally {
    concHarness.child.kill();
  }

  // 4b. Failed initialize clears cached Promise so subsequent concurrent retry succeeds
  const retryBin = createConcurrencyFixture("fake-qwen-init-retry.mjs", true);
  const retryHarness = spawnQwenAdapter(retryBin);
  try {
    const [failA, failB] = await Promise.all([
      retryHarness.rpc("session/new", { cwd: "/tmp/qwen-retry-a", mcpServers: [] }),
      retryHarness.rpc("session/new", { cwd: "/tmp/qwen-retry-b", mcpServers: [] }),
    ]);
    assert.equal(failA.error?.message, "transient_init_failure");
    assert.equal(failB.error?.message, "transient_init_failure");

    const [okA, okB] = await Promise.all([
      retryHarness.rpc("session/new", { cwd: "/tmp/qwen-retry-c", mcpServers: [] }),
      retryHarness.rpc("session/new", { cwd: "/tmp/qwen-retry-d", mcpServers: [] }),
    ]);
    assert.equal(okA.error, undefined, `Expected retry session/new A to succeed: ${JSON.stringify(okA.error)}`);
    assert.equal(okB.error, undefined, `Expected retry session/new B to succeed: ${JSON.stringify(okB.error)}`);
    assert.ok(okA.result?.sessionId?.startsWith("qwen_conc_"));
    assert.ok(okB.result?.sessionId?.startsWith("qwen_conc_"));
    assert.notEqual(okA.result.sessionId, okB.result.sessionId);
    assert.equal(okA.result.initCount, 2);
    assert.equal(okB.result.initCount, 2);
    assert.equal(okA.result.initSuccessCount, 1);
    assert.equal(okB.result.initSuccessCount, 1);
  } finally {
    retryHarness.child.kill();
  }

  // 4c. Cancel during delayed _meta.model preparation must not dispatch session/prompt and must allow next turn
  const prepCancelLogPath = path.join(tmpHome, "qwen-prep-cancel.log");
  const prepCancelBin = path.join(tmpHome, "fake-qwen-prep-cancel.mjs");
  const prepCancelScript = `#!${process.execPath}
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
const args = process.argv.slice(2);
if (!args.includes("--acp")) process.exit(2);

const logPath = ${JSON.stringify(prepCancelLogPath)};
let heldSetModel = null;
let promptCount = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
function record(entry) {
  fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n", "utf8");
}

const decoder = new StringDecoder("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    let line = buf.slice(0, idx);
    if (line.endsWith("\\r")) line = line.slice(0, -1);
    buf = buf.slice(idx + 1);
    const t = line.trim();
    if (t.startsWith("{")) {
      const msg = JSON.parse(t);
      const { id, method, params = {} } = msg;
      record({ method, sessionId: params.sessionId || null });
      if (method === "initialize") {
        send({ jsonrpc: "2.0", id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-qwen-prep", version: "0.32.0" } } });
      } else if (method === "session/new") {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            sessionId: "prep_cancel_1",
            models: { currentModelId: "qwen3-coder-plus" },
          },
        });
      } else if (method === "session/set_model") {
        heldSetModel = { id, sessionId: params.sessionId, modelId: params.modelId };
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "set_model_held" } },
          },
        });
      } else if (method === "session/cancel") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "cancel_received" } },
          },
        });
        if (heldSetModel && heldSetModel.sessionId === params.sessionId) {
          const released = heldSetModel;
          heldSetModel = null;
          send({ jsonrpc: "2.0", id: released.id, result: { modelId: released.modelId } });
        }
      } else if (method === "session/prompt") {
        promptCount += 1;
        const text = params.prompt?.[0]?.text || "";
        record({ method: "session/prompt:detail", promptCount, text });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", promptCount, text } });
      }
    }
    idx = buf.indexOf("\\n");
  }
});
`;
  fs.writeFileSync(prepCancelBin, prepCancelScript, { mode: 0o755 });

  const prepChild = spawn(process.execPath, qwenManifest.runtime.args, {
    cwd: qwenPluginDir,
    env: {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      QWEN_BINARY: prepCancelBin,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const prepPending = new Map();
  let prepNextId = 1;
  let onSetModelHeld = null;
  let onCancelReceived = null;
  const prepDec = new StringDecoder("utf8");
  let prepOutBuf = "";
  prepChild.stdout.on("data", (chunk) => {
    prepOutBuf += prepDec.write(chunk);
    let nl = prepOutBuf.indexOf("\n");
    while (nl !== -1) {
      let line = prepOutBuf.slice(0, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      prepOutBuf = prepOutBuf.slice(nl + 1);
      const t = line.trim();
      if (t.startsWith("{")) {
        const msg = JSON.parse(t);
        if (msg.id !== undefined && msg.method === undefined && prepPending.has(msg.id)) {
          const p = prepPending.get(msg.id);
          prepPending.delete(msg.id);
          p.resolve(msg);
        } else if (msg.method === "session/update") {
          const txt = msg.params?.update?.content?.text;
          if (txt === "set_model_held" && onSetModelHeld) {
            const cb = onSetModelHeld;
            onSetModelHeld = null;
            cb();
          } else if (txt === "cancel_received" && onCancelReceived) {
            const cb = onCancelReceived;
            onCancelReceived = null;
            cb();
          }
        }
      }
      nl = prepOutBuf.indexOf("\n");
    }
  });
  const prepRpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = prepNextId++;
      prepPending.set(id, { resolve });
      prepChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    const prepNewRes = await prepRpc("session/new", { cwd: "/tmp/qwen-prep-cancel", mcpServers: [] });
    assert.equal(prepNewRes.result?.sessionId, "qwen_prep_cancel_1");

    const setModelHeldReady = new Promise((resolve) => {
      onSetModelHeld = resolve;
    });
    const cancelReceivedReady = new Promise((resolve) => {
      onCancelReceived = resolve;
    });

    const cancelledTurnPromise = prepRpc("session/prompt", {
      sessionId: "qwen_prep_cancel_1",
      prompt: [{ type: "text", text: "should_not_dispatch" }],
      _meta: { model: "qwen3-max-delayed" },
    });

    await setModelHeldReady;
    prepChild.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "qwen_prep_cancel_1" },
      }) + "\n",
    );
    await cancelReceivedReady;

    const cancelledTurnRes = await cancelledTurnPromise;
    assert.equal(cancelledTurnRes.error, undefined);
    assert.equal(cancelledTurnRes.result?.stopReason, "cancelled");

    const logAfterCancel = fs
      .readFileSync(prepCancelLogPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const promptsAfterCancel = logAfterCancel.filter((e) => e.method === "session/prompt");
    assert.equal(promptsAfterCancel.length, 0, "Expected 0 child session/prompt dispatches after preparation cancel");

    // Next turn on the same session should complete normally
    const nextTurnRes = await prepRpc("session/prompt", {
      sessionId: "qwen_prep_cancel_1",
      prompt: [{ type: "text", text: "turn_after_cancel" }],
    });
    assert.equal(nextTurnRes.error, undefined);
    assert.equal(nextTurnRes.result?.stopReason, "end_turn");
    assert.equal(nextTurnRes.result?.promptCount, 1);
    assert.equal(nextTurnRes.result?.text, "turn_after_cancel");
  } finally {
    prepChild.kill();
  }
  console.log("PASS: qwen_code ACP plugin fixture & fake-CLI tests");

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
  const { resolveSpawnSpec: resolveQwenSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/qwen-code/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveQwenSpawn]) {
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

  // Helper to create isolated temporary plugin repositories under tmpHome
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
