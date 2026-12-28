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
if (process.env.FAKE_DROID_PID_FILE) {
  fs.appendFileSync(process.env.FAKE_DROID_PID_FILE, String(process.pid) + "\\n");
}
if (process.env.FAKE_DROID_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {});
}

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
    if (process.env.FAKE_DROID_INIT_RPC_ERROR) {
      writeMsg({
        id: msg.id,
        error: { code: Number(process.env.FAKE_DROID_INIT_RPC_ERROR), message: "simulated init rpc error" },
      });
      return;
    }
    writeMsg({ id: msg.id, result: { sessionId: currentSessionId } });
    return;
  }
  if (msg.method === "droid.load_session") {
    if (process.env.FAKE_DROID_HANG_LOAD === "1") {
      return;
    }
    if (process.env.FAKE_DROID_LOAD_RPC_ERROR) {
      writeMsg({
        id: msg.id,
        error: { code: Number(process.env.FAKE_DROID_LOAD_RPC_ERROR), message: "simulated load rpc error" },
      });
      return;
    }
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
    if (globalThis.__emitLateUpdatesOnCancel) {
      globalThis.__emitLateUpdatesOnCancel = false;
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "assistant_text_delta",
            textDelta: "STALE_POST_CANCEL_CHUNK",
          },
        },
      });
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "tool_progress_update",
            toolUseId: "stale_tool_call",
            toolName: "StaleTool",
            status: "running",
          },
        },
      });
      writeMsg({
        method: "droid.session_notification",
        params: {
          notification: {
            type: "tool_result",
            toolUseId: "stale_tool_result",
            isError: false,
          },
        },
      });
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
    if (text === "stall_accept") return;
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
    if (text === "cancel_then_late_updates") {
      globalThis.__ignoreInterrupt = false;
      globalThis.__emitLateUpdatesOnCancel = true;
      return;
    }
    if (text === "stall_prompt") {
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
    return { child, rpc, notify, rpcAndNotifyBatch, notifications, close };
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
  let selectedOption = "allow_once";
  const approvalClient = openAdapterClient(
    droidDir,
    { ...droidBaseEnv, DROID_BINARY: fakeDroidBin },
    (req) => {
      if (req.method === "session/request_permission") {
        receivedPermRequest = req;
        return { outcome: { outcome: "selected", optionId: selectedOption } };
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
    selectedOption = "unknown";
    const declinedTurn = await approvalClient.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "mutate_readonly" }],
    });
    assert.equal(declinedTurn.result?.stopReason, "end_turn");
    assert.ok(approvalClient.notifications.some((msg) => msg.params?.update?.content?.text === "perm=cancel:user_declined"));
  } finally {
    approvalClient.close();
  }

  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code !== "ESRCH";
    }
  };
  const waitForPidDead = async (pid, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return !isPidAlive(pid);
  };
  const readLoggedPids = (pidFile) =>
    fs.existsSync(pidFile)
      ? fs
          .readFileSync(pidFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => Number(line))
      : [];

  // 4e. Hardened probe: non-executable (0644) fail-closed, exit-1, and timed-out probes (no stderr leak)
  if (process.platform !== "win32") {
    const pathBinDir = path.join(tmpHome, "droid-path-bin");
    fs.mkdirSync(pathBinDir, { recursive: true });
    const pathDroid = path.join(pathBinDir, "droid");
    fs.copyFileSync(fakeDroidScript, pathDroid);
    fs.chmodSync(pathDroid, 0o755);

    const nonExecDroid = path.join(tmpHome, "non-exec-droid");
    fs.writeFileSync(nonExecDroid, "#!/usr/bin/env node\nconsole.log('droid 1.42.0');\n", "utf8");
    fs.chmodSync(nonExecDroid, 0o644);

    const [, probeNonExec, newNonExec] = await callAdapterRaw(
      droidDir,
      {
        ...droidBaseEnv,
        DROID_BINARY: nonExecDroid,
        PATH: `${pathBinDir}${path.delimiter}${process.env.PATH || ""}`,
      },
      [
        ["initialize", { protocolVersion: "1.0" }],
        ["agenthub/probe", {}],
        ["session/new", { cwd: tmpHome }],
      ],
    );
    assert.equal(probeNonExec.result?.available, false, "0644 DROID_BINARY must probe as unavailable");
    assert.equal(probeNonExec.result?.binary_path, null, "0644 DROID_BINARY must fail closed without falling back to PATH");
    assert.match(probeNonExec.result?.error || "", /DROID_BINARY/i);
    assert.equal(newNonExec.error?.code, -32004);
    assert.equal(newNonExec.error?.data?.reason, "binary_not_executable");
  }

  const probeExit1Bin = path.join(tmpHome, process.platform === "win32" ? "probe-exit1.cmd" : "probe-exit1.mjs");
  const probeExit1Secret = "PROBE_EXIT1_SECRET_STDERR_7711";
  if (process.platform === "win32") {
    const jsPath = path.join(tmpHome, "probe-exit1.mjs");
    fs.writeFileSync(
      jsPath,
      `process.stderr.write(${JSON.stringify(probeExit1Secret)} + "\\n"); process.exit(1);\n`,
      "utf8",
    );
    fs.writeFileSync(probeExit1Bin, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
  } else {
    fs.writeFileSync(
      probeExit1Bin,
      `#!/usr/bin/env node\nprocess.stderr.write(${JSON.stringify(probeExit1Secret)} + "\\n"); process.exit(1);\n`,
      "utf8",
    );
    fs.chmodSync(probeExit1Bin, 0o755);
  }
  const [, probeExit1Res] = await callAdapterRaw(
    droidDir,
    { ...droidBaseEnv, DROID_BINARY: probeExit1Bin },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
    ],
  );
  assert.equal(probeExit1Res.result?.available, false, "Exit-1 probe must report available: false");
  assert.equal(probeExit1Res.result?.version, null);
  assert.match(probeExit1Res.result?.error || "", /exit code 1/i);
  assert.ok(
    !JSON.stringify(probeExit1Res).includes(probeExit1Secret),
    "Raw stderr must not leak in exit-1 probe response",
  );

  const probeTimeoutBin = path.join(tmpHome, process.platform === "win32" ? "probe-timeout.cmd" : "probe-timeout.mjs");
  const probeTimeoutSecret = "PROBE_TIMEOUT_SECRET_STDERR_8822";
  if (process.platform === "win32") {
    const jsPath = path.join(tmpHome, "probe-timeout.mjs");
    fs.writeFileSync(
      jsPath,
      `process.stderr.write(${JSON.stringify(probeTimeoutSecret)} + "\\n"); setTimeout(() => process.exit(0), 5000);\n`,
      "utf8",
    );
    fs.writeFileSync(probeTimeoutBin, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
  } else {
    fs.writeFileSync(
      probeTimeoutBin,
      `#!/usr/bin/env node\nprocess.stderr.write(${JSON.stringify(probeTimeoutSecret)} + "\\n"); setTimeout(() => process.exit(0), 5000);\n`,
      "utf8",
    );
    fs.chmodSync(probeTimeoutBin, 0o755);
  }
  const [, probeTimeoutRes] = await callAdapterRaw(
    droidDir,
    { ...droidBaseEnv, DROID_BINARY: probeTimeoutBin, DROID_PROBE_TIMEOUT_MS: "120" },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
    ],
  );
  assert.equal(probeTimeoutRes.result?.available, false, "Timed-out probe must report available: false");
  assert.equal(probeTimeoutRes.result?.version, null);
  assert.match(probeTimeoutRes.result?.error || "", /timed out/i);
  assert.ok(
    !JSON.stringify(probeTimeoutRes).includes(probeTimeoutSecret),
    "Raw stderr must not leak in timed-out probe response",
  );

  // 4f. Child process reaping on session/new and session/load RPC errors
  const initErrPidFile = path.join(tmpHome, "droid-init-err.pids");
  const initErrClient = openAdapterClient(droidDir, {
    ...droidBaseEnv,
    DROID_BINARY: fakeDroidBin,
    FAKE_DROID_PID_FILE: initErrPidFile,
    FAKE_DROID_INIT_RPC_ERROR: "-32001",
  });
  try {
    await initErrClient.rpc("initialize", { protocolVersion: "1.0" });
    const initErrRes = await initErrClient.rpc("session/new", { cwd: tmpHome });
    assert.equal(initErrRes.error?.code, -32001);
    const pids = readLoggedPids(initErrPidFile);
    assert.equal(pids.length, 1, "Expected one spawned child PID for failed session/new");
    assert.equal(
      await waitForPidDead(pids[0]),
      true,
      `Child PID ${pids[0]} must be reaped after droid.initialize_session RPC error`,
    );
  } finally {
    initErrClient.close();
  }

  const loadErrPidFile = path.join(tmpHome, "droid-load-err.pids");
  const loadErrClient = openAdapterClient(droidDir, {
    ...droidBaseEnv,
    DROID_BINARY: fakeDroidBin,
    FAKE_DROID_PID_FILE: loadErrPidFile,
    FAKE_DROID_LOAD_RPC_ERROR: "-32004",
  });
  try {
    await loadErrClient.rpc("initialize", { protocolVersion: "1.0" });
    const loadErrRes = await loadErrClient.rpc("session/load", {
      sessionId: "droid_missing_load_sess",
      cwd: tmpHome,
    });
    assert.equal(loadErrRes.error?.code, -32004);
    const pids = readLoggedPids(loadErrPidFile);
    assert.equal(pids.length, 1, "Expected one spawned child PID for failed session/load");
    assert.equal(
      await waitForPidDead(pids[0]),
      true,
      `Child PID ${pids[0]} must be reaped after droid.load_session RPC error`,
    );
  } finally {
    loadErrClient.close();
  }

  // 4g. Post-cancel update suppression (assistant_text_delta, tool_progress_update, tool_result)
  const postCancelClient = openAdapterClient(droidDir, {
    ...droidBaseEnv,
    DROID_BINARY: fakeDroidBin,
  });
  try {
    await postCancelClient.rpc("initialize", { protocolVersion: "1.0" });
    const newR = await postCancelClient.rpc("session/new", { cwd: tmpHome });
    assert.equal(newR.result?.sessionId, "droid_fd_sess_001");
    const latePrompt = postCancelClient.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "cancel_then_late_updates" }],
    });
    await new Promise((r) => setTimeout(r, 60));
    postCancelClient.notify("session/cancel", { sessionId: "droid_fd_sess_001" });
    const lateRes = await latePrompt;
    assert.equal(lateRes.result?.stopReason, "cancelled");
    await new Promise((r) => setTimeout(r, 50));
    const serializedNotifs = JSON.stringify(postCancelClient.notifications);
    assert.ok(
      !serializedNotifs.includes("STALE_POST_CANCEL_CHUNK"),
      "Post-cancel assistant_text_delta must be suppressed",
    );
    assert.ok(
      !serializedNotifs.includes("stale_tool_call"),
      "Post-cancel tool_progress_update must be suppressed",
    );
    assert.ok(
      !serializedNotifs.includes("stale_tool_result"),
      "Post-cancel tool_result must be suppressed",
    );
  } finally {
    postCancelClient.close();
  }

  // 4h. Bounded DROID_REQUEST_TIMEOUT_MS and DROID_PROMPT_TIMEOUT_MS with reaping and clean follow-up turn
  const reqTimeoutPidFile = path.join(tmpHome, "droid-req-timeout.pids");
  const reqTimeoutClient = openAdapterClient(droidDir, {
    ...droidBaseEnv,
    DROID_BINARY: fakeDroidBin,
    FAKE_DROID_PID_FILE: reqTimeoutPidFile,
    FAKE_DROID_HANG_LOAD: "1",
    DROID_REQUEST_TIMEOUT_MS: "120",
  });
  try {
    await reqTimeoutClient.rpc("initialize", { protocolVersion: "1.0" });
    const loadTimeoutRes = await reqTimeoutClient.rpc("session/load", {
      sessionId: "droid_hang_load",
      cwd: tmpHome,
    });
    assert.equal(loadTimeoutRes.error?.code, -32000);
    assert.match(loadTimeoutRes.error?.message || "", /timeout/i);
    const pids = readLoggedPids(reqTimeoutPidFile);
    assert.equal(pids.length, 1);
    assert.equal(
      await waitForPidDead(pids[0]),
      true,
      `Child PID ${pids[0]} must be reaped on droid.load_session request timeout`,
    );
  } finally {
    reqTimeoutClient.close();
  }

  const promptTimeoutPidFile = path.join(tmpHome, "droid-prompt-timeout.pids");
  const promptTimeoutClient = openAdapterClient(droidDir, {
    ...droidBaseEnv,
    DROID_BINARY: fakeDroidBin,
    FAKE_DROID_PID_FILE: promptTimeoutPidFile,
    FAKE_DROID_IGNORE_SIGTERM: "1",
    DROID_PROMPT_TIMEOUT_MS: "150",
  });
  try {
    await promptTimeoutClient.rpc("initialize", { protocolVersion: "1.0" });
    const newR = await promptTimeoutClient.rpc("session/new", { cwd: tmpHome });
    assert.equal(newR.result?.sessionId, "droid_fd_sess_001");
    const pidsBeforeTimeout = readLoggedPids(promptTimeoutPidFile);
    assert.equal(pidsBeforeTimeout.length, 1);
    const stalledPid = pidsBeforeTimeout[0];

    const stalledRes = await promptTimeoutClient.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "stall_prompt" }],
    });
    assert.equal(stalledRes.error?.code, -32000);
    assert.match(stalledRes.error?.message || "", /prompt timeout/i);
    assert.equal(
      await waitForPidDead(stalledPid),
      true,
      `Stalled child PID ${stalledPid} must be reaped (including SIGKILL escalation) after prompt timeout`,
    );

    // Follow-up turn on same session spawns a fresh child and completes cleanly
    const followUpRes = await promptTimeoutClient.rpc("session/prompt", {
      sessionId: "droid_fd_sess_001",
      prompt: [{ text: "turn2" }],
    });
    assert.equal(followUpRes.result?.stopReason, "end_turn");
    const pidsAfterFollowUp = readLoggedPids(promptTimeoutPidFile);
    assert.equal(pidsAfterFollowUp.length, 2, "Expected a fresh child spawn on follow-up turn");
    assert.notEqual(pidsAfterFollowUp[1], stalledPid);
    assert.ok(
      promptTimeoutClient.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.content?.text === "Turn2:fd_sess_001",
      ),
      "Expected follow-up turn after prompt timeout to stream normally",
    );
  } finally {
    promptTimeoutClient.close();
  }

  const acceptPidFile = path.join(tmpHome, "droid-accept-timeout.pids");
  const acceptClient = openAdapterClient(droidDir, {
    ...droidBaseEnv,
    DROID_BINARY: fakeDroidBin,
    FAKE_DROID_PID_FILE: acceptPidFile,
    DROID_REQUEST_TIMEOUT_MS: "500",
  });
  try {
    await acceptClient.rpc("initialize", { protocolVersion: "1.0" });
    const created = await acceptClient.rpc("session/new", { cwd: tmpHome });
    const sessionId = created.result.sessionId;
    const response = await acceptClient.rpc("session/prompt", { sessionId, prompt: [{ text: "stall_accept" }] });
    assert.equal(response.error?.data?.category, "request_timeout");
    const [stalledPid] = readLoggedPids(acceptPidFile);
    assert.ok(stalledPid > 0 && await waitForPidDead(stalledPid));
    const retry = await acceptClient.rpc("session/prompt", { sessionId, prompt: [{ text: "turn2" }] });
    assert.equal(retry.result?.stopReason, "end_turn");
    assert.equal(readLoggedPids(acceptPidFile).length, 2);
  } finally {
    acceptClient.close();
  }

  // 4i. SIGINT and SIGTERM adapter cleanup reaps active child processes
  if (process.platform !== "win32") {
    for (const sig of ["SIGINT", "SIGTERM"]) {
      const sigPidFile = path.join(tmpHome, `droid-${sig.toLowerCase()}.pids`);
      const sigClient = openAdapterClient(droidDir, {
        ...droidBaseEnv,
        DROID_BINARY: fakeDroidBin,
        FAKE_DROID_PID_FILE: sigPidFile,
      });
      try {
        await sigClient.rpc("initialize", { protocolVersion: "1.0" });
        const newR = await sigClient.rpc("session/new", { cwd: tmpHome });
        assert.equal(newR.result?.sessionId, "droid_fd_sess_001");
        const pids = readLoggedPids(sigPidFile);
        assert.equal(pids.length, 1);
        assert.equal(isPidAlive(pids[0]), true, `Expected child PID ${pids[0]} alive before ${sig}`);

        const adapterExited = new Promise((resolve) => sigClient.child.once("exit", resolve));
        sigClient.child.kill(sig);
        await adapterExited;

        assert.equal(
          await waitForPidDead(pids[0]),
          true,
          `Child PID ${pids[0]} must be reaped when adapter receives ${sig}`,
        );
      } finally {
        sigClient.close();
      }
    }
  }
  console.log("PASS: factory_droid ACP plugin fixture test");
}
