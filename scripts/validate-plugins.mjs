import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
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

  for (const plugin of reg.plugins) {
    assert.match(plugin.id, /^[a-z][a-z0-9_-]{1,63}$/);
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
const registry = validateRegistryOnDisk(rootDir, { minPlugins: 3 });
console.log("PASS: registry.json SHA-256, contract & deterministic rebuild validation");

function startAdapterSession(pluginDir, envOverrides) {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
  const child = spawn(process.execPath, manifest.runtime.args, {
    cwd: pluginDir,
    env: { ...process.env, ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let adapterStderr = "";
  child.stderr.on("data", (chunk) => {
    if (adapterStderr.length < 4096) adapterStderr += chunk.toString("utf8");
  });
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
  child.on("exit", (code, signal) => {
    for (const [, p] of pending.entries()) {
      p.reject(
        new Error(
          `Adapter exited unexpectedly (code=${code}, signal=${signal}): ${adapterStderr.trim()}`,
        ),
      );
    }
    pending.clear();
  });
  const rpcRaw = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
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

  // 2c. Grok Build async tail history regression tests
  const { readTailLines } = await import(
    pathToFileURL(path.join(rootDir, "plugins/grok-build/adapter.mjs")).href
  );
  const fullFileTail = (filePath, maxLines = 600) =>
    fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean).slice(-maxLines);

  const tailGrokHome = path.join(tmpHome, ".grok-tail-test");
  const createGrokSession = (sessionId, updatesContent) => {
    const sessDir = path.join(tailGrokHome, "sessions", "grp1", sessionId);
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessDir, "summary.json"),
      JSON.stringify({
        info: { id: sessionId, cwd: "/tmp/grokproj" },
        generated_title: sessionId,
        current_model_id: "grok-3-developer",
        last_active_at: "2026-11-20T00:00:00.000Z",
      }),
    );
    const updatesPath = path.join(sessDir, "updates.jsonl");
    fs.writeFileSync(updatesPath, updatesContent);
    return updatesPath;
  };

  // Empty (0-byte) and blank-only files
  const emptyUpdates = createGrokSession("s_tail_empty", "");
  const blankUpdates = createGrokSession("s_tail_blank", "\n\n\r\n\r\n\n");
  assert.deepEqual(await readTailLines(emptyUpdates, 600), []);
  assert.deepEqual(await readTailLines(blankUpdates, 600), []);

  // Under 600 lines without trailing newline (offset-0 first line intact across multiple chunks)
  const underLines = [
    JSON.stringify({ type: "user", text: "first line at offset zero" }),
    JSON.stringify({ type: "text", data: "part 1 " }),
    JSON.stringify({ type: "text", data: "part 2" }),
    JSON.stringify({ type: "end" }),
  ];
  const underUpdates = createGrokSession("s_tail_under", underLines.join("\n"));
  assert.deepEqual(await readTailLines(underUpdates, 600), fullFileTail(underUpdates, 600));
  assert.deepEqual(await readTailLines(underUpdates, 600, 16), fullFileTail(underUpdates, 600));

  // Over 600 lines with mixed CRLF endings and blank lines
  const overRawParts = [];
  for (let i = 1; i <= 750; i += 1) {
    const sep = i % 2 === 0 ? "\r\n" : "\n";
    if (i % 5 === 0) overRawParts.push(sep);
    if (i % 3 === 1) {
      overRawParts.push(JSON.stringify({ type: "user", text: `u_${i}` }) + sep);
    } else if (i % 3 === 2) {
      overRawParts.push(JSON.stringify({ type: "text", data: `a_${i}` }) + sep);
    } else {
      overRawParts.push(JSON.stringify({ type: "end" }) + sep);
    }
  }
  const overUpdates = createGrokSession("s_tail_over", overRawParts.join(""));
  const overTail = await readTailLines(overUpdates, 600);
  const overExpected = fullFileTail(overUpdates, 600);
  assert.equal(overTail.length, 600);
  assert.deepEqual(overTail, overExpected);

  // Single line exceeding 64 KiB
  const hugePayload = "L".repeat(90 * 1024);
  const hugeUpdates = createGrokSession(
    "s_tail_huge_line",
    [
      JSON.stringify({ type: "user", text: "before huge" }),
      JSON.stringify({ type: "user", text: hugePayload }),
      JSON.stringify({ type: "text", data: "after huge" }),
      JSON.stringify({ type: "end" }),
    ].join("\n") + "\n",
  );
  assert.deepEqual(await readTailLines(hugeUpdates, 600), fullFileTail(hugeUpdates, 600));

  // Multi-byte UTF-8 characters spanning a 64 KiB chunk boundary
  const chunkBytes = 64 * 1024;
  const tailAfterBoundary = JSON.stringify({ type: "text", data: "tail-end" }) + "\n" + JSON.stringify({ type: "end" }) + "\n";
  const tailAfterBytes = Buffer.byteLength(tailAfterBoundary, "utf8");
  const utf8Marker = "边界测试🚀中文";
  const utf8LinePrefix = '{"type":"user","text":"';
  const utf8LineSuffix = '"}\n';
  // Place the 4-byte emoji / 3-byte CJK bytes directly across fileSize - 65536
  const fillerAfterMarkerLen = chunkBytes - tailAfterBytes - Buffer.byteLength(utf8LineSuffix, "utf8") - 5;
  assert.ok(fillerAfterMarkerLen > 0);
  const utf8Line = `${utf8LinePrefix}${"p".repeat(1024)}${utf8Marker}${"q".repeat(fillerAfterMarkerLen)}${utf8LineSuffix}`;
  const utf8PrefixLine = JSON.stringify({ type: "user", text: "prefix-before-utf8" }) + "\n";
  const utf8Updates = createGrokSession("s_tail_utf8", utf8PrefixLine + utf8Line + tailAfterBoundary);
  const utf8FileSize = fs.statSync(utf8Updates).size;
  const utf8BoundaryOffset = utf8FileSize - chunkBytes;
  const utf8FullBuf = fs.readFileSync(utf8Updates);
  const markerOffset = utf8FullBuf.indexOf(Buffer.from(utf8Marker, "utf8"));
  assert.ok(
    utf8BoundaryOffset > markerOffset && utf8BoundaryOffset < markerOffset + Buffer.byteLength(utf8Marker, "utf8"),
    "UTF-8 marker must straddle the 64 KiB chunk boundary",
  );
  const utf8Tail = await readTailLines(utf8Updates, 600);
  assert.deepEqual(utf8Tail, fullFileTail(utf8Updates, 600));
  assert.ok(utf8Tail.some((l) => l.includes(utf8Marker)));
  assert.ok(!utf8Tail.some((l) => l.includes("\uFFFD")));

  // End-to-end agenthub/history parity checks
  const [histEmpty, histBlank, histUnder, histOver, histHuge, histUtf8] = await callAdapter(
    path.join(rootDir, "plugins/grok-build"),
    { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: tailGrokHome },
    [
      ["agenthub/history", { sessionId: "grok_s_tail_empty" }],
      ["agenthub/history", { sessionId: "grok_s_tail_blank" }],
      ["agenthub/history", { sessionId: "grok_s_tail_under" }],
      ["agenthub/history", { sessionId: "grok_s_tail_over" }],
      ["agenthub/history", { sessionId: "grok_s_tail_huge_line" }],
      ["agenthub/history", { sessionId: "grok_s_tail_utf8" }],
    ],
  );
  assert.deepEqual(histEmpty.items, []);
  assert.deepEqual(histBlank.items, []);
  assert.deepEqual(histUnder.items, [
    { id: "grok_hist_1", type: "userMessage", text: "first line at offset zero" },
    { id: "grok_hist_2", type: "agentMessage", text: "part 1 part 2" },
  ]);
  assert.equal(histOver.items.length, 400);
  assert.equal(histOver.items[0].id, "grok_hist_1");
  assert.equal(histOver.items[0].text, "u_151");
  assert.equal(histOver.items[histOver.items.length - 1].id, "grok_hist_400");
  assert.equal(histOver.items[histOver.items.length - 1].text, "a_749");
  assert.equal(histHuge.items.length, 3);
  assert.equal(histHuge.items[1].text, hugePayload);
  assert.equal(histUtf8.items.length, 3);
  assert.ok(histUtf8.items[1].text.includes(utf8Marker));
  assert.ok(!histUtf8.items[1].text.includes("\uFFFD"));

  // Bounded tail read, handle close in finally, and bytesRead === 0 truncation handling
  const largeLines = [];
  for (let i = 1; i <= 40000; i += 1) {
    largeLines.push(JSON.stringify({ type: "text", data: `line-${i}-${"z".repeat(70)}` }));
  }
  const largeUpdates = createGrokSession("s_tail_large", largeLines.join("\n") + "\n");
  const largeSize = fs.statSync(largeUpdates).size;
  assert.ok(largeSize > 3 * 1024 * 1024);

  const origOpen = fsp.open;
  let totalBytesRead = 0;
  let closedHandles = 0;
  fsp.open = async (...args) => {
    const handle = await origOpen.apply(fsp, args);
    const origRead = handle.read.bind(handle);
    const origClose = handle.close.bind(handle);
    handle.read = async (...readArgs) => {
      const res = await origRead(...readArgs);
      totalBytesRead += res.bytesRead;
      return res;
    };
    handle.close = async () => {
      closedHandles += 1;
      return origClose();
    };
    return handle;
  };
  try {
    const largeTail = await readTailLines(largeUpdates, 600);
    assert.equal(largeTail.length, 600);
    assert.deepEqual(largeTail, fullFileTail(largeUpdates, 600));
    assert.ok(
      totalBytesRead <= 256 * 1024,
      `Expected bounded tail read (<= 256 KiB), but read ${totalBytesRead} bytes of ${largeSize}`,
    );
    assert.equal(closedHandles, 1);
  } finally {
    fsp.open = origOpen;
  }

  // Simulated concurrent truncation (bytesRead === 0)
  let truncClosed = false;
  fsp.open = async (...args) => {
    const handle = await origOpen.apply(fsp, args);
    const origClose = handle.close.bind(handle);
    handle.read = async (buf) => ({ bytesRead: 0, buffer: buf });
    handle.close = async () => {
      truncClosed = true;
      return origClose();
    };
    return handle;
  };
  try {
    const truncTail = await readTailLines(underUpdates, 600);
    assert.deepEqual(truncTail, []);
    assert.equal(truncClosed, true);
  } finally {
    fsp.open = origOpen;
  }

  // Non-zero short reads (max 33 bytes per read, chunkSize = 64) with UTF-8 spanning chunk & short-read boundaries
  const shortReadChunkSize = 64;
  const shortReadMaxBytes = 33;
  const shortReadLines = [
    JSON.stringify({ type: "user", text: "short-read-01-中文边界🚀第一条消息" }),
    JSON.stringify({ type: "text", data: "short-read-02-跨块解码测试🌟第二段内容" }),
    JSON.stringify({ type: "end" }),
    JSON.stringify({ type: "user", text: "short-read-04-多字节汉字🎉第三条记录" }),
    JSON.stringify({ type: "text", data: "short-read-05-完整保留历史🔥第四段回复" }),
    JSON.stringify({ type: "end" }),
    JSON.stringify({ type: "user", text: "short-read-07-尾部对齐校验🧪第五条提问" }),
    JSON.stringify({ type: "text", data: "short-read-08-最终收尾确认✅第六段总结" }),
  ];
  const shortReadUpdates = createGrokSession("s_tail_short_read", shortReadLines.join("\n") + "\n");
  const shortReadFullBuf = fs.readFileSync(shortReadUpdates);
  const shortReadSize = shortReadFullBuf.length;
  // Verify multi-byte UTF-8 sequences actually straddle at least one 64-byte chunk boundary
  // and at least one 33-byte short-read boundary inside a chunk.
  let crossesChunkBoundary = false;
  let crossesShortReadBoundary = false;
  for (let pos = shortReadSize; pos > 0; ) {
    const step = Math.min(shortReadChunkSize, pos);
    pos -= step;
    if (pos > 0 && (shortReadFullBuf[pos] & 0xc0) === 0x80) {
      crossesChunkBoundary = true;
    }
    const mid = pos + shortReadMaxBytes;
    if (step > shortReadMaxBytes && (shortReadFullBuf[mid] & 0xc0) === 0x80) {
      crossesShortReadBoundary = true;
    }
  }
  assert.ok(crossesChunkBoundary, "Short-read fixture must have UTF-8 spanning a 64-byte chunk boundary");
  assert.ok(crossesShortReadBoundary, "Short-read fixture must have UTF-8 spanning a 33-byte short-read boundary");

  let shortReadCalls = 0;
  let shortReadClosed = 0;
  fsp.open = async (...args) => {
    const handle = await origOpen.apply(fsp, args);
    const origRead = handle.read.bind(handle);
    const origClose = handle.close.bind(handle);
    handle.read = async (buf, offset, length, position) => {
      shortReadCalls += 1;
      const capped = Math.min(length, shortReadMaxBytes);
      return origRead(buf, offset, capped, position);
    };
    handle.close = async () => {
      shortReadClosed += 1;
      return origClose();
    };
    return handle;
  };
  try {
    const shortAll = await readTailLines(shortReadUpdates, 600, shortReadChunkSize);
    const expectedAll = fullFileTail(shortReadUpdates, 600);
    assert.equal(shortAll.length, expectedAll.length);
    for (let i = 0; i < expectedAll.length; i += 1) {
      assert.equal(shortAll[i], expectedAll[i], `Short-read line ${i} mismatch`);
      assert.ok(!shortAll[i].includes("\uFFFD"), `Short-read line ${i} contains replacement char`);
      assert.doesNotThrow(() => JSON.parse(shortAll[i]), `Short-read line ${i} must remain valid JSON`);
    }

    const shortLast5 = await readTailLines(shortReadUpdates, 5, shortReadChunkSize);
    const expectedLast5 = fullFileTail(shortReadUpdates, 5);
    assert.deepEqual(shortLast5, expectedLast5);
    assert.ok(
      shortReadCalls > Math.ceil(shortReadSize / shortReadChunkSize),
      "Expected multiple short read() calls per chunk",
    );
    assert.equal(shortReadClosed, 2);
  } finally {
    fsp.open = origOpen;
  }

  // Simulated mid-chunk concurrent truncation after a tail chunk was already collected:
  // must not concatenate across the missing byte gap.
  let midTruncClosed = false;
  let midTruncCalls = 0;
  fsp.open = async (...args) => {
    const handle = await origOpen.apply(fsp, args);
    const origRead = handle.read.bind(handle);
    const origClose = handle.close.bind(handle);
    handle.read = async (buf, offset, length, position) => {
      midTruncCalls += 1;
      if (midTruncCalls === 1) {
        return origRead(buf, offset, length, position);
      }
      if (midTruncCalls === 2) {
        return origRead(buf, offset, Math.min(length, 20), position);
      }
      return { bytesRead: 0, buffer: buf };
    };
    handle.close = async () => {
      midTruncClosed = true;
      return origClose();
    };
    return handle;
  };
  try {
    const midTruncTail = await readTailLines(shortReadUpdates, 600, shortReadChunkSize);
    const expectedFirstChunkOnly = shortReadFullBuf
      .subarray(shortReadSize - shortReadChunkSize)
      .toString("utf8")
      .split(/\r?\n/)
      .filter(Boolean);
    assert.deepEqual(midTruncTail, expectedFirstChunkOnly);
    assert.equal(midTruncClosed, true);
  } finally {
    fsp.open = origOpen;
  }
  console.log("PASS: grok_build async tail history regression tests");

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
  const { resolveSpawnSpec: resolveDshSpawn } = await import(
    pathToFileURL(path.join(rootDir, "plugins/dsh-acp/adapter.mjs")).href
  );
  for (const resolver of [resolveGemSpawn, resolveGrokSpawn, resolveDshSpawn]) {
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

  // 6. DSH ACP (dsh_acp) isolated fake-CLI tests
  const dshEntry = registry.plugins.find((p) => p.id === "dsh_acp");
  assert.ok(dshEntry, "Missing dsh_acp entry in registry.json");
  assert.equal(dshEntry.session_prefix, "dshacp_");
  assert.deepEqual(dshEntry.aliases, ["dsh_acp", "deepseek_dsh"]);
  assert.deepEqual(dshEntry.capabilities, {
    discover: true,
    launch: true,
    resume: true,
    models: true,
    history: false,
    approvals: true,
  });

  function createInteractiveAdapter(pluginDir, envOverrides, onServerRequest) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const notifications = [];
    const notificationWaiters = [];
    let nextId = 1;
    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
        return;
      }
      if (msg.id !== undefined && msg.method) {
        if (onServerRequest) {
          onServerRequest(msg, (responsePayload) => {
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...responsePayload }) + "\n");
          });
        }
        return;
      }
      if (msg.method) {
        notifications.push(msg);
        for (let i = notificationWaiters.length - 1; i >= 0; i -= 1) {
          const waiter = notificationWaiters[i];
          if (waiter.predicate(msg)) {
            notificationWaiters.splice(i, 1);
            waiter.resolve(msg);
          }
        }
      }
    });
    return {
      notifications,
      rpc(method, params = {}) {
        return new Promise((resolve) => {
          const id = nextId++;
          pending.set(id, { resolve });
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });
      },
      notify(method, params = {}) {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
      },
      waitForNotification(predicate, timeoutMs = 5000) {
        const existing = notifications.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            const idx = notificationWaiters.findIndex((w) => w.resolve === onMatch);
            if (idx >= 0) notificationWaiters.splice(idx, 1);
            reject(new Error("Timed out waiting for notification"));
          }, timeoutMs);
          const onMatch = (msg) => {
            clearTimeout(timer);
            resolve(msg);
          };
          notificationWaiters.push({ predicate, resolve: onMatch });
        });
      },
      close() {
        child.kill();
      },
    };
  }

  const fakeDshDir = path.join(tmpHome, "fake-dsh");
  const fakeDshHome = path.join(tmpHome, "dsh-home");
  const fakeDshPatch = path.join(fakeDshDir, "patch.json");
  const fakeDshLog = path.join(fakeDshDir, "events.jsonl");
  fs.mkdirSync(fakeDshDir, { recursive: true });
  fs.mkdirSync(fakeDshHome, { recursive: true });
  fs.writeFileSync(fakeDshPatch, JSON.stringify({ permissions: "ask" }) + "\n");

  const fakeDshScript = path.join(fakeDshDir, "fake-dsh.mjs");
  fs.writeFileSync(
    fakeDshScript,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'const argv = process.argv.slice(2);',
      'if (argv.includes("--version")) {',
      '  process.stdout.write("dsh 0.4.0-rc.1\\n");',
      '  process.exit(0);',
      '}',
      'const logFile = process.env.FAKE_DSH_LOG;',
      'function logEvent(evt) {',
      '  if (logFile) fs.appendFileSync(logFile, JSON.stringify(evt) + "\\n");',
      '}',
      'logEvent({ type: "spawn", argv, dshHome: process.env.DSH_HOME || null });',
      'const configOptions = [',
      '  { id: "model", category: "model", currentValue: "deepseek-chat", options: [',
      '    { value: "deepseek-chat", name: "DeepSeek Chat" },',
      '    { value: "deepseek-reasoner", name: "DeepSeek Reasoner" }',
      '  ] },',
      '  { id: "reasoning_effort", category: "thought_level", currentValue: "medium", options: [',
      '    { value: "low", name: "Low" },',
      '    { value: "medium", name: "Medium" },',
      '    { value: "high", name: "High" }',
      '  ] }',
      '];',
      'function write(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }',
      'const pendingCancel = new Map();',
      'const pendingPerms = new Map();',
      'let srvReqId = 100;',
      'const initDelayMs = Number(process.env.FAKE_DSH_INIT_DELAY_MS || "0");',
      'const rejectDupInit = process.env.FAKE_DSH_REJECT_DUPLICATE_INIT === "1";',
      'const failFirstInit = process.env.FAKE_DSH_FAIL_FIRST_INIT === "1";',
      'const holdConfigUntilCancel = process.env.FAKE_DSH_HOLD_CONFIG_UNTIL_CANCEL === "1";',
      'const heldConfigReplies = [];',
      'let heldConfigReleased = false;',
      'let initAttempt = 0;',
      'let initAccepted = 0;',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  const trimmed = line.trim();',
      '  if (!trimmed.startsWith("{")) return;',
      '  const msg = JSON.parse(trimmed);',
      '  if (msg.id !== undefined && msg.method === undefined) {',
      '    const cb = pendingPerms.get(String(msg.id));',
      '    if (cb) { pendingPerms.delete(String(msg.id)); cb(msg.result); }',
      '    return;',
      '  }',
      '  if (msg.method === "session/cancel") {',
      '    const sid = msg.params?.sessionId;',
      '    logEvent({ type: "cancel", sessionId: sid });',
      '    if (heldConfigReplies.length > 0) {',
      '      heldConfigReleased = true;',
      '      while (heldConfigReplies.length > 0) {',
      '        const reply = heldConfigReplies.shift();',
      '        reply();',
      '      }',
      '    }',
      '    const waiter = pendingCancel.get(sid);',
      '    if (waiter) {',
      '      pendingCancel.delete(sid);',
      '      write({ jsonrpc: "2.0", id: waiter.id, result: { stopReason: "cancelled" } });',
      '    }',
      '    return;',
      '  }',
      '  const { id, method, params = {} } = msg;',
      '  if (method === "initialize") {',
      '    initAttempt += 1;',
      '    logEvent({ type: "initialize", attempt: initAttempt });',
      '    if (failFirstInit && initAttempt === 1) {',
      '      const failInit = () => write({ jsonrpc: "2.0", id, error: { code: -32000, message: "transient initialize failure" } });',
      '      if (initDelayMs > 0) setTimeout(failInit, initDelayMs); else failInit();',
      '    } else if (rejectDupInit && initAccepted >= 1) {',
      '      write({ jsonrpc: "2.0", id, error: { code: -32000, message: "duplicate initialize" } });',
      '    } else {',
      '      initAccepted += 1;',
      '      const okInit = () => write({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentInfo: { name: "dsh-acp", version: "0.4.0-rc.1" }, configOptions } });',
      '      if (initDelayMs > 0) setTimeout(okInit, initDelayMs); else okInit();',
      '    }',
      '  } else if (method === "session/list") {',
      '    if (!params.cursor) {',
      '      write({ jsonrpc: "2.0", id, result: { sessions: [{ sessionId: "sess_dsh_1", cwd: "/tmp/dsh-proj-1", title: "First DSH", updatedAt: "2026-12-20T10:00:00Z" }], nextCursor: "page2" } });',
      '    } else if (params.cursor === "page2") {',
      '      write({ jsonrpc: "2.0", id, result: { sessions: [{ sessionId: "sess_dsh_2", cwd: "/tmp/dsh-proj-2", title: "Second DSH", updatedAt: "2026-12-21T10:00:00Z" }], nextCursor: null } });',
      '    } else {',
      '      write({ jsonrpc: "2.0", id, result: { sessions: [], nextCursor: null } });',
      '    }',
      '  } else if (method === "session/new") {',
      '    logEvent({ type: "new", params });',
      '    write({ jsonrpc: "2.0", id, result: { sessionId: "sess_new_1", configOptions } });',
      '  } else if (method === "session/load") {',
      '    write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: session/load" } });',
      '  } else if (method === "session/resume") {',
      '    logEvent({ type: "resume", params });',
      '    write({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, configOptions } });',
      '  } else if (method === "session/set_config_option") {',
      '    logEvent({ type: "set_config_option", params });',
      '    const sendReply = () => write({ jsonrpc: "2.0", id, result: { configOptions } });',
      '    if (holdConfigUntilCancel && !heldConfigReleased) {',
      '      heldConfigReplies.push(sendReply);',
      '    } else {',
      '      sendReply();',
      '    }',
      '  } else if (method === "session/prompt") {',
      '    const sid = params.sessionId;',
      '    const text = Array.isArray(params.prompt) ? (params.prompt[0]?.text || "") : "";',
      '    logEvent({ type: "prompt", sessionId: sid, text });',
      '    if (text === "cancel-me") {',
      '      pendingCancel.set(sid, { id });',
      '      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } } } });',
      '      return;',
      '    }',
      '    if (text.startsWith("need-permission:")) {',
      '      const tcId = `tc_${text.slice(16)}`;',
      '      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: tcId, title: "Run shell command", kind: "execute", rawInput: { command: "echo hello-dsh" } } } });',
      '      const reqId = srvReqId++;',
      '      pendingPerms.set(String(reqId), (permResult) => {',
      '        logEvent({ type: "permission_result", tcId, permResult });',
      '        write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", permissionResult: permResult } });',
      '      });',
      '      write({ jsonrpc: "2.0", id: reqId, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: tcId }, options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow once" }, { optionId: "reject-once", kind: "reject_once", name: "Reject once" }] } });',
      '      return;',
      '    }',
      '    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `thinking:${text}` } } } });',
      '    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc_1", title: "Read file", kind: "read", rawInput: { path: "README.md" } } } });',
      '    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: "completed" } } });',
      '    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `reply:${text}` } } } });',
      '    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 256, size: 128000 } } });',
      '    write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });',
      '  } else {',
      '    write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } });',
      '  }',
      '});',
      '',
    ].join("\n"),
  );

  let fakeDshBin;
  if (process.platform === "win32") {
    fakeDshBin = path.join(fakeDshDir, "dsh.cmd");
    fs.writeFileSync(fakeDshBin, `@ECHO off\r\n"${process.execPath}" "${fakeDshScript}" %*\r\n`);
  } else {
    fakeDshBin = path.join(fakeDshDir, "dsh");
    fs.writeFileSync(fakeDshBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeDshScript}" "$@"\n`);
    fs.chmodSync(fakeDshBin, 0o755);
  }

  const dshPluginDir = path.join(rootDir, "plugins/dsh-acp");
  const dshBaseEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    DSH_BINARY: fakeDshBin,
    DSH_PROFILE: "custom-acp-profile",
    DSH_PATCH: fakeDshPatch,
    DSH_HOME: fakeDshHome,
    FAKE_DSH_LOG: fakeDshLog,
  };

  // 5a. Probe, launch, multi-turn streaming, discover, models, session/load -> session/resume
  const dshClient1 = createInteractiveAdapter(dshPluginDir, dshBaseEnv);
  try {
    const initResp = await dshClient1.rpc("initialize", { protocolVersion: 1 });
    assert.equal(initResp.result.capabilities.history, false);
    assert.equal(initResp.result.capabilities.approvals, true);
    assert.equal(initResp.result.capabilities.discover, true);
    assert.equal(initResp.result.capabilities.resume, true);

    const probeResp = await dshClient1.rpc("agenthub/probe", {});
    assert.equal(probeResp.result.available, true);
    assert.equal(probeResp.result.binary_path, fakeDshBin);
    assert.equal(probeResp.result.version, "dsh 0.4.0-rc.1");

    const discResp = await dshClient1.rpc("agenthub/discover", {});
    assert.equal(discResp.result.sessions.length, 2);
    assert.deepEqual(
      discResp.result.sessions.map((s) => s.id),
      ["dshacp_sess_dsh_2", "dshacp_sess_dsh_1"],
    );

    const modelsResp = await dshClient1.rpc("agenthub/models", {});
    assert.ok(modelsResp.result.models.some((m) => m.id === "deepseek-chat"));
    assert.ok(modelsResp.result.models.some((m) => m.id === "deepseek-reasoner"));

    const histResp = await dshClient1.rpc("agenthub/history", { sessionId: "dshacp_sess_dsh_1" });
    assert.deepEqual(histResp.result.items, []);

    const newResp = await dshClient1.rpc("session/new", {
      cwd: "/tmp/dsh-workspace",
      mcpServers: [],
      _meta: { model: "deepseek-reasoner", effort: "high" },
    });
    assert.equal(newResp.result.sessionId, "dshacp_sess_new_1");

    const turn1 = await dshClient1.rpc("session/prompt", {
      sessionId: "dshacp_sess_new_1",
      prompt: [{ type: "text", text: "turn 1" }],
    });
    assert.equal(turn1.result.stopReason, "end_turn");

    const turn2 = await dshClient1.rpc("session/prompt", {
      sessionId: "dshacp_sess_new_1",
      prompt: [{ type: "text", text: "turn 2" }],
      _meta: { model: "deepseek-chat", effort: "low" },
    });
    assert.equal(turn2.result.stopReason, "end_turn");

    const updateTypes = new Set(
      dshClient1.notifications
        .filter((n) => n.method === "session/update")
        .map((n) => n.params?.update?.sessionUpdate),
    );
    for (const expectedType of [
      "agent_thought_chunk",
      "tool_call",
      "tool_call_update",
      "agent_message_chunk",
      "usage_update",
    ]) {
      assert.ok(updateTypes.has(expectedType), `Missing update type: ${expectedType}`);
    }
    for (const n of dshClient1.notifications.filter((x) => x.method === "session/update")) {
      assert.equal(n.params.sessionId, "dshacp_sess_new_1");
    }

    // Active session load should succeed without calling upstream session/resume
    const activeLoad = await dshClient1.rpc("session/load", {
      sessionId: "dshacp_sess_new_1",
      cwd: "/tmp/dsh-workspace",
    });
    assert.equal(activeLoad.result.sessionId, "dshacp_sess_new_1");

    // Validation checks: invalid session ID and non-absolute cwd
    const badIdLoad = await dshClient1.rpc("session/load", {
      sessionId: "dshacp_../escape",
      cwd: "/tmp/dsh-workspace",
    });
    assert.equal(badIdLoad.error?.code, -32602);
    const badCwdLoad = await dshClient1.rpc("session/load", {
      sessionId: "dshacp_sess_dsh_1",
      cwd: "relative/path",
    });
    assert.equal(badCwdLoad.error?.code, -32602);
  } finally {
    dshClient1.close();
  }

  // Fresh adapter instance translating session/load -> upstream session/resume
  const dshClientResume = createInteractiveAdapter(dshPluginDir, dshBaseEnv);
  try {
    const resumed = await dshClientResume.rpc("session/load", {
      sessionId: "dshacp_sess_dsh_2",
      cwd: "/tmp/dsh-proj-2",
      mcpServers: [],
    });
    assert.equal(resumed.result.sessionId, "dshacp_sess_dsh_2");
  } finally {
    dshClientResume.close();
  }

  const dshEvents = fs
    .readFileSync(fakeDshLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const spawnEvt = dshEvents.find((e) => e.type === "spawn");
  assert.deepEqual(spawnEvt.argv, [
    "--profile",
    "custom-acp-profile",
    "--from-default-profile",
    "acp",
    "--patch",
    fakeDshPatch,
  ]);
  assert.equal(spawnEvt.dshHome, fakeDshHome);
  const configOpts = dshEvents.filter((e) => e.type === "set_config_option");
  assert.ok(configOpts.some((e) => e.params.configId === "model" && e.params.value === "deepseek-reasoner"));
  assert.ok(configOpts.some((e) => e.params.configId === "reasoning_effort" && e.params.value === "high"));
  assert.ok(configOpts.some((e) => e.params.configId === "model" && e.params.value === "deepseek-chat"));
  assert.ok(configOpts.some((e) => e.params.configId === "reasoning_effort" && e.params.value === "low"));
  const resumeEvts = dshEvents.filter((e) => e.type === "resume");
  assert.equal(resumeEvts.length, 1);
  assert.equal(resumeEvts[0].params.sessionId, "sess_dsh_2");
  assert.equal(resumeEvts[0].params.cwd, "/tmp/dsh-proj-2");
  console.log("PASS: dsh_acp probe, multi-turn streaming, discover, models & session/load->resume test");

  // 5b. Missing dsh binary handling
  const [dshMissingProbe, dshMissingDisc, dshMissingNew] = await callAdapterRaw(
    dshPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      DSH_BINARY: path.join(tmpHome, "does-not-exist", "dsh"),
      PATH: "",
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["session/new", { cwd: "/tmp/dsh-workspace", mcpServers: [] }],
    ],
  );
  assert.equal(dshMissingProbe.result.available, false);
  assert.equal(dshMissingProbe.result.binary_path, null);
  assert.ok(dshMissingProbe.result.error);
  assert.deepEqual(dshMissingDisc.result.sessions, []);
  assert.ok(dshMissingNew.error);
  console.log("PASS: dsh_acp missing binary test");

  // 5c. session/cancel returning stopReason: "cancelled"
  const dshCancelClient = createInteractiveAdapter(dshPluginDir, dshBaseEnv);
  try {
    const newSess = await dshCancelClient.rpc("session/new", {
      cwd: "/tmp/dsh-workspace",
      mcpServers: [],
    });
    const promptPromise = dshCancelClient.rpc("session/prompt", {
      sessionId: newSess.result.sessionId,
      prompt: [{ type: "text", text: "cancel-me" }],
    });
    await dshCancelClient.waitForNotification(
      (n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "agent_message_chunk",
    );
    dshCancelClient.notify("session/cancel", { sessionId: newSess.result.sessionId });
    const cancelledResp = await promptPromise;
    assert.equal(cancelledResp.result.stopReason, "cancelled");
  } finally {
    dshCancelClient.close();
  }
  console.log("PASS: dsh_acp session/cancel test");

  // 5d. session/request_permission metadata enrichment + allow-once, reject-once, fail-closed cancel/invalid
  const permDecisions = [
    { result: { outcome: { outcome: "selected", optionId: "allow-once" } } },
    { result: { outcome: { outcome: "selected", optionId: "reject-once" } } },
    { result: { outcome: { outcome: "cancelled" } } },
    { result: { outcome: { outcome: "selected", optionId: "allow-always-invalid" } } },
  ];
  const seenPermRequests = [];
  let permIdx = 0;
  const dshPermClient = createInteractiveAdapter(dshPluginDir, dshBaseEnv, (req, respond) => {
    if (req.method === "session/request_permission") {
      seenPermRequests.push(req);
      const reply = permDecisions[permIdx++];
      respond(reply);
    }
  });
  try {
    const newSess = await dshPermClient.rpc("session/new", {
      cwd: "/tmp/dsh-workspace",
      mcpServers: [],
    });
    const sid = newSess.result.sessionId;
    const pAllow = await dshPermClient.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "need-permission:allow" }],
    });
    const pReject = await dshPermClient.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "need-permission:reject" }],
    });
    const pCancel = await dshPermClient.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "need-permission:cancel" }],
    });
    const pInvalid = await dshPermClient.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "need-permission:invalid" }],
    });

    assert.equal(seenPermRequests.length, 4);
    for (const req of seenPermRequests) {
      assert.equal(req.params.sessionId, sid);
      assert.equal(req.params.toolCall.title, "Run shell command");
      assert.equal(req.params.toolCall.kind, "execute");
      assert.deepEqual(req.params.toolCall.rawInput, { command: "echo hello-dsh" });
    }
    assert.deepEqual(pAllow.result.permissionResult, {
      outcome: { outcome: "selected", optionId: "allow-once" },
    });
    assert.deepEqual(pReject.result.permissionResult, {
      outcome: { outcome: "selected", optionId: "reject-once" },
    });
    assert.deepEqual(pCancel.result.permissionResult, {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pInvalid.result.permissionResult, {
      outcome: { outcome: "selected", optionId: "reject-once" },
    });
  } finally {
    dshPermClient.close();
  }
  console.log("PASS: dsh_acp session/request_permission enrichment & fail-closed test");

  // 5e. Cold-start concurrent discover deduplicates initialize & failed initialize is retryable
  const concurrentInitLog = path.join(fakeDshDir, "fake-dsh-concurrent.jsonl");
  const dshConcurrentClient = createInteractiveAdapter(dshPluginDir, {
    ...dshBaseEnv,
    FAKE_DSH_LOG: concurrentInitLog,
    FAKE_DSH_INIT_DELAY_MS: "100",
    FAKE_DSH_REJECT_DUPLICATE_INIT: "1",
  });
  try {
    const [disc1, disc2] = await Promise.all([
      dshConcurrentClient.rpc("agenthub/discover", {}),
      dshConcurrentClient.rpc("agenthub/discover", {}),
    ]);
    assert.equal(disc1.error, undefined);
    assert.equal(disc2.error, undefined);
    assert.equal(disc1.result.sessions.length, 2);
    assert.equal(disc2.result.sessions.length, 2);
  } finally {
    dshConcurrentClient.close();
  }
  const concurrentEvents = fs
    .readFileSync(concurrentInitLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(concurrentEvents.filter((e) => e.type === "spawn").length, 1);
  assert.equal(concurrentEvents.filter((e) => e.type === "initialize").length, 1);

  const retryInitLog = path.join(fakeDshDir, "fake-dsh-retry.jsonl");
  const dshRetryClient = createInteractiveAdapter(dshPluginDir, {
    ...dshBaseEnv,
    FAKE_DSH_LOG: retryInitLog,
    FAKE_DSH_INIT_DELAY_MS: "50",
    FAKE_DSH_FAIL_FIRST_INIT: "1",
    FAKE_DSH_REJECT_DUPLICATE_INIT: "1",
  });
  try {
    const [fail1, fail2] = await Promise.all([
      dshRetryClient.rpc("agenthub/discover", {}),
      dshRetryClient.rpc("agenthub/discover", {}),
    ]);
    assert.equal(fail1.error?.code, -32000);
    assert.match(fail1.error?.message || "", /transient initialize failure/);
    assert.equal(fail2.error?.code, -32000);
    assert.match(fail2.error?.message || "", /transient initialize failure/);

    const [ok1, ok2] = await Promise.all([
      dshRetryClient.rpc("agenthub/discover", {}),
      dshRetryClient.rpc("agenthub/discover", {}),
    ]);
    assert.equal(ok1.error, undefined);
    assert.equal(ok2.error, undefined);
    assert.equal(ok1.result.sessions.length, 2);
    assert.equal(ok2.result.sessions.length, 2);
  } finally {
    dshRetryClient.close();
  }
  const retryEvents = fs
    .readFileSync(retryInitLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(retryEvents.filter((e) => e.type === "spawn").length, 1);
  assert.equal(retryEvents.filter((e) => e.type === "initialize").length, 2);
  console.log("PASS: dsh_acp concurrent cold-start initialize deduplication & retry test");

  // 5f. Cancel during delayed prompt preparation prevents upstream session/prompt dispatch
  const prepCancelLog = path.join(fakeDshDir, "fake-dsh-prep-cancel.jsonl");
  const readJsonl = (filePath) =>
    fs.existsSync(filePath)
      ? fs
          .readFileSync(filePath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const waitForLogEvent = async (filePath, predicate, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const events = readJsonl(filePath);
      if (events.some(predicate)) return events;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("Timed out waiting for fake DSH log event");
  };
  const dshPrepCancelClient = createInteractiveAdapter(dshPluginDir, {
    ...dshBaseEnv,
    FAKE_DSH_LOG: prepCancelLog,
    FAKE_DSH_HOLD_CONFIG_UNTIL_CANCEL: "1",
  });
  try {
    const newSess = await dshPrepCancelClient.rpc("session/new", {
      cwd: "/tmp/dsh-workspace",
      mcpServers: [],
    });
    const sid = newSess.result.sessionId;

    const cancelledPromptPromise = dshPrepCancelClient.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "cancelled-during-prep" }],
      _meta: { model: "deepseek-reasoner", effort: "high" },
    });
    await waitForLogEvent(
      prepCancelLog,
      (e) => e.type === "set_config_option" && e.params?.value === "deepseek-reasoner",
    );
    dshPrepCancelClient.notify("session/cancel", { sessionId: sid });
    const cancelledResp = await cancelledPromptPromise;
    assert.equal(cancelledResp.error, undefined);
    assert.equal(cancelledResp.result.stopReason, "cancelled");

    const afterCancelEvents = readJsonl(prepCancelLog);
    assert.equal(afterCancelEvents.filter((e) => e.type === "cancel").length, 1);
    assert.equal(afterCancelEvents.filter((e) => e.type === "prompt").length, 0);
    assert.equal(afterCancelEvents.filter((e) => e.type === "set_config_option").length, 1);

    const nextTurnResp = await dshPrepCancelClient.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "next-turn-after-prep-cancel" }],
    });
    assert.equal(nextTurnResp.error, undefined);
    assert.equal(nextTurnResp.result.stopReason, "end_turn");

    const finalEvents = readJsonl(prepCancelLog);
    const prompts = finalEvents.filter((e) => e.type === "prompt");
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].text, "next-turn-after-prep-cancel");
  } finally {
    dshPrepCancelClient.close();
  }
  console.log("PASS: dsh_acp cancel during delayed prompt preparation test");

  // 7. Child process & probe diagnostics hardening tests
  const diagDir = path.join(tmpHome, "diag-fixtures");
  fs.mkdirSync(diagDir, { recursive: true });
  const missingGeminiPath = path.join(diagDir, "missing-gemini-bin");
  const missingGrokPath = path.join(diagDir, "missing-grok-bin");
  const missingZcodePath = path.join(diagDir, "missing-zcode.cjs");

  // 5a. Invalid override probes (missing path and directory path)
  const [gemProbeMissing] = await callAdapter(
    path.join(rootDir, "plugins/gemini-cli"),
    { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome, GEMINI_BINARY: missingGeminiPath },
    [["agenthub/probe", {}]],
  );
  assert.equal(gemProbeMissing.available, false);
  assert.equal(gemProbeMissing.binary_path, null);
  assert.equal(gemProbeMissing.version, null);
  assert.ok(gemProbeMissing.error.includes("GEMINI_BINARY"));
  assert.ok(gemProbeMissing.error.includes(missingGeminiPath));

  const [gemProbeDir] = await callAdapter(
    path.join(rootDir, "plugins/gemini-cli"),
    { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome, GEMINI_BINARY: diagDir },
    [["agenthub/probe", {}]],
  );
  assert.equal(gemProbeDir.available, false);
  assert.ok(gemProbeDir.error.includes("GEMINI_BINARY"));
  assert.ok(gemProbeDir.error.includes(diagDir));

  const [grokProbeMissing] = await callAdapter(
    path.join(rootDir, "plugins/grok-build"),
    { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: path.join(tmpHome, ".grok"), GROK_BINARY: missingGrokPath },
    [["agenthub/probe", {}]],
  );
  assert.equal(grokProbeMissing.available, false);
  assert.equal(grokProbeMissing.binary_path, null);
  assert.equal(grokProbeMissing.version, null);
  assert.ok(grokProbeMissing.error.includes("GROK_BINARY"));
  assert.ok(grokProbeMissing.error.includes(missingGrokPath));

  const [zcodeProbeMissing] = await callAdapter(
    path.join(rootDir, "plugins/zcode"),
    { HOME: tmpHome, USERPROFILE: tmpHome, ZCODE_DB: dbPath, ZCODE_APP_SERVER_PATH: missingZcodePath },
    [["agenthub/probe", {}]],
  );
  assert.equal(zcodeProbeMissing.available, false);
  assert.equal(zcodeProbeMissing.version, null);
  assert.ok(zcodeProbeMissing.error.includes("ZCODE_APP_SERVER_PATH"));
  assert.ok(zcodeProbeMissing.error.includes(missingZcodePath));
  console.log("PASS: invalid override probe diagnostics tests");

  // 5b. grok-build resumable gating when grok is missing vs present
  const [grokDiscMissing] = await callAdapter(
    path.join(rootDir, "plugins/grok-build"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GROK_HOME: path.join(tmpHome, ".grok"),
      GROK_BINARY: "",
      PATH: "",
    },
    [["agenthub/discover", {}]],
  );
  assert.equal(grokDiscMissing.sessions.length, 1);
  assert.equal(grokDiscMissing.sessions[0].resumable, false);

  const existingGrokStub = path.join(diagDir, "grok-stub");
  fs.writeFileSync(existingGrokStub, "#!/bin/sh\nexit 0\n");
  const [grokDiscPresent] = await callAdapter(
    path.join(rootDir, "plugins/grok-build"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GROK_HOME: path.join(tmpHome, ".grok"),
      GROK_BINARY: existingGrokStub,
      PATH: "",
    },
    [["agenthub/discover", {}]],
  );
  assert.equal(grokDiscPresent.sessions.length, 1);
  assert.equal(grokDiscPresent.sessions[0].resumable, true);
  console.log("PASS: grok_build resumable gating tests");

  // 5c. Spawn EACCES handling (no uncaught crash; adapter stays responsive)
  if (process.platform !== "win32") {
    const nonExecFile = path.join(diagDir, "non-exec-bin");
    fs.writeFileSync(nonExecFile, "#!/bin/sh\necho should-not-run\n");
    fs.chmodSync(nonExecFile, 0o644);
    const dummyZcodeScript = path.join(diagDir, "dummy-zcode.cjs");
    fs.writeFileSync(dummyZcodeScript, "process.exit(0);\n");

    const [gemEacces, gemAlive] = await callAdapterRaw(
      path.join(rootDir, "plugins/gemini-cli"),
      { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome, GEMINI_BINARY: nonExecFile },
      [
        ["session/new", { cwd: tmpHome }],
        ["initialize", { protocolVersion: "1.0" }],
      ],
    );
    assert.equal(gemEacces.error?.code, -32000);
    assert.match(gemEacces.error?.message || "", /EACCES|permission denied/i);
    assert.ok(gemEacces.error?.message?.includes(nonExecFile));
    assert.equal(gemAlive.result?.protocolVersion, "1.0");

    const [zcodeEacces, zcodeAlive] = await callAdapterRaw(
      path.join(rootDir, "plugins/zcode"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        ZCODE_DB: dbPath,
        NODE_BINARY: nonExecFile,
        ZCODE_APP_SERVER_PATH: dummyZcodeScript,
      },
      [
        ["session/new", { cwd: tmpHome }],
        ["initialize", { protocolVersion: "1.0" }],
      ],
    );
    assert.equal(zcodeEacces.error?.code, -32000);
    assert.match(zcodeEacces.error?.message || "", /EACCES|permission denied/i);
    assert.equal(zcodeAlive.result?.protocolVersion, "1.0");

    const [grokNewForEacces, grokEacces, grokAlive] = await callAdapterRaw(
      path.join(rootDir, "plugins/grok-build"),
      { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: path.join(tmpHome, ".grok"), GROK_BINARY: nonExecFile },
      [
        ["session/new", { cwd: tmpHome }],
        ["session/prompt", { sessionId: "grok_s_grok_1", prompt: [{ text: "hello" }] }],
        ["initialize", { protocolVersion: "1.0" }],
      ],
    );
    assert.ok(grokNewForEacces.result?.sessionId);
    assert.equal(grokEacces.error?.code, -32000);
    assert.match(grokEacces.error?.message || "", /EACCES|permission denied/i);
    assert.ok(grokEacces.error?.message?.includes(nonExecFile));
    assert.equal(grokAlive.result?.protocolVersion, "1.0");
    console.log("PASS: spawn EACCES handling tests");
  }

  // 5d. Non-zero exit diagnostics: classify exit reason without leaking raw stderr
  const syntheticEmailMarker = "synthetic.user+diag@example.invalid";
  const syntheticPrivateNoteMarker = "PRIVATE_NOTE_CANARY_9f8e7d";

  const authFailingScript = path.join(diagDir, "fail-auth-stderr.mjs");
  fs.writeFileSync(
    authFailingScript,
    `#!${process.execPath}\nprocess.stderr.write("Authentication required: please login\\nAccount: ${syntheticEmailMarker}\\nNote: ${syntheticPrivateNoteMarker}\\n" + "x".repeat(6000));\nprocess.exit(1);\n`,
  );
  if (process.platform !== "win32") fs.chmodSync(authFailingScript, 0o755);

  const genericFailingScript = path.join(diagDir, "fail-generic-stderr.mjs");
  fs.writeFileSync(
    genericFailingScript,
    `#!${process.execPath}\nprocess.stderr.write("Unexpected internal failure\\nAccount: ${syntheticEmailMarker}\\nNote: ${syntheticPrivateNoteMarker}\\n");\nprocess.exit(2);\n`,
  );
  if (process.platform !== "win32") fs.chmodSync(genericFailingScript, 0o755);

  const assertSanitizedExitResponse = (resp, expectedCodeText, expectedCategory, forbiddenLegacyCode) => {
    assert.equal(resp.error?.code, -32000);
    const msg = resp.error?.message || "";
    const serialized = JSON.stringify(resp);
    assert.ok(msg.includes(expectedCodeText), `Expected '${expectedCodeText}' in: ${msg}`);
    assert.ok(msg.includes(expectedCategory), `Expected '${expectedCategory}' in: ${msg}`);
    assert.ok(!serialized.includes(syntheticEmailMarker), `Synthetic email marker leaked into response: ${serialized}`);
    assert.ok(
      !serialized.includes(syntheticPrivateNoteMarker),
      `Synthetic private note marker leaked into response: ${serialized}`,
    );
    if (forbiddenLegacyCode) {
      assert.ok(!msg.includes(forbiddenLegacyCode), `Legacy code '${forbiddenLegacyCode}' present in: ${msg}`);
    }
  };

  const [zcodeAuthExitErr] = await callAdapterRaw(
    path.join(rootDir, "plugins/zcode"),
    { HOME: tmpHome, USERPROFILE: tmpHome, ZCODE_DB: dbPath, ZCODE_APP_SERVER_PATH: authFailingScript },
    [["session/new", { cwd: tmpHome }]],
  );
  assertSanitizedExitResponse(zcodeAuthExitErr, "code 1", "authentication error", "zcode_process_exited");

  const [zcodeGenericExitErr] = await callAdapterRaw(
    path.join(rootDir, "plugins/zcode"),
    { HOME: tmpHome, USERPROFILE: tmpHome, ZCODE_DB: dbPath, ZCODE_APP_SERVER_PATH: genericFailingScript },
    [["session/new", { cwd: tmpHome }]],
  );
  assertSanitizedExitResponse(zcodeGenericExitErr, "code 2", "process exit error", "zcode_process_exited");
  assert.notEqual(zcodeAuthExitErr.error?.message, zcodeGenericExitErr.error?.message);

  if (process.platform !== "win32") {
    const [gemAuthExitErr] = await callAdapterRaw(
      path.join(rootDir, "plugins/gemini-cli"),
      { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome, GEMINI_BINARY: authFailingScript },
      [["session/new", { cwd: tmpHome }]],
    );
    assertSanitizedExitResponse(gemAuthExitErr, "code 1", "authentication error", "gemini_acp_exited");

    const [gemGenericExitErr] = await callAdapterRaw(
      path.join(rootDir, "plugins/gemini-cli"),
      { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome, GEMINI_BINARY: genericFailingScript },
      [["session/new", { cwd: tmpHome }]],
    );
    assertSanitizedExitResponse(gemGenericExitErr, "code 2", "process exit error", "gemini_acp_exited");
    assert.notEqual(gemAuthExitErr.error?.message, gemGenericExitErr.error?.message);

    const [grokAuthExitErr] = await callAdapterRaw(
      path.join(rootDir, "plugins/grok-build"),
      { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: path.join(tmpHome, ".grok"), GROK_BINARY: authFailingScript },
      [["session/prompt", { sessionId: "grok_s_grok_1", prompt: [{ text: "hi" }] }]],
    );
    assertSanitizedExitResponse(grokAuthExitErr, "code 1", "authentication error", null);

    const [grokGenericExitErr] = await callAdapterRaw(
      path.join(rootDir, "plugins/grok-build"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        GROK_HOME: path.join(tmpHome, ".grok"),
        GROK_BINARY: genericFailingScript,
      },
      [["session/prompt", { sessionId: "grok_s_grok_1", prompt: [{ text: "hi" }] }]],
    );
    assertSanitizedExitResponse(grokGenericExitErr, "code 2", "process exit error", null);
    assert.notEqual(grokAuthExitErr.error?.message, grokGenericExitErr.error?.message);
  }
  console.log("PASS: non-zero exit sanitized diagnostics tests");

  // 5e. Bounded request & prompt timeouts
  const hangingScript = path.join(diagDir, "hang.mjs");
  fs.writeFileSync(hangingScript, `#!${process.execPath}\nsetInterval(() => {}, 60_000);\n`);
  if (process.platform !== "win32") fs.chmodSync(hangingScript, 0o755);

  const [zcodeTimeoutErr] = await callAdapterRaw(
    path.join(rootDir, "plugins/zcode"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      ZCODE_DB: dbPath,
      ZCODE_APP_SERVER_PATH: hangingScript,
      ZCODE_REQUEST_TIMEOUT_MS: "150",
    },
    [["session/new", { cwd: tmpHome }]],
  );
  assert.equal(zcodeTimeoutErr.error?.code, -32000);
  assert.match(zcodeTimeoutErr.error?.message || "", /timed out/i);
  assert.ok(!zcodeTimeoutErr.error?.message?.includes("zcode_timeout"));

  if (process.platform !== "win32") {
    const [gemTimeoutErr] = await callAdapterRaw(
      path.join(rootDir, "plugins/gemini-cli"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        GEMINI_CLI_HOME: tmpHome,
        GEMINI_BINARY: hangingScript,
        GEMINI_ACP_REQUEST_TIMEOUT_MS: "150",
      },
      [["session/new", { cwd: tmpHome }]],
    );
    assert.equal(gemTimeoutErr.error?.code, -32000);
    assert.match(gemTimeoutErr.error?.message || "", /timed out/i);
    assert.match(gemTimeoutErr.error?.message || "", /gemini/i);

    const [grokTimeoutErr] = await callAdapterRaw(
      path.join(rootDir, "plugins/grok-build"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        GROK_HOME: path.join(tmpHome, ".grok"),
        GROK_BINARY: hangingScript,
        GROK_PROMPT_TIMEOUT_MS: "150",
      },
      [["session/prompt", { sessionId: "grok_s_grok_1", prompt: [{ text: "hi" }] }]],
    );
    assert.equal(grokTimeoutErr.error?.code, -32000);
    assert.match(grokTimeoutErr.error?.message || "", /timed out/i);
    assert.match(grokTimeoutErr.error?.message || "", /grok/i);
  }
  console.log("PASS: bounded request and prompt timeout tests");

  // 5f. Probe executability, non-zero exit, timeout, signal, and healthy control fixtures
  if (process.platform !== "win32") {
    const probeNonExecFile = path.join(diagDir, "probe-non-exec");
    fs.writeFileSync(probeNonExecFile, "#!/bin/sh\necho 1.2.3\n");
    fs.chmodSync(probeNonExecFile, 0o644);

    const probeSignalScript = path.join(diagDir, "probe-signal.mjs");
    fs.writeFileSync(
      probeSignalScript,
      `#!${process.execPath}\nprocess.stderr.write("Account: ${syntheticEmailMarker}\\nNote: ${syntheticPrivateNoteMarker}\\n");\nprocess.kill(process.pid, "SIGTERM");\n`,
    );
    fs.chmodSync(probeSignalScript, 0o755);

    const probeHealthyScript = path.join(diagDir, "probe-healthy.mjs");
    fs.writeFileSync(probeHealthyScript, `#!${process.execPath}\nprocess.stdout.write("1.2.3\\n");\nprocess.exit(0);\n`);
    fs.chmodSync(probeHealthyScript, 0o755);

    const probeTargets = [
      {
        name: "gemini-cli",
        dir: path.join(rootDir, "plugins/gemini-cli"),
        baseEnv: { HOME: tmpHome, USERPROFILE: tmpHome, GEMINI_CLI_HOME: tmpHome },
        binEnv: "GEMINI_BINARY",
        timeoutEnv: "GEMINI_PROBE_TIMEOUT_MS",
      },
      {
        name: "grok-build",
        dir: path.join(rootDir, "plugins/grok-build"),
        baseEnv: { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: path.join(tmpHome, ".grok") },
        binEnv: "GROK_BINARY",
        timeoutEnv: "GROK_PROBE_TIMEOUT_MS",
      },
    ];

    for (const target of probeTargets) {
      // Non-executable regular file (0644 -> EACCES)
      const [probeEacces] = await callAdapter(
        target.dir,
        { ...target.baseEnv, [target.binEnv]: probeNonExecFile },
        [["agenthub/probe", {}]],
      );
      assert.equal(probeEacces.available, false, `${target.name} 0644 probe must be unavailable`);
      assert.equal(probeEacces.binary_path, probeNonExecFile);
      assert.equal(probeEacces.version, null);
      assert.match(probeEacces.error || "", /permission error.*EACCES/i);

      // Script exiting with code 2 on --version (must not leak stderr canaries)
      const [probeExit2] = await callAdapter(
        target.dir,
        { ...target.baseEnv, [target.binEnv]: genericFailingScript },
        [["agenthub/probe", {}]],
      );
      const exit2Serialized = JSON.stringify(probeExit2);
      assert.equal(probeExit2.available, false, `${target.name} exit-2 probe must be unavailable`);
      assert.equal(probeExit2.binary_path, genericFailingScript);
      assert.equal(probeExit2.version, null);
      assert.ok((probeExit2.error || "").includes("code 2"));
      assert.ok((probeExit2.error || "").includes("process exit error"));
      assert.ok(!exit2Serialized.includes(syntheticEmailMarker));
      assert.ok(!exit2Serialized.includes(syntheticPrivateNoteMarker));

      // Script timing out on --version (ETIMEDOUT)
      const [probeTimeout] = await callAdapter(
        target.dir,
        { ...target.baseEnv, [target.binEnv]: hangingScript, [target.timeoutEnv]: "150" },
        [["agenthub/probe", {}]],
      );
      assert.equal(probeTimeout.available, false, `${target.name} timeout probe must be unavailable`);
      assert.equal(probeTimeout.binary_path, hangingScript);
      assert.equal(probeTimeout.version, null);
      assert.match(probeTimeout.error || "", /probe timeout|timed out/i);

      // Script terminated by signal on --version (SIGTERM)
      const [probeSignal] = await callAdapter(
        target.dir,
        { ...target.baseEnv, [target.binEnv]: probeSignalScript },
        [["agenthub/probe", {}]],
      );
      const signalSerialized = JSON.stringify(probeSignal);
      assert.equal(probeSignal.available, false, `${target.name} signal probe must be unavailable`);
      assert.equal(probeSignal.binary_path, probeSignalScript);
      assert.equal(probeSignal.version, null);
      assert.ok((probeSignal.error || "").includes("SIGTERM"));
      assert.ok((probeSignal.error || "").includes("signal termination"));
      assert.ok(!signalSerialized.includes(syntheticEmailMarker));
      assert.ok(!signalSerialized.includes(syntheticPrivateNoteMarker));

      // Healthy control fixture (--version exits 0 with version output)
      const [probeHealthy] = await callAdapter(
        target.dir,
        { ...target.baseEnv, [target.binEnv]: probeHealthyScript },
        [["agenthub/probe", {}]],
      );
      assert.equal(probeHealthy.available, true, `${target.name} healthy probe must be available`);
      assert.equal(probeHealthy.binary_path, probeHealthyScript);
      assert.equal(probeHealthy.version, "1.2.3");
      assert.equal(probeHealthy.error, null);
    }
    console.log("PASS: probe executability, exit/signal/timeout, and healthy control tests");
  }

  // 6. Helper to create isolated temporary plugin repositories under tmpHome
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
