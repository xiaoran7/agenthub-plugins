import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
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

  // 4. Pi Coding Agent isolated fake-CLI & offline JSONL v3 fixture suite
  const piEntry = registry.plugins.find((p) => p.id === "pi_coding_agent");
  assert.ok(piEntry, "pi_coding_agent missing from registry.json");
  assert.equal(piEntry.session_prefix, "pi_");
  assert.equal(piEntry.capabilities?.approvals, false);
  assert.equal(piEntry.capabilities?.discover, true);
  assert.equal(piEntry.capabilities?.launch, true);
  assert.equal(piEntry.capabilities?.resume, true);
  assert.equal(piEntry.capabilities?.models, true);
  assert.equal(piEntry.capabilities?.history, true);

  function createLfAdapterSession(pluginDir, envOverrides) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const pending = new Map();
    const updates = [];
    let nextId = 1;
    let stderr = "";
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });

    const decoder = new StringDecoder("utf8");
    let buf = "";
    const handleLine = (rawLine) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.method === "session/update") {
        updates.push(msg.params);
        return;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
      }
    };
    child.stdout.on("data", (chunk) => {
      buf += decoder.write(chunk);
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        handleLine(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        idx = buf.indexOf("\n");
      }
    });
    child.stdout.on("end", () => {
      buf += decoder.end();
      if (buf.length > 0) {
        handleLine(buf);
        buf = "";
      }
    });

    const rpcRaw = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const rpc = async (method, params = {}) => {
      const res = await rpcRaw(method, params);
      if (res.error) throw new Error(res.error.message);
      return res.result;
    };

    const notify = (method, params = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    };

    const closeGracefully = () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) {
          resolve(child.exitCode);
          return;
        }
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve(-1);
        }, 4000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        child.stdin.end();
      });

    return { child, updates, rpcRaw, rpc, notify, closeGracefully, getStderr: () => stderr };
  }

  const piAgentDir = path.join(tmpHome, ".pi", "agent");
  const piSessionsDir = path.join(piAgentDir, "sessions");
  const piCwdDir = path.join(piSessionsDir, "--tmp-piproj--");
  fs.mkdirSync(piCwdDir, { recursive: true });
  fs.writeFileSync(
    path.join(piAgentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-5",
      enabledModels: ["openai/gpt-5"],
    }),
  );
  fs.writeFileSync(
    path.join(piAgentDir, "models.json"),
    JSON.stringify({
      providers: {
        local_ollama: {
          models: [{ id: "qwen3-coder", name: "Qwen3 Coder", contextWindow: 131072 }],
        },
      },
    }),
  );

  // Seed JSONL v3 tree session with an abandoned branch + active branch
  const seededPiSessionFile = path.join(piCwdDir, "2026-12-26T10-00-00-000Z_s_pi_tree_1.jsonl");
  fs.writeFileSync(
    seededPiSessionFile,
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "s_pi_tree_1",
        timestamp: "2026-12-26T10:00:00.000Z",
        cwd: "/tmp/piproj",
      }),
      JSON.stringify({
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: "2026-12-26T10:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text: "inspect repo" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "e2_abandoned",
        parentId: "e1",
        timestamp: "2026-12-26T10:00:02.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "ABANDONED_BRANCH_MARKER" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "e2_active",
        parentId: "e1",
        timestamp: "2026-12-26T10:00:03.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          content: [
            { type: "thinking", thinking: "checking files" },
            { type: "toolCall", id: "call_ls", name: "bash", arguments: { command: "ls -la" } },
            { type: "text", text: "Active branch summary" },
          ],
          usage: { input: 80, output: 40, cacheRead: 10, totalTokens: 130 },
        },
      }),
      JSON.stringify({
        type: "message",
        id: "e3",
        parentId: "e2_active",
        timestamp: "2026-12-26T10:00:04.000Z",
        message: {
          role: "toolResult",
          toolCallId: "call_ls",
          toolName: "bash",
          content: [{ type: "text", text: "README.md\nplugins" }],
          isError: false,
        },
      }),
      JSON.stringify({
        type: "session_info",
        id: "e4",
        parentId: "e3",
        timestamp: "2026-12-26T10:00:05.000Z",
        name: "Pi Branched Session",
      }),
      JSON.stringify({
        type: "model_change",
        id: "e5",
        parentId: "e4",
        timestamp: "2026-12-26T10:00:06.000Z",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
      }),
    ].join("\n") + "\n",
  );

  // 4a. Missing binary probe + offline local models fallback + offline discover & branched history
  const piOfflineEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PI_CODING_AGENT_DIR: piAgentDir,
    PI_BINARY: path.join(tmpHome, "nonexistent-pi-binary"),
    PATH: "",
  };
  const [pInit, pProbeMissing, pDiscOffline, pModelsFallback, pHistOffline] = await callAdapter(
    path.join(rootDir, "plugins/pi-coding-agent"),
    piOfflineEnv,
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "pi_s_pi_tree_1" }],
    ],
  );
  assert.equal(pInit.protocolVersion, "1.0");
  assert.equal(pInit.capabilities?.approvals, false);
  assert.equal(pProbeMissing.available, false);
  assert.ok(typeof pProbeMissing.error === "string" && pProbeMissing.error.length > 0);
  assert.equal(pDiscOffline.sessions.length, 1);
  assert.equal(pDiscOffline.sessions[0].id, "pi_s_pi_tree_1");
  assert.equal(pDiscOffline.sessions[0].cwd, "/tmp/piproj");
  assert.equal(pDiscOffline.sessions[0].title, "Pi Branched Session");
  assert.equal(pDiscOffline.sessions[0].model, "anthropic/claude-sonnet-4-5");
  assert.equal(pDiscOffline.sessions[0].total_tokens, 130);
  assert.ok(pModelsFallback.models.some((m) => m.id === "anthropic/claude-sonnet-4-5"));
  assert.ok(pModelsFallback.models.some((m) => m.id === "local_ollama/qwen3-coder"));
  assert.equal(pHistOffline.items.length, 4);
  assert.equal(pHistOffline.items[0].type, "userMessage");
  assert.equal(pHistOffline.items[0].text, "inspect repo");
  assert.equal(pHistOffline.items[1].type, "thinking");
  assert.equal(pHistOffline.items[2].type, "commandExecution");
  assert.equal(pHistOffline.items[2].output, "README.md\nplugins");
  assert.equal(pHistOffline.items[2].status, "completed");
  assert.equal(pHistOffline.items[3].type, "agentMessage");
  assert.equal(pHistOffline.items[3].text, "Active branch summary");
  assert.ok(!pHistOffline.items.some((i) => String(i.text || "").includes("ABANDONED_BRANCH_MARKER")));

  // 4b. Security: path traversal & symlink escape rejection across history, load, prompt, cancel
  const piOutsideDir = path.join(tmpHome, "pi-outside");
  fs.mkdirSync(piOutsideDir, { recursive: true });
  const piOutsideFile = path.join(piOutsideDir, "2026-12-26T10-00-00-000Z_sym_escape.jsonl");
  fs.writeFileSync(
    piOutsideFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "sym_escape", cwd: "/canary/pi/outside" }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "CANARY_PI_SYMLINK_SECRET" }] },
      }),
    ].join("\n") + "\n",
  );
  const piSymlinkFile = path.join(piCwdDir, "2026-12-26T10-00-00-000Z_sym_escape.jsonl");
  let piSymlinkCreated = false;
  try {
    fs.symlinkSync(piOutsideFile, piSymlinkFile, "file");
    piSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }
  const piSecRequests = [
    ["agenthub/history", { sessionId: "pi_../../../pi-outside" }],
    ["agenthub/history", { sessionId: "../pi-outside" }],
    ["agenthub/history", { sessionId: "pi_-flag" }],
    ["session/load", { sessionId: "pi_../../../pi-outside" }],
    ["session/load", { sessionId: "-flag" }],
    ["session/prompt", { sessionId: "pi_../../../pi-outside", prompt: [{ text: "hi" }] }],
    ["session/cancel", { sessionId: "pi_../../../pi-outside" }],
  ];
  if (piSymlinkCreated) {
    piSecRequests.push(
      ["agenthub/history", { sessionId: "pi_sym_escape" }],
      ["session/load", { sessionId: "pi_sym_escape" }],
    );
  }
  const piSecResps = await callAdapterRaw(
    path.join(rootDir, "plugins/pi-coding-agent"),
    piOfflineEnv,
    piSecRequests,
  );
  assert.deepEqual(piSecResps[0].result?.items, []);
  assert.deepEqual(piSecResps[1].result?.items, []);
  assert.deepEqual(piSecResps[2].result?.items, []);
  assert.equal(piSecResps[3].error?.code, -32602);
  assert.equal(piSecResps[4].error?.code, -32602);
  assert.equal(piSecResps[5].error?.code, -32602);
  assert.equal(piSecResps[6].error?.code, -32602);
  if (piSymlinkCreated) {
    assert.deepEqual(piSecResps[7].result?.items, []);
    assert.notEqual(piSecResps[8].result?.cwd, "/canary/pi/outside");
  }

  // 4c. Live isolated fake Pi CLI fixture testing all RPC capabilities
  const fakePiDir = path.join(tmpHome, "fake-pi-bin");
  fs.mkdirSync(fakePiDir, { recursive: true });
  const fakePiScript = path.join(fakePiDir, "fake-pi.mjs");
  const fakePiLog = path.join(tmpHome, "fake-pi-log.jsonl");
  const fakePiPidFile = path.join(tmpHome, "fake-pi.pid");
  fs.writeFileSync(
    fakePiScript,
    `#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write((process.env.FAKE_PI_VERSION || "1.12.0") + "\\n");
  process.exit(0);
}

const logFile = process.env.FAKE_PI_LOG_FILE || "";
const logEvent = (obj) => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(obj) + "\\n");
};

const pidFile = process.env.FAKE_PI_PID_FILE || "";
if (pidFile && !args.includes("--no-session")) {
  fs.writeFileSync(pidFile, String(process.pid));
}

const getArgValue = (flag) => {
  const i = args.indexOf(flag);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : null;
};

const noSession = args.includes("--no-session");
const offline = args.includes("--offline") || process.env.PI_OFFLINE === "1";
let sessionFile = getArgValue("--session");
const sessionDir = getArgValue("--session-dir") || path.join(process.env.PI_CODING_AGENT_DIR || path.join(process.env.HOME || ".", ".pi", "agent"), "sessions");
let sessionId = "fake_pi_sess_" + crypto.randomUUID().slice(0, 8);
let lastEntryId = null;
let entrySeq = 0;
let turnCount = 0;
let waitingAbort = null;

logEvent({ kind: "spawn", args, offline, pid: process.pid });

function ensureSessionFile() {
  if (noSession) return;
  if (sessionFile && fs.existsSync(sessionFile)) {
    const lines = fs.readFileSync(sessionFile, "utf8").split("\\n").filter(Boolean);
    for (const l of lines) {
      const obj = JSON.parse(l);
      if (obj.type === "session" && obj.id) sessionId = obj.id;
      if (obj.id && obj.type !== "session") lastEntryId = obj.id;
    }
    return;
  }
  const encodedCwd = "--" + process.cwd().replace(/^[/\\\\]+/, "").replace(/[/\\\\:]/g, "-") + "--";
  const dir = path.join(sessionDir, encodedCwd);
  fs.mkdirSync(dir, { recursive: true });
  sessionFile = path.join(dir, "2026-12-26T11-00-00-000Z_" + sessionId + ".jsonl");
  fs.writeFileSync(
    sessionFile,
    JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() }) + "\\n",
  );
}

function appendEntry(entry) {
  if (noSession || !sessionFile) return;
  entrySeq += 1;
  const id = "f_" + process.pid + "_" + entrySeq;
  const full = { ...entry, id, parentId: lastEntryId, timestamp: new Date().toISOString() };
  lastEntryId = id;
  fs.appendFileSync(sessionFile, JSON.stringify(full) + "\\n");
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

ensureSessionFile();

const decoder = new StringDecoder("utf8");
let buf = "";
const handleLine = (raw) => {
  const line = raw.endsWith("\\r") ? raw.slice(0, -1) : raw;
  if (!line.trim().startsWith("{")) return;
  const cmd = JSON.parse(line);
  logEvent({ kind: "cmd", type: cmd.type, cmd });

  if (cmd.type === "get_state") {
    emit({ type: "response", id: cmd.id, command: "get_state", success: true, data: { sessionId, sessionFile } });
    return;
  }
  if (cmd.type === "get_available_models") {
    emit({
      type: "response",
      id: cmd.id,
      command: "get_available_models",
      success: true,
      data: {
        models: [
          { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", contextWindow: 200000 },
          { provider: "openai", id: "gpt-5", name: "GPT-5", contextWindow: 256000 },
        ],
      },
    });
    return;
  }
  if (cmd.type === "set_model") {
    const finishSetModel = () => {
      appendEntry({ type: "model_change", provider: cmd.provider, modelId: cmd.modelId });
      emit({ type: "response", id: cmd.id, command: "set_model", success: true, data: { provider: cmd.provider, id: cmd.modelId } });
    };
    if (cmd.modelId === "slow-model") {
      setTimeout(finishSetModel, 60);
    } else {
      finishSetModel();
    }
    return;
  }
  if (cmd.type === "switch_session") {
    sessionFile = cmd.sessionPath;
    ensureSessionFile();
    emit({ type: "response", id: cmd.id, command: "switch_session", success: true, data: { cancelled: false } });
    return;
  }
  if (cmd.type === "abort") {
    emit({ type: "response", id: cmd.id, command: "abort", success: true });
    if (waitingAbort) {
      const done = waitingAbort;
      waitingAbort = null;
      done();
    }
    return;
  }
  if (cmd.type === "prompt") {
    const message = String(cmd.message || "");
    if (message.includes("__HANDLED__")) {
      emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "handled" } });
      return;
    }
    if (message.includes("__DELAYED_HANDLED__")) {
      setTimeout(() => {
        emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "handled" } });
      }, 50);
      return;
    }
    if (message.includes("__CANCEL_LATE_RESPONSE__")) {
      const promptId = cmd.id;
      waitingAbort = () => {
        emit({ type: "agent_end", willRetry: false });
        emit({ type: "agent_settled", aborted: true });
        setTimeout(() => {
          emit({ type: "response", id: promptId, command: "prompt", success: false, error: "late-aborted-response" });
        }, 20);
      };
      return;
    }
    if (message.includes("__RETRY__")) {
      emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
      appendEntry({ type: "message", message: { role: "user", content: [{ type: "text", text: message }] } });
      emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "analyzing retry" } });
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "part1 " } });
      emit({ type: "agent_end", willRetry: true });
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3 });
      setTimeout(() => {
        emit({ type: "auto_retry_end", attempt: 1, success: true });
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "part2\\u2028sep1\\u2029sep2" } });
        emit({ type: "tool_execution_start", toolCallId: "tc_ok", toolName: "bash", args: { command: "echo hi" } });
        emit({ type: "tool_execution_update", toolCallId: "tc_ok", partialResult: { content: [{ type: "text", text: "running" }] } });
        emit({ type: "tool_execution_end", toolCallId: "tc_ok", result: { content: [{ type: "text", text: "hi" }] }, isError: false });
        emit({ type: "tool_execution_start", toolCallId: "tc_fail", toolName: "read", args: { path: "missing.txt" } });
        emit({ type: "tool_execution_end", toolCallId: "tc_fail", result: { content: [{ type: "text", text: "not found" }] }, isError: true });
        emit({ type: "message_end", message: { role: "assistant", usage: { input: 50, output: 25, cacheRead: 10, cacheWrite: 0, totalTokens: 85 } } });
        appendEntry({
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: "part1 part2" }], usage: { input: 50, output: 25, cacheRead: 10, totalTokens: 85 } },
        });
        emit({ type: "agent_end", willRetry: false });
        emit({ type: "agent_settled", aborted: false });
      }, 40);
      return;
    }
    if (message.includes("__CANCEL__")) {
      emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "cancelling..." } });
      waitingAbort = () => {
        emit({ type: "agent_end", willRetry: false });
        emit({ type: "agent_settled", aborted: true });
      };
      return;
    }
    turnCount += 1;
    emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
    appendEntry({ type: "message", message: { role: "user", content: [{ type: "text", text: message }] } });
    const reply = "turn-" + turnCount + ":" + message;
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } });
    emit({ type: "usage", usage: { input: 10, output: 5, totalTokens: 15 } });
    appendEntry({ type: "message", message: { role: "assistant", content: [{ type: "text", text: reply }] } });
    emit({ type: "agent_end", willRetry: false });
    emit({ type: "agent_settled", aborted: false });
  }
};

process.stdin.on("data", (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    handleLine(buf.slice(0, idx));
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
  }
});
process.stdin.on("end", () => {
  buf += decoder.end();
  if (buf.length > 0) handleLine(buf);
  process.exit(0);
});
`,
    "utf8",
  );
  let fakePiBin = fakePiScript;
  if (process.platform === "win32") {
    fakePiBin = path.join(fakePiDir, "pi.cmd");
    fs.writeFileSync(fakePiBin, `@ECHO off\r\n"%_prog%" "%dp0%\\fake-pi.mjs" %*\r\n`);
  } else {
    fs.chmodSync(fakePiScript, 0o755);
  }

  const piWorkDir = path.join(tmpHome, "pi-workspace");
  fs.mkdirSync(piWorkDir, { recursive: true });
  const piLiveEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PI_CODING_AGENT_DIR: piAgentDir,
    PI_BINARY: fakePiBin,
    FAKE_PI_LOG_FILE: fakePiLog,
    FAKE_PI_PID_FILE: fakePiPidFile,
  };

  const piClient = createLfAdapterSession(path.join(rootDir, "plugins/pi-coding-agent"), piLiveEnv);
  let createdPiSessionId = "";
  let childPid = 0;
  try {
    const probeOk = await piClient.rpc("agenthub/probe", {});
    assert.equal(probeOk.available, true);
    assert.equal(probeOk.version, "1.12.0");

    const rpcModels = await piClient.rpc("agenthub/models", {});
    assert.equal(rpcModels.models.length, 2);
    assert.equal(rpcModels.models[0].id, "anthropic/claude-sonnet-4-5");
    assert.equal(rpcModels.models[1].id, "openai/gpt-5");

    // Verify get_available_models used offline mode
    const spawnLogsAfterModels = fs
      .readFileSync(fakePiLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(
      spawnLogsAfterModels.some((e) => e.kind === "spawn" && e.offline === true && e.args.includes("--no-session")),
      "Expected agenthub/models to spawn pi with --offline/--no-session",
    );

    const newSess = await piClient.rpc("session/new", {
      cwd: piWorkDir,
      _meta: { model: "openai/gpt-5" },
    });
    createdPiSessionId = newSess.sessionId;
    assert.ok(createdPiSessionId.startsWith("pi_"));
    childPid = Number(fs.readFileSync(fakePiPidFile, "utf8").trim());
    assert.ok(childPid > 0);

    // Test disposition: "handled" immediate resolution
    const handledOutcome = await piClient.rpc("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__HANDLED__" }],
    });
    assert.equal(handledOutcome.stopReason, "end_turn");

    // Test retry survival + U+2028/U+2029 LF-only framing + thinking + tools + usage
    const retryOutcome = await piClient.rpc("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__RETRY__" }],
    });
    assert.equal(retryOutcome.stopReason, "end_turn");

    const textChunks = piClient.updates
      .filter((u) => u.update?.sessionUpdate === "agent_message_chunk")
      .map((u) => u.update.content.text);
    assert.ok(textChunks.includes("part1 "), "Missing pre-retry chunk");
    assert.ok(
      textChunks.includes("part2\u2028sep1\u2029sep2"),
      "Missing post-retry chunk with literal U+2028/U+2029",
    );
    assert.ok(
      piClient.updates.some(
        (u) => u.update?.sessionUpdate === "agent_thought_chunk" && u.update.content.text === "analyzing retry",
      ),
      "Missing thinking_delta update",
    );
    assert.ok(
      piClient.updates.some(
        (u) => u.update?.sessionUpdate === "tool_call" && u.update.toolCallId === "tc_ok" && u.update.status === "in_progress",
      ),
      "Missing tool_execution_start update",
    );
    assert.ok(
      piClient.updates.some(
        (u) => u.update?.sessionUpdate === "tool_call_update" && u.update.toolCallId === "tc_ok" && u.update.status === "completed",
      ),
      "Missing tool_execution_end completed update",
    );
    assert.ok(
      piClient.updates.some(
        (u) => u.update?.sessionUpdate === "tool_call_update" && u.update.toolCallId === "tc_fail" && u.update.status === "failed",
      ),
      "Missing tool_execution_end failed update",
    );
    assert.ok(
      piClient.updates.some(
        (u) => u.update?.sessionUpdate === "usage_update" && u.update.usage?.totalTokens === 85,
      ),
      "Missing usage_update notification",
    );

    // Verify set_model was sent with { provider: "openai", modelId: "gpt-5" }
    const allLogs = fs
      .readFileSync(fakePiLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(
      allLogs.some((e) => e.kind === "cmd" && e.type === "set_model" && e.cmd.provider === "openai" && e.cmd.modelId === "gpt-5"),
      "Expected RPC set_model with provider/modelId",
    );

    // Two-turn follow-up on the same persistent child
    const followUpOutcome = await piClient.rpc("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "second-turn-check" }],
    });
    assert.equal(followUpOutcome.stopReason, "end_turn");
    assert.ok(
      piClient.updates.some(
        (u) => u.update?.sessionUpdate === "agent_message_chunk" && u.update.content.text === "turn-1:second-turn-check",
      ),
      "Missing second-turn follow-up reply",
    );

    // Cancel via RPC abort -> agent_settled({ aborted: true }) -> stopReason: "cancelled"
    const cancelPromptPromise = piClient.rpc("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__CANCEL__" }],
    });
    await new Promise((r) => setTimeout(r, 40));
    piClient.notify("session/cancel", { sessionId: createdPiSessionId });
    const cancelOutcome = await cancelPromptPromise;
    assert.equal(cancelOutcome.stopReason, "cancelled");

    // Regression: concurrent prompts, cancel during async set_model, and late-arriving prompt response must never hang or clobber turns
    const withTimeout = (promise, ms, label) =>
      Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout after ${ms}ms: ${label}`)), ms)),
      ]);

    // 1. Concurrent prompts on same session with 50ms delayed disposition="handled" responses
    const conc1 = piClient.rpcRaw("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__DELAYED_HANDLED__ #1" }],
    });
    const conc2 = piClient.rpcRaw("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__DELAYED_HANDLED__ #2" }],
    });
    const [concRes1, concRes2] = await withTimeout(
      Promise.all([conc1, conc2]),
      1500,
      "concurrent delayed handled prompts",
    );
    assert.equal(concRes1.result?.stopReason, "end_turn");
    assert.equal(concRes2.error?.code, -32000);

    // 2. Concurrent prompt rejected while first prompt is still in async set_model, and cancel settles first cleanly
    const slowModelPrompt1 = piClient.rpcRaw("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__DELAYED_HANDLED__ slow-model" }],
      _meta: { model: "openai/slow-model" },
    });
    const slowModelPrompt2 = piClient.rpcRaw("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__DELAYED_HANDLED__ concurrent-during-set-model" }],
    });
    const slowModelRes2 = await withTimeout(slowModelPrompt2, 1500, "concurrent prompt during set_model");
    assert.equal(slowModelRes2.error?.code, -32000);
    piClient.notify("session/cancel", { sessionId: createdPiSessionId });
    const slowModelRes1 = await withTimeout(slowModelPrompt1, 1500, "cancel during set_model");
    assert.equal(slowModelRes1.result?.stopReason, "cancelled");

    // 3. Cancelled prompt whose late error response arrives while a subsequent prompt is active must not clobber or fail the new turn
    const lateCancelPrompt = piClient.rpcRaw("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__CANCEL_LATE_RESPONSE__" }],
    });
    await new Promise((r) => setTimeout(r, 20));
    piClient.notify("session/cancel", { sessionId: createdPiSessionId });
    const lateCancelRes = await withTimeout(lateCancelPrompt, 1500, "cancel with late prompt response");
    assert.equal(lateCancelRes.result?.stopReason, "cancelled");

    const afterLateCancelRes = await withTimeout(
      piClient.rpcRaw("session/prompt", {
        sessionId: createdPiSessionId,
        prompt: [{ text: "__DELAYED_HANDLED__ after-late-cancel" }],
      }),
      1500,
      "subsequent prompt during late response from cancelled turn",
    );
    assert.equal(afterLateCancelRes.result?.stopReason, "end_turn");
  } finally {
    const exitCode = await piClient.closeGracefully();
    assert.equal(exitCode, 0, `Pi adapter did not exit cleanly on stdin EOF: ${piClient.getStderr()}`);
  }

  // Verify persistent fake Pi child exited cleanly after adapter stdin EOF
  await new Promise((r) => setTimeout(r, 150));
  let childStillAlive = false;
  try {
    process.kill(childPid, 0);
    childStillAlive = true;
  } catch {
    childStillAlive = false;
  }
  assert.equal(childStillAlive, false, `Fake Pi child process ${childPid} was not cleaned up on adapter exit`);

  // 4d. Post-restart offline history & session/load resume
  const [postRestartHist] = await callAdapter(
    path.join(rootDir, "plugins/pi-coding-agent"),
    piOfflineEnv,
    [["agenthub/history", { sessionId: createdPiSessionId }]],
  );
  assert.ok(postRestartHist.items.some((i) => i.type === "userMessage" && i.text === "second-turn-check"));
  assert.ok(postRestartHist.items.some((i) => i.type === "agentMessage" && i.text === "turn-1:second-turn-check"));

  const piResumeClient = createLfAdapterSession(path.join(rootDir, "plugins/pi-coding-agent"), piLiveEnv);
  try {
    const loaded = await piResumeClient.rpc("session/load", { sessionId: createdPiSessionId });
    assert.equal(loaded.sessionId, createdPiSessionId);
    const resumedOutcome = await piResumeClient.rpc("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "resumed-turn" }],
    });
    assert.equal(resumedOutcome.stopReason, "end_turn");
    assert.ok(
      piResumeClient.updates.some(
        (u) => u.update?.sessionUpdate === "agent_message_chunk" && u.update.content.text === "turn-1:resumed-turn",
      ),
      "Missing resumed turn reply",
    );
    const resumeLogs = fs
      .readFileSync(fakePiLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(
      resumeLogs.some((e) => e.kind === "spawn" && e.args.includes("--session")),
      "Expected resumed session to launch with --session <path>",
    );
  } finally {
    await piResumeClient.closeGracefully();
  }
  console.log("PASS: pi_coding_agent ACP plugin fixture test");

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
  const { resolveSpawnSpec: resolvePiSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/pi-coding-agent/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolvePiSpawn]) {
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
