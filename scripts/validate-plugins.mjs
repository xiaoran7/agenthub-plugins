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

  // 4. Repomix read-only tool plugin synthetic fixtures
  const repomixEntry = registry.plugins.find((p) => p.id === "repomix");
  assert.ok(repomixEntry, "registry.json must include repomix plugin");
  assert.equal(repomixEntry.category, "tool");
  assert.equal(repomixEntry.session_prefix, "repomix_");
  assert.equal(repomixEntry.capabilities?.discover, true);
  assert.equal(repomixEntry.capabilities?.history, true);
  assert.equal(repomixEntry.capabilities?.launch, false);
  assert.equal(repomixEntry.capabilities?.resume, false);
  assert.equal(repomixEntry.capabilities?.models, false);
  assert.equal(repomixEntry.capabilities?.approvals, false);
  assert.equal(repomixEntry.runtime?.protocol, "acp");
  assert.equal(repomixEntry.runtime?.command, "node");
  assert.deepEqual(repomixEntry.runtime?.args, ["adapter.mjs"]);
  assert.ok(repomixEntry.runtime?.binary_hints?.includes("repomix"));

  const repomixPluginDir = path.join(rootDir, "plugins/repomix");
  const repomixWorkspaceRoot = path.join(tmpHome, "repomix-workspaces");
  const repoA = path.join(repomixWorkspaceRoot, "repo-alpha");
  const repoB = path.join(repomixWorkspaceRoot, "repo-beta");
  const outsideRepo = path.join(repomixWorkspaceRoot, "outside-secret-repo");
  const oversizedRepo = path.join(repomixWorkspaceRoot, "repo-oversized");
  fs.mkdirSync(path.join(repoA, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoB, "lib"), { recursive: true });
  fs.mkdirSync(outsideRepo, { recursive: true });
  fs.mkdirSync(oversizedRepo, { recursive: true });

  fs.writeFileSync(path.join(repoA, "src", "index.js"), "export const hello = 'alpha';\n");
  fs.writeFileSync(path.join(repoA, ".env"), "API_SECRET=SUPER_SECRET_ENV_VALUE\n");
  fs.writeFileSync(path.join(repoA, "server.key"), "PRIVATE_KEY_CONTENT\n");
  fs.writeFileSync(path.join(repoA, "id_rsa"), "SSH_KEY_CONTENT\n");
  fs.writeFileSync(path.join(repoA, "cert.pem"), "CERT_PEM_CONTENT\n");
  fs.writeFileSync(path.join(repoA, "notes.secret"), "CUSTOM_IGNORED_SECRET\n");
  fs.writeFileSync(path.join(repoB, "lib", "util.js"), "export const beta = 42;\n");
  fs.writeFileSync(path.join(outsideRepo, "leak.txt"), "OUTSIDE_CANARY\n");
  fs.writeFileSync(path.join(oversizedRepo, "huge.txt"), "x".repeat(4096));

  const symlinkOutside = path.join(repomixWorkspaceRoot, "symlink-escape");
  let repomixSymlinkCreated = false;
  try {
    fs.symlinkSync(outsideRepo, symlinkOutside, "dir");
    repomixSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  const mockBinDir = path.join(tmpHome, "mock-repomix-bin");
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockRepomixJs = path.join(mockBinDir, "mock-repomix.cjs");
  const mockRepomixLog = path.join(tmpHome, "mock-repomix-calls.jsonl");
  fs.writeFileSync(
    mockRepomixJs,
    `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("1.19.0\\n");
  process.exit(0);
}
if (process.env.MOCK_REPOMIX_LOG) {
  fs.appendFileSync(process.env.MOCK_REPOMIX_LOG, JSON.stringify({ cwd: process.cwd(), args }) + "\\n");
}
if (process.env.MOCK_REPOMIX_STDERR_SECRET) {
  process.stderr.write("Secretlint error: token " + process.env.MOCK_REPOMIX_STDERR_SECRET + " AKIAIOSFODNN7EXAMPLE\\n");
  process.exit(1);
}
const ignoreIdx = args.indexOf("--ignore");
const ignoreArg = ignoreIdx >= 0 ? args[ignoreIdx + 1] || "" : "";
const tokens = process.env.MOCK_REPOMIX_TOKENS || "1200";
const dirName = path.basename(process.cwd());
const prefixBytes = Number.parseInt(process.env.MOCK_REPOMIX_PREFIX_BYTES || "0", 10);
const lines = [];
if (Number.isFinite(prefixBytes) && prefixBytes > 0) {
  lines.push("P".repeat(prefixBytes));
}
lines.push(
  "Repomix Token Count Tree (" + dirName + ")",
  "Ignore: " + ignoreArg,
  "├── src/index.js (42 tokens)",
);
if (process.env.MOCK_REPOMIX_OMIT_TOTAL !== "1") {
  lines.push("Total Tokens: " + tokens);
}
process.stdout.write(lines.join("\\n") + "\\n");
`,
  );
  let mockRepomixBin;
  if (process.platform === "win32") {
    mockRepomixBin = path.join(mockBinDir, "repomix.cmd");
    fs.writeFileSync(mockRepomixBin, '@ECHO off\r\n"%_prog%" "%dp0%\\mock-repomix.cjs" %*\r\n');
  } else {
    mockRepomixBin = path.join(mockBinDir, "repomix");
    fs.writeFileSync(
      mockRepomixBin,
      `#!${process.execPath}\nrequire(${JSON.stringify(mockRepomixJs)});\n`,
    );
    fs.chmodSync(mockRepomixBin, 0o755);
  }

  // 4a. Missing CLI handling & rejected agent session RPCs (-32601)
  const [
    rInit,
    rMissingProbe,
    rMissingHist,
    rSessNew,
    rSessLoad,
    rSessPrompt,
    rSessCancel,
    rModels,
  ] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: path.join(tmpHome, "does-not-exist-repomix"),
      REPOMIX_ALLOWED_DIRS: repoA,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/history", { cwd: repoA }],
      ["session/new", { cwd: repoA }],
      ["session/load", { sessionId: "repomix_abc" }],
      ["session/prompt", { sessionId: "repomix_abc", prompt: [{ text: "hi" }] }],
      ["session/cancel", { sessionId: "repomix_abc" }],
      ["agenthub/models", {}],
    ],
  );
  assert.equal(rInit.result?.protocolVersion, "1.0");
  assert.equal(rInit.result?.capabilities?.launch, false);
  assert.equal(rInit.result?.capabilities?.resume, false);
  assert.equal(rInit.result?.capabilities?.discover, true);
  assert.equal(rInit.result?.capabilities?.history, true);
  assert.equal(rMissingProbe.result?.available, false);
  assert.equal(rMissingProbe.result?.binary_path, null);
  assert.equal(rMissingProbe.result?.version, null);
  assert.ok(typeof rMissingProbe.result?.error === "string" && rMissingProbe.result.error.length > 0);
  assert.equal(rMissingHist.error?.code, -32000);
  assert.match(rMissingHist.error?.message || "", /repomix CLI not found/i);
  assert.equal(rSessNew.error?.code, -32601);
  assert.equal(rSessLoad.error?.code, -32601);
  assert.equal(rSessPrompt.error?.code, -32601);
  assert.equal(rSessCancel.error?.code, -32601);
  assert.equal(rModels.error?.code, -32601);

  // 4b. Empty allowlist, unselected path, traversal, symlink escape, and remote URL rejection
  const [rEmptyDisc, rEmptyHist] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: "",
      MOCK_REPOMIX_LOG: mockRepomixLog,
    },
    [
      ["agenthub/discover", {}],
      ["agenthub/history", { cwd: repoA }],
    ],
  );
  assert.deepEqual(rEmptyDisc.result?.sessions, []);
  assert.equal(rEmptyHist.error?.code, -32602);

  const repomixSecReqs = [
    ["agenthub/history", { cwd: outsideRepo }],
    ["agenthub/history", { cwd: path.join(repoA, "..", "outside-secret-repo") }],
    ["agenthub/history", { sessionId: "repomix_../../../outside-secret-repo" }],
    ["agenthub/history", { cwd: "https://github.com/yamadashy/repomix" }],
    ["agenthub/history", { cwd: "git@github.com:yamadashy/repomix.git" }],
    ["agenthub/history", { cwd: "--remote" }],
    ["agenthub/history", { sessionId: "--remote", remote: "https://github.com/yamadashy/repomix" }],
  ];
  if (repomixSymlinkCreated) {
    repomixSecReqs.push(["agenthub/history", { cwd: symlinkOutside }]);
  }
  const repomixSecResps = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: [repoA, "https://github.com/yamadashy/repomix", "--remote"].join(path.delimiter),
      MOCK_REPOMIX_LOG: mockRepomixLog,
    },
    repomixSecReqs,
  );
  for (const resp of repomixSecResps) {
    assert.equal(resp.error?.code, -32602, `Expected -32602 rejection, got ${JSON.stringify(resp)}`);
  }
  assert.equal(fs.existsSync(mockRepomixLog), false, "Mock CLI must not be spawned on rejected targets");

  // 4c. Pre-flight size budget (REPOMIX_MAX_FILE_BYTES) and token budget (REPOMIX_TOKEN_BUDGET)
  const [rOversized] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: oversizedRepo,
      REPOMIX_MAX_FILE_BYTES: "1024",
      MOCK_REPOMIX_LOG: mockRepomixLog,
    },
    [["agenthub/history", { cwd: oversizedRepo }]],
  );
  assert.equal(rOversized.error?.code, -32000);
  assert.match(rOversized.error?.message || "", /REPOMIX_MAX_FILE_BYTES/i);
  assert.equal(fs.existsSync(mockRepomixLog), false, "Mock CLI must not be spawned when pre-flight size budget fails");

  const [rTokenOver] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: repoA,
      REPOMIX_TOKEN_BUDGET: "500",
      MOCK_REPOMIX_TOKENS: "950",
    },
    [["agenthub/history", { cwd: repoA }]],
  );
  assert.equal(rTokenOver.error?.code, -32000);
  assert.match(rTokenOver.error?.message || "", /Token budget exceeded/i);

  // 4c-ii. Prefix + trailing Total Tokens: 500 under budget=20:
  //        maxStdout=600 -> exceeded; maxStdout=100 (truncated) -> unverified; missing total -> unverified
  const [rPrefixExceeded] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: repoA,
      REPOMIX_TOKEN_BUDGET: "20",
      REPOMIX_MAX_STDOUT_BYTES: "600",
      MOCK_REPOMIX_PREFIX_BYTES: "300",
      MOCK_REPOMIX_TOKENS: "500",
    },
    [["agenthub/history", { cwd: repoA }]],
  );
  assert.equal(rPrefixExceeded.result, undefined);
  assert.equal(rPrefixExceeded.error?.code, -32000);
  assert.match(rPrefixExceeded.error?.message || "", /Token budget exceeded: 500 tokens > REPOMIX_TOKEN_BUDGET=20/);

  const [rPrefixTruncated] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: repoA,
      REPOMIX_TOKEN_BUDGET: "20",
      REPOMIX_MAX_STDOUT_BYTES: "100",
      MOCK_REPOMIX_PREFIX_BYTES: "300",
      MOCK_REPOMIX_TOKENS: "500",
    },
    [["agenthub/history", { cwd: repoA }]],
  );
  assert.equal(rPrefixTruncated.result, undefined);
  assert.equal(rPrefixTruncated.error?.code, -32000);
  assert.match(rPrefixTruncated.error?.message || "", /Token budget unverified/i);
  assert.match(rPrefixTruncated.error?.message || "", /REPOMIX_MAX_STDOUT_BYTES=100/);
  assert.ok(!(rPrefixTruncated.error?.message || "").includes("(OK)"));

  const [rMissingTotal] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: repoA,
      REPOMIX_TOKEN_BUDGET: "20",
      REPOMIX_MAX_STDOUT_BYTES: "600",
      MOCK_REPOMIX_OMIT_TOTAL: "1",
    },
    [["agenthub/history", { cwd: repoA }]],
  );
  assert.equal(rMissingTotal.result, undefined);
  assert.equal(rMissingTotal.error?.code, -32000);
  assert.match(rMissingTotal.error?.message || "", /Token budget unverified/i);
  assert.match(rMissingTotal.error?.message || "", /missing parseable total token count/i);
  assert.ok(!(rMissingTotal.error?.message || "").includes("(OK)"));

  // 4d. Stderr secret redaction
  const [rSecretErr] = await callAdapterRaw(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWED_DIRS: repoA,
      MOCK_REPOMIX_STDERR_SECRET: "sk-proj-1234567890abcdef1234567890",
    },
    [["agenthub/history", { cwd: repoA }]],
  );
  assert.equal(rSecretErr.error?.code, -32000);
  assert.ok(!rSecretErr.error.message.includes("sk-proj-1234567890abcdef1234567890"));
  assert.ok(!rSecretErr.error.message.includes("AKIAIOSFODNN7EXAMPLE"));
  assert.match(rSecretErr.error.message, /\[REDACTED\]/);

  // 4e. Two-round discover + history previews via allowlist file, ignore rules, and no eager discover spawn
  const allowlistFile = path.join(tmpHome, ".agenthub", "repomix-dirs.json");
  fs.mkdirSync(path.dirname(allowlistFile), { recursive: true });
  fs.writeFileSync(
    allowlistFile,
    JSON.stringify({ allowed_dirs: [repoA, repoB] }),
  );
  const [rProbeOk, rDiscRound1] = await callAdapter(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWLIST_FILE: allowlistFile,
      REPOMIX_EXTRA_IGNORE: "*.secret",
      MOCK_REPOMIX_LOG: mockRepomixLog,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(rProbeOk.available, true);
  assert.equal(rProbeOk.version, "1.19.0");
  assert.equal(rDiscRound1.sessions.length, 2);
  assert.ok(rDiscRound1.sessions.every((s) => s.id.startsWith("repomix_") && s.resumable === false));
  assert.equal(fs.existsSync(mockRepomixLog), false, "agenthub/discover must not eagerly spawn repomix");

  const [rHistRound1, rDiscRound2, rHistRound2] = await callAdapter(
    repomixPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      REPOMIX_BINARY: mockRepomixBin,
      REPOMIX_ALLOWLIST_FILE: allowlistFile,
      REPOMIX_EXTRA_IGNORE: "*.secret",
      REPOMIX_TOKEN_BUDGET: "64000",
      MOCK_REPOMIX_LOG: mockRepomixLog,
    },
    [
      ["agenthub/history", { sessionId: rDiscRound1.sessions[0].id }],
      ["agenthub/discover", {}],
      ["agenthub/history", { sessionId: rDiscRound1.sessions[1].id }],
    ],
  );
  assert.equal(rHistRound1.items.length, 2);
  assert.match(rHistRound1.items[0].text, /Token Budget: 1200 \/ 64000 \(OK\)/);
  assert.match(rHistRound1.items[0].text, /Excluded Sensitive Files \(4\)/);
  assert.match(rHistRound1.items[0].text, /\.env/);
  assert.ok(!rHistRound1.items[0].text.includes("SUPER_SECRET_ENV_VALUE"));
  assert.ok(!rHistRound1.items[1].text.includes("SUPER_SECRET_ENV_VALUE"));
  assert.match(rHistRound1.items[1].text, /repo-alpha/);
  assert.equal(rDiscRound2.sessions.length, 2);
  assert.equal(rHistRound2.items.length, 2);
  assert.match(rHistRound2.items[1].text, /repo-beta/);

  const loggedCalls = fs
    .readFileSync(mockRepomixLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(loggedCalls.length, 2);
  const forbiddenFlags = [
    "--no-gitignore",
    "--no-dot-ignore",
    "--no-default-patterns",
    "--no-security-check",
    "--remote",
    "--copy",
    "--watch",
  ];
  for (const call of loggedCalls) {
    assert.ok(call.args.includes("--stdout"));
    assert.ok(call.args.includes("--style"));
    assert.ok(call.args.includes("plain"));
    assert.ok(call.args.includes("--no-files"));
    assert.ok(call.args.includes("--token-count-tree"));
    assert.ok(call.args.includes("--top-files-len"));
    assert.ok(call.args.includes("--token-budget"));
    const ignoreIdx = call.args.indexOf("--ignore");
    assert.ok(ignoreIdx >= 0);
    const ignoreList = call.args[ignoreIdx + 1].split(",");
    for (const pat of [".env*", "*.pem", "*.key", "*id_rsa*", "*.p12", "*.pfx", "*.secret"]) {
      assert.ok(ignoreList.includes(pat), `Missing ignore pattern ${pat}`);
    }
    for (const forbidden of forbiddenFlags) {
      assert.ok(!call.args.includes(forbidden), `Forbidden flag ${forbidden} must not be passed`);
    }
  }
  console.log("PASS: repomix read-only tool plugin fixture tests");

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
  const repomixBinDir = path.join(shimDir, "node_modules", "repomix", "bin");
  fs.mkdirSync(repomixBinDir, { recursive: true });
  const repomixCjsTarget = path.join(repomixBinDir, "repomix.cjs");
  fs.writeFileSync(repomixCjsTarget, "console.log('1.19.0');\n");
  const repomixCmdShim = path.join(shimDir, "repomix.cmd");
  fs.writeFileSync(
    repomixCmdShim,
    '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\repomix\\bin\\repomix.cjs" %*\r\n',
  );
  const { resolveSpawnSpec: resolveGemSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/gemini-cli/adapter.mjs")).href
  );
  const { resolveSpawnSpec: resolveGrokSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/grok-build/adapter.mjs")).href
  );
  const {
    resolveSpawnSpec: resolveRepomixSpawn,
    evaluateTokenBudget: evaluateRepomixBudget,
  } = await import(
    pathToFileURL(path.join(rootDir, "plugins/repomix/adapter.mjs")).href
  );
  assert.equal(
    evaluateRepomixBudget({
      stdout: "Total Tokens: 15\n",
      stdoutTruncated: false,
      tokenBudget: 20,
      maxStdoutBytes: 600,
    }).status,
    "verified",
  );
  assert.equal(
    evaluateRepomixBudget({
      stdout: "Total Tokens: 500\n",
      stdoutTruncated: false,
      tokenBudget: 20,
      maxStdoutBytes: 600,
    }).status,
    "exceeded",
  );
  assert.equal(
    evaluateRepomixBudget({
      stdout: "Total Tokens: 5",
      stdoutTruncated: true,
      tokenBudget: 20,
      maxStdoutBytes: 100,
    }).status,
    "unverified",
  );
  assert.equal(
    evaluateRepomixBudget({
      stdout: "Repomix Token Count Tree\n├── src/index.js (10 tokens)\n",
      stdoutTruncated: false,
      tokenBudget: 20,
      maxStdoutBytes: 600,
    }).status,
    "unverified",
  );
  const spoofedThenOver = evaluateRepomixBudget({
    stdout: "src/Total Tokens: 2.txt\nTotal Tokens: 500\n",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(spoofedThenOver.status, "exceeded");
  assert.equal(spoofedThenOver.tokens, 500);

  const spoofedOnly = evaluateRepomixBudget({
    stdout: "src/Token count: 2.txt",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(spoofedOnly.status, "unverified");
  assert.equal(spoofedOnly.tokens, null);

  const suffixedCount = evaluateRepomixBudget({
    stdout: "Total Tokens: 5k",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(suffixedCount.status, "unverified");
  assert.equal(suffixedCount.tokens, null);

  const malformedComma = evaluateRepomixBudget({
    stdout: "Total Tokens: 1,23\n",
    stdoutTruncated: false,
    tokenBudget: 2000,
    maxStdoutBytes: 600,
  });
  assert.equal(malformedComma.status, "unverified");
  assert.equal(malformedComma.tokens, null);

  const conflictingTotals = evaluateRepomixBudget({
    stdout: "Total Tokens: 10\nTotal Tokens: 500\n",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(conflictingTotals.status, "unverified");
  assert.equal(conflictingTotals.tokens, null);
  assert.match(conflictingTotals.reason || "", /conflicting total token counts/i);

  const conflictingLabels = evaluateRepomixBudget({
    stdout: "Total Tokens: 10\nToken count: 500\n",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(conflictingLabels.status, "unverified");
  assert.equal(conflictingLabels.tokens, null);

  const validAndMalformed = evaluateRepomixBudget({
    stdout: "Total Tokens: 10\nTotal Tokens: 5k\n",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(validAndMalformed.status, "unverified");
  assert.equal(validAndMalformed.tokens, null);

  const thousandsOk = evaluateRepomixBudget({
    stdout: "Total Tokens: 1,234\n",
    stdoutTruncated: false,
    tokenBudget: 2000,
    maxStdoutBytes: 600,
  });
  assert.equal(thousandsOk.status, "verified");
  assert.equal(thousandsOk.tokens, 1234);

  const thousandsOver = evaluateRepomixBudget({
    stdout: "  Total Tokens: 1,234,567 tokens\n",
    stdoutTruncated: false,
    tokenBudget: 2000,
    maxStdoutBytes: 600,
  });
  assert.equal(thousandsOver.status, "exceeded");
  assert.equal(thousandsOver.tokens, 1234567);

  const agreeingDuplicates = evaluateRepomixBudget({
    stdout: "Total Tokens: 15\nTotal token count: 15\n",
    stdoutTruncated: false,
    tokenBudget: 20,
    maxStdoutBytes: 600,
  });
  assert.equal(agreeingDuplicates.status, "verified");
  assert.equal(agreeingDuplicates.tokens, 15);
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveRepomixSpawn]) {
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
  const resolvedRepomix = resolveRepomixSpawn(repomixCmdShim, ["--version"], "win32");
  assert.equal(resolvedRepomix.command, process.execPath);
  assert.deepEqual(resolvedRepomix.args, [repomixCjsTarget, "--version"]);
  assert.equal(resolvedRepomix.options.shell, undefined);
  assert.equal(resolvedRepomix.options.windowsHide, true);
  console.log("PASS: Windows .cmd npm shim resolver tests");
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
