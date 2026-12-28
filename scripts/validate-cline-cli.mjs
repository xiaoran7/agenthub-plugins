import assert from "node:assert/strict";
import { assertSafeClineArgs } from "../plugins/cline-cli/adapter.mjs";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter }) {
  // 6. Cline CLI plugin manifest, storage, security, and isolated fake-CLI ACP tests
  {
  const clineEntry = registry.plugins.find((p) => p.id === "cline_cli");
  assert.ok(clineEntry, "Missing cline_cli entry in registry.json");
  assert.equal(clineEntry.session_prefix, "cline_");
  assert.ok(clineEntry.aliases.includes("cline"));
  assert.equal(clineEntry.runtime?.protocol, "acp");
  for (const cap of ["discover", "launch", "resume", "models", "history", "approvals"]) {
    assert.equal(clineEntry.capabilities?.[cap], true, `cline_cli capability ${cap} must be true`);
  }

  for (const badFlag of ["-y", "--yolo", "--auto-approve", "--autoapprove", "-z", "--zen", "--auto-approve=true"]) {
    assert.throws(() => assertSafeClineArgs(["--acp", badFlag]), /Forbidden auto-approve flag/);
  }

  // 5a. Standalone ~/.cline/data/ synthetic fixture (SQLite + directory fallback + models + history)
  const clineDataDir = path.join(tmpHome, ".cline", "data");
  const clineDbDir = path.join(clineDataDir, "db");
  const clineSessionsDir = path.join(clineDataDir, "sessions");
  const clineSettingsDir = path.join(clineDataDir, "settings");
  fs.mkdirSync(clineDbDir, { recursive: true });
  fs.mkdirSync(path.join(clineSessionsDir, "csess_001"), { recursive: true });
  fs.mkdirSync(path.join(clineSessionsDir, "csess_002"), { recursive: true });
  fs.mkdirSync(clineSettingsDir, { recursive: true });

  const clineDbPath = path.join(clineDbDir, "sessions.db");
  const clineDb = new DatabaseSync(clineDbPath);
  clineDb.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      cwd TEXT,
      model TEXT,
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      total_tokens INTEGER,
      cache_read_tokens INTEGER,
      updated_at INTEGER
    );
    INSERT INTO sessions VALUES ('csess_001', 'Refactor auth', '/tmp/clineproj1', 'claude-sonnet-4-5', 120, 80, 200, 30, 1734300002000);
  `);
  clineDb.close();

  fs.writeFileSync(
    path.join(clineSessionsDir, "csess_001", "messages.json"),
    JSON.stringify([
      { role: "user", content: "Refactor auth middleware" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Inspecting auth flow" },
          { type: "tool_use", name: "read_file", input: { path: "auth.ts" } },
          { type: "text", text: "Auth middleware refactored." },
        ],
      },
    ]),
  );
  // Fallback session present only in data/sessions/ (not in sessions.db)
  fs.writeFileSync(
    path.join(clineSessionsDir, "csess_002", "metadata.json"),
    JSON.stringify({
      title: "Fallback session",
      cwd: "/tmp/clineproj2",
      model: "gpt-4.1",
      updatedAt: 1734300001000,
    }),
  );
  fs.writeFileSync(
    path.join(clineSettingsDir, "global-settings.json"),
    JSON.stringify({
      planModeApiModelId: "claude-sonnet-4-5",
      actModeApiModelId: "claude-3-7-sonnet",
    }),
  );
  fs.writeFileSync(
    path.join(clineSettingsDir, "providers.json"),
    JSON.stringify({
      providers: {
        anthropic: { models: ["claude-sonnet-4-5", "claude-opus-4-1"] },
        openai: { defaultModel: "gpt-4.1" },
      },
    }),
  );

  // Isolated fake cline CLI (zero real credentials / network calls)
  const fakeClineDir = path.join(tmpHome, "fake-cline");
  fs.mkdirSync(fakeClineDir, { recursive: true });
  const fakeClineLogPath = path.join(fakeClineDir, "events.jsonl");
  const fakeClineJs = path.join(fakeClineDir, "fake-cline.mjs");
  fs.writeFileSync(
    fakeClineJs,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'const argv = process.argv.slice(2);',
      'const logPath = process.env.FAKE_CLINE_LOG;',
      'const log = (obj) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(obj) + "\\n"); };',
      'if (argv.includes("--version")) { process.stdout.write("3.0.77\\n"); process.exit(0); }',
      'log({ event: "spawn", argv });',
      'const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
      'let nextSess = 1;',
      'let nextPermId = 100;',
      'const pendingPerms = new Map();',
      'const pendingCancels = new Map();',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  const trimmed = line.trim();',
      '  if (!trimmed.startsWith("{")) return;',
      '  const msg = JSON.parse(trimmed);',
      '  if (msg.id !== undefined && msg.method === undefined) {',
      '    const p = pendingPerms.get(String(msg.id));',
      '    if (p) {',
      '      pendingPerms.delete(String(msg.id));',
      '      log({ event: "permission_reply", result: msg.result });',
      '      write({ jsonrpc: "2.0", id: p.promptReqId, result: { stopReason: "end_turn", permissionResult: msg.result } });',
      '    }',
      '    return;',
      '  }',
      '  if (msg.method === "session/cancel") {',
      '    log({ event: "rpc", method: msg.method, sessionId: msg.params?.sessionId });',
      '    const reqId = pendingCancels.get(String(msg.params?.sessionId || ""));',
      '    if (reqId !== undefined) {',
      '      pendingCancels.delete(String(msg.params?.sessionId || ""));',
      '      write({ jsonrpc: "2.0", id: reqId, result: { stopReason: "cancelled" } });',
      '    }',
      '    return;',
      '  }',
      '  log({ event: "rpc", method: msg.method, params: msg.params });',
      '  if (msg.method === "initialize") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-cline", version: "3.0.77" } } });',
      '  } else if (msg.method === "session/new") {',
      '    const sessionId = `native_${nextSess++}`;',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions: [{ id: "auto_approve", value: false }, { id: "model", value: "claude-sonnet-4-5" }] } });',
      '  } else if (msg.method === "session/load") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: [{ id: "auto_approve", value: false }] } });',
      '  } else if (msg.method === "session/set_mode") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { modeId: msg.params.modeId } });',
      '  } else if (msg.method === "session/set_config_option") {',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });',
      '  } else if (msg.method === "session/prompt") {',
      '    const sid = String(msg.params.sessionId || "");',
      '    const text = (msg.params.prompt || []).map((p) => p?.text || "").join(" ");',
      '    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `echo:${text}` } } } });',
      '    if (text.includes("NEED_PERM:")) {',
      '      const permId = `perm_${nextPermId++}`;',
      '      pendingPerms.set(permId, { promptReqId: msg.id });',
      '      write({ jsonrpc: "2.0", id: permId, method: "session/request_permission", params: { sessionId: sid, toolCall: { title: "write_to_file" }, options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "allow_always", kind: "allow_always" }, { optionId: "reject_once", kind: "reject_once" }] } });',
      '      return;',
      '    }',
      '    if (text.includes("WAIT_CANCEL")) {',
      '      pendingCancels.set(sid, msg.id);',
      '      return;',
      '    }',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
      '  }',
      '});',
      '',
    ].join("\n"),
  );
  const fakeClineBin =
    process.platform === "win32"
      ? path.join(fakeClineDir, "cline.cmd")
      : path.join(fakeClineDir, "cline");
  if (process.platform === "win32") {
    fs.writeFileSync(fakeClineBin, `@ECHO off\r\n"${process.execPath}" "${fakeClineJs}" %*\r\n`);
  } else {
    fs.writeFileSync(fakeClineBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeClineJs}" "$@"\n`);
    fs.chmodSync(fakeClineBin, 0o755);
  }

  // 5b. Probe (available + missing), discover, models, history
  const clinePluginDir = path.join(rootDir, "plugins/cline-cli");
  const [cInit, cProbeAvail, cDisc, cModels, cHist] = await callAdapter(
    clinePluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CLINE_DIR: path.join(tmpHome, ".cline"),
      CLINE_DATA_DIR: "",
      CLINE_BINARY: fakeClineBin,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "cline_csess_001" }],
    ],
  );
  assert.equal(cInit.protocolVersion, "1.0");
  assert.equal(cProbeAvail.available, true);
  assert.equal(cProbeAvail.binary_path, fakeClineBin);
  assert.equal(cProbeAvail.version, "3.0.77");
  assert.equal(cProbeAvail.error, null);
  assert.equal(cDisc.sessions.length, 2);
  assert.deepEqual(
    cDisc.sessions.map((s) => s.id),
    ["cline_csess_001", "cline_csess_002"],
  );
  assert.equal(cDisc.sessions[0].title, "Refactor auth");
  assert.equal(cDisc.sessions[0].total_tokens, 200);
  assert.equal(cDisc.sessions[0].cache_read_tokens, 30);
  assert.equal(cDisc.sessions[1].title, "Fallback session");
  assert.equal(cDisc.sessions[1].model, "gpt-4.1");
  const modelIds = cModels.models.map((m) => m.id);
  assert.ok(modelIds.includes("claude-sonnet-4-5"));
  assert.ok(modelIds.includes("claude-3-7-sonnet"));
  assert.ok(modelIds.includes("claude-opus-4-1"));
  assert.ok(modelIds.includes("gpt-4.1"));
  assert.equal(cHist.items.length, 4);
  assert.deepEqual(
    cHist.items.map((i) => i.type),
    ["userMessage", "thinking", "commandExecution", "agentMessage"],
  );

  // Missing binary probe
  const emptyHome = path.join(tmpHome, "empty-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  const [cProbeMissing] = await callAdapter(
    clinePluginDir,
    {
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      PATH: "",
      NPM_CONFIG_PREFIX: "",
      CLINE_BINARY: "",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(cProbeMissing.available, false);
  assert.equal(cProbeMissing.binary_path, null);
  assert.match(String(cProbeMissing.error || ""), /cline CLI not found/i);

  // 5c. Path-traversal & symlink-escape security guards
  const clineOutsideDir = path.join(tmpHome, "cline-outside");
  fs.mkdirSync(clineOutsideDir, { recursive: true });
  fs.writeFileSync(
    path.join(clineOutsideDir, "messages.json"),
    JSON.stringify([{ role: "user", content: "CANARY_CLINE_ESCAPE" }]),
  );
  const clineSymDir = path.join(clineSessionsDir, "sym_escape");
  let clineSymlinkCreated = false;
  try {
    fs.symlinkSync(clineOutsideDir, clineSymDir, "dir");
    clineSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }
  const clineSecReqs = [
    ["agenthub/history", { sessionId: "cline_../../../cline-outside" }],
    ["agenthub/history", { sessionId: "../cline-outside" }],
    ["agenthub/history", { sessionId: "cline_-flag" }],
    ["session/load", { sessionId: "cline_../../../cline-outside" }],
    ["session/load", { sessionId: "-flag" }],
    ["session/prompt", { sessionId: "cline_../../../cline-outside", prompt: [{ text: "hi" }] }],
    ["session/prompt", { sessionId: "cline_-flag", prompt: [{ text: "hi" }] }],
  ];
  if (clineSymlinkCreated) {
    clineSecReqs.push(["agenthub/history", { sessionId: "cline_sym_escape" }]);
  }
  const clineSecResps = await callAdapterRaw(
    clinePluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CLINE_DATA_DIR: clineDataDir,
      CLINE_BINARY: fakeClineBin,
    },
    clineSecReqs,
  );
  assert.deepEqual(clineSecResps[0].result?.items, []);
  assert.deepEqual(clineSecResps[1].result?.items, []);
  assert.deepEqual(clineSecResps[2].result?.items, []);
  assert.equal(clineSecResps[3].error?.code, -32602);
  assert.equal(clineSecResps[4].error?.code, -32602);
  assert.equal(clineSecResps[5].error?.code, -32602);
  assert.equal(clineSecResps[6].error?.code, -32602);
  if (clineSymlinkCreated) {
    assert.deepEqual(clineSecResps[7].result?.items, []);
  }

  // 5d. Interactive fake-CLI ACP lifecycle: streaming, Plan/Act mode, turn-1 guard,
  // bidirectional session/request_permission, no-auto-approve config guard, session/cancel, resume
  const clineManifest = JSON.parse(fs.readFileSync(path.join(clinePluginDir, "plugin.json"), "utf8"));
  const clineAdapter = spawn(process.execPath, clineManifest.runtime.args, {
    cwd: clinePluginDir,
    env: {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CLINE_DATA_DIR: clineDataDir,
      CLINE_BINARY: fakeClineBin,
      FAKE_CLINE_LOG: fakeClineLogPath,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const clineRl = readline.createInterface({ input: clineAdapter.stdout, crlfDelay: Infinity });
  const clinePending = new Map();
  const clineUpdates = [];
  const seenPermRequests = [];
  let clineNextId = 1;
  let nextPermDecision = "allow_once";
  let onWaitCancelReady = null;

  clineRl.on("line", (line) => {
    const t = line.trim();
    if (!t.startsWith("{")) return;
    const msg = JSON.parse(t);
    if (msg.id !== undefined && msg.method === undefined && clinePending.has(msg.id)) {
      const p = clinePending.get(msg.id);
      clinePending.delete(msg.id);
      p.resolve(msg);
      return;
    }
    if (msg.method === "session/update") {
      clineUpdates.push(msg.params);
      if (msg.params?.update?.content?.text === "echo:WAIT_CANCEL" && onWaitCancelReady) {
        const cb = onWaitCancelReady;
        onWaitCancelReady = null;
        cb();
      }
      return;
    }
    if (msg.method === "session/request_permission") {
      seenPermRequests.push(msg);
      clineAdapter.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { outcome: { outcome: "selected", optionId: nextPermDecision } },
        }) + "\n",
      );
    }
  });
  const clineRpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = clineNextId++;
      clinePending.set(id, { resolve });
      clineAdapter.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    // Launch session in Plan mode
    const newResp = await clineRpc("session/new", {
      cwd: "/tmp/clineproj1",
      _meta: { mode: "plan" },
    });
    assert.equal(newResp.result?.sessionId, "cline_native_1");
    assert.ok(
      !(newResp.result?.configOptions || []).some((o) => o.id === "auto_approve"),
      "auto_approve configOption must be stripped",
    );

    // Block auto_approve config option
    const autoApproveBlocked = await clineRpc("session/set_config_option", {
      sessionId: "cline_native_1",
      configId: "auto_approve",
      value: true,
    });
    assert.equal(autoApproveBlocked.error?.code, -32602);

    // Turn 1 streaming prompt
    const turn1 = await clineRpc("session/prompt", {
      sessionId: "cline_native_1",
      prompt: [{ type: "text", text: "turn 1 plan" }],
    });
    assert.equal(turn1.result?.stopReason, "end_turn");
    assert.ok(
      clineUpdates.some(
        (u) => u.sessionId === "cline_native_1" && u.update?.content?.text === "echo:turn 1 plan",
      ),
    );

    // Mid-session mode switch after turn 1 must be guarded (cli-v3.0.77 sessionManager caveat)
    const midSwitch = await clineRpc("session/set_mode", {
      sessionId: "cline_native_1",
      modeId: "act",
    });
    assert.equal(midSwitch.error?.code, -32002);

    // Turn 2 with bidirectional session/request_permission (allow_once, allow_always, reject_once)
    for (const decision of ["allow_once", "allow_always", "reject_once"]) {
      nextPermDecision = decision;
      const permTurn = await clineRpc("session/prompt", {
        sessionId: "cline_native_1",
        prompt: [{ type: "text", text: `NEED_PERM:${decision}` }],
      });
      assert.equal(permTurn.result?.stopReason, "end_turn");
      assert.equal(permTurn.result?.permissionResult?.outcome?.optionId, decision);
    }
    assert.equal(seenPermRequests.length, 3);
    assert.ok(seenPermRequests.every((r) => r.params?.sessionId === "cline_native_1"));

    // session/load resume with Act mode forwarded before turn 1
    const loadResp = await clineRpc("session/load", {
      sessionId: "cline_csess_001",
      cwd: "/tmp/clineproj1",
      permissionMode: "act",
    });
    assert.equal(loadResp.result?.sessionId, "cline_csess_001");
    const resumedTurn = await clineRpc("session/prompt", {
      sessionId: "cline_csess_001",
      prompt: [{ type: "text", text: "resumed act turn" }],
    });
    assert.equal(resumedTurn.result?.stopReason, "end_turn");

    // session/cancel notification during in-flight prompt
    const waitCancelReady = new Promise((resolve) => {
      onWaitCancelReady = resolve;
    });
    const cancelPromise = clineRpc("session/prompt", {
      sessionId: "cline_csess_001",
      prompt: [{ type: "text", text: "WAIT_CANCEL" }],
    });
    await waitCancelReady;
    clineAdapter.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "cline_csess_001" },
      }) + "\n",
    );
    const cancelledResp = await cancelPromise;
    assert.equal(cancelledResp.result?.stopReason, "cancelled");
  } finally {
    clineAdapter.kill();
  }

  // Verify fake-CLI event log: exact args, mode ordering, zero auto_approve, cancel forwarded
  const events = fs
    .readFileSync(fakeClineLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  const spawnEvent = events.find((e) => e.event === "spawn");
  assert.deepEqual(spawnEvent?.argv, ["--acp"]);
  const rpcEvents = events.filter((e) => e.event === "rpc");
  assert.ok(
    !rpcEvents.some((e) => e.method === "session/set_config_option"),
    "blocked auto_approve set_config_option must never reach child",
  );
  const firstSetModeIdx = rpcEvents.findIndex(
    (e) => e.method === "session/set_mode" && e.params?.sessionId === "native_1" && e.params?.modeId === "plan",
  );
  const firstPromptIdx = rpcEvents.findIndex(
    (e) => e.method === "session/prompt" && e.params?.sessionId === "native_1",
  );
  assert.ok(firstSetModeIdx >= 0 && firstPromptIdx > firstSetModeIdx, "plan set_mode must precede turn 1 prompt");
  assert.ok(
    !rpcEvents.some(
      (e) => e.method === "session/set_mode" && e.params?.sessionId === "native_1" && e.params?.modeId === "act",
    ),
    "post-turn-1 mode switch must not be forwarded to child",
  );
  assert.ok(
    rpcEvents.some(
      (e) => e.method === "session/set_mode" && e.params?.sessionId === "csess_001" && e.params?.modeId === "act",
    ),
    "act mode on session/load must be forwarded before turn 1",
  );
  assert.ok(
    rpcEvents.some((e) => e.method === "session/cancel" && e.sessionId === "csess_001"),
    "session/cancel must be forwarded with native sessionId",
  );

  // 5e. Concurrent cold-start session/new regression: single initialize handshake,
  // distinct sessionIds, retry after initialize failure, and fresh handshake after child exit
  const fakeInitJs = path.join(fakeClineDir, "fake-cline-init.mjs");
  fs.writeFileSync(
    fakeInitJs,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'const logPath = process.env.FAKE_CLINE_LOG || "";',
      'const initDelayMs = Number(process.env.FAKE_CLINE_INIT_DELAY_MS || "150");',
      'const failFirstInit = process.env.FAKE_CLINE_FAIL_FIRST_INIT === "1";',
      'const log = (entry) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n"); };',
      'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'log({ event: "spawn", pid: process.pid, argv: process.argv.slice(2) });',
      'let initAttempts = 0;',
      'let initInFlight = false;',
      'let initialized = false;',
      'let nextSession = 1;',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  const trimmed = line.trim();',
      '  if (!trimmed.startsWith("{")) return;',
      '  const msg = JSON.parse(trimmed);',
      '  log({ event: "rpc", pid: process.pid, method: msg.method, id: msg.id });',
      '  if (msg.method === "initialize") {',
      '    if (initialized || initInFlight) {',
      '      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "duplicate initialize" } });',
      '      return;',
      '    }',
      '    initInFlight = true;',
      '    initAttempts += 1;',
      '    const shouldFail = failFirstInit && initAttempts === 1;',
      '    setTimeout(() => {',
      '      initInFlight = false;',
      '      if (shouldFail) {',
      '        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "transient_init_failure" } });',
      '        return;',
      '      }',
      '      initialized = true;',
      '      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0" } });',
      '    }, initDelayMs);',
      '    return;',
      '  }',
      '  if (msg.method === "session/new") {',
      '    if (!initialized) {',
      '      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "not_initialized" } });',
      '      return;',
      '    }',
      '    const sessionId = `concurrent_${nextSession++}`;',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/prompt") {',
      '    const text = (msg.params?.prompt || []).map((p) => p?.text || "").join(" ");',
      '    if (text.includes("EXIT_CHILD")) {',
      '      process.exit(1);',
      '    }',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
      '  }',
      '});',
      '',
    ].join("\n"),
  );
  const fakeInitBin =
    process.platform === "win32"
      ? path.join(fakeClineDir, "cline-init.cmd")
      : path.join(fakeClineDir, "cline-init");
  if (process.platform === "win32") {
    fs.writeFileSync(fakeInitBin, `@ECHO off\r\n"${process.execPath}" "${fakeInitJs}" %*\r\n`);
  } else {
    fs.writeFileSync(fakeInitBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeInitJs}" "$@"\n`);
    fs.chmodSync(fakeInitBin, 0o755);
  }

  const spawnInitAdapter = (extraEnv) => {
    const proc = spawn(process.execPath, clineManifest.runtime.args, {
      cwd: clinePluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CLINE_DATA_DIR: clineDataDir,
        CLINE_BINARY: fakeInitBin,
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    const pending = new Map();
    let nextId = 1;
    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
      }
    });
    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    return { proc, rpc };
  };

  // Case 1: Two concurrent cold-start session/new requests share one initialize handshake
  const concurrentLogPath = path.join(tmpHome, "fake-cline-concurrent.log");
  const concurrentHarness = spawnInitAdapter({
    FAKE_CLINE_LOG: concurrentLogPath,
    FAKE_CLINE_INIT_DELAY_MS: "150",
    FAKE_CLINE_FAIL_FIRST_INIT: "0",
  });
  try {
    const [resp1, resp2] = await Promise.all([
      concurrentHarness.rpc("session/new", { cwd: "/tmp/cline-concurrent-1" }),
      concurrentHarness.rpc("session/new", { cwd: "/tmp/cline-concurrent-2" }),
    ]);
    assert.equal(resp1.error, undefined, `first concurrent session/new failed: ${resp1.error?.message}`);
    assert.equal(resp2.error, undefined, `second concurrent session/new failed: ${resp2.error?.message}`);
    assert.ok(resp1.result?.sessionId?.startsWith("cline_concurrent_"));
    assert.ok(resp2.result?.sessionId?.startsWith("cline_concurrent_"));
    assert.notEqual(resp1.result.sessionId, resp2.result.sessionId);
  } finally {
    concurrentHarness.proc.kill();
  }
  const concurrentEvents = fs
    .readFileSync(concurrentLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(
    concurrentEvents.filter((e) => e.event === "spawn").length,
    1,
    "concurrent cold-start session/new must spawn only one child process",
  );
  assert.equal(
    concurrentEvents.filter((e) => e.event === "rpc" && e.method === "initialize").length,
    1,
    "concurrent cold-start session/new must send initialize exactly once",
  );
  assert.equal(
    concurrentEvents.filter((e) => e.event === "rpc" && e.method === "session/new").length,
    2,
    "concurrent cold-start session/new must forward both session/new requests",
  );

  // Case 2: Failed initialize cleans up shared Promise so retry succeeds; child exit re-initializes
  const retryLogPath = path.join(tmpHome, "fake-cline-retry.log");
  const retryHarness = spawnInitAdapter({
    FAKE_CLINE_LOG: retryLogPath,
    FAKE_CLINE_INIT_DELAY_MS: "80",
    FAKE_CLINE_FAIL_FIRST_INIT: "1",
  });
  try {
    const [fail1, fail2] = await Promise.all([
      retryHarness.rpc("session/new", { cwd: "/tmp/cline-retry-1" }),
      retryHarness.rpc("session/new", { cwd: "/tmp/cline-retry-2" }),
    ]);
    assert.equal(fail1.error?.code, -32000);
    assert.match(String(fail1.error?.message || ""), /transient_init_failure/);
    assert.equal(fail2.error?.code, -32000);
    assert.match(String(fail2.error?.message || ""), /transient_init_failure/);

    // Retry on the same child instance must re-send initialize and succeed
    const retryOk = await retryHarness.rpc("session/new", { cwd: "/tmp/cline-retry-3" });
    assert.equal(retryOk.error, undefined, `retry session/new failed: ${retryOk.error?.message}`);
    assert.equal(retryOk.result?.sessionId, "cline_concurrent_1");

    // Force child exit and verify subsequent session/new respawns and re-initializes cleanly
    const exitResp = await retryHarness.rpc("session/prompt", {
      sessionId: retryOk.result.sessionId,
      prompt: [{ type: "text", text: "EXIT_CHILD" }],
    });
    assert.equal(exitResp.error?.code, -32000);
    assert.match(String(exitResp.error?.message || ""), /exited with code 1.*process exit error/i);
    assert.ok(!String(exitResp.error?.message || "").includes("cline_acp_exited"));

    // Respawned child still has FAKE_CLINE_FAIL_FIRST_INIT=1, so first init on new child fails, then retry succeeds
    const respawnFail = await retryHarness.rpc("session/new", { cwd: "/tmp/cline-respawn-1" });
    assert.equal(respawnFail.error?.code, -32000);
    assert.match(String(respawnFail.error?.message || ""), /transient_init_failure/);

    const respawnOk = await retryHarness.rpc("session/new", { cwd: "/tmp/cline-respawn-2" });
    assert.equal(respawnOk.error, undefined, `respawn retry session/new failed: ${respawnOk.error?.message}`);
    assert.equal(respawnOk.result?.sessionId, "cline_concurrent_1");
  } finally {
    retryHarness.proc.kill();
  }
  const retryEvents = fs
    .readFileSync(retryLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(
    retryEvents.filter((e) => e.event === "spawn").length,
    2,
    "child exit must trigger respawn on subsequent request",
  );
  assert.equal(
    retryEvents.filter((e) => e.event === "rpc" && e.method === "initialize").length,
    4,
    "each child instance should fail first init once and succeed on retry",
  );
  assert.equal(
    retryEvents.filter((e) => e.event === "rpc" && e.method === "session/new").length,
    2,
    "only successful retries after initialize should forward session/new",
  );

  // 5f. Delayed-preparation cancellation regression: cancel during in-flight session/set_mode
  // must abort prompt dispatch with stopReason=cancelled (0 child prompts) while allowing next turn
  const fakePrepCancelJs = path.join(fakeClineDir, "fake-cline-prep-cancel.mjs");
  fs.writeFileSync(
    fakePrepCancelJs,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'const logPath = process.env.FAKE_CLINE_LOG || "";',
      'const log = (entry) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n"); };',
      'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'const heldSetModes = new Map();',
      'let nextSession = 1;',
      'let heldOnce = false;',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  const trimmed = line.trim();',
      '  if (!trimmed.startsWith("{")) return;',
      '  const msg = JSON.parse(trimmed);',
      '  if (msg.method === "initialize") {',
      '    log({ event: "rpc", method: "initialize" });',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0" } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/new") {',
      '    const sessionId = `prep_${nextSession++}`;',
      '    log({ event: "rpc", method: "session/new", sessionId });',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/set_mode") {',
      '    const sid = String(msg.params?.sessionId || "");',
      '    const modeId = String(msg.params?.modeId || "");',
      '    log({ event: "rpc", method: "session/set_mode", sessionId: sid, modeId });',
      '    if (!heldOnce && modeId === "plan") {',
      '      heldOnce = true;',
      '      heldSetModes.set(sid, { id: msg.id, modeId });',
      '      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SET_MODE_HELD" } } } });',
      '      return;',
      '    }',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { modeId } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/cancel") {',
      '    const sid = String(msg.params?.sessionId || "");',
      '    log({ event: "rpc", method: "session/cancel", sessionId: sid });',
      '    const held = heldSetModes.get(sid);',
      '    if (held) {',
      '      heldSetModes.delete(sid);',
      '      write({ jsonrpc: "2.0", id: held.id, result: { modeId: held.modeId } });',
      '    }',
      '    return;',
      '  }',
      '  if (msg.method === "session/prompt") {',
      '    const sid = String(msg.params?.sessionId || "");',
      '    const text = (msg.params?.prompt || []).map((p) => p?.text || "").join(" ");',
      '    log({ event: "rpc", method: "session/prompt", sessionId: sid, text });',
      '    write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
      '  }',
      '});',
      '',
    ].join("\n"),
  );
  const fakePrepCancelBin =
    process.platform === "win32"
      ? path.join(fakeClineDir, "cline-prep-cancel.cmd")
      : path.join(fakeClineDir, "cline-prep-cancel");
  if (process.platform === "win32") {
    fs.writeFileSync(fakePrepCancelBin, `@ECHO off\r\n"${process.execPath}" "${fakePrepCancelJs}" %*\r\n`);
  } else {
    fs.writeFileSync(fakePrepCancelBin, `#!/bin/sh\nexec "${process.execPath}" "${fakePrepCancelJs}" "$@"\n`);
    fs.chmodSync(fakePrepCancelBin, 0o755);
  }

  const prepCancelLogPath = path.join(tmpHome, "fake-cline-prep-cancel.log");
  const prepCancelProc = spawn(process.execPath, clineManifest.runtime.args, {
    cwd: clinePluginDir,
    env: {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CLINE_DATA_DIR: clineDataDir,
      CLINE_BINARY: fakePrepCancelBin,
      FAKE_CLINE_LOG: prepCancelLogPath,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const prepCancelRl = readline.createInterface({ input: prepCancelProc.stdout, crlfDelay: Infinity });
  const prepCancelPending = new Map();
  let prepCancelNextId = 1;
  let onSetModeHeld = null;
  prepCancelRl.on("line", (line) => {
    const t = line.trim();
    if (!t.startsWith("{")) return;
    const msg = JSON.parse(t);
    if (msg.id !== undefined && msg.method === undefined && prepCancelPending.has(msg.id)) {
      const p = prepCancelPending.get(msg.id);
      prepCancelPending.delete(msg.id);
      p.resolve(msg);
      return;
    }
    if (
      msg.method === "session/update" &&
      msg.params?.update?.content?.text === "SET_MODE_HELD" &&
      onSetModeHeld
    ) {
      const cb = onSetModeHeld;
      onSetModeHeld = null;
      cb();
    }
  });
  const prepCancelRpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = prepCancelNextId++;
      prepCancelPending.set(id, { resolve });
      prepCancelProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const readPrepCancelLog = () =>
    fs
      .readFileSync(prepCancelLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));

  try {
    const prepNew = await prepCancelRpc("session/new", { cwd: "/tmp/cline-prep-cancel" });
    assert.equal(prepNew.result?.sessionId, "cline_prep_1");

    const setModeHeld = new Promise((resolve) => {
      onSetModeHeld = resolve;
    });
    const cancelledPromptPromise = prepCancelRpc("session/prompt", {
      sessionId: "cline_prep_1",
      _meta: { mode: "plan" },
      prompt: [{ type: "text", text: "cancelled during prep" }],
    });
    await setModeHeld;

    prepCancelProc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "cline_prep_1" },
      }) + "\n",
    );

    const cancelledPromptResp = await cancelledPromptPromise;
    assert.equal(cancelledPromptResp.error, undefined);
    assert.equal(cancelledPromptResp.result?.stopReason, "cancelled");

    const afterCancelEvents = readPrepCancelLog();
    assert.ok(
      afterCancelEvents.some((e) => e.method === "session/set_mode" && e.sessionId === "prep_1" && e.modeId === "plan"),
      "preparation session/set_mode should have reached child",
    );
    assert.ok(
      afterCancelEvents.some((e) => e.method === "session/cancel" && e.sessionId === "prep_1"),
      "session/cancel notification should have reached child",
    );
    assert.equal(
      afterCancelEvents.filter((e) => e.method === "session/prompt").length,
      0,
      "cancelled turn during preparation must dispatch 0 session/prompt calls to child",
    );

    const nextTurnResp = await prepCancelRpc("session/prompt", {
      sessionId: "cline_prep_1",
      prompt: [{ type: "text", text: "next turn after prep cancel" }],
    });
    assert.equal(nextTurnResp.error, undefined);
    assert.equal(nextTurnResp.result?.stopReason, "end_turn");

    const afterNextTurnEvents = readPrepCancelLog();
    const promptEvents = afterNextTurnEvents.filter((e) => e.method === "session/prompt");
    assert.equal(promptEvents.length, 1, "subsequent turn after prep cancel should dispatch exactly 1 prompt");
    assert.equal(promptEvents[0].text, "next turn after prep cancel");
  } finally {
    prepCancelProc.kill();
  }

  // 5g. Hardened probe, exit diagnostics, and configurable timeout regressions
  {
    const missingBinPath = path.join(fakeClineDir, "does-not-exist-cline");
    const [probeMissingOverride] = await callAdapter(
      clinePluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CLINE_BINARY: missingBinPath,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(probeMissingOverride.available, false);
    assert.equal(probeMissingOverride.binary_path, null);
    assert.match(String(probeMissingOverride.error || ""), /CLINE_BINARY/);
    assert.match(String(probeMissingOverride.error || ""), /does not exist/i);
    assert.ok(String(probeMissingOverride.error || "").includes(missingBinPath));

    const [probeDirOverride] = await callAdapter(
      clinePluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CLINE_BINARY: fakeClineDir,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(probeDirOverride.available, false);
    assert.equal(probeDirOverride.binary_path, null);
    assert.match(String(probeDirOverride.error || ""), /CLINE_BINARY/);
    assert.match(String(probeDirOverride.error || ""), /directory/i);
    assert.ok(String(probeDirOverride.error || "").includes(fakeClineDir));

    // Non-numeric / non-positive CLINE_PROBE_TIMEOUT_MS falls back to default
    const [probeInvalidTimeout] = await callAdapter(
      clinePluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CLINE_BINARY: fakeClineBin,
        CLINE_PROBE_TIMEOUT_MS: "invalid",
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(probeInvalidTimeout.available, true);
    assert.equal(probeInvalidTimeout.version, "3.0.77");

    // 0644 non-executable CLINE_BINARY: probe fails cleanly and session/new returns EACCES without crashing adapter
    if (process.platform !== "win32") {
      const nonExecBin = path.join(fakeClineDir, "cline-nonexec");
      fs.writeFileSync(nonExecBin, "#!/bin/sh\necho 3.0.77\n");
      fs.chmodSync(nonExecBin, 0o644);

      const [probeNonExec] = await callAdapter(
        clinePluginDir,
        {
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          CLINE_BINARY: nonExecBin,
        },
        [["agenthub/probe", {}]],
      );
      assert.equal(probeNonExec.available, false);
      assert.equal(probeNonExec.version, null);
      assert.match(String(probeNonExec.error || ""), /permission error.*EACCES/i);

      const nonExecHarness = spawnInitAdapter({ CLINE_BINARY: nonExecBin });
      let adapterExited = false;
      nonExecHarness.proc.on("exit", () => {
        adapterExited = true;
      });
      try {
        const spawnErrResp = await nonExecHarness.rpc("session/new", { cwd: "/tmp/cline-nonexec" });
        assert.equal(spawnErrResp.error?.code, -32000);
        assert.match(String(spawnErrResp.error?.message || ""), /permission denied.*EACCES/i);
        assert.equal(adapterExited, false, "adapter must stay alive after child EACCES spawn error");
        const followUpInit = await nonExecHarness.rpc("initialize", { protocolVersion: "1.0" });
        assert.equal(followUpInit.error, undefined);
        assert.equal(followUpInit.result?.protocolVersion, "1.0");
      } finally {
        nonExecHarness.proc.kill();
      }
    }

    // Exit-2 probe and sanitized child exit diagnostics (no raw stderr leakage)
    const exit2Js = path.join(fakeClineDir, "fake-cline-exit2.mjs");
    fs.writeFileSync(
      exit2Js,
      [
        'const argv = process.argv.slice(2);',
        'if (argv.includes("--version")) {',
        '  process.stderr.write("SECRET_PROBE_STDERR_CANARY_991: invalid api key\\n");',
        '  process.exit(2);',
        '}',
        'process.stderr.write("SECRET_CHILD_STDERR_CANARY_772: authentication required\\n");',
        'process.exit(2);',
        '',
      ].join("\n"),
    );
    const exit2Bin =
      process.platform === "win32"
        ? path.join(fakeClineDir, "cline-exit2.cmd")
        : path.join(fakeClineDir, "cline-exit2");
    if (process.platform === "win32") {
      fs.writeFileSync(exit2Bin, `@ECHO off\r\n"${process.execPath}" "${exit2Js}" %*\r\n`);
    } else {
      fs.writeFileSync(exit2Bin, `#!/bin/sh\nexec "${process.execPath}" "${exit2Js}" "$@"\n`);
      fs.chmodSync(exit2Bin, 0o755);
    }

    const [probeExit2] = await callAdapter(
      clinePluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CLINE_BINARY: exit2Bin,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(probeExit2.available, false);
    assert.equal(probeExit2.version, null);
    assert.match(String(probeExit2.error || ""), /exited with code 2.*authentication error/i);
    assert.ok(
      !String(probeExit2.error || "").includes("SECRET_PROBE_STDERR_CANARY_991"),
      "probe error must not leak raw stderr",
    );

    const exit2Resps = await callAdapterRaw(
      clinePluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CLINE_DATA_DIR: clineDataDir,
        CLINE_BINARY: exit2Bin,
      },
      [["session/new", { cwd: "/tmp/cline-exit2" }]],
    );
    assert.equal(exit2Resps[0].error?.code, -32000);
    assert.match(String(exit2Resps[0].error?.message || ""), /exited with code 2.*authentication error/i);
    assert.ok(
      !String(exit2Resps[0].error?.message || "").includes("SECRET_CHILD_STDERR_CANARY_772"),
      "child exit error must not leak raw stderr",
    );
    assert.ok(
      !String(exit2Resps[0].error?.message || "").includes("cline_acp_exited"),
      "child exit error must not return bare cline_acp_exited",
    );

    // CLINE_PROBE_TIMEOUT_MS
    const slowProbeJs = path.join(fakeClineDir, "fake-cline-slow-probe.mjs");
    fs.writeFileSync(slowProbeJs, 'process.on("SIGTERM", () => {}); setTimeout(() => { process.stdout.write("3.0.77\\n"); }, 5000);\n');
    const slowProbeBin =
      process.platform === "win32"
        ? path.join(fakeClineDir, "cline-slow-probe.cmd")
        : path.join(fakeClineDir, "cline-slow-probe");
    if (process.platform === "win32") {
      fs.writeFileSync(slowProbeBin, `@ECHO off\r\n"${process.execPath}" "${slowProbeJs}" %*\r\n`);
    } else {
      fs.writeFileSync(slowProbeBin, `#!/bin/sh\nexec "${process.execPath}" "${slowProbeJs}" "$@"\n`);
      fs.chmodSync(slowProbeBin, 0o755);
    }

    const probeStartedAt = Date.now();
    const [probeTimeout] = await callAdapter(
      clinePluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CLINE_BINARY: slowProbeBin,
        CLINE_PROBE_TIMEOUT_MS: "200",
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(probeTimeout.available, false);
    assert.equal(probeTimeout.version, null);
    assert.match(String(probeTimeout.error || ""), /timed out.*probe timeout/i);
    assert.ok(Date.now() - probeStartedAt < 4500, "a probe ignoring SIGTERM must not block until its 5s sleep completes");

    // CLINE_REQUEST_TIMEOUT_MS with stalled-child termination and fresh-child recovery
    const reqTimeoutStatePath = path.join(fakeClineDir, "req-timeout-count.txt");
    const reqTimeoutJs = path.join(fakeClineDir, "fake-cline-req-timeout.mjs");
    fs.writeFileSync(
      reqTimeoutJs,
      [
        'import fs from "node:fs";',
        'import readline from "node:readline";',
        'const statePath = process.env.FAKE_CLINE_STATE;',
        'const count = fs.existsSync(statePath) ? Number(fs.readFileSync(statePath, "utf8").trim() || "0") : 0;',
        'fs.writeFileSync(statePath, String(count + 1));',
        'if (count === 0) { process.on("SIGTERM", () => {}); fs.writeFileSync(statePath + ".pid", String(process.pid)); }',
        'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'rl.on("line", (line) => {',
        '  const trimmed = line.trim();',
        '  if (!trimmed.startsWith("{")) return;',
        '  const msg = JSON.parse(trimmed);',
        '  if (count === 0) return;',
        '  if (msg.method === "initialize") {',
        '    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0" } });',
        '  } else if (msg.method === "session/new") {',
        '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "recovered_1" } });',
        '  }',
        '});',
        '',
      ].join("\n"),
    );
    const reqTimeoutBin =
      process.platform === "win32"
        ? path.join(fakeClineDir, "cline-req-timeout.cmd")
        : path.join(fakeClineDir, "cline-req-timeout");
    if (process.platform === "win32") {
      fs.writeFileSync(reqTimeoutBin, `@ECHO off\r\n"${process.execPath}" "${reqTimeoutJs}" %*\r\n`);
    } else {
      fs.writeFileSync(reqTimeoutBin, `#!/bin/sh\nexec "${process.execPath}" "${reqTimeoutJs}" "$@"\n`);
      fs.chmodSync(reqTimeoutBin, 0o755);
    }

    const reqTimeoutHarness = spawnInitAdapter({
      CLINE_BINARY: reqTimeoutBin,
      CLINE_REQUEST_TIMEOUT_MS: "500",
      FAKE_CLINE_STATE: reqTimeoutStatePath,
    });
    try {
      const firstResp = await reqTimeoutHarness.rpc("session/new", { cwd: "/tmp/cline-req-to-1" });
      assert.equal(firstResp.error?.code, -32000);
      assert.match(String(firstResp.error?.message || ""), /timed out/i);

      const recoveredResp = await reqTimeoutHarness.rpc("session/new", { cwd: "/tmp/cline-req-to-2" });
      assert.equal(recoveredResp.error, undefined, `recovery session/new failed: ${recoveredResp.error?.message}`);
      assert.equal(recoveredResp.result?.sessionId, "cline_recovered_1");
      const stalledPid = Number(fs.readFileSync(`${reqTimeoutStatePath}.pid`, "utf8"));
      assert.throws(() => process.kill(stalledPid, 0), { code: "ESRCH" });
    } finally {
      reqTimeoutHarness.proc.kill();
    }
    assert.equal(fs.readFileSync(reqTimeoutStatePath, "utf8").trim(), "2", "stalled child must be replaced on next request");

    // CLINE_PROMPT_TIMEOUT_MS sends best-effort session/cancel for native sessionId
    const promptTimeoutLogPath = path.join(fakeClineDir, "prompt-timeout-events.jsonl");
    const promptTimeoutJs = path.join(fakeClineDir, "fake-cline-prompt-timeout.mjs");
    fs.writeFileSync(
      promptTimeoutJs,
      [
        'import fs from "node:fs";',
        'import readline from "node:readline";',
        'const logPath = process.env.FAKE_CLINE_LOG;',
        'const log = (obj) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(obj) + "\\n"); };',
        'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'rl.on("line", (line) => {',
        '  const trimmed = line.trim();',
        '  if (!trimmed.startsWith("{")) return;',
        '  const msg = JSON.parse(trimmed);',
        '  log({ event: "rpc", method: msg.method, sessionId: msg.params?.sessionId ?? null });',
        '  if (msg.method === "initialize") {',
        '    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0" } });',
        '  } else if (msg.method === "session/new") {',
        '    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "prompt_to_1" } });',
        '  }',
        '});',
        '',
      ].join("\n"),
    );
    const promptTimeoutBin =
      process.platform === "win32"
        ? path.join(fakeClineDir, "cline-prompt-timeout.cmd")
        : path.join(fakeClineDir, "cline-prompt-timeout");
    if (process.platform === "win32") {
      fs.writeFileSync(promptTimeoutBin, `@ECHO off\r\n"${process.execPath}" "${promptTimeoutJs}" %*\r\n`);
    } else {
      fs.writeFileSync(promptTimeoutBin, `#!/bin/sh\nexec "${process.execPath}" "${promptTimeoutJs}" "$@"\n`);
      fs.chmodSync(promptTimeoutBin, 0o755);
    }

    const promptTimeoutHarness = spawnInitAdapter({
      CLINE_BINARY: promptTimeoutBin,
      CLINE_PROMPT_TIMEOUT_MS: "250",
      FAKE_CLINE_LOG: promptTimeoutLogPath,
    });
    try {
      const newRes = await promptTimeoutHarness.rpc("session/new", { cwd: "/tmp/cline-prompt-to" });
      assert.equal(newRes.result?.sessionId, "cline_prompt_to_1");

      const promptRes = await promptTimeoutHarness.rpc("session/prompt", {
        sessionId: "cline_prompt_to_1",
        prompt: [{ type: "text", text: "hang forever" }],
      });
      assert.equal(promptRes.error?.code, -32000);
      assert.match(String(promptRes.error?.message || ""), /session\/prompt.*timed out/i);

      let cancelLogged = false;
      for (let i = 0; i < 20; i++) {
        if (fs.existsSync(promptTimeoutLogPath)) {
          const logged = fs
            .readFileSync(promptTimeoutLogPath, "utf8")
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .map((l) => JSON.parse(l));
          if (logged.some((e) => e.method === "session/cancel" && e.sessionId === "prompt_to_1")) {
            cancelLogged = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(cancelLogged, "session/prompt timeout must send session/cancel with native sessionId");
    } finally {
      promptTimeoutHarness.proc.kill();
    }
  }
  console.log("PASS: cline_cli ACP plugin fixture, security, and fake-CLI tests");
  }
}
