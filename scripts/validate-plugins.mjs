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
  const { resolveSpawnSpec: resolveMcpInspectorSpawn, discoverInspectorBinary } = await import(
    pathToFileURL(path.join(rootDir, "plugins/mcp-inspector/adapter.mjs")).href
  );
  const fallbackBinDir = path.join(tmpHome, "mcp-fallback-bin");
  fs.mkdirSync(fallbackBinDir, { recursive: true });
  const fallbackInspectorBin = path.join(fallbackBinDir, "inspector");
  fs.writeFileSync(fallbackInspectorBin, "#!/bin/sh\necho 2.21.0\n", "utf8");
  assert.equal(
    discoverInspectorBinary({ HOME: tmpHome, USERPROFILE: tmpHome, PATH: fallbackBinDir }, "linux"),
    fallbackInspectorBin,
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveMcpInspectorSpawn]) {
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

  // 5. MCP Inspector read-only tool plugin isolated fixture tests
  const mcpEntry = registry.plugins.find((p) => p.id === "mcp_inspector");
  assert.ok(mcpEntry, "mcp_inspector missing from registry.json");
  assert.equal(mcpEntry.category, "tool");
  assert.equal(mcpEntry.session_prefix, "mcpinsp_");
  assert.equal(mcpEntry.capabilities.discover, true);
  assert.equal(mcpEntry.capabilities.history, true);
  assert.equal(mcpEntry.capabilities.launch, false);
  assert.equal(mcpEntry.capabilities.resume, false);
  assert.equal(mcpEntry.capabilities.models, false);
  assert.equal(mcpEntry.capabilities.approvals, false);

  const mcpSandbox = path.join(tmpHome, "mcp-inspector-sandbox");
  const mcpStorageDir = path.join(mcpSandbox, "storage");
  const mcpOauthStatePath = path.join(mcpSandbox, "oauth-state.json");
  fs.mkdirSync(mcpStorageDir, { recursive: true });

  const fakeServerScript = path.join(mcpSandbox, "fake-mcp-server.mjs");
  const toolCallCanary = path.join(mcpSandbox, "tool-call-canary.txt");
  const hangPidFile = path.join(mcpSandbox, "hang-server.pid");
  fs.writeFileSync(
    fakeServerScript,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'const hangMode = process.argv.includes("--hang");',
      'const emptyToolsMode = process.argv.includes("--empty-tools");',
      'if (hangMode) {',
      '  process.on("SIGTERM", () => {});',
      '  if (process.env.FAKE_MCP_SERVER_PID_FILE) {',
      '    fs.writeFileSync(process.env.FAKE_MCP_SERVER_PID_FILE, String(process.pid), "utf8");',
      "  }",
      "  setInterval(() => {}, 1000);",
      "} else {",
      '  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      '  rl.on("line", (line) => {',
      "    const t = line.trim();",
      '    if (!t.startsWith("{")) return;',
      "    const msg = JSON.parse(t);",
      '    if (msg.method === "initialize") {',
      "      process.stdout.write(JSON.stringify({",
      '        jsonrpc: "2.0",',
      "        id: msg.id,",
      "        result: {",
      '          protocolVersion: "2025-03-26",',
      '          serverInfo: { name: "local-demo-mcp", version: "0.1.0" },',
      "          capabilities: { tools: {} },",
      "        },",
      '      }) + "\\n");',
      '    } else if (msg.method === "tools/list") {',
      "      const tools = emptyToolsMode",
      "        ? []",
      "        : [",
      "            {",
      '              name: "read_status",',
      '              description: "Read local service health",',
      "              inputSchema: {",
      '                type: "object",',
      '                properties: { target: { type: "string" } },',
      '                required: ["target"],',
      "              },",
      "            },",
      "            {",
      '              name: "search_docs",',
      '              description: "Search local documentation",',
      "              inputSchema: {",
      '                type: "object",',
      '                properties: { query: { type: "string" } },',
      '                oneOf: [{ required: ["query"] }],',
      "              },",
      "            },",
      "          ];",
      "      process.stdout.write(JSON.stringify({",
      '        jsonrpc: "2.0",',
      "        id: msg.id,",
      "        result: { tools },",
      '      }) + "\\n");',
      '    } else if (msg.method === "tools/call") {',
      `      fs.writeFileSync(${JSON.stringify(toolCallCanary)}, "CALLED", "utf8");`,
      "      process.exit(2);",
      "    }",
      "  });",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  const fakeCliScript = path.join(mcpSandbox, "fake-mcp-inspector.mjs");
  fs.writeFileSync(
    fakeCliScript,
    [
      'import { spawn } from "node:child_process";',
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      "const argv = process.argv.slice(2);",
      'const mode = process.env.FAKE_CLI_MODE || "";',
      'if (argv.includes("--version")) {',
      '  if (mode === "version_exit_2") {',
      '    process.stderr.write("stderr secret_probe_marker\\n");',
      "    process.exit(2);",
      "  }",
      '  if (mode === "version_hang") {',
      '    process.on("SIGTERM", () => {});',
      "    setInterval(() => {}, 1000);",
      "    await new Promise(() => {});",
      "  }",
      '  process.stdout.write("2.21.0\\n");',
      "  process.exit(0);",
      "}",
      'if (!argv.includes("--cli") || !argv.includes("--stored-auth-only")) {',
      '  process.stderr.write("missing required --cli or --stored-auth-only\\n");',
      "  process.exit(2);",
      "}",
      'const formatIdx = argv.indexOf("--format");',
      'if (formatIdx === -1 || argv[formatIdx + 1] !== "json") {',
      '  process.stderr.write("missing --format json\\n");',
      "  process.exit(2);",
      "}",
      'const timeoutIdx = argv.indexOf("--connect-timeout");',
      "if (timeoutIdx === -1 || !Number(argv[timeoutIdx + 1])) {",
      '  process.stderr.write("missing --connect-timeout\\n");',
      "  process.exit(2);",
      "}",
      'const methodIdx = argv.indexOf("--method");',
      'const method = methodIdx >= 0 ? argv[methodIdx + 1] : "";',
      "if (process.env.FAKE_CLI_LOG_FILE) {",
      '  fs.appendFileSync(process.env.FAKE_CLI_LOG_FILE, `${method}\\n`, "utf8");',
      "}",
      'const strict = argv.includes("--strict");',
      'if (method === "tools/call") {',
      '  process.stderr.write("tools/call is forbidden\\n");',
      "  process.exit(2);",
      "}",
      'if (method === "initialize" && mode === "init_exit_2") {',
      '  process.stderr.write("stderr secret_init_marker\\n");',
      "  process.exit(2);",
      "}",
      'if (method === "initialize" && mode === "init_bad_json") {',
      '  process.stdout.write("{}\\n");',
      "  process.exit(0);",
      "}",
      'if (method === "tools/list" && mode === "tools_exit_2") {',
      '  process.stderr.write("stderr secret_tools_marker\\n");',
      "  process.exit(2);",
      "}",
      'if (method === "tools/list" && mode === "tools_strict_bad_json") {',
      "  process.exit(6);",
      "}",
      'const sepIdx = argv.indexOf("--");',
      "if (sepIdx === -1 || !argv[sepIdx + 1]) {",
      '  process.stderr.write("missing target stdio command\\n");',
      "  process.exit(2);",
      "}",
      "const targetCmd = argv[sepIdx + 1];",
      "const targetArgs = argv.slice(sepIdx + 2);",
      'const child = spawn(targetCmd, targetArgs, { stdio: ["pipe", "pipe", "pipe"], env: process.env });',
      'const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });',
      "const pending = new Map();",
      "let nextId = 1;",
      'rl.on("line", (line) => {',
      "  const t = line.trim();",
      '  if (!t.startsWith("{")) return;',
      "  const msg = JSON.parse(t);",
      "  if (msg.id !== undefined && pending.has(msg.id)) {",
      "    const r = pending.get(msg.id);",
      "    pending.delete(msg.id);",
      "    r(msg.result);",
      "  }",
      "});",
      "const rpc = (m, p = {}) => new Promise((resolve) => {",
      "  const id = nextId++;",
      "  pending.set(id, resolve);",
      '  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: m, params: p }) + "\\n");',
      "});",
      'const initRes = await rpc("initialize", { protocolVersion: "2025-03-26" });',
      'if (method === "initialize") {',
      '  process.stdout.write(JSON.stringify(initRes) + "\\n");',
      "  child.kill();",
      "  process.exit(0);",
      "}",
      'if (method === "tools/list") {',
      '  const listRes = await rpc("tools/list", {});',
      "  const tools = Array.isArray(listRes?.tools) ? listRes.tools : [];",
      "  const schemaFindings = [];",
      "  if (strict) {",
      "    for (const tool of tools) {",
      "      if (tool?.inputSchema?.oneOf) {",
      "        schemaFindings.push({",
      "          tool: tool.name,",
      '          code: "non-portable-oneOf",',
      '          severity: "warning",',
      '          message: "Top-level oneOf in inputSchema is not portable across all MCP clients",',
      "        });",
      "      }",
      "    }",
      "  }",
      '  process.stdout.write(JSON.stringify({ tools, schemaFindings }) + "\\n");',
      "  child.kill();",
      "  process.exit(strict && schemaFindings.length > 0 ? 6 : 0);",
      "}",
      "child.kill();",
      "process.exit(1);",
      "",
    ].join("\n"),
    "utf8",
  );

  let fakeCliBin;
  if (process.platform === "win32") {
    fakeCliBin = path.join(mcpSandbox, "mcp-inspector.cmd");
    fs.writeFileSync(
      fakeCliBin,
      `@echo off\r\n"${process.execPath}" "${fakeCliScript}" %*\r\n`,
      "utf8",
    );
  } else {
    fakeCliBin = path.join(mcpSandbox, "mcp-inspector");
    fs.writeFileSync(
      fakeCliBin,
      `#!/bin/sh\nexec "${process.execPath}" "${fakeCliScript}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(fakeCliBin, 0o755);
  }

  fs.writeFileSync(
    path.join(mcpStorageDir, "servers.json"),
    JSON.stringify(
      {
        mcpServers: {
          "local-demo": {
            command: process.execPath,
            args: [fakeServerScript],
            cwd: mcpSandbox,
            title: "Local Demo MCP",
          },
          "local-empty": {
            command: process.execPath,
            args: [fakeServerScript, "--empty-tools"],
            cwd: mcpSandbox,
            title: "Local Empty Tools MCP",
          },
          "local-hang": {
            command: process.execPath,
            args: [fakeServerScript, "--hang"],
            cwd: mcpSandbox,
            title: "Local Hung MCP",
          },
          "local-token-sep": {
            command: process.execPath,
            args: [fakeServerScript, "--token", "synthetic_marker_sep"],
            cwd: mcpSandbox,
            title: "Local Token Sep MCP",
          },
          "local-token-eq": {
            command: process.execPath,
            args: [fakeServerScript, "--token=synthetic_marker_eq"],
            cwd: mcpSandbox,
            title: "Local Token Eq MCP",
          },
          "remote-blocked": {
            url: "https://example.invalid/mcp",
            transport: "sse",
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const mcpIsolatedEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    MCP_INSPECTOR_BIN: fakeCliBin,
    MCP_STORAGE_DIR: mcpStorageDir,
    MCP_INSPECTOR_OAUTH_STATE_PATH: mcpOauthStatePath,
    FAKE_MCP_SERVER_PID_FILE: hangPidFile,
    MCP_INSPECTOR_TIMEOUT_MS: "2500",
  };

  // 5a. Probe, discover (with credential redaction check), two consecutive history rounds,
  //     legitimate empty tool list, token-arg lookup by ID, and rejection checks
  const mcpResponses = await callAdapterRaw(
    path.join(rootDir, "plugins/mcp-inspector"),
    mcpIsolatedEnv,
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/history", { sessionId: "mcpinsp_local-demo" }],
      ["agenthub/history", { sessionId: "mcpinsp_local-demo" }],
      ["agenthub/history", { sessionId: "mcpinsp_local-empty" }],
      ["agenthub/history", { sessionId: "mcpinsp_local-token-sep" }],
      ["agenthub/history", { sessionId: "mcpinsp_local-token-eq" }],
      ["thread/start", { cwd: mcpSandbox }],
      ["thread/resume", { threadId: "mcpinsp_local-demo" }],
      ["session/new", { cwd: mcpSandbox }],
      ["session/load", { sessionId: "mcpinsp_local-demo" }],
      ["session/prompt", { sessionId: "mcpinsp_local-demo", prompt: [{ text: "hi" }] }],
      ["session/cancel", { sessionId: "mcpinsp_local-demo" }],
      ["tools/call", { name: "read_status", arguments: {} }],
      ["agenthub/history", { sessionId: "mcpinsp_local-demo", method: "tools/call" }],
      ["agenthub/history", { sessionId: "https://example.invalid/mcp" }],
      ["agenthub/history", { sessionId: "mcpinsp_remote", url: "https://example.invalid/sse", transport: "sse" }],
    ],
  );
  const [
    mcpInitResp,
    mcpProbeResp,
    mcpDiscResp,
    mcpHistRound1Resp,
    mcpHistRound2Resp,
    mcpHistEmptyResp,
    mcpHistTokenSepResp,
    mcpHistTokenEqResp,
    mcpThreadStartResp,
    mcpThreadResumeResp,
    mcpSessNewResp,
    mcpSessLoadResp,
    mcpSessPromptResp,
    mcpSessCancelResp,
    mcpToolsCallResp,
    mcpHistToolsCallResp,
    mcpHistRemoteUrlResp,
    mcpHistRemoteSseResp,
  ] = mcpResponses;

  assert.equal(mcpInitResp.result?.protocolVersion, "1.0");
  assert.equal(mcpInitResp.result?.capabilities?.launch, false);
  assert.equal(mcpInitResp.result?.capabilities?.resume, false);
  assert.equal(mcpProbeResp.result?.available, true);
  assert.equal(mcpProbeResp.result?.binary_path, fakeCliBin);
  assert.equal(mcpProbeResp.result?.version, "2.21.0");
  assert.equal(mcpProbeResp.result?.error, null);

  // Discover only local stdio servers (remote-blocked filtered out), all resumable: false,
  // and MUST NOT leak startup args/tokens (neither separate nor --token= forms)
  const mcpDiscSerialized = JSON.stringify(mcpDiscResp);
  assert.equal(
    mcpDiscSerialized.includes("synthetic_marker_sep"),
    false,
    "agenthub/discover must not expose separate --token argument values",
  );
  assert.equal(
    mcpDiscSerialized.includes("synthetic_marker_eq"),
    false,
    "agenthub/discover must not expose --token=... argument values",
  );
  const mcpSessions = mcpDiscResp.result?.sessions || [];
  assert.equal(mcpSessions.length, 5);
  assert.deepEqual(
    mcpSessions.map((s) => s.id),
    [
      "mcpinsp_local-demo",
      "mcpinsp_local-empty",
      "mcpinsp_local-hang",
      "mcpinsp_local-token-eq",
      "mcpinsp_local-token-sep",
    ],
  );
  for (const s of mcpSessions) {
    assert.equal(s.resumable, false);
    assert.equal(s.metadata?.transport, "stdio");
    assert.equal(s.metadata?.read_only, true);
    assert.equal(s.metadata?.args, undefined);
    assert.equal(s.metadata?.command, undefined);
  }

  // Two consecutive history rounds + ID lookup for servers with token args all succeed
  for (const roundResp of [
    mcpHistRound1Resp,
    mcpHistRound2Resp,
    mcpHistTokenSepResp,
    mcpHistTokenEqResp,
  ]) {
    assert.equal(roundResp.error, undefined);
    const res = roundResp.result;
    assert.equal(res.inspection?.ok, true);
    assert.equal(res.inspection?.error, null);
    assert.equal(res.inspection?.timed_out, false);
    assert.equal(res.inspection?.strict_exit_code, 6);
    assert.equal(res.inspection?.tools?.length, 2);
    assert.equal(res.inspection?.tools?.[0]?.name, "read_status");
    assert.deepEqual(res.inspection?.tools?.[0]?.inputSchema?.required, ["target"]);
    assert.equal(res.inspection?.schema_findings?.length, 1);
    assert.equal(res.inspection?.schema_findings?.[0]?.tool, "search_docs");
    assert.equal(res.inspection?.schema_findings?.[0]?.code, "non-portable-oneOf");
    const joinedText = (res.items || []).map((it) => it.text).join("\n");
    assert.match(joinedText, /read_status/);
    assert.match(joinedText, /search_docs/);
    assert.match(joinedText, /non-portable-oneOf/);
    assert.match(joinedText, /exit code 6/i);
  }

  // Legitimate empty tool list succeeds cleanly (distinct from initialize / tools/list failures)
  assert.equal(mcpHistEmptyResp.error, undefined);
  assert.equal(mcpHistEmptyResp.result?.inspection?.ok, true);
  assert.equal(mcpHistEmptyResp.result?.inspection?.error, null);
  assert.equal(mcpHistEmptyResp.result?.inspection?.strict_exit_code, 0);
  assert.deepEqual(mcpHistEmptyResp.result?.inspection?.tools, []);
  assert.deepEqual(mcpHistEmptyResp.result?.inspection?.schema_findings, []);
  assert.match(
    (mcpHistEmptyResp.result?.items || []).map((it) => it.text).join("\n"),
    /No tools reported by tools\/list\./,
  );

  // Unsupported agent methods, tools/call, and remote HTTP/SSE targets are explicitly rejected
  for (const rejected of [
    mcpThreadStartResp,
    mcpThreadResumeResp,
    mcpSessNewResp,
    mcpSessLoadResp,
    mcpSessPromptResp,
    mcpSessCancelResp,
    mcpToolsCallResp,
    mcpHistToolsCallResp,
    mcpHistRemoteUrlResp,
    mcpHistRemoteSseResp,
  ]) {
    assert.ok(rejected.error, "Expected JSON-RPC error for rejected MCP Inspector call");
  }
  assert.equal(fs.existsSync(toolCallCanary), false, "tools/call must never be invoked");

  // 5b. Missing CLI gracefully reports unavailable with install hint and empty discovery list
  const [mcpMissingProbe, mcpMissingDisc] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      MCP_INSPECTOR_BIN: path.join(mcpSandbox, "nonexistent-mcp-inspector"),
      MCP_STORAGE_DIR: mcpStorageDir,
      MCP_INSPECTOR_OAUTH_STATE_PATH: mcpOauthStatePath,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(mcpMissingProbe.available, false);
  assert.equal(mcpMissingProbe.binary_path, null);
  assert.equal(mcpMissingProbe.version, null);
  assert.match(String(mcpMissingProbe.error || ""), /@modelcontextprotocol\/inspector/i);
  assert.deepEqual(mcpMissingDisc.sessions, []);

  // 5b-2. Probe when CLI path exists but --version exits non-zero, times out, or cannot launch
  const [mcpProbeExit2] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      FAKE_CLI_MODE: "version_exit_2",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(mcpProbeExit2.available, false);
  assert.equal(mcpProbeExit2.binary_path, fakeCliBin);
  assert.equal(mcpProbeExit2.version, null);
  assert.match(String(mcpProbeExit2.error || ""), /exited with code 2/i);
  assert.equal(String(mcpProbeExit2.error || "").includes("secret_probe_marker"), false);

  const [mcpProbeTimeout] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      FAKE_CLI_MODE: "version_hang",
      MCP_INSPECTOR_TIMEOUT_MS: "300",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(mcpProbeTimeout.available, false);
  assert.equal(mcpProbeTimeout.binary_path, fakeCliBin);
  assert.equal(mcpProbeTimeout.version, null);
  assert.match(String(mcpProbeTimeout.error || ""), /timed out/i);

  if (process.platform !== "win32") {
    const nonExecBin = path.join(mcpSandbox, "non-executable-inspector");
    fs.writeFileSync(nonExecBin, "#!/bin/sh\necho 2.21.0\n", "utf8");
    fs.chmodSync(nonExecBin, 0o644);
    const [mcpProbeNonExec] = await callAdapter(
      path.join(rootDir, "plugins/mcp-inspector"),
      {
        ...mcpIsolatedEnv,
        MCP_INSPECTOR_BIN: nonExecBin,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(mcpProbeNonExec.available, false);
    assert.equal(mcpProbeNonExec.binary_path, nonExecBin);
    assert.equal(mcpProbeNonExec.version, null);
    assert.match(String(mcpProbeNonExec.error || ""), /failed to launch/i);
    assert.equal(String(mcpProbeNonExec.error || "").includes(nonExecBin), false);
  }

  // 5b-3. History failure paths: initialize exit 2 (must stop before tools/list),
  //       initialize invalid JSON, tools/list exit 2, and strict exit 6 without valid JSON
  const initFailLog = path.join(mcpSandbox, "init-fail-methods.log");
  const [mcpInitExit2Res] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      FAKE_CLI_MODE: "init_exit_2",
      FAKE_CLI_LOG_FILE: initFailLog,
    },
    [["agenthub/history", { sessionId: "mcpinsp_local-demo" }]],
  );
  assert.equal(mcpInitExit2Res.inspection?.ok, false);
  assert.equal(mcpInitExit2Res.inspection?.stage, "initialize");
  assert.equal(mcpInitExit2Res.inspection?.exit_code, 2);
  assert.match(String(mcpInitExit2Res.inspection?.error || ""), /initialize failed.*exit code 2/i);
  const initFailText = JSON.stringify(mcpInitExit2Res);
  assert.equal(initFailText.includes("secret_init_marker"), false);
  assert.equal(initFailText.includes("No tools"), false);
  assert.equal(initFailText.includes("protocol unknown"), false);
  const initFailMethods = fs.readFileSync(initFailLog, "utf8").trim().split(/\r?\n/);
  assert.deepEqual(initFailMethods, ["initialize"], "initialize failure must stop before tools/list");

  const initBadJsonLog = path.join(mcpSandbox, "init-bad-json-methods.log");
  const [mcpInitBadJsonRes] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      FAKE_CLI_MODE: "init_bad_json",
      FAKE_CLI_LOG_FILE: initBadJsonLog,
    },
    [["agenthub/history", { sessionId: "mcpinsp_local-demo" }]],
  );
  assert.equal(mcpInitBadJsonRes.inspection?.ok, false);
  assert.equal(mcpInitBadJsonRes.inspection?.stage, "initialize");
  assert.match(String(mcpInitBadJsonRes.inspection?.error || ""), /invalid JSON structure/i);
  assert.deepEqual(
    fs.readFileSync(initBadJsonLog, "utf8").trim().split(/\r?\n/),
    ["initialize"],
    "invalid initialize JSON must stop before tools/list",
  );

  const [mcpToolsExit2Res] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      FAKE_CLI_MODE: "tools_exit_2",
    },
    [["agenthub/history", { sessionId: "mcpinsp_local-demo" }]],
  );
  assert.equal(mcpToolsExit2Res.inspection?.ok, false);
  assert.equal(mcpToolsExit2Res.inspection?.stage, "tools/list");
  assert.equal(mcpToolsExit2Res.inspection?.exit_code, 2);
  assert.match(String(mcpToolsExit2Res.inspection?.error || ""), /tools\/list failed.*exit code 2/i);
  const toolsFailText = JSON.stringify(mcpToolsExit2Res);
  assert.equal(toolsFailText.includes("secret_tools_marker"), false);
  assert.equal(toolsFailText.includes("No tools"), false);

  const [mcpStrictBadJsonRes] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      FAKE_CLI_MODE: "tools_strict_bad_json",
    },
    [["agenthub/history", { sessionId: "mcpinsp_local-demo" }]],
  );
  assert.equal(mcpStrictBadJsonRes.inspection?.ok, false);
  assert.equal(mcpStrictBadJsonRes.inspection?.stage, "tools/list");
  assert.equal(mcpStrictBadJsonRes.inspection?.exit_code, 6);
  assert.match(String(mcpStrictBadJsonRes.inspection?.error || ""), /invalid JSON structure/i);

  // 5c. Timeout & child process-tree reaping test (verify hung fake server PID exits <= 3500ms)
  const timeoutStart = Date.now();
  const [mcpTimeoutRes] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      MCP_INSPECTOR_TIMEOUT_MS: "700",
    },
    [["agenthub/history", { sessionId: "mcpinsp_local-hang" }]],
  );
  const timeoutElapsed = Date.now() - timeoutStart;
  assert.ok(timeoutElapsed <= 3500, `Timeout test exceeded 3500ms budget: ${timeoutElapsed}ms`);
  assert.equal(mcpTimeoutRes.inspection?.timed_out, true);
  assert.equal(mcpTimeoutRes.inspection?.reaped, true);
  assert.match(String(mcpTimeoutRes.items?.[0]?.text || ""), /timed out/i);
  assert.ok(fs.existsSync(hangPidFile), "Hung fake stdio MCP server should have written its PID file");
  const hungPid = Number(fs.readFileSync(hangPidFile, "utf8").trim());
  assert.ok(Number.isInteger(hungPid) && hungPid > 0, `Invalid hung server PID: ${hungPid}`);

  let pidStillAlive = false;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      process.kill(hungPid, 0);
      pidStillAlive = true;
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      pidStillAlive = false;
      break;
    }
  }
  assert.equal(pidStillAlive, false, `Hung fake stdio MCP server PID ${hungPid} was not reaped`);
  console.log("PASS: mcp_inspector read-only tool plugin fixture, strict schema, & reaping tests");
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
