import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter }) {
  // 4. Kiro CLI V3 ACP isolated fake-CLI tests
  const kiroEntry = registry.plugins.find((p) => p.id === "kiro_cli");
  assert.ok(kiroEntry, "kiro_cli missing from registry.json");
  assert.equal(kiroEntry.session_prefix, "kiro_");
  assert.equal(kiroEntry.runtime?.protocol, "acp");
  assert.equal(kiroEntry.runtime?.transport, "stdio");
  assert.ok(kiroEntry.aliases?.includes("kiro") && kiroEntry.aliases?.includes("kiro-cli"));

  const {
    FORBIDDEN_V2_FLAGS,
    inspectKiroBinary,
    discoverKiroBinary,
    resolveSpawnSpec: resolveKiroSpawn,
  } = await import(
    pathToFileURL(path.join(rootDir, "plugins/kiro-cli/adapter.mjs")).href
  );

  // 4a. Missing binary probe & graceful metadata fallback
  const [kMissInit, kMissProbe, kMissDisc, kMissModels, kMissHist] = await callAdapter(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      KIRO_BINARY: path.join(tmpHome, "nonexistent-kiro-cli"),
    },
    [
      ["initialize", { protocolVersion: 1 }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "kiro_missing_1" }],
    ],
  );
  assert.equal(kMissInit.protocolVersion, 1);
  assert.equal(kMissProbe.available, false);
  assert.equal(kMissProbe.installed, false);
  assert.equal(kMissProbe.binary_path, null);
  assert.equal(kMissProbe.version, null);
  assert.ok(kMissProbe.error);
  assert.deepEqual(kMissDisc.sessions, []);
  assert.deepEqual(kMissModels.models, []);
  assert.deepEqual(kMissHist.items, []);
  console.log("PASS: kiro_cli missing binary probe & graceful fallback test");

  // Create isolated fake kiro-cli script for E2E V3 ACP tests
  const fakeKiroScript = path.join(tmpHome, "fake-kiro-cli.mjs");
  const fakeKiroLogPath = path.join(tmpHome, "fake-kiro-argv.json");
  fs.writeFileSync(
    fakeKiroScript,
    fs.readFileSync(new URL("./fixtures/kiro-cli.mjs", import.meta.url), "utf8"),
    "utf8",
  );
  let fakeKiroBin = fakeKiroScript;
  if (process.platform === "win32") {
    fakeKiroBin = path.join(tmpHome, "fake-kiro-cli.cmd");
    fs.writeFileSync(
      fakeKiroBin,
      `@echo off\r\n"${process.execPath}" "${fakeKiroScript}" %*\r\n`,
      "utf8",
    );
  } else {
    fs.chmodSync(fakeKiroScript, 0o755);
  }

  // 4b. Present binary probe, V3 capability negotiation, trusted workspace flag, & metadata RPCs
  const [kInit, kProbe, kDisc, kModels, kHist] = await callAdapter(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      KIRO_WORKSPACE_TRUST: "trusted",
      FAKE_KIRO_LOG: fakeKiroLogPath,
      FAKE_KIRO_MODE: "v3",
    },
    [
      ["initialize", { protocolVersion: 1 }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "kiro_sess_v3_alpha", cwd: "/tmp/kiro-proj" }],
    ],
  );
  assert.equal(kInit.agentInfo.version, "3.14.0");
  assert.equal(kInit.agentCapabilities.loadSession, true);
  assert.deepEqual(kInit.agentCapabilities._meta.kiro.extensionMethods, [
    "kiro.dev/commands/execute",
    "kiro.dev/metadata",
  ]);
  assert.equal(kInit.agentCapabilities._meta.kiro.workspaceTrust, "trusted");
  assert.equal(kProbe.available, true);
  assert.equal(kProbe.installed, true);
  assert.match(kProbe.version, /3\.14\.0/);
  assert.equal(kDisc.sessions.length, 1);
  assert.equal(kDisc.sessions[0].id, "kiro_sess_v3_alpha");
  assert.equal(kModels.models.length, 2);
  assert.equal(kModels.models[1].id, "claude-sonnet-4");
  assert.equal(kHist.items.length, 4);
  assert.equal(kHist.items[0].type, "userMessage");
  assert.equal(kHist.items[0].text, "hello kiro");
  assert.equal(kHist.items[1].type, "thinking");
  assert.equal(kHist.items[2].type, "commandExecution");
  assert.equal(kHist.items[3].type, "agentMessage");
  assert.equal(kHist.items[3].text, "hi from v3");

  const trustedArgvLog = JSON.parse(fs.readFileSync(fakeKiroLogPath, "utf8"));
  assert.deepEqual(trustedArgvLog.argv, [
    "acp",
    "--agent-engine=v3",
    "--workspace-trust=trusted",
  ]);
  for (const forbidden of FORBIDDEN_V2_FLAGS) {
    assert.ok(
      !trustedArgvLog.argv.some((a) => a === forbidden || a.startsWith(`${forbidden}=`)),
      `Forbidden V2 flag found in argv: ${forbidden}`,
    );
  }
  console.log("PASS: kiro_cli V3 capability negotiation, trusted flag & metadata RPC tests");

  // 4c. V2 rejection test (protocolVersion: 1 alone must not be treated as V3)
  const [, kV2New] = await callAdapterRaw(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      FAKE_KIRO_MODE: "v2",
    },
    [
      ["initialize", { protocolVersion: 1 }],
      ["session/new", { cwd: tmpHome, mcpServers: [] }],
    ],
  );
  assert.ok(kV2New.error, "V2 binary should be rejected on session/new");
  assert.match(kV2New.error.message, /V3/i);
  console.log("PASS: kiro_cli V2-only binary rejection test");

  // 4d. Untrusted workspace flag & -32602 + workspace-trust: stderr mapping (without leaking unrelated stderr)
  const untrustedCanary = "CANARY_UNTRUSTED_SECRET_9481";
  const [, kUntrustedNew] = await callAdapterRaw(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      KIRO_WORKSPACE_TRUST: "untrusted",
      FAKE_KIRO_LOG: fakeKiroLogPath,
      FAKE_KIRO_MODE: "untrusted_reject",
      FAKE_KIRO_STDERR_CANARY: untrustedCanary,
    },
    [
      ["initialize", { protocolVersion: 1 }],
      ["session/new", { cwd: tmpHome, mcpServers: [] }],
    ],
  );
  const untrustedArgvLog = JSON.parse(fs.readFileSync(fakeKiroLogPath, "utf8"));
  assert.deepEqual(untrustedArgvLog.argv, [
    "acp",
    "--agent-engine=v3",
    "--workspace-trust=untrusted",
  ]);
  assert.equal(kUntrustedNew.error?.code, -32602);
  assert.equal(kUntrustedNew.error?.data?.reason, "workspace_trust_rejected");
  assert.ok(
    kUntrustedNew.error?.data?.diagnostics?.some((d) => /workspace-trust:/i.test(d)),
    "Expected workspace-trust: stderr diagnostic in structured error data",
  );
  assert.ok(
    !JSON.stringify(kUntrustedNew.error).includes(untrustedCanary),
    "Unrelated stderr must not leak into -32602 workspace-trust error",
  );
  console.log("PASS: kiro_cli untrusted workspace & -32602 diagnostic test");

  // 4e. Signed-out graceful metadata fallback
  const [kSignOutDisc, kSignOutModels, kSignOutHist] = await callAdapter(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      FAKE_KIRO_MODE: "signed_out",
    },
    [
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "kiro_sess_v3_alpha" }],
    ],
  );
  assert.deepEqual(kSignOutDisc.sessions, []);
  assert.deepEqual(kSignOutModels.models, []);
  assert.deepEqual(kSignOutHist.items, []);
  console.log("PASS: kiro_cli signed-out metadata fallback test");

  // 4f. Interactive E2E: 2-turn streaming, model selection, permission allow/deny + recovery, cancel + recovery, crash recovery
  async function runInteractiveKiroTests() {
    const pluginDir = path.join(rootDir, "plugins/kiro-cli");
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        KIRO_BINARY: fakeKiroBin,
        KIRO_WORKSPACE_TRUST: "trusted",
        FAKE_KIRO_MODE: "v3",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const updates = [];
    const permissionRequests = [];
    let nextId = 1;
    let permHandler = null;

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
      if (msg.method === "session/update") {
        updates.push(msg.params);
        return;
      }
      if (msg.method === "session/request_permission") {
        permissionRequests.push(msg);
        if (permHandler) {
          const reply = permHandler(msg);
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: reply }) + "\n");
        }
      }
    });

    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const notify = (method, params = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    };

    try {
      const initResp = await rpc("initialize", { protocolVersion: 1 });
      assert.equal(initResp.result.agentInfo.version, "3.14.0");

      // session/new with _meta.model forwarded via _meta.kiro.modelId and session/set_config_option
      const newResp = await rpc("session/new", {
        cwd: tmpHome,
        mcpServers: [{ name: "demo" }],
        _meta: { model: "claude-sonnet-4" },
      });
      assert.ok(newResp.result?.sessionId?.startsWith("kiro_"));
      assert.equal(newResp.result._meta?.kiro?.receivedModelId, "claude-sonnet-4");
      assert.equal(newResp.result.configOptions?.[0]?.currentValue, "claude-sonnet-4");
      const sid = newResp.result.sessionId;

      // Turn 1 streaming (must ignore synthetic TurnEnd and settle on JSON-RPC response)
      updates.length = 0;
      const t1 = await rpc("session/prompt", { sessionId: sid, prompt: [{ text: "first prompt" }] });
      assert.equal(t1.result?.stopReason, "end_turn");
      assert.equal(t1.result?.turn, 1);
      assert.equal(t1.result?.setConfigCallsCount, 1);
      const t1Text = updates.map((u) => u.update?.content?.text || "").join("");
      assert.equal(t1Text, "turn-1-part1:first prompt");
      assert.ok(updates.every((u) => u.sessionId === sid));

      // Turn 2 streaming on same session
      updates.length = 0;
      const t2 = await rpc("session/prompt", { sessionId: sid, prompt: [{ text: "second prompt" }] });
      assert.equal(t2.result?.stopReason, "end_turn");
      assert.equal(t2.result?.turn, 2);
      const t2Text = updates.map((u) => u.update?.content?.text || "").join("");
      assert.equal(t2Text, "turn-2-part1:second prompt");

      // Permission allow (exact options[] preservation)
      permissionRequests.length = 0;
      permHandler = (req) => {
        assert.deepEqual(
          req.params.options.map((o) => o.optionId),
          ["allow_once", "allow_always", "reject_once", "reject_always"],
        );
        assert.equal(req.params.sessionId, sid);
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      };
      const allowResp = await rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "TRIGGER_PERM_ALLOW" }],
      });
      assert.equal(permissionRequests.length, 1);
      assert.equal(allowResp.result?.permissionOutcome, "allow_once");

      // Permission deny + post-denial recovery
      updates.length = 0;
      permissionRequests.length = 0;
      permHandler = () => ({ outcome: { outcome: "selected", optionId: "reject_once" } });
      const denyResp = await rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "TRIGGER_PERM_DENY" }],
      });
      assert.equal(denyResp.result?.permissionOutcome, "reject_once");
      assert.ok(
        updates.some(
          (u) =>
            u.update?.sessionUpdate === "tool_call_update" &&
            u.update?._meta?.kiro?.failureReason === "denied",
        ),
        "Expected tool_call_update with _meta.kiro.failureReason === 'denied'",
      );
      const postDenyResp = await rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "after deny" }],
      });
      assert.equal(postDenyResp.result?.stopReason, "end_turn");
      assert.equal(postDenyResp.result?.turn, 3);

      // session/cancel + post-cancel recovery
      updates.length = 0;
      const cancelPromptPromise = rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "TRIGGER_CANCEL" }],
      });
      await new Promise((r) => setTimeout(r, 40));
      notify("session/cancel", { sessionId: sid });
      const cancelResp = await cancelPromptPromise;
      assert.equal(cancelResp.result?.stopReason, "cancelled");
      assert.ok(
        updates.some(
          (u) =>
            u.update?.sessionUpdate === "tool_call_update" &&
            u.update?._meta?.kiro?.failureReason === "cancelled",
        ),
        "Expected tool_call_update with _meta.kiro.failureReason === 'cancelled'",
      );
      const postCancelResp = await rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "after cancel" }],
      });
      assert.equal(postCancelResp.result?.stopReason, "end_turn");
      assert.equal(postCancelResp.result?.turn, 4);

      // session/load re-sends cwd & mcpServers and emits replayed updates
      updates.length = 0;
      const loadResp = await rpc("session/load", {
        sessionId: sid,
        cwd: tmpHome,
        mcpServers: [{ name: "demo" }],
      });
      assert.equal(loadResp.result?.sessionId, sid);
      assert.equal(loadResp.result?.cwd, tmpHome);
      assert.equal(loadResp.result?.mcpServersCount, 1);
      assert.ok(updates.length >= 4);

      // Unexpected child exit cleanup & respawn recovery
      const crashResp = await rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "TRIGGER_CRASH" }],
      });
      assert.ok(crashResp.error, "Expected error when child exits unexpectedly");
      const respawnNew = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
      assert.ok(respawnNew.result?.sessionId?.startsWith("kiro_"));
      const respawnPrompt = await rpc("session/prompt", {
        sessionId: respawnNew.result.sessionId,
        prompt: [{ text: "recovered" }],
      });
      assert.equal(respawnPrompt.result?.stopReason, "end_turn");
    } finally {
      child.kill();
    }
  }
  await runInteractiveKiroTests();
  console.log("PASS: kiro_cli 2-turn streaming, permission allow/deny, cancel & crash recovery tests");

  // 4g. Concurrent agenthub/history for same session (coalescing & per-session serialization, zero leaked session/update)
  async function runConcurrentKiroHistoryTests() {
    const pluginDir = path.join(rootDir, "plugins/kiro-cli");
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        KIRO_BINARY: fakeKiroBin,
        KIRO_WORKSPACE_TRUST: "trusted",
        FAKE_KIRO_MODE: "v3",
        FAKE_KIRO_LOAD_DELAY_MS: "60",
        FAKE_KIRO_SINGLE_HISTORY_ITEM: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const leakedUpdates = [];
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
      if (msg.method === "session/update") {
        leakedUpdates.push(msg.params);
      }
    });

    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      await rpc("initialize", { protocolVersion: 1 });

      // Concurrent identical requests (same sessionId & same cwd) — coalesced in-flight load
      const [sameA, sameB] = await Promise.all([
        rpc("agenthub/history", { sessionId: "kiro_sess_v3_alpha", cwd: "/tmp/kiro-proj" }),
        rpc("agenthub/history", { sessionId: "kiro_sess_v3_alpha", cwd: "/tmp/kiro-proj" }),
      ]);
      assert.equal(sameA.result?.items?.length, 1);
      assert.equal(sameB.result?.items?.length, 1);
      assert.equal(sameA.result.items[0].text, "delayed history item");
      assert.equal(sameB.result.items[0].text, "delayed history item");
      assert.equal(leakedUpdates.length, 0, "No replay notifications should leak as live session/update");

      // Concurrent requests for same sessionId with different cwd — serialized per session
      const [diffA, diffB] = await Promise.all([
        rpc("agenthub/history", { sessionId: "kiro_sess_v3_alpha", cwd: "/tmp/kiro-proj-a" }),
        rpc("agenthub/history", { sessionId: "kiro_sess_v3_alpha", cwd: "/tmp/kiro-proj-b" }),
      ]);
      assert.equal(diffA.result?.items?.length, 1);
      assert.equal(diffB.result?.items?.length, 1);
      assert.equal(diffA.result.items[0].text, "delayed history item");
      assert.equal(diffB.result.items[0].text, "delayed history item");
      assert.equal(leakedUpdates.length, 0, "No replay notifications should leak when loads serialize");
    } finally {
      child.kill();
    }
  }
  await runConcurrentKiroHistoryTests();
  console.log("PASS: kiro_cli concurrent agenthub/history isolation & zero-leak tests");

  // 4h. Concurrent session/prompt & agenthub/history mutual exclusion (both orders, cross-session concurrency, non-blocking cancel & approval)
  async function runConcurrentPromptAndHistoryTests() {
    const pluginDir = path.join(rootDir, "plugins/kiro-cli");
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        KIRO_BINARY: fakeKiroBin,
        KIRO_WORKSPACE_TRUST: "trusted",
        FAKE_KIRO_MODE: "v3",
        FAKE_KIRO_PROMPT_DELAY_MS: "70",
        FAKE_KIRO_LOAD_DELAY_MS: "180",
        FAKE_KIRO_HISTORY_TEXT: "PAST",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const liveUpdates = [];
    let nextId = 1;
    let permHandler = null;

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
      if (msg.method === "session/update") {
        liveUpdates.push(msg.params);
        return;
      }
      if (msg.method === "session/request_permission" && permHandler) {
        const reply = permHandler(msg);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: reply }) + "\n");
      }
    });

    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const notify = (method, params = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    };

    try {
      await rpc("initialize", { protocolVersion: 1 });
      const newA = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
      const newB = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
      const sidA = newA.result.sessionId;
      const sidB = newB.result.sessionId;

      // Order 1: session/prompt first, then agenthub/history concurrently on same session
      liveUpdates.length = 0;
      const [promptRes1, histRes1] = await Promise.all([
        rpc("session/prompt", { sessionId: sidA, prompt: [{ text: "TRIGGER_DELAYED_LIVE" }] }),
        rpc("agenthub/history", { sessionId: sidA, cwd: tmpHome }),
      ]);
      assert.equal(promptRes1.result?.stopReason, "end_turn");
      assert.equal(liveUpdates.length, 1, "Order 1: host must receive exactly 1 live session/update");
      assert.equal(liveUpdates[0].sessionId, sidA);
      assert.equal(liveUpdates[0].update?.content?.text, "LIVE");
      assert.equal(histRes1.result?.items?.length, 1, "Order 1: history must contain only PAST");
      assert.equal(histRes1.result.items[0].type, "userMessage");
      assert.equal(histRes1.result.items[0].text, "PAST");

      // Order 2: agenthub/history first, then session/prompt concurrently on same session
      liveUpdates.length = 0;
      const [histRes2, promptRes2] = await Promise.all([
        rpc("agenthub/history", { sessionId: sidA, cwd: tmpHome }),
        rpc("session/prompt", { sessionId: sidA, prompt: [{ text: "TRIGGER_DELAYED_LIVE" }] }),
      ]);
      assert.equal(promptRes2.result?.stopReason, "end_turn");
      assert.equal(liveUpdates.length, 1, "Order 2: host must receive exactly 1 live session/update");
      assert.equal(liveUpdates[0].sessionId, sidA);
      assert.equal(liveUpdates[0].update?.content?.text, "LIVE");
      assert.equal(histRes2.result?.items?.length, 1, "Order 2: history must contain only PAST");
      assert.equal(histRes2.result.items[0].type, "userMessage");
      assert.equal(histRes2.result.items[0].text, "PAST");

      // Cross-session concurrency: sidB prompt (70ms) must not be blocked by sidA history (180ms)
      liveUpdates.length = 0;
      const completionOrder = [];
      const [crossHistA, crossPromptB] = await Promise.all([
        rpc("agenthub/history", { sessionId: sidA, cwd: tmpHome }).then((r) => {
          completionOrder.push("sidA_history");
          return r;
        }),
        rpc("session/prompt", { sessionId: sidB, prompt: [{ text: "TRIGGER_DELAYED_LIVE" }] }).then((r) => {
          completionOrder.push("sidB_prompt");
          return r;
        }),
      ]);
      assert.equal(crossPromptB.result?.stopReason, "end_turn");
      assert.equal(completionOrder[0], "sidB_prompt", "Different session prompt should complete concurrently before sidA history");
      assert.equal(liveUpdates.length, 1);
      assert.equal(liveUpdates[0].sessionId, sidB);
      assert.equal(liveUpdates[0].update?.content?.text, "LIVE");
      assert.equal(crossHistA.result?.items?.length, 1);
      assert.equal(crossHistA.result.items[0].text, "PAST");

      // Non-blocking permission approval while agenthub/history is queued behind session/prompt
      liveUpdates.length = 0;
      permHandler = () => ({ outcome: { outcome: "selected", optionId: "allow_once" } });
      const [permPromptRes, permHistRes] = await Promise.all([
        rpc("session/prompt", { sessionId: sidA, prompt: [{ text: "TRIGGER_PERM_ALLOW" }] }),
        rpc("agenthub/history", { sessionId: sidA, cwd: tmpHome }),
      ]);
      assert.equal(permPromptRes.result?.permissionOutcome, "allow_once");
      assert.equal(permHistRes.result?.items?.length, 1);
      assert.equal(permHistRes.result.items[0].text, "PAST");
      assert.ok(liveUpdates.every((u) => u.update?.content?.text !== "PAST"));

      // Non-blocking session/cancel while agenthub/history is queued behind session/prompt
      liveUpdates.length = 0;
      const cancelPromptP = rpc("session/prompt", { sessionId: sidA, prompt: [{ text: "TRIGGER_CANCEL" }] });
      const cancelHistP = rpc("agenthub/history", { sessionId: sidA, cwd: tmpHome });
      await new Promise((r) => setTimeout(r, 30));
      notify("session/cancel", { sessionId: sidA });
      const [cancelPromptRes, cancelHistRes] = await Promise.all([cancelPromptP, cancelHistP]);
      assert.equal(cancelPromptRes.result?.stopReason, "cancelled");
      assert.equal(cancelHistRes.result?.items?.length, 1);
      assert.equal(cancelHistRes.result.items[0].text, "PAST");
      assert.ok(liveUpdates.some((u) => u.update?._meta?.kiro?.failureReason === "cancelled"));
      assert.ok(liveUpdates.every((u) => u.update?.content?.text !== "PAST"));
    } finally {
      child.kill();
    }
  }
  await runConcurrentPromptAndHistoryTests();
  console.log("PASS: kiro_cli concurrent prompt & history mutual exclusion, cross-session & non-blocking cancel/approval tests");

  // 4i. Cancelling a session/prompt queued behind agenthub/history must settle as cancelled with 0 child prompt calls, and subsequent prompts must succeed
  async function runQueuedPromptCancelBehindHistoryTests() {
    const pluginDir = path.join(rootDir, "plugins/kiro-cli");
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const eventsLogPath = path.join(tmpHome, "fake-kiro-queued-cancel-events.ndjson");
    if (fs.existsSync(eventsLogPath)) fs.unlinkSync(eventsLogPath);

    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        KIRO_BINARY: fakeKiroBin,
        KIRO_WORKSPACE_TRUST: "trusted",
        FAKE_KIRO_MODE: "v3",
        FAKE_KIRO_LOAD_DELAY_MS: "180",
        FAKE_KIRO_PROMPT_DELAY_MS: "40",
        FAKE_KIRO_HISTORY_TEXT: "PAST",
        FAKE_KIRO_EVENTS_LOG: eventsLogPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const liveUpdates = [];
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
      if (msg.method === "session/update") {
        liveUpdates.push(msg.params);
      }
    });

    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const readEvents = () => {
      if (!fs.existsSync(eventsLogPath)) return [];
      return fs
        .readFileSync(eventsLogPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    };

    try {
      await rpc("initialize", { protocolVersion: 1 });
      const newRes = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
      const sid = newRes.result.sessionId;

      // Enqueue agenthub/history (180ms), immediately enqueue session/prompt, then cancel at 35ms
      liveUpdates.length = 0;
      const histP = rpc("agenthub/history", { sessionId: sid, cwd: tmpHome });
      const promptP = rpc("session/prompt", { sessionId: sid, prompt: [{ text: "TRIGGER_DELAYED_LIVE" }] });
      await new Promise((r) => setTimeout(r, 35));
      const cancelRes = await rpc("session/cancel", { sessionId: sid });
      assert.equal(cancelRes.result?.cancelled, true);

      const [histRes, promptRes] = await Promise.all([histP, promptP]);
      assert.equal(promptRes.result?.stopReason, "cancelled");
      assert.equal(histRes.result?.items?.length, 1);
      assert.equal(histRes.result.items[0].text, "PAST");
      assert.equal(liveUpdates.length, 0, "Cancelled queued prompt must not emit live session/update");

      const eventsAfterCancel = readEvents();
      const promptCallsAfterCancel = eventsAfterCancel.filter((e) => e.method === "session/prompt");
      assert.equal(
        promptCallsAfterCancel.length,
        0,
        "Child process must receive 0 session/prompt calls for a cancelled queued prompt",
      );

      // Subsequent new session/prompt on the same session must execute normally
      liveUpdates.length = 0;
      const nextPromptRes = await rpc("session/prompt", {
        sessionId: sid,
        prompt: [{ text: "TRIGGER_DELAYED_LIVE" }],
      });
      assert.equal(nextPromptRes.result?.stopReason, "end_turn");
      assert.equal(liveUpdates.length, 1);
      assert.equal(liveUpdates[0].sessionId, sid);
      assert.equal(liveUpdates[0].update?.content?.text, "LIVE");

      const eventsAfterFollowUp = readEvents();
      const promptCallsAfterFollowUp = eventsAfterFollowUp.filter((e) => e.method === "session/prompt");
      assert.equal(
        promptCallsAfterFollowUp.length,
        1,
        "Child process should receive exactly 1 session/prompt call after follow-up prompt",
      );
    } finally {
      child.kill();
    }
  }
  await runQueuedPromptCancelBehindHistoryTests();
  console.log("PASS: kiro_cli queued prompt cancel behind history (0 child prompt calls & follow-up recovery) tests");

  // 4j. Hardened binary inspection (missing, directory, 0644 EACCES, Windows skip X_OK) & probe failures (crash, timeout, signal, V2)
  const overrideMissing = path.join(tmpHome, "kiro-missing-override");
  const missingPrimary = inspectKiroBinary({ KIRO_BINARY: overrideMissing, PATH: "" });
  assert.equal(missingPrimary.binary, null);
  assert.match(missingPrimary.error, /KIRO_BINARY/);
  assert.match(missingPrimary.error, /does not exist/i);

  const missingSecondary = inspectKiroBinary({ KIRO_CLI_BINARY: overrideMissing, PATH: "" });
  assert.equal(missingSecondary.binary, null);
  assert.match(missingSecondary.error, /KIRO_CLI_BINARY/);
  assert.match(missingSecondary.error, /does not exist/i);
  assert.equal(discoverKiroBinary({ KIRO_CLI_BINARY: overrideMissing, PATH: "" }), null);

  const overrideDir = path.join(tmpHome, "kiro-override-dir");
  fs.mkdirSync(overrideDir, { recursive: true });
  const dirInspect = inspectKiroBinary({ KIRO_BINARY: overrideDir, PATH: "" });
  assert.equal(dirInspect.binary, null);
  assert.match(dirInspect.error, /KIRO_BINARY/);
  assert.match(dirInspect.error, /directory/i);

  const [kDirProbe] = await callAdapter(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      KIRO_BINARY: overrideDir,
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(kDirProbe.available, false);
  assert.equal(kDirProbe.installed, false);
  assert.match(kDirProbe.error, /directory/i);

  const nonExecFile = path.join(tmpHome, "kiro-nonexec-0644");
  fs.writeFileSync(nonExecFile, "#!/bin/sh\necho 'kiro-cli 3.14.0'\n", "utf8");
  fs.chmodSync(nonExecFile, 0o644);
  if (process.platform !== "win32") {
    const eaccesInspect = inspectKiroBinary({ KIRO_BINARY: nonExecFile, PATH: "" });
    assert.equal(eaccesInspect.binary, null);
    assert.match(eaccesInspect.error, /EACCES/);
    const [kEaccesProbe] = await callAdapter(
      path.join(rootDir, "plugins/kiro-cli"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        PATH: "",
        KIRO_BINARY: nonExecFile,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(kEaccesProbe.available, false);
    assert.equal(kEaccesProbe.installed, false);
    assert.match(kEaccesProbe.error, /EACCES/);
  }
  // Windows platform skips POSIX X_OK check and relies on regular-file validation + resolveSpawnSpec
  const winInspect = inspectKiroBinary({ KIRO_BINARY: nonExecFile, PATH: "" }, "win32");
  assert.equal(winInspect.binary, nonExecFile);
  assert.equal(winInspect.error, null);

  // Crashing probe (exit 2 auth error + canary stderr must not leak)
  const probeCanary = "CANARY_PROBE_SECRET_7721";
  const [kCrashAuthProbe] = await callAdapter(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      FAKE_KIRO_VERSION_MODE: "exit_auth",
      FAKE_KIRO_STDERR_CANARY: probeCanary,
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(kCrashAuthProbe.available, false);
  assert.equal(kCrashAuthProbe.installed, true);
  assert.match(kCrashAuthProbe.error, /authentication/i);
  assert.ok(!kCrashAuthProbe.error.includes(probeCanary), "Probe error must not leak raw stderr");

  // Generic exit 1 probe
  const [kCrashGenericProbe] = await callAdapter(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      FAKE_KIRO_VERSION_MODE: "exit_generic",
      FAKE_KIRO_STDERR_CANARY: probeCanary,
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(kCrashGenericProbe.available, false);
  assert.match(kCrashGenericProbe.error, /code 1/i);
  assert.ok(!kCrashGenericProbe.error.includes(probeCanary), "Generic probe error must not leak raw stderr");

  // Timeout probe (ignores SIGTERM, must be SIGKILLed within KIRO_PROBE_TIMEOUT_MS)
  const probeStart = Date.now();
  const [kTimeoutProbe] = await callAdapter(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      KIRO_PROBE_TIMEOUT_MS: "150",
      FAKE_KIRO_VERSION_MODE: "hang",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(kTimeoutProbe.available, false);
  assert.match(kTimeoutProbe.error, /timed out/i);
  assert.ok(Date.now() - probeStart < 5000, "Probe timeout should terminate promptly via SIGKILL");

  // V2 version probe (2.1.0 must report available: false)
  const [kV2Probe] = await callAdapter(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      FAKE_KIRO_VERSION_MODE: "v2",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(kV2Probe.available, false);
  assert.equal(kV2Probe.installed, true);
  assert.match(kV2Probe.version, /2\.1\.0/);
  assert.match(kV2Probe.error, /V3/i);

  const [noisyProbe] = await callAdapter(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      FAKE_KIRO_VERSION_MODE: "noisy",
      FAKE_KIRO_STDERR_CANARY: probeCanary,
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(noisyProbe.available, false);
  assert.equal(noisyProbe.version, null);
  assert.ok(!JSON.stringify(noisyProbe).includes(probeCanary));

  // Invalid timeout env vars fall back to defaults without breaking normal probe
  const [kInvalidTimeoutProbe] = await callAdapter(
    path.join(rootDir, "plugins/kiro-cli"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      KIRO_BINARY: fakeKiroBin,
      KIRO_PROBE_TIMEOUT_MS: "0",
      KIRO_REQUEST_TIMEOUT_MS: "-10",
      KIRO_PROMPT_TIMEOUT_MS: "999999999999",
      FAKE_KIRO_VERSION_MODE: "v3",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(kInvalidTimeoutProbe.available, true);
  assert.match(kInvalidTimeoutProbe.version, /3\.14\.0/);
  console.log("PASS: kiro_cli hardened binary inspection & probe failure/timeout/V2 tests");

  // 4k. Sanitized child exit classification with canary non-leak checks
  async function runExitClassificationTests() {
    const exitCanary = "CANARY_EXIT_SECRET_5519";
    const cases = [
      { trigger: "TRIGGER_EXIT_AUTH", expected: /authentication/i },
      { trigger: "TRIGGER_EXIT_PERMISSION", expected: /permission/i },
      { trigger: "TRIGGER_EXIT_MISSING_DEP", expected: /missing binary or dependency/i },
      { trigger: "TRIGGER_EXIT_NETWORK", expected: /network or rate-limit/i },
      { trigger: "TRIGGER_CRASH", expected: /process exit error/i },
    ];
    for (const c of cases) {
      const [, newResp, promptResp] = await callAdapterRaw(
        path.join(rootDir, "plugins/kiro-cli"),
        {
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          KIRO_BINARY: fakeKiroBin,
          FAKE_KIRO_MODE: "v3",
          FAKE_KIRO_STDERR_CANARY: exitCanary,
        },
        [
          ["initialize", { protocolVersion: 1 }],
          ["session/new", { cwd: tmpHome, mcpServers: [] }],
          ["session/prompt", { sessionId: "kiro_sess_v3_live_1", prompt: [{ text: c.trigger }] }],
        ],
      );
      assert.ok(newResp.result?.sessionId);
      assert.ok(promptResp.error, `Expected error for ${c.trigger}`);
      assert.match(
        promptResp.error.message,
        c.expected,
        `Expected ${c.expected} in error for ${c.trigger}, got: ${promptResp.error.message}`,
      );
      assert.ok(
        !JSON.stringify(promptResp.error).includes(exitCanary),
        `Raw stderr canary leaked for ${c.trigger}`,
      );
    }
  }
  await runExitClassificationTests();
  console.log("PASS: kiro_cli sanitized exit classification & canary non-leak tests");

  // 4l. Control timeout recovery (wedged session/new ignores SIGTERM, force-killed & recovered on next request)
  async function runControlTimeoutRecoveryTest() {
    const stallMarker = path.join(tmpHome, "kiro-stall-new-marker");
    if (fs.existsSync(stallMarker)) fs.unlinkSync(stallMarker);

    const pluginDir = path.join(rootDir, "plugins/kiro-cli");
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        KIRO_BINARY: fakeKiroBin,
        KIRO_REQUEST_TIMEOUT_MS: "180",
        FAKE_KIRO_MODE: "stall_new_once",
        FAKE_KIRO_STALL_MARKER: stallMarker,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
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
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      const initResp = await rpc("initialize", { protocolVersion: 1 });
      assert.equal(initResp.result.agentInfo.version, "3.14.0");

      const firstNew = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
      assert.equal(firstNew.error?.code, -32001);
      assert.match(firstNew.error?.message || "", /timed out/i);

      // Subsequent request must respawn a fresh child and succeed
      const secondNew = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
      assert.ok(secondNew.result?.sessionId?.startsWith("kiro_"));
      const followPrompt = await rpc("session/prompt", {
        sessionId: secondNew.result.sessionId,
        prompt: [{ text: "recovered after control timeout" }],
      });
      assert.equal(followPrompt.result?.stopReason, "end_turn");
    } finally {
      child.kill();
    }
  }
  await runControlTimeoutRecoveryTest();
  console.log("PASS: kiro_cli control timeout SIGKILL & respawn recovery test");

  // 4m. Prompt timeout forwards session/cancel with native sessionId before rejecting
  async function runPromptTimeoutCancelForwardTest() {
    const eventsLogPath = path.join(tmpHome, "fake-kiro-prompt-timeout-events.ndjson");
    if (fs.existsSync(eventsLogPath)) fs.unlinkSync(eventsLogPath);

    const pluginDir = path.join(rootDir, "plugins/kiro-cli");
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        KIRO_BINARY: fakeKiroBin,
        KIRO_PROMPT_TIMEOUT_MS: "150",
        FAKE_KIRO_MODE: "v3",
        FAKE_KIRO_EVENTS_LOG: eventsLogPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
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
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      await rpc("initialize", { protocolVersion: 1 });
      const newResp = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
      const prefixedSid = newResp.result.sessionId;
      const nativeSid = prefixedSid.replace(/^kiro_/, "");

      const timedOutPrompt = await rpc("session/prompt", {
        sessionId: prefixedSid,
        prompt: [{ text: "TRIGGER_STALL_PROMPT" }],
      });
      assert.equal(timedOutPrompt.error?.code, -32001);
      assert.match(timedOutPrompt.error?.message || "", /timed out/i);

      const nextPrompt = await rpc("session/prompt", {
        sessionId: prefixedSid,
        prompt: [{ text: "continue after timeout" }],
      });
      assert.equal(nextPrompt.result?.stopReason, "end_turn");
      const events = fs
        .readFileSync(eventsLogPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      const cancelEvent = events.find((e) => e.method === "session/cancel");
      assert.ok(cancelEvent, "Expected session/cancel to be forwarded on prompt timeout");
      assert.ok(events.some((event) => event.method === "approval_cancelled" && event.sessionId === nativeSid));
      assert.equal(
        cancelEvent.sessionId,
        nativeSid,
        "Forwarded session/cancel must use the native sessionId",
      );
    } finally {
      child.kill();
    }
  }
  await runPromptTimeoutCancelForwardTest();
  console.log("PASS: kiro_cli prompt timeout session/cancel forwarding test");
}
