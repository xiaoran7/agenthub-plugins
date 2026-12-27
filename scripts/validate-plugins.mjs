import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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

  // 5. Qoder CLI plugin tests (isolated fake CLI, missing CLI, offline history, security, Windows shim)
  const qoderEntry = registry.plugins.find((p) => p.id === "qoder_cli");
  assert.ok(qoderEntry, "qoder_cli must be registered in registry.json");
  assert.equal(qoderEntry.session_prefix, "qoder_");
  assert.equal(qoderEntry.capabilities?.discover, true);
  assert.equal(qoderEntry.capabilities?.history, true);
  assert.equal(qoderEntry.capabilities?.launch, true);
  assert.equal(qoderEntry.capabilities?.resume, true);
  assert.equal(qoderEntry.capabilities?.approvals, true);
  assert.equal(qoderEntry.capabilities?.models, false);
  const allPrefixes = registry.plugins.map((p) => p.session_prefix);
  assert.equal(new Set(allPrefixes).size, allPrefixes.length, "session_prefix values must be unique");

  const {
    discoverQoderBinary,
    resolveQoderConfigDir,
    resolveSpawnSpec: resolveQoderSpawn,
  } = await import(pathToFileURL(path.join(rootDir, "plugins/qoder-cli/adapter.mjs")).href);

  // 5a. Config root precedence & binary preference (qodercli > qoder)
  assert.equal(
    resolveQoderConfigDir({ QODER_CONFIG_DIR: "/custom/qoder", QODER_CLI_HOME: "/cli-home", HOME: "/home/u" }),
    path.resolve("/custom/qoder"),
  );
  assert.equal(
    resolveQoderConfigDir({ QODER_CLI_HOME: "/cli-home", HOME: "/home/u" }),
    path.join(path.resolve("/cli-home"), ".qoder"),
  );
  assert.equal(
    resolveQoderConfigDir({ HOME: "/home/u" }),
    path.join("/home/u", ".qoder"),
  );

  const binPrefDir = path.join(tmpHome, "qoder-bin-pref");
  fs.mkdirSync(binPrefDir, { recursive: true });
  const qoderFallbackBin = path.join(binPrefDir, "qoder");
  const qoderCliPreferredBin = path.join(binPrefDir, "qodercli");
  fs.writeFileSync(qoderFallbackBin, "#!/bin/sh\necho fallback\n");
  assert.equal(
    discoverQoderBinary({ HOME: tmpHome, USERPROFILE: tmpHome, PATH: binPrefDir }, "linux"),
    qoderFallbackBin,
  );
  fs.writeFileSync(qoderCliPreferredBin, "#!/bin/sh\necho preferred\n");
  assert.equal(
    discoverQoderBinary({ HOME: tmpHome, USERPROFILE: tmpHome, PATH: binPrefDir }, "linux"),
    qoderCliPreferredBin,
  );

  // 5b. Missing CLI probe & session/new error handling
  const emptyHome = path.join(tmpHome, "qoder-empty-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  const missingCliResps = await callAdapterRaw(
    path.join(rootDir, "plugins/qoder-cli"),
    { HOME: emptyHome, USERPROFILE: emptyHome, PATH: "", QODER_BINARY: "" },
    [
      ["initialize", { protocolVersion: 1 }],
      ["agenthub/probe", {}],
      ["session/new", { cwd: emptyHome }],
    ],
  );
  assert.equal(missingCliResps[0].result?.protocolVersion, 1);
  assert.equal(missingCliResps[1].result?.available, false);
  assert.equal(missingCliResps[1].result?.binary_path, null);
  assert.match(String(missingCliResps[1].result?.error || ""), /@qoder-ai\/qodercli/);
  assert.equal(missingCliResps[2].error?.code, -32000);
  assert.match(String(missingCliResps[2].error?.message || ""), /@qoder-ai\/qodercli/);

  // 5c. Offline discover & history with space-and-CJK cwd, title precedence, and traversal rejection
  const qoderConfigDir = path.join(tmpHome, "qoder-cfg");
  const cjkWorkspace = path.join(tmpHome, "测试 项目", "my workspace");
  fs.mkdirSync(cjkWorkspace, { recursive: true });
  const qoderProjDir = path.join(qoderConfigDir, "projects", "-tmp-------my-workspace");
  fs.mkdirSync(qoderProjDir, { recursive: true });

  fs.writeFileSync(
    path.join(qoderProjDir, "qsess_custom.jsonl"),
    [
      JSON.stringify({
        type: "user",
        sessionId: "qsess_custom",
        cwd: cjkWorkspace,
        timestamp: "2026-12-26T10:00:00.000Z",
        message: { role: "user", content: "first user prompt" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "qsess_custom",
        cwd: cjkWorkspace,
        timestamp: "2026-12-26T10:00:05.000Z",
        message: {
          role: "assistant",
          model: "qoder-pro",
          usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 10 },
          content: [
            { type: "thinking", thinking: "checking files" },
            { type: "tool_use", id: "tu_1", name: "read_file", input: { path: "README.md" } },
            { type: "text", text: "Done inspecting." },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "qsess_custom",
        cwd: cjkWorkspace,
        timestamp: "2026-12-26T10:00:06.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_1", content: "file content ok" }],
        },
      }),
      JSON.stringify({ type: "summary", summary: "Summary Title" }),
      JSON.stringify({ type: "last-prompt", lastPrompt: "Last Prompt Title" }),
      JSON.stringify({ type: "ai-title", aiTitle: "AI Title" }),
      JSON.stringify({ type: "custom-title", customTitle: "Custom Title" }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(qoderProjDir, "qsess_ai.jsonl"),
    [
      JSON.stringify({ type: "user", cwd: cjkWorkspace, timestamp: "2026-12-26T09:00:00.000Z", content: "u2" }),
      JSON.stringify({ summary: "Summary 2", lastPrompt: "Last 2", aiTitle: "AI 2" }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(qoderProjDir, "qsess_last.jsonl"),
    [
      JSON.stringify({ type: "user", cwd: cjkWorkspace, timestamp: "2026-12-26T08:00:00.000Z", content: "u3" }),
      JSON.stringify({ summary: "Summary 3", lastPrompt: "Last 3" }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(qoderProjDir, "qsess_summary.jsonl"),
    [
      JSON.stringify({ type: "user", cwd: cjkWorkspace, timestamp: "2026-12-26T07:00:00.000Z", content: "u4" }),
      JSON.stringify({ summary: "Summary 4" }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(qoderProjDir, "qsess_first.jsonl"),
    JSON.stringify({ type: "user", cwd: cjkWorkspace, timestamp: "2026-12-26T06:00:00.000Z", content: "First User Fallback" }) + "\n",
  );

  // Outside canary file + symlink escape attempt
  const qoderOutsideFile = path.join(tmpHome, "outside-qoder.jsonl");
  fs.writeFileSync(
    qoderOutsideFile,
    JSON.stringify({ type: "user", cwd: "/canary/outside", content: "CANARY_QODER_ESCAPE" }) + "\n",
  );
  const qoderSymlinkFile = path.join(qoderProjDir, "sym_escape.jsonl");
  let qoderSymlinkCreated = false;
  try {
    fs.symlinkSync(qoderOutsideFile, qoderSymlinkFile);
    qoderSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  const qoderOfflineReqs = [
    ["agenthub/discover", {}],
    ["agenthub/history", { sessionId: "qoder_qsess_custom" }],
    ["agenthub/history", { sessionId: "qoder_../../../outside-qoder" }],
    ["agenthub/history", { sessionId: "../outside-qoder" }],
    ["agenthub/history", { sessionId: "qoder_-flag" }],
    ["session/load", { sessionId: "qoder_../../../outside-qoder" }],
    ["session/prompt", { sessionId: "qoder_-flag", prompt: [{ type: "text", text: "hi" }] }],
  ];
  if (qoderSymlinkCreated) {
    qoderOfflineReqs.push(["agenthub/history", { sessionId: "qoder_sym_escape" }]);
  }
  const qoderOfflineResps = await callAdapterRaw(
    path.join(rootDir, "plugins/qoder-cli"),
    { HOME: emptyHome, USERPROFILE: emptyHome, PATH: "", QODER_CONFIG_DIR: qoderConfigDir },
    qoderOfflineReqs,
  );
  const qDiscSessions = qoderOfflineResps[0].result?.sessions || [];
  assert.equal(qDiscSessions.length, 5);
  assert.equal(qDiscSessions.some((s) => s.id === "qoder_sym_escape"), false);
  const byId = new Map(qDiscSessions.map((s) => [s.id, s]));
  assert.equal(byId.get("qoder_qsess_custom")?.cwd, cjkWorkspace);
  assert.equal(byId.get("qoder_qsess_custom")?.title, "Custom Title");
  assert.equal(byId.get("qoder_qsess_custom")?.model, "qoder-pro");
  assert.equal(byId.get("qoder_qsess_custom")?.total_tokens, 140);
  assert.equal(byId.get("qoder_qsess_ai")?.title, "AI 2");
  assert.equal(byId.get("qoder_qsess_last")?.title, "Last 3");
  assert.equal(byId.get("qoder_qsess_summary")?.title, "Summary 4");
  assert.equal(byId.get("qoder_qsess_first")?.title, "First User Fallback");

  const qHistItems = qoderOfflineResps[1].result?.items || [];
  assert.deepEqual(
    qHistItems.map((i) => i.type),
    ["userMessage", "thinking", "commandExecution", "agentMessage"],
  );
  assert.equal(qHistItems[0].text, "first user prompt");
  assert.equal(qHistItems[1].text, "checking files");
  assert.equal(qHistItems[2].command, "read_file");
  assert.equal(qHistItems[2].output, "file content ok");
  assert.equal(qHistItems[3].text, "Done inspecting.");
  assert.deepEqual(qoderOfflineResps[2].result?.items, []);
  assert.deepEqual(qoderOfflineResps[3].result?.items, []);
  assert.deepEqual(qoderOfflineResps[4].result?.items, []);
  assert.equal(qoderOfflineResps[5].error?.code, -32602);
  assert.equal(qoderOfflineResps[6].error?.code, -32602);
  if (qoderSymlinkCreated) {
    assert.deepEqual(qoderOfflineResps[7].result?.items, []);
  }

  // 5d. Isolated fake CLI ACP lifecycle: integer protocolVersion 1, two-turn streaming, approvals, resume, cancel
  const fakeQoderBin = path.join(tmpHome, "fake-qodercli.mjs");
  fs.writeFileSync(
    fakeQoderBin,
    `#!/usr/bin/env node
import readline from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write("1.2.6-fake\\n");
  process.exit(0);
}
if (!process.argv.includes("--acp")) {
  process.stderr.write("expected --acp\\n");
  process.exit(2);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let initialized = false;
let turnCount = 0;
let pendingPerm = null;
let pendingCancelPrompt = null;

rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.id !== undefined && msg.method === undefined) {
    if (pendingPerm && msg.id === pendingPerm.permId) {
      const done = pendingPerm;
      pendingPerm = null;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: done.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "turn1 approved:" + String(msg.result?.outcome?.outcome || "ok") },
          },
        },
      });
      send({ jsonrpc: "2.0", id: done.promptReqId, result: { stopReason: "end_turn" } });
    }
    return;
  }

  if (msg.method === "initialize") {
    if (typeof msg.params?.protocolVersion !== "number" || !Number.isInteger(msg.params.protocolVersion) || msg.params.protocolVersion !== 1) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "protocolVersion must be integer 1" } });
      return;
    }
    initialized = true;
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }

  if (!initialized) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "not initialized" } });
    return;
  }

  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "native_sess_1", cwd: msg.params?.cwd || "" } });
    return;
  }

  if (msg.method === "session/load") {
    if (String(msg.params?.sessionId || "").startsWith("qoder_")) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "expected unprefixed native sessionId" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId, cwd: msg.params.cwd } });
    return;
  }

  if (msg.method === "session/prompt") {
    if (String(msg.params?.sessionId || "").startsWith("qoder_")) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "expected unprefixed native sessionId" } });
      return;
    }
    turnCount += 1;
    const sid = msg.params.sessionId;
    if (turnCount === 1) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking turn 1" } } },
      });
      pendingPerm = { permId: "child_perm_1", promptReqId: msg.id, sessionId: sid };
      send({
        jsonrpc: "2.0",
        id: "child_perm_1",
        method: "session/request_permission",
        params: { sessionId: sid, toolCall: { toolCallId: "tc1", title: "run check" } },
      });
      return;
    }
    if (turnCount === 2) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn2 streamed reply" } } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    pendingCancelPrompt = { promptReqId: msg.id, sessionId: sid };
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "turn3_waiting_cancel" } } },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    if (pendingCancelPrompt && msg.params?.sessionId === pendingCancelPrompt.sessionId) {
      const done = pendingCancelPrompt;
      pendingCancelPrompt = null;
      send({ jsonrpc: "2.0", id: done.promptReqId, result: { stopReason: "cancelled" } });
    }
    return;
  }
});
`,
    { mode: 0o755 },
  );

  // Interactive client for fake Qoder CLI lifecycle verification
  const qAdapter = spawn(process.execPath, ["adapter.mjs"], {
    cwd: path.join(rootDir, "plugins/qoder-cli"),
    env: { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome, QODER_BINARY: fakeQoderBin },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const qRl = readline.createInterface({ input: qAdapter.stdout, crlfDelay: Infinity });
    const qPending = new Map();
    const qUpdates = [];
    const qPermRequests = [];
    let qNextId = 1;
    let onTurn3Started = null;

    qRl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && qPending.has(msg.id)) {
        const p = qPending.get(msg.id);
        qPending.delete(msg.id);
        p.resolve(msg);
      } else if (msg.method === "session/update") {
        qUpdates.push(msg.params);
        if (msg.params?.update?.content?.text === "turn3_waiting_cancel" && onTurn3Started) {
          const cb = onTurn3Started;
          onTurn3Started = null;
          cb();
        }
      } else if (msg.method === "session/request_permission") {
        qPermRequests.push(msg);
        qAdapter.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: "allow_once" } } }) + "\n",
        );
      }
    });

    const qRpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = qNextId++;
        qPending.set(id, { resolve });
        qAdapter.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const qProbeResp = await qRpc("agenthub/probe", {});
    assert.equal(qProbeResp.result?.available, true);
    assert.equal(qProbeResp.result?.version, "1.2.6-fake");

    const qNewResp = await qRpc("session/new", { cwd: cjkWorkspace });
    assert.equal(qNewResp.result?.sessionId, "qoder_native_sess_1");
    assert.equal(qNewResp.result?.cwd, cjkWorkspace);

    const qTurn1 = await qRpc("session/prompt", {
      sessionId: "qoder_native_sess_1",
      prompt: [{ type: "text", text: "hello turn 1" }],
    });
    assert.equal(qTurn1.result?.stopReason, "end_turn");
    assert.equal(qPermRequests.length, 1);
    assert.equal(qPermRequests[0].params?.sessionId, "qoder_native_sess_1");

    const qTurn2 = await qRpc("session/prompt", {
      sessionId: "qoder_native_sess_1",
      prompt: [{ type: "text", text: "hello turn 2" }],
    });
    assert.equal(qTurn2.result?.stopReason, "end_turn");
    assert.ok(qUpdates.some((u) => u.sessionId === "qoder_native_sess_1" && u.update?.content?.text === "turn1 approved:selected"));
    assert.ok(qUpdates.some((u) => u.sessionId === "qoder_native_sess_1" && u.update?.content?.text === "turn2 streamed reply"));

    const qLoadResp = await qRpc("session/load", { sessionId: "qoder_native_sess_1", cwd: cjkWorkspace });
    assert.equal(qLoadResp.result?.sessionId, "qoder_native_sess_1");

    const turn3StartedPromise = new Promise((resolve) => {
      onTurn3Started = resolve;
    });
    const turn3Promise = qRpc("session/prompt", {
      sessionId: "qoder_native_sess_1",
      prompt: [{ type: "text", text: "long running turn 3" }],
    });
    await turn3StartedPromise;
    qAdapter.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "qoder_native_sess_1" } }) + "\n",
    );
    const qTurn3 = await turn3Promise;
    assert.equal(qTurn3.result?.stopReason, "cancelled");
  } finally {
    qAdapter.kill();
  }

  // 5e. Windows .cmd npm shim resolution & execution in a space-and-CJK path (without shell: true)
  const cjkShimDir = path.join(tmpHome, "测试 目录", "npm shims");
  const qoderShimTargetDir = path.join(cjkShimDir, "node_modules", "@qoder-ai", "qodercli", "bundle");
  fs.mkdirSync(qoderShimTargetDir, { recursive: true });
  const qoderJsTarget = path.join(qoderShimTargetDir, "qodercli.js");
  fs.writeFileSync(
    qoderJsTarget,
    'process.stdout.write(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + "\\n");\n',
  );
  const qoderCmdShim = path.join(cjkShimDir, "qodercli.cmd");
  fs.writeFileSync(
    qoderCmdShim,
    '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@qoder-ai\\qodercli\\bundle\\qodercli.js" %*\r\n',
  );
  const resolvedQoder = resolveQoderSpawn(qoderCmdShim, ["--acp", "参数 空格"], "win32");
  assert.equal(resolvedQoder.command, process.execPath);
  assert.deepEqual(resolvedQoder.args, [qoderJsTarget, "--acp", "参数 空格"]);
  assert.equal(resolvedQoder.options.windowsHide, true);
  assert.equal(resolvedQoder.options.shell, undefined);

  const shimExec = spawnSync(resolvedQoder.command, resolvedQoder.args, {
    cwd: cjkWorkspace,
    encoding: "utf8",
    ...resolvedQoder.options,
  });
  assert.equal(shimExec.status, 0);
  const shimOut = JSON.parse(shimExec.stdout.trim());
  assert.equal(fs.realpathSync(shimOut.cwd), fs.realpathSync(cjkWorkspace));
  assert.deepEqual(shimOut.args, ["--acp", "参数 空格"]);

  const unresolvableCmd = path.join(cjkShimDir, "plain.cmd");
  fs.writeFileSync(unresolvableCmd, "@echo off\r\nmybin.exe %*\r\n");
  assert.throws(() => resolveQoderSpawn(unresolvableCmd, ["--acp"], "win32"));

  // 5f. Child stderr redaction & exit-reason differentiation regression test
  const syntheticEmail = "synthetic.user@example.invalid";
  const syntheticNote = "PRIVATE_LOCAL_NOTE_94821";
  const crashCounterFile = path.join(tmpHome, "qoder-crash-count.txt");
  const crashingQoderBin = path.join(tmpHome, "crashing-qodercli.mjs");
  fs.writeFileSync(
    crashingQoderBin,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    const countFile = process.env.QODER_CRASH_COUNTER;
    const attempt = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim()) + 1 : 1;
    fs.writeFileSync(countFile, String(attempt));
    process.stderr.write("diag email=${syntheticEmail} note=${syntheticNote}\\n");
    if (attempt === 1) {
      process.exit(1);
    }
    if (attempt === 2) {
      process.exit(0);
    }
    process.kill(process.pid, "SIGTERM");
  }
});
`,
    { mode: 0o755 },
  );

  const crashReqs = [
    { jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: cjkWorkspace } },
    { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: cjkWorkspace } },
    ...(process.platform !== "win32"
      ? [{ jsonrpc: "2.0", id: 3, method: "session/new", params: { cwd: cjkWorkspace } }]
      : []),
  ];
  const crashAdapter = spawn(process.execPath, ["adapter.mjs"], {
    cwd: path.join(rootDir, "plugins/qoder-cli"),
    env: {
      ...process.env,
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      QODER_BINARY: crashingQoderBin,
      QODER_CRASH_COUNTER: crashCounterFile,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const cRl = readline.createInterface({ input: crashAdapter.stdout, crlfDelay: Infinity });
    const cPending = new Map();
    cRl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && cPending.has(msg.id)) {
        const p = cPending.get(msg.id);
        cPending.delete(msg.id);
        p.resolve(msg);
      }
    });
    const sendCrashReq = (req) =>
      new Promise((resolve) => {
        cPending.set(req.id, { resolve });
        crashAdapter.stdin.write(JSON.stringify(req) + "\n");
      });

    const exit1Resp = await sendCrashReq(crashReqs[0]);
    assert.equal(exit1Resp.error?.code, -32000);
    assert.match(exit1Resp.error?.message || "", /qoder_acp_exited \(code=1\)/);
    assert.match(exit1Resp.error?.message || "", /qodercli --acp/i);
    assert.ok(!JSON.stringify(exit1Resp).includes(syntheticEmail), "stderr synthetic email must not leak into JSON-RPC error");
    assert.ok(!JSON.stringify(exit1Resp).includes(syntheticNote), "stderr synthetic private note must not leak into JSON-RPC error");

    const exit0Resp = await sendCrashReq(crashReqs[1]);
    assert.equal(exit0Resp.error?.code, -32000);
    assert.match(exit0Resp.error?.message || "", /qoder_acp_closed \(code=0\)/);
    assert.notEqual(exit0Resp.error?.message, exit1Resp.error?.message);
    assert.ok(!JSON.stringify(exit0Resp).includes(syntheticEmail));
    assert.ok(!JSON.stringify(exit0Resp).includes(syntheticNote));

    if (process.platform !== "win32") {
      const sigTermResp = await sendCrashReq(crashReqs[2]);
      assert.equal(sigTermResp.error?.code, -32000);
      assert.match(sigTermResp.error?.message || "", /qoder_acp_terminated \(signal=SIGTERM\)/);
      assert.notEqual(sigTermResp.error?.message, exit1Resp.error?.message);
      assert.notEqual(sigTermResp.error?.message, exit0Resp.error?.message);
      assert.ok(!JSON.stringify(sigTermResp).includes(syntheticEmail));
      assert.ok(!JSON.stringify(sigTermResp).includes(syntheticNote));
    }
  } finally {
    crashAdapter.kill();
  }

  // 5g. Immediate same-batch cancel, in-flight cancel, and next-turn recovery regression test
  const cancelEventLog = path.join(tmpHome, "qoder-cancel-events.jsonl");
  const cancelFakeBin = path.join(tmpHome, "cancel-qodercli.mjs");
  fs.writeFileSync(
    cancelFakeBin,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const logFile = process.env.QODER_CANCEL_LOG;
const record = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let activePrompt = null;

rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cancel_sess_1", cwd: msg.params?.cwd || "" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text || "";
    record({ method: "session/prompt", sessionId: msg.params?.sessionId || "", text });
    if (text === "inflight_cancelled_prompt") {
      activePrompt = { id: msg.id, sessionId: msg.params.sessionId };
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "inflight_started" } },
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply:" + text } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "session/cancel") {
    record({ method: "session/cancel", sessionId: msg.params?.sessionId || "" });
    if (activePrompt && msg.params?.sessionId === activePrompt.sessionId) {
      const done = activePrompt;
      activePrompt = null;
      send({ jsonrpc: "2.0", id: done.id, result: { stopReason: "cancelled" } });
    }
  }
});
`,
    { mode: 0o755 },
  );

  const cancelAdapter = spawn(process.execPath, ["adapter.mjs"], {
    cwd: path.join(rootDir, "plugins/qoder-cli"),
    env: {
      ...process.env,
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      QODER_BINARY: cancelFakeBin,
      QODER_CANCEL_LOG: cancelEventLog,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const kRl = readline.createInterface({ input: cancelAdapter.stdout, crlfDelay: Infinity });
    const kPending = new Map();
    const kUpdates = [];
    let kNextId = 1;
    let onInflightStarted = null;

    kRl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && kPending.has(msg.id)) {
        const p = kPending.get(msg.id);
        kPending.delete(msg.id);
        p.resolve(msg);
      } else if (msg.method === "session/update") {
        kUpdates.push(msg.params);
        if (msg.params?.update?.content?.text === "inflight_started" && onInflightStarted) {
          const cb = onInflightStarted;
          onInflightStarted = null;
          cb();
        }
      }
    });

    const kRpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = kNextId++;
        kPending.set(id, { resolve });
        cancelAdapter.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const readCancelLog = () => {
      if (!fs.existsSync(cancelEventLog)) return [];
      return fs
        .readFileSync(cancelEventLog, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    };

    const kNew = await kRpc("session/new", { cwd: cjkWorkspace });
    assert.equal(kNew.result?.sessionId, "qoder_cancel_sess_1");

    // 1) Same-batch two-line write: session/prompt request + session/cancel notification (no id)
    const batchPromptId = kNextId++;
    const batchPromptPromise = new Promise((resolve) => {
      kPending.set(batchPromptId, { resolve });
    });
    cancelAdapter.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: batchPromptId,
        method: "session/prompt",
        params: {
          sessionId: "qoder_cancel_sess_1",
          prompt: [{ type: "text", text: "batch_cancelled_prompt" }],
        },
      }) +
        "\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "qoder_cancel_sess_1" },
        }) +
        "\n",
    );
    const batchResp = await batchPromptPromise;
    assert.equal(batchResp.result?.stopReason, "cancelled");
    assert.deepEqual(
      readCancelLog(),
      [],
      "same-batch cancelled prompt must not dispatch session/prompt or session/cancel to child CLI",
    );

    // 2) In-flight cancel: prompt is dispatched to child CLI, then cancelled while running
    const inflightStarted = new Promise((resolve) => {
      onInflightStarted = resolve;
    });
    const inflightPromise = kRpc("session/prompt", {
      sessionId: "qoder_cancel_sess_1",
      prompt: [{ type: "text", text: "inflight_cancelled_prompt" }],
    });
    await inflightStarted;
    cancelAdapter.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "qoder_cancel_sess_1" },
      }) + "\n",
    );
    const inflightResp = await inflightPromise;
    assert.equal(inflightResp.result?.stopReason, "cancelled");

    // 3) Next turn after both cancellations executes normally
    const nextTurnResp = await kRpc("session/prompt", {
      sessionId: "qoder_cancel_sess_1",
      prompt: [{ type: "text", text: "followup_normal_prompt" }],
    });
    assert.equal(nextTurnResp.result?.stopReason, "end_turn");
    assert.ok(
      kUpdates.some(
        (u) => u.sessionId === "qoder_cancel_sess_1" && u.update?.content?.text === "reply:followup_normal_prompt",
      ),
    );

    const finalEvents = readCancelLog();
    assert.deepEqual(finalEvents, [
      { method: "session/prompt", sessionId: "cancel_sess_1", text: "inflight_cancelled_prompt" },
      { method: "session/cancel", sessionId: "cancel_sess_1" },
      { method: "session/prompt", sessionId: "cancel_sess_1", text: "followup_normal_prompt" },
    ]);
  } finally {
    cancelAdapter.kill();
  }
  console.log("PASS: qoder_cli ACP plugin fixture, lifecycle & Windows shim tests");
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
