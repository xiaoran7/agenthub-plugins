import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw }) {
  // 4. Factory Droid isolated fake-CLI fixture tests
  const droidEntry = registry.plugins.find((p) => p.id === "factory_droid");
  assert.ok(droidEntry, "Missing factory_droid entry in registry.json");
  assert.equal(droidEntry.session_prefix, "droid_");
  assert.deepEqual(droidEntry.aliases, ["droid", "factory"]);
  assert.equal(droidEntry.runtime?.transport, "acp_stdio");
  assert.deepEqual(droidEntry.capabilities, {
    discover: false,
    launch: true,
    resume: true,
    models: true,
    history: false,
    approvals: true,
  });

  const factoryHome = path.join(tmpHome, ".factory");
  fs.mkdirSync(factoryHome, { recursive: true });
  fs.writeFileSync(
    path.join(factoryHome, "settings.json"),
    JSON.stringify({
      model: "claude-opus-4-6",
      customModels: [
        { id: "custom-droid-fast", displayName: "Custom Droid Fast", provider: "custom" },
      ],
    }),
  );

  const fakeDroidLog = path.join(tmpHome, "fake-droid-events.jsonl");
  const fakeDroidScript = path.join(tmpHome, "fake-droid.mjs");
  fs.writeFileSync(
    fakeDroidScript,
    `#!/usr/bin/env node
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("droid 1.42.0\\n");
  process.exit(0);
}

const logFile = process.env.FAKE_DROID_LOG || "";
const logEvent = (obj) => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(obj) + "\\n");
};

let currentSessionId = "fd_sess_001";
const writeMsg = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
};

const decoder = new StringDecoder("utf8");
let buf = "";
let pendingPerm = null;

const handleLine = (raw) => {
  const line = raw.endsWith("\\r") ? raw.slice(0, -1) : raw;
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  // Response to our droid.request_permission
  if (msg.id !== undefined && msg.method === undefined && pendingPerm && msg.id === pendingPerm.id) {
    const fn = pendingPerm.resolve;
    pendingPerm = null;
    fn(msg);
    return;
  }

  // Verify required Factory envelope fields on every request
  if (
    msg.jsonrpc !== "2.0" ||
    msg.factoryApiVersion !== "1.0.0" ||
    msg.factoryProtocolVersion !== "1.509.0"
  ) {
    writeMsg({ id: msg.id, error: { code: -32600, message: "Missing Factory protocol headers" } });
    return;
  }

  logEvent({ method: msg.method, params: msg.params });

  if (msg.method === "droid.initialize_session") {
    if (process.env.FAKE_DROID_INIT_EXIT_CODE) {
      if (process.env.FAKE_DROID_INIT_STDERR) {
        process.stderr.write(process.env.FAKE_DROID_INIT_STDERR + "\\n");
      }
      process.exit(Number(process.env.FAKE_DROID_INIT_EXIT_CODE));
    }
    writeMsg({ id: msg.id, result: { sessionId: currentSessionId } });
    return;
  }
  if (msg.method === "droid.load_session") {
    currentSessionId = String(msg.params?.sessionId || currentSessionId);
    writeMsg({ id: msg.id, result: { sessionId: currentSessionId } });
    return;
  }
  if (msg.method === "droid.list_models") {
    writeMsg({
      id: msg.id,
      result: {
        models: [
          { id: "droid-live-model", displayName: "Droid Live Model", provider: "factory" },
        ],
      },
    });
    return;
  }
  if (msg.method === "droid.close_session") {
    writeMsg({ id: msg.id, result: { closed: true } });
    return;
  }
  if (msg.method === "droid.interrupt_session") {
    if (globalThis.__ignoreInterrupt) {
      return;
    }
    writeMsg({
      id: msg.id,
      error: { code: -32800, message: "REQUEST_CANCELLED" },
    });
    writeMsg({
      method: "droid.session_notification",
      params: { notification: { type: "droid_working_state_changed", newState: "idle" } },
    });
    return;
  }
  if (msg.method === "droid.add_user_message") {
    const text = String(msg.params?.text || "");
    if (text.startsWith("rpc_err_")) {
      const code = Number(text.slice("rpc_err_".length));
      writeMsg({ id: msg.id, error: { code, message: "simulated " + code } });
      return;
    }
    if (text === "exit_1") {
      process.stderr.write("owner=alice.synthetic@example.invalid note=PRIVATE_NOTE_DO_NOT_LEAK_9482 runtime failure\\n");
      process.exit(1);
    }
    if (text === "exit_2") {
      process.stderr.write("owner=alice.synthetic@example.invalid note=PRIVATE_NOTE_DO_NOT_LEAK_9482 invalid args\\n");
      process.exit(2);
    }
    if (text === "exit_143") {
      process.stderr.write("owner=alice.synthetic@example.invalid note=PRIVATE_NOTE_DO_NOT_LEAK_9482 sigterm exit\\n");
      process.exit(143);
    }

    writeMsg({ id: msg.id, result: { accepted: true } });

    if (text === "turn1") {
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "assistant_text_delta",
            textDelta: "Hello\\u2028Line2\\u2029End",
          },
        },
      });
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "tool_progress_update",
            toolUseId: "tu_1",
            toolName: "Read",
            status: "running",
          },
        },
      });
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "tool_result",
            toolUseId: "tu_1",
            isError: false,
          },
        },
      });
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "droid_working_state_changed",
            newState: "idle",
          },
        },
      });
      return;
    }
    if (text === "turn2") {
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "assistant_text_delta",
            textDelta: "Turn2:" + currentSessionId,
          },
        },
      });
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "droid_working_state_changed",
            newState: "idle",
          },
        },
      });
      return;
    }
    if (text === "mutate_readonly") {
      pendingPerm = {
        id: "perm_1",
        resolve: (resp) => {
          logEvent({ permissionResponse: resp.result });
          writeMsg({
            method: "droid.session_notification",
            params: {
              notification: {
                type: "assistant_text_delta",
                textDelta: "perm=" + resp.result?.selectedOption + ":" + (resp.result?.reason || ""),
              },
            },
          });
          writeMsg({
            method: "droid.session_notification",
            params: {
              notification: {
                type: "droid_working_state_changed",
                newState: "idle",
              },
            },
          });
        },
      };
      writeMsg({
        id: "perm_1",
        method: "droid.request_permission",
        params: {
          toolName: "Edit",
          input: { file_path: "README.md" },
          options: ["proceed_once", "cancel"],
        },
      });
      return;
    }
    if (text === "slow_cancel_rpc") {
      globalThis.__ignoreInterrupt = false;
      return;
    }
    if (text === "slow_cancel_sigterm") {
      globalThis.__ignoreInterrupt = true;
      return;
    }
  }
};

process.stdin.on("data", (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    handleLine(line);
    idx = buf.indexOf("\\n");
  }
});
`,
    "utf8",
  );
  fs.chmodSync(fakeDroidScript, 0o755);

  let fakeDroidBin = fakeDroidScript;
  if (process.platform === "win32") {
    fakeDroidBin = path.join(tmpHome, "fake-droid.cmd");
    fs.writeFileSync(
      fakeDroidBin,
      `@echo off\r\n"${process.execPath}" "${fakeDroidScript}" %*\r\n`,
      "utf8",
    );
  }

  function openAdapterClient(pluginDir, envOverrides, onServerRequest = null) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const decoder = new StringDecoder("utf8");
    let stdoutBuf = "";
    const pending = new Map();
    const notifications = [];
    let nextId = 1;
    const onLine = (rawLine) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
      } else if (msg.id !== undefined && msg.method) {
        notifications.push(msg);
        if (onServerRequest) {
          const result = onServerRequest(msg);
          if (result !== undefined) {
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
          }
        }
      } else if (msg.method) {
        notifications.push(msg);
      }
    };
    child.stdout.on("data", (chunk) => {
      stdoutBuf += decoder.write(chunk);
      let idx = stdoutBuf.indexOf("\n");
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        onLine(line);
        idx = stdoutBuf.indexOf("\n");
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
    const rpcAndNotifyBatch = (rpcMethod, rpcParams, notifyMethod, notifyParams) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        const line1 = JSON.stringify({ jsonrpc: "2.0", id, method: rpcMethod, params: rpcParams });
        const line2 = JSON.stringify({ jsonrpc: "2.0", method: notifyMethod, params: notifyParams });
        child.stdin.write(line1 + "\n" + line2 + "\n");
      });
    const close = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    };
    return { rpc, notify, rpcAndNotifyBatch, notifications, close };
  }

  const droidDir = path.join(rootDir, "plugins/factory-droid");
  const droidBaseEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    FACTORY_HOME: factoryHome,
    FAKE_DROID_LOG: fakeDroidLog,
    DROID_CANCEL_GRACE_MS: "150",
  };

  // 4a. Missing binary probe + structured error on session/new + settings.json models fallback
  const [dInitMiss, dProbeMiss, dModelsFallback, dNewMiss] = await callAdapterRaw(
    droidDir,
    { ...droidBaseEnv, DROID_BINARY: path.join(tmpHome, "nonexistent-droid-bin") },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/models", {}],
      ["session/new", { cwd: tmpHome }],
    ],
  );
  assert.equal(dInitMiss.result?.protocolVersion, "1.0");
  assert.equal(dInitMiss.result?.capabilities?.discover, false);
  assert.equal(dInitMiss.result?.capabilities?.history, false);
  assert.equal(dProbeMiss.result?.available, false);
  assert.match(dProbeMiss.result?.error || "", /droid/i);
  assert.deepEqual(
    dModelsFallback.result?.models?.map((m) => m.id),
    ["claude-opus-4-6", "custom-droid-fast"],
  );
  assert.equal(dNewMiss.error?.code, -32004);
  assert.equal(dNewMiss.error?.data?.reason, "binary_not_found");

  // 4b. Present binary probe, live models, 2-turn streaming (with U+2028/U+2029), read-only refusal, resume
  const client = openAdapterClient(droidDir, { ...droidBaseEnv, DROID_BINARY: fakeDroidBin });
  try {
    const initRes = await client.rpc("initialize", { protocolVersion: "1.0" });
    assert.equal(initRes.result?.capabilities?.cancel, true);

    const probeRes = await client.rpc("agenthub/probe", {});
    assert.equal(probeRes.result?.available, true);
    assert.equal(probeRes.result?.version, "droid 1.42.0");

    const newRes = await client.rpc("session/new", { cwd: tmpHome });
    assert.equal(newRes.result?.sessionId, "droid_fd_sess_001");

    // Live droid.list_models when session is active
    const liveModelsRes = await client.rpc("agenthub/models", {});
    assert.equal(liveModelsRes.result?.models?.[0]?.id, "droid-live-model");

    // Turn 1 streaming with U+2028/U+2029 + tool progress + tool result
    const turn1Res = await client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "turn1" }],
    });
    assert.equal(turn1Res.result?.stopReason, "end_turn");
    const msgChunks = client.notifications.filter(
      (n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "agent_message_chunk",
    );
    assert.ok(
      msgChunks.some((n) => n.params?.update?.content?.text === "Hello\u2028Line2\u2029End"),
      "Expected U+2028/U+2029 payload to stay intact in LF-only framing",
    );
    assert.ok(
      client.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.sessionUpdate === "tool_call" &&
          n.params?.update?.toolCallId === "tu_1",
      ),
    );
    assert.ok(
      client.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.sessionUpdate === "tool_call_update" &&
          n.params?.update?.toolCallId === "tu_1" &&
          n.params?.update?.status === "completed",
      ),
    );

    // Turn 2 reusing same session ID
    const turn2Res = await client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "turn2" }],
    });
    assert.equal(turn2Res.result?.stopReason, "end_turn");
    assert.ok(
      client.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.content?.text === "Turn2:fd_sess_001",
      ),
    );

    // Read-only default permission refusal
    const permTurnRes = await client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "mutate_readonly" }],
    });
    assert.equal(permTurnRes.result?.stopReason, "end_turn");
    assert.ok(
      client.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.content?.text === "perm=cancel:user_declined",
      ),
    );

    // Verify droid.initialize_session received read-only defaults
    const loggedEvents = fs
      .readFileSync(fakeDroidLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const initEvent = loggedEvents.find((e) => e.method === "droid.initialize_session");
    assert.equal(initEvent?.params?.interactionMode, "auto");
    assert.equal(initEvent?.params?.autonomyLevel, "off");

    // JSON-RPC error code mapping (-32001, -32004, -32005, -32006)
    for (const code of [-32001, -32004, -32005, -32006]) {
      const errRes = await client.rpc("session/prompt", {
        sessionId: "droid_fd_sess_001",
        prompt: [{ text: `rpc_err_${code}` }],
      });
      assert.equal(errRes.error?.code, code);
    }

    // Same-batch immediate cancellation (session/prompt + notification session/cancel in one stdin.write)
    const loggedBeforeBatchCancel = fs
      .readFileSync(fakeDroidLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean).length;
    const immediateCancelRes = await client.rpcAndNotifyBatch(
      "session/prompt",
      {
        sessionId: "droid_fd_sess_001",
        prompt: [{ text: "turn2_must_not_dispatch" }],
      },
      "session/cancel",
      { sessionId: "droid_fd_sess_001" },
    );
    assert.equal(immediateCancelRes.result?.stopReason, "cancelled");
    await new Promise((r) => setTimeout(r, 40));
    const loggedAfterBatchCancel = fs
      .readFileSync(fakeDroidLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(loggedBeforeBatchCancel)
      .map((l) => JSON.parse(l));
    assert.equal(
      loggedAfterBatchCancel.some((e) => e.method === "droid.add_user_message"),
      false,
      "Same-batch immediate cancel must not dispatch droid.add_user_message to CLI",
    );
    assert.equal(
      loggedAfterBatchCancel.some((e) => e.method === "droid.interrupt_session"),
      false,
      "Same-batch immediate cancel must not send droid.interrupt_session when nothing was dispatched",
    );

    // Subsequent normal turn after same-batch cancel still works on the same session
    const postBatchCancelTurn = await client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "turn2" }],
    });
    assert.equal(postBatchCancelTurn.result?.stopReason, "end_turn");

    // In-flight cancellation via droid.interrupt_session (-32800)
    const loggedBeforeInflightCancel = fs
      .readFileSync(fakeDroidLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean).length;
    const cancelRpcPrompt = client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "slow_cancel_rpc" }],
    });
    await new Promise((r) => setTimeout(r, 75));
    client.notify("session/cancel", { sessionId: "droid_fd_sess_001" });
    const cancelRpcRes = await cancelRpcPrompt;
    assert.equal(cancelRpcRes.result?.stopReason, "cancelled");
    const loggedAfterInflightCancel = fs
      .readFileSync(fakeDroidLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(loggedBeforeInflightCancel)
      .map((l) => JSON.parse(l));
    assert.ok(
      loggedAfterInflightCancel.some(
        (e) => e.method === "droid.add_user_message" && e.params?.text === "slow_cancel_rpc",
      ),
      "In-flight cancel test must have dispatched droid.add_user_message",
    );
    assert.ok(
      loggedAfterInflightCancel.some((e) => e.method === "droid.interrupt_session"),
      "In-flight cancel must forward droid.interrupt_session to CLI",
    );

    // Subsequent normal turn after in-flight cancel still works on the same session
    const postInflightCancelTurn = await client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "turn2" }],
    });
    assert.equal(postInflightCancelTurn.result?.stopReason, "end_turn");

    // Cancellation escalation to SIGTERM when child ignores droid.interrupt_session
    const cancelTermPrompt = client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "slow_cancel_sigterm" }],
    });
    await new Promise((r) => setTimeout(r, 40));
    client.notify("session/cancel", { sessionId: "droid_fd_sess_001" });
    const cancelTermRes = await cancelTermPrompt;
    assert.equal(cancelTermRes.result?.stopReason, "cancelled");

    // Resume via session/load (spawns fresh child and calls droid.load_session)
    const loadRes = await client.rpc("session/load", {
      sessionId: "droid_fd_sess_resumed",
      cwd: tmpHome,
      _meta: { permissionMode: "acceptEdits" },
    });
    assert.equal(loadRes.result?.sessionId, "droid_fd_sess_resumed");
    const resumedTurn = await client.rpc("session/prompt", {
      sessionId: "droid_fd_sess_resumed",
      prompt: [{ text: "turn2" }],
    });
    assert.equal(resumedTurn.result?.stopReason, "end_turn");
    const loggedAfterResume = fs
      .readFileSync(fakeDroidLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const loadEvent = loggedAfterResume.find((e) => e.method === "droid.load_session");
    assert.equal(loadEvent?.params?.sessionId, "fd_sess_resumed");
    assert.equal(loadEvent?.params?.autonomyLevel, "low");
  } finally {
    client.close();
  }

  // 4c. Exit-code mapping and raw stderr redaction regression (session/new + session/prompt)
  const droidSyntheticEmail = "alice.synthetic@example.invalid";
  const droidSyntheticPrivateNote = "PRIVATE_NOTE_DO_NOT_LEAK_9482";
  const [, initExitR] = await callAdapterRaw(
    droidDir,
    {
      ...droidBaseEnv,
      DROID_BINARY: fakeDroidBin,
      FAKE_DROID_INIT_EXIT_CODE: "1",
      FAKE_DROID_INIT_STDERR: `user=${droidSyntheticEmail} private_note=${droidSyntheticPrivateNote}`,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["session/new", { cwd: tmpHome }],
    ],
  );
  assert.equal(initExitR.error?.code, -32000);
  assert.equal(initExitR.error?.data?.exitCode, 1);
  assert.equal(initExitR.error?.data?.category, "runtime_error");
  const initExitSerialized = JSON.stringify(initExitR);
  assert.ok(!initExitSerialized.includes(droidSyntheticEmail), "Synthetic email must not leak into JSON-RPC error");
  assert.ok(!initExitSerialized.includes(droidSyntheticPrivateNote), "Synthetic private note must not leak into JSON-RPC error");

  for (const [exitCode, expectedRpcCode, expectedCategory, expectedSignal] of [
    [1, -32000, "runtime_error", undefined],
    [2, -32602, "invalid_arguments", undefined],
    [143, -32800, "signal_terminated", "SIGTERM"],
  ]) {
    const [, newR, exitR] = await callAdapterRaw(
      droidDir,
      { ...droidBaseEnv, DROID_BINARY: fakeDroidBin },
      [
        ["initialize", { protocolVersion: "1.0" }],
        ["session/new", { cwd: tmpHome }],
        ["session/prompt", { sessionId: "droid_fd_sess_001", prompt: [{ text: `exit_${exitCode}` }] }],
      ],
    );
    assert.equal(newR.result?.sessionId, "droid_fd_sess_001");
    assert.equal(exitR.error?.code, expectedRpcCode);
    assert.equal(exitR.error?.data?.exitCode, exitCode);
    assert.equal(exitR.error?.data?.category, expectedCategory);
    if (expectedSignal) {
      assert.equal(exitR.error?.data?.signal, expectedSignal);
    }
    const serialized = JSON.stringify(exitR);
    assert.ok(!serialized.includes(droidSyntheticEmail), `Synthetic email leaked on exit ${exitCode}`);
    assert.ok(!serialized.includes(droidSyntheticPrivateNote), `Synthetic private note leaked on exit ${exitCode}`);
  }
  // 4d. Interactive ACP permission approval bridging (session/request_permission)
  let receivedPermRequest = null;
  const approvalClient = openAdapterClient(
    droidDir,
    { ...droidBaseEnv, DROID_BINARY: fakeDroidBin },
    (req) => {
      if (req.method === "session/request_permission") {
        receivedPermRequest = req;
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      }
      return undefined;
    },
  );
  try {
    await approvalClient.rpc("initialize", {
      protocolVersion: "1.0",
      clientCapabilities: { approvals: true },
    });
    const newR = await approvalClient.rpc("session/new", { cwd: tmpHome });
    assert.equal(newR.result?.sessionId, "droid_fd_sess_001");
    const approvedTurn = await approvalClient.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "mutate_readonly" }],
    });
    assert.equal(approvedTurn.result?.stopReason, "end_turn");
    assert.ok(receivedPermRequest, "Expected session/request_permission to be sent to ACP host");
    assert.ok(
      approvalClient.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.content?.text === "perm=proceed_once:",
      ),
    );
  } finally {
    approvalClient.close();
  }
  console.log("PASS: factory_droid ACP plugin fixture test");
}
