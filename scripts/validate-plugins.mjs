import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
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

  // 2c. Grok Build async tail history regression tests
  const { readTailLines } = await import(
    pathToFileURL(path.join(rootDir, "plugins/grok-build/adapter.mjs")).href
  );
  const fullFileTail = (filePath, maxLines = 600) =>
    fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean).slice(-maxLines);

  const createGrokSession = (sessionId, updatesContent) => {
    const sessDir = path.join(tmpHome, ".grok", "sessions", "grp1", sessionId);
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
    { HOME: tmpHome, USERPROFILE: tmpHome, GROK_HOME: path.join(tmpHome, ".grok") },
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
