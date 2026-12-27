import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter }) {
  // 4. Kimi CLI isolated fake-CLI ACP proxy fixture
  const kimiEntry = registry.plugins.find((p) => p.id === "kimi_cli");
  assert.ok(kimiEntry, "Missing kimi_cli entry in registry.json");
  assert.equal(kimiEntry.session_prefix, "kimi_");
  assert.deepEqual(kimiEntry.aliases, ["kimi", "kimi_code"]);
  assert.deepEqual(kimiEntry.capabilities, {
    discover: false,
    launch: true,
    resume: true,
    models: false,
    history: false,
    approvals: true,
  });

  const fakeKimiStatePath = path.join(tmpHome, "fake-kimi-state.json");
  const fakeKimiScriptPath = path.join(tmpHome, "fake-kimi-acp.mjs");
  fs.writeFileSync(
    fakeKimiScriptPath,
    `import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("kimi-code 2.11.0-fake\\n");
  process.exit(0);
}
if (args[0] !== "acp") {
  process.stderr.write("Expected 'acp' subcommand\\n");
  process.exit(2);
}

const statePath = process.env.FAKE_KIMI_STATE;
const hangInitOncePath = process.env.FAKE_KIMI_HANG_INIT_ONCE_STATE;
const mode = process.env.FAKE_KIMI_MODE || "resume";
const newIds = (process.env.FAKE_KIMI_NEW_IDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
let newIdIdx = 0;

function readState() {
  if (!statePath || !fs.existsSync(statePath)) return { sessions: {}, cancelled: [], methods: [] };
  const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (!Array.isArray(parsed.methods)) parsed.methods = [];
  return parsed;
}

function writeState(state) {
  if (statePath) fs.writeFileSync(statePath, JSON.stringify(state), "utf8");
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

let initialized = false;
let nextServerReqId = 1;
const pendingClientReplies = new Map();
const pendingCancels = new Map();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  if (msg.id !== undefined && msg.method === undefined) {
    const waiter = pendingClientReplies.get(String(msg.id));
    if (waiter) {
      pendingClientReplies.delete(String(msg.id));
      waiter.resolve(msg);
    }
    return;
  }

  if (msg.method) {
    const st = readState();
    st.methods.push(msg.method);
    writeState(st);
  }

  if (msg.method === "session/cancel") {
    const sid = String(msg.params?.sessionId || "");
    const st = readState();
    st.cancelled.push(sid);
    writeState(st);
    const active = pendingCancels.get(sid);
    if (active) {
      pendingCancels.delete(sid);
      active.resolve({ stopReason: "cancelled" });
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    if (hangInitOncePath) {
      let hungOnce = false;
      if (fs.existsSync(hangInitOncePath)) {
        try {
          hungOnce = Boolean(JSON.parse(fs.readFileSync(hangInitOncePath, "utf8")).hungOnce);
        } catch {
          hungOnce = false;
        }
      }
      if (!hungOnce) {
        fs.writeFileSync(hangInitOncePath, JSON.stringify({ hungOnce: true }), "utf8");
        return;
      }
    }
    if (typeof params.protocolVersion !== "number" || params.protocolVersion !== 1) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "protocolVersion must be numeric 1" } });
      return;
    }
    initialized = true;
    send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }

  if (!initialized) {
    send({ jsonrpc: "2.0", id, error: { code: -32002, message: "Not initialized" } });
    return;
  }

  if (method === "session/new") {
    const st = readState();
    const nativeId = newIds[newIdIdx++] || "native-kimi-001";
    st.sessions[nativeId] = { turns: [] };
    writeState(st);
    send({ jsonrpc: "2.0", id, result: { sessionId: nativeId } });
    return;
  }

  if (method === "session/resume") {
    if (mode === "load_fallback") {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: session/resume" } });
      return;
    }
    const sid = String(params.sessionId || "");
    const st = readState();
    if (!st.sessions[sid]) {
      send({ jsonrpc: "2.0", id, error: { code: -32004, message: "Unknown session" } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { sessionId: sid } });
    return;
  }

  if (method === "session/load") {
    const sid = String(params.sessionId || "");
    const st = readState();
    if (!st.sessions[sid]) {
      send({ jsonrpc: "2.0", id, error: { code: -32004, message: "Unknown session" } });
      return;
    }
    for (const turn of st.sessions[sid].turns) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: turn.thought },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: turn.answer },
          },
        },
      });
    }
    send({ jsonrpc: "2.0", id, result: { sessionId: sid } });
    return;
  }

  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    const st = readState();
    if (!st.sessions[sid]) {
      send({ jsonrpc: "2.0", id, error: { code: -32004, message: "Unknown session" } });
      return;
    }
    const text = (Array.isArray(params.prompt) ? params.prompt : [])
      .map((p) => (typeof p?.text === "string" ? p.text : ""))
      .join("\\n");

    if (text === "trigger-cancel" || text === "trigger-hang") {
      new Promise((resolve) => {
        pendingCancels.set(sid, { resolve });
      }).then((result) => {
        send({ jsonrpc: "2.0", id, result });
      });
      return;
    }

    if (text === "trigger-permission") {
      const reqId = "srvperm_" + nextServerReqId++;
      new Promise((resolve) => {
        pendingClientReplies.set(reqId, { resolve });
        send({
          jsonrpc: "2.0",
          id: reqId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc_1", title: "Run shell command" },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
              { optionId: "reject_once", kind: "reject_once", name: "Reject" },
            ],
          },
        });
      }).then((reply) => {
        const outcome = reply?.result?.outcome?.optionId || "unknown";
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "permission:" + outcome },
            },
          },
        });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      });
      return;
    }

    const turnNum = st.sessions[sid].turns.length + 1;
    const thought = "thought-" + turnNum + ":" + text;
    const answer = "answer-" + turnNum + ":" + text;
    st.sessions[sid].turns.push({ thought, answer });
    writeState(st);

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: thought },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: answer },
        },
      },
    });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method: " + method } });
});
`,
    "utf8",
  );

  const fakeKimiBin =
    process.platform === "win32"
      ? path.join(tmpHome, "fake-kimi.cmd")
      : path.join(tmpHome, "fake-kimi");
  if (process.platform === "win32") {
    fs.writeFileSync(
      fakeKimiBin,
      `@echo off\r\n"${process.execPath}" "${fakeKimiScriptPath}" %*\r\n`,
      "utf8",
    );
  } else {
    fs.writeFileSync(
      fakeKimiBin,
      `#!/bin/sh\nexec "${process.execPath}" "${fakeKimiScriptPath}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(fakeKimiBin, 0o755);
  }

  function startKimiInteractiveAdapter(pluginDir, envOverrides) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const updates = [];
    const permissionRequests = [];
    let permissionHandler = null;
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
        updates.push(msg.params);
        return;
      }
      if (msg.method === "session/request_permission" && msg.id !== undefined) {
        permissionRequests.push(msg);
        if (permissionHandler) {
          const result = permissionHandler(msg);
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
        }
      }
    });

    return {
      updates,
      permissionRequests,
      clearUpdates() {
        updates.length = 0;
      },
      setPermissionHandler(fn) {
        permissionHandler = fn;
      },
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
      rpcAndNotify(method, params = {}, notifyMethod, notifyParams = {}) {
        return new Promise((resolve) => {
          const id = nextId++;
          pending.set(id, { resolve });
          const batch =
            JSON.stringify({ jsonrpc: "2.0", id, method, params }) +
            "\n" +
            JSON.stringify({ jsonrpc: "2.0", method: notifyMethod, params: notifyParams }) +
            "\n";
          child.stdin.write(batch);
        });
      },
      close() {
        child.kill();
      },
    };
  }

  // 4a. Missing CLI probe check
  const missingKimiHome = path.join(tmpHome, "empty-kimi-home");
  fs.mkdirSync(missingKimiHome, { recursive: true });
  const [kMissingProbe] = await callAdapter(
    path.join(rootDir, "plugins/kimi-cli"),
    {
      HOME: missingKimiHome,
      USERPROFILE: missingKimiHome,
      PATH: "",
      KIMI_BINARY: path.join(missingKimiHome, "does-not-exist-kimi"),
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(kMissingProbe.available, false);
  assert.equal(kMissingProbe.binary_path, null);
  assert.equal(kMissingProbe.version, null);
  assert.match(kMissingProbe.error, /@moonshot-ai\/kimi-code|KIMI_BINARY/i);

  // 4b. Full session lifecycle on first adapter process
  const kimiPluginDir = path.join(rootDir, "plugins/kimi-cli");
  const kimiBaseEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    KIMI_BINARY: fakeKimiBin,
    FAKE_KIMI_STATE: fakeKimiStatePath,
  };
  const kimiClient1 = startKimiInteractiveAdapter(kimiPluginDir, {
    ...kimiBaseEnv,
    FAKE_KIMI_MODE: "resume",
  });
  try {
    const kInit = await kimiClient1.rpc("initialize", { protocolVersion: "1.0" });
    assert.equal(kInit.result.protocolVersion, "1.0");
    assert.deepEqual(kInit.result.capabilities, {
      discover: false,
      launch: true,
      resume: true,
      models: false,
      history: false,
      approvals: true,
    });

    const kProbe = await kimiClient1.rpc("agenthub/probe", {});
    assert.equal(kProbe.result.available, true);
    assert.equal(kProbe.result.binary_path, fakeKimiBin);
    assert.equal(kProbe.result.version, "kimi-code 2.11.0-fake");
    assert.equal(kProbe.result.error, null);

    // Invalid session IDs rejected with -32602
    for (const badId of [
      "kimi_../escape",
      "../escape",
      "kimi_a/b",
      "a\\b",
      "kimi_abc\ndef",
      "abc\u0000def",
      "kimi_-flag",
      "-flag",
      "kimi_",
      "",
    ]) {
      const badLoad = await kimiClient1.rpc("session/load", { sessionId: badId });
      assert.equal(badLoad.error?.code, -32602, `Expected -32602 on session/load for ${JSON.stringify(badId)}`);
      const badPrompt = await kimiClient1.rpc("session/prompt", {
        sessionId: badId,
        prompt: [{ text: "hello" }],
      });
      assert.equal(badPrompt.error?.code, -32602, `Expected -32602 on session/prompt for ${JSON.stringify(badId)}`);
    }

    // Real session/new ID preserved as kimi_<native_id>
    const kNew = await kimiClient1.rpc("session/new", { cwd: tmpHome, mcpServers: [] });
    assert.equal(kNew.result.sessionId, "kimi_native-kimi-001");

    // Turn 1 (prefixed ID) — separated thought & answer chunks without duplication
    kimiClient1.clearUpdates();
    const kTurn1 = await kimiClient1.rpc("session/prompt", {
      sessionId: "kimi_native-kimi-001",
      prompt: [{ text: "first turn" }],
    });
    assert.equal(kTurn1.result.stopReason, "end_turn");
    assert.equal(kimiClient1.updates.length, 2);
    assert.equal(kimiClient1.updates[0].sessionId, "kimi_native-kimi-001");
    assert.equal(kimiClient1.updates[0].update.sessionUpdate, "agent_thought_chunk");
    assert.equal(kimiClient1.updates[0].update.content.text, "thought-1:first turn");
    assert.equal(kimiClient1.updates[1].sessionId, "kimi_native-kimi-001");
    assert.equal(kimiClient1.updates[1].update.sessionUpdate, "agent_message_chunk");
    assert.equal(kimiClient1.updates[1].update.content.text, "answer-1:first turn");

    // Turn 2 (unprefixed ID accepted)
    kimiClient1.clearUpdates();
    const kTurn2 = await kimiClient1.rpc("session/prompt", {
      sessionId: "native-kimi-001",
      prompt: [{ text: "second turn" }],
    });
    assert.equal(kTurn2.result.stopReason, "end_turn");
    assert.equal(kimiClient1.updates.length, 2);
    assert.equal(kimiClient1.updates[0].sessionId, "kimi_native-kimi-001");
    assert.equal(kimiClient1.updates[0].update.sessionUpdate, "agent_thought_chunk");
    assert.equal(kimiClient1.updates[0].update.content.text, "thought-2:second turn");
    assert.equal(kimiClient1.updates[1].sessionId, "kimi_native-kimi-001");
    assert.equal(kimiClient1.updates[1].update.sessionUpdate, "agent_message_chunk");
    assert.equal(kimiClient1.updates[1].update.content.text, "answer-2:second turn");

    // Bidirectional session/request_permission
    kimiClient1.clearUpdates();
    kimiClient1.setPermissionHandler((req) => {
      assert.equal(req.params.sessionId, "kimi_native-kimi-001");
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    });
    const kPermTurn = await kimiClient1.rpc("session/prompt", {
      sessionId: "kimi_native-kimi-001",
      prompt: [{ text: "trigger-permission" }],
    });
    assert.equal(kPermTurn.result.stopReason, "end_turn");
    assert.equal(kimiClient1.permissionRequests.length, 1);
    assert.equal(kimiClient1.updates.length, 1);
    assert.equal(kimiClient1.updates[0].update.content.text, "permission:allow_once");

    // session/cancel forwarding with native session ID
    const cancelPromptPromise = kimiClient1.rpc("session/prompt", {
      sessionId: "kimi_native-kimi-001",
      prompt: [{ text: "trigger-cancel" }],
    });
    await new Promise((r) => setTimeout(r, 50));
    kimiClient1.notify("session/cancel", { sessionId: "kimi_native-kimi-001" });
    const kCancelRes = await cancelPromptPromise;
    assert.equal(kCancelRes.result.stopReason, "cancelled");
    const stateAfterCancel = JSON.parse(fs.readFileSync(fakeKimiStatePath, "utf8"));
    assert.deepEqual(stateAfterCancel.cancelled, ["native-kimi-001"]);
  } finally {
    kimiClient1.close();
  }

  // 4c. Restart recovery across a new adapter process via session/resume (no replay)
  const kimiClient2 = startKimiInteractiveAdapter(kimiPluginDir, {
    ...kimiBaseEnv,
    FAKE_KIMI_MODE: "resume",
  });
  try {
    kimiClient2.clearUpdates();
    const kLoadResume = await kimiClient2.rpc("session/load", {
      sessionId: "native-kimi-001",
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.equal(kLoadResume.result.sessionId, "kimi_native-kimi-001");
    assert.equal(kimiClient2.updates.length, 0);

    const kTurn3 = await kimiClient2.rpc("session/prompt", {
      sessionId: "kimi_native-kimi-001",
      prompt: [{ text: "post-restart resume" }],
    });
    assert.equal(kTurn3.result.stopReason, "end_turn");
    assert.equal(kimiClient2.updates.length, 2);
    assert.equal(kimiClient2.updates[0].update.content.text, "thought-3:post-restart resume");
    assert.equal(kimiClient2.updates[1].update.content.text, "answer-3:post-restart resume");
  } finally {
    kimiClient2.close();
  }

  // 4d. Restart recovery fallback to session/load with replay suppression
  const kimiClient3 = startKimiInteractiveAdapter(kimiPluginDir, {
    ...kimiBaseEnv,
    FAKE_KIMI_MODE: "load_fallback",
  });
  try {
    kimiClient3.clearUpdates();
    const kLoadFallback = await kimiClient3.rpc("session/load", {
      sessionId: "kimi_native-kimi-001",
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.equal(kLoadFallback.result.sessionId, "kimi_native-kimi-001");
    assert.equal(
      kimiClient3.updates.length,
      0,
      "Replayed session/update notifications must be suppressed during session/load fallback",
    );

    const kTurn4 = await kimiClient3.rpc("session/prompt", {
      sessionId: "kimi_native-kimi-001",
      prompt: [{ text: "post-restart load fallback" }],
    });
    assert.equal(kTurn4.result.stopReason, "end_turn");
    assert.equal(kimiClient3.updates.length, 2);
    assert.equal(kimiClient3.updates[0].update.content.text, "thought-4:post-restart load fallback");
    assert.equal(kimiClient3.updates[1].update.content.text, "answer-4:post-restart load fallback");
  } finally {
    kimiClient3.close();
  }
  // 4e. Opaque native ID isolation (demo01 vs kimi_demo01) across prompt, permission, cancel, and restarts
  const opaqueStatePath = path.join(tmpHome, "fake-kimi-opaque-state.json");
  const opaqueBaseEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    KIMI_BINARY: fakeKimiBin,
    FAKE_KIMI_STATE: opaqueStatePath,
  };
  const kimiOpaque1 = startKimiInteractiveAdapter(kimiPluginDir, {
    ...opaqueBaseEnv,
    FAKE_KIMI_MODE: "resume",
    FAKE_KIMI_NEW_IDS: "demo01,kimi_demo01",
  });
  try {
    const newA = await kimiOpaque1.rpc("session/new", { cwd: tmpHome, mcpServers: [] });
    const newB = await kimiOpaque1.rpc("session/new", { cwd: tmpHome, mcpServers: [] });
    assert.equal(newA.result.sessionId, "kimi_demo01");
    assert.equal(newB.result.sessionId, "kimi_kimi_demo01");

    // Prompt session A (native: demo01)
    kimiOpaque1.clearUpdates();
    const promptA1 = await kimiOpaque1.rpc("session/prompt", {
      sessionId: "kimi_demo01",
      prompt: [{ text: "msg-a1" }],
    });
    assert.equal(promptA1.result.stopReason, "end_turn");
    assert.equal(kimiOpaque1.updates.length, 2);
    assert.equal(kimiOpaque1.updates[0].sessionId, "kimi_demo01");
    assert.equal(kimiOpaque1.updates[0].update.content.text, "thought-1:msg-a1");
    assert.equal(kimiOpaque1.updates[1].sessionId, "kimi_demo01");
    assert.equal(kimiOpaque1.updates[1].update.content.text, "answer-1:msg-a1");

    // Prompt session B (native: kimi_demo01) — must not collide with demo01
    kimiOpaque1.clearUpdates();
    const promptB1 = await kimiOpaque1.rpc("session/prompt", {
      sessionId: "kimi_kimi_demo01",
      prompt: [{ text: "msg-b1" }],
    });
    assert.equal(promptB1.result.stopReason, "end_turn");
    assert.equal(kimiOpaque1.updates.length, 2);
    assert.equal(kimiOpaque1.updates[0].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque1.updates[0].update.content.text, "thought-1:msg-b1");
    assert.equal(kimiOpaque1.updates[1].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque1.updates[1].update.content.text, "answer-1:msg-b1");

    // Permission request on native kimi_demo01 must carry host ID kimi_kimi_demo01
    kimiOpaque1.clearUpdates();
    kimiOpaque1.setPermissionHandler((req) => {
      assert.equal(req.params.sessionId, "kimi_kimi_demo01");
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    });
    const permB = await kimiOpaque1.rpc("session/prompt", {
      sessionId: "kimi_kimi_demo01",
      prompt: [{ text: "trigger-permission" }],
    });
    assert.equal(permB.result.stopReason, "end_turn");
    assert.equal(kimiOpaque1.permissionRequests.length, 1);
    assert.equal(kimiOpaque1.updates.length, 1);
    assert.equal(kimiOpaque1.updates[0].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque1.updates[0].update.content.text, "permission:allow_once");

    // Cancel routing must preserve distinct opaque native IDs
    const cancelBPromise = kimiOpaque1.rpc("session/prompt", {
      sessionId: "kimi_kimi_demo01",
      prompt: [{ text: "trigger-cancel" }],
    });
    await new Promise((r) => setTimeout(r, 50));
    kimiOpaque1.notify("session/cancel", { sessionId: "kimi_kimi_demo01" });
    assert.equal((await cancelBPromise).result.stopReason, "cancelled");

    const cancelAPromise = kimiOpaque1.rpc("session/prompt", {
      sessionId: "kimi_demo01",
      prompt: [{ text: "trigger-cancel" }],
    });
    await new Promise((r) => setTimeout(r, 50));
    kimiOpaque1.notify("session/cancel", { sessionId: "kimi_demo01" });
    assert.equal((await cancelAPromise).result.stopReason, "cancelled");

    const opaqueState1 = JSON.parse(fs.readFileSync(opaqueStatePath, "utf8"));
    assert.deepEqual(opaqueState1.cancelled, ["kimi_demo01", "demo01"]);
    assert.equal(opaqueState1.sessions.demo01.turns.length, 1);
    assert.equal(opaqueState1.sessions.kimi_demo01.turns.length, 1);
  } finally {
    kimiOpaque1.close();
  }

  // Restart recovery (session/resume) routing for both demo01 and kimi_demo01
  const kimiOpaque2 = startKimiInteractiveAdapter(kimiPluginDir, {
    ...opaqueBaseEnv,
    FAKE_KIMI_MODE: "resume",
  });
  try {
    kimiOpaque2.clearUpdates();
    const loadBResume = await kimiOpaque2.rpc("session/load", {
      sessionId: "kimi_kimi_demo01",
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.equal(loadBResume.result.sessionId, "kimi_kimi_demo01");
    const loadAResume = await kimiOpaque2.rpc("session/load", {
      sessionId: "kimi_demo01",
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.equal(loadAResume.result.sessionId, "kimi_demo01");
    assert.equal(kimiOpaque2.updates.length, 0);

    const promptB2 = await kimiOpaque2.rpc("session/prompt", {
      sessionId: "kimi_kimi_demo01",
      prompt: [{ text: "msg-b2" }],
    });
    assert.equal(promptB2.result.stopReason, "end_turn");
    assert.equal(kimiOpaque2.updates.length, 2);
    assert.equal(kimiOpaque2.updates[0].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque2.updates[0].update.content.text, "thought-2:msg-b2");
    assert.equal(kimiOpaque2.updates[1].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque2.updates[1].update.content.text, "answer-2:msg-b2");

    kimiOpaque2.clearUpdates();
    const promptA2 = await kimiOpaque2.rpc("session/prompt", {
      sessionId: "kimi_demo01",
      prompt: [{ text: "msg-a2" }],
    });
    assert.equal(promptA2.result.stopReason, "end_turn");
    assert.equal(kimiOpaque2.updates.length, 2);
    assert.equal(kimiOpaque2.updates[0].sessionId, "kimi_demo01");
    assert.equal(kimiOpaque2.updates[0].update.content.text, "thought-2:msg-a2");
    assert.equal(kimiOpaque2.updates[1].sessionId, "kimi_demo01");
    assert.equal(kimiOpaque2.updates[1].update.content.text, "answer-2:msg-a2");
  } finally {
    kimiOpaque2.close();
  }

  // Restart recovery (session/load fallback with replay suppression) for both demo01 and kimi_demo01
  const kimiOpaque3 = startKimiInteractiveAdapter(kimiPluginDir, {
    ...opaqueBaseEnv,
    FAKE_KIMI_MODE: "load_fallback",
  });
  try {
    kimiOpaque3.clearUpdates();
    const loadBFallback = await kimiOpaque3.rpc("session/load", {
      sessionId: "kimi_kimi_demo01",
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.equal(loadBFallback.result.sessionId, "kimi_kimi_demo01");
    const loadAFallback = await kimiOpaque3.rpc("session/load", {
      sessionId: "kimi_demo01",
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.equal(loadAFallback.result.sessionId, "kimi_demo01");
    assert.equal(
      kimiOpaque3.updates.length,
      0,
      "Replayed updates must be suppressed for both demo01 and kimi_demo01 during session/load fallback",
    );

    const promptB3 = await kimiOpaque3.rpc("session/prompt", {
      sessionId: "kimi_kimi_demo01",
      prompt: [{ text: "msg-b3" }],
    });
    assert.equal(promptB3.result.stopReason, "end_turn");
    assert.equal(kimiOpaque3.updates.length, 2);
    assert.equal(kimiOpaque3.updates[0].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque3.updates[0].update.content.text, "thought-3:msg-b3");
    assert.equal(kimiOpaque3.updates[1].sessionId, "kimi_kimi_demo01");
    assert.equal(kimiOpaque3.updates[1].update.content.text, "answer-3:msg-b3");

    kimiOpaque3.clearUpdates();
    const promptA3 = await kimiOpaque3.rpc("session/prompt", {
      sessionId: "kimi_demo01",
      prompt: [{ text: "msg-a3" }],
    });
    assert.equal(promptA3.result.stopReason, "end_turn");
    assert.equal(kimiOpaque3.updates.length, 2);
    assert.equal(kimiOpaque3.updates[0].sessionId, "kimi_demo01");
    assert.equal(kimiOpaque3.updates[0].update.content.text, "thought-3:msg-a3");
    assert.equal(kimiOpaque3.updates[1].sessionId, "kimi_demo01");
    assert.equal(kimiOpaque3.updates[1].update.content.text, "answer-3:msg-a3");

    const opaqueStateFinal = JSON.parse(fs.readFileSync(opaqueStatePath, "utf8"));
    assert.equal(opaqueStateFinal.sessions.demo01.turns.length, 3);
    assert.equal(opaqueStateFinal.sessions.kimi_demo01.turns.length, 3);
  } finally {
    kimiOpaque3.close();
  }

  // 4f. Immediate session/cancel written in the same chunk as session/prompt must not dispatch prompt to child
  const immediateCancelStatePath = path.join(tmpHome, "fake-kimi-immediate-cancel-state.json");
  const kimiImmediateCancel = startKimiInteractiveAdapter(kimiPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    KIMI_BINARY: fakeKimiBin,
    FAKE_KIMI_STATE: immediateCancelStatePath,
    FAKE_KIMI_MODE: "resume",
    FAKE_KIMI_NEW_IDS: "cancel-race-01",
  });
  try {
    const newRace = await kimiImmediateCancel.rpc("session/new", { cwd: tmpHome, mcpServers: [] });
    assert.equal(newRace.result.sessionId, "kimi_cancel-race-01");

    kimiImmediateCancel.clearUpdates();
    const cancelledRes = await kimiImmediateCancel.rpcAndNotify(
      "session/prompt",
      { sessionId: "kimi_cancel-race-01", prompt: [{ text: "must-not-execute" }] },
      "session/cancel",
      { sessionId: "kimi_cancel-race-01" },
    );
    assert.equal(cancelledRes.result?.stopReason, "cancelled");
    assert.equal(kimiImmediateCancel.updates.length, 0);

    const stateAfterImmediateCancel = JSON.parse(fs.readFileSync(immediateCancelStatePath, "utf8"));
    assert.equal(
      stateAfterImmediateCancel.methods.filter((m) => m === "session/prompt").length,
      0,
      "Child process must receive 0 session/prompt calls when cancelled before dispatch",
    );
    assert.equal(stateAfterImmediateCancel.sessions["cancel-race-01"].turns.length, 0);

    // Next turn on the same session must execute normally
    kimiImmediateCancel.clearUpdates();
    const nextTurnRes = await kimiImmediateCancel.rpc("session/prompt", {
      sessionId: "kimi_cancel-race-01",
      prompt: [{ text: "after-immediate-cancel" }],
    });
    assert.equal(nextTurnRes.result?.stopReason, "end_turn");
    assert.equal(kimiImmediateCancel.updates.length, 2);
    assert.equal(kimiImmediateCancel.updates[0].sessionId, "kimi_cancel-race-01");
    assert.equal(kimiImmediateCancel.updates[0].update.content.text, "thought-1:after-immediate-cancel");
    assert.equal(kimiImmediateCancel.updates[1].sessionId, "kimi_cancel-race-01");
    assert.equal(kimiImmediateCancel.updates[1].update.content.text, "answer-1:after-immediate-cancel");

    const stateAfterNextTurn = JSON.parse(fs.readFileSync(immediateCancelStatePath, "utf8"));
    assert.equal(
      stateAfterNextTurn.methods.filter((m) => m === "session/prompt").length,
      1,
      "Child process must receive exactly 1 session/prompt call after the next normal turn",
    );
    assert.equal(stateAfterNextTurn.sessions["cancel-race-01"].turns.length, 1);
  } finally {
    kimiImmediateCancel.close();
  }

  // 4g. Explicit KIMI_BINARY override diagnostics (missing path, directory, and unset PATH fallback)
  const kimiDiagDir = path.join(tmpHome, "kimi-diag-fixtures");
  fs.mkdirSync(kimiDiagDir, { recursive: true });
  const missingOverridePath = path.join(kimiDiagDir, "missing-kimi-bin");
  const [kProbeMissingOverride] = await callAdapter(
    kimiPluginDir,
    { HOME: missingKimiHome, USERPROFILE: missingKimiHome, PATH: "", KIMI_BINARY: missingOverridePath },
    [["agenthub/probe", {}]],
  );
  assert.equal(kProbeMissingOverride.available, false);
  assert.equal(kProbeMissingOverride.binary_path, null);
  assert.equal(kProbeMissingOverride.version, null);
  assert.ok(kProbeMissingOverride.error.includes("KIMI_BINARY"));
  assert.ok(kProbeMissingOverride.error.includes(missingOverridePath));

  const [kProbeDirOverride] = await callAdapter(
    kimiPluginDir,
    { HOME: missingKimiHome, USERPROFILE: missingKimiHome, PATH: "", KIMI_BINARY: kimiDiagDir },
    [["agenthub/probe", {}]],
  );
  assert.equal(kProbeDirOverride.available, false);
  assert.equal(kProbeDirOverride.binary_path, null);
  assert.equal(kProbeDirOverride.version, null);
  assert.ok(kProbeDirOverride.error.includes("KIMI_BINARY"));
  assert.ok(kProbeDirOverride.error.includes(kimiDiagDir));

  const [kProbeUnsetMissing] = await callAdapter(
    kimiPluginDir,
    { HOME: missingKimiHome, USERPROFILE: missingKimiHome, PATH: "", KIMI_BINARY: "" },
    [["agenthub/probe", {}]],
  );
  assert.equal(kProbeUnsetMissing.available, false);
  assert.equal(kProbeUnsetMissing.binary_path, null);
  assert.equal(kProbeUnsetMissing.version, null);
  assert.match(kProbeUnsetMissing.error, /@moonshot-ai\/kimi-code/);

  // 4h. Hardened probe negative paths & sanitized child exit diagnostics (POSIX)
  const syntheticEmailCanary = "kimi.user+diag@example.invalid";
  const syntheticSecretCanary = "KIMI_PRIVATE_CANARY_7a6b5c";

  if (process.platform !== "win32") {
    const kimiNonExecFile = path.join(kimiDiagDir, "kimi-non-exec");
    fs.writeFileSync(kimiNonExecFile, "#!/bin/sh\necho kimi-code 2.11.0-fake\n", "utf8");
    fs.chmodSync(kimiNonExecFile, 0o644);

    const kimiAuthFailScript = path.join(kimiDiagDir, "kimi-auth-fail.mjs");
    fs.writeFileSync(
      kimiAuthFailScript,
      `#!${process.execPath}\nprocess.stderr.write("Authentication required: please login\\nAccount: ${syntheticEmailCanary}\\nSecret: ${syntheticSecretCanary}\\n" + "x".repeat(6000));\nprocess.exit(1);\n`,
      "utf8",
    );
    fs.chmodSync(kimiAuthFailScript, 0o755);

    const kimiGenericFailScript = path.join(kimiDiagDir, "kimi-generic-fail.mjs");
    fs.writeFileSync(
      kimiGenericFailScript,
      `#!${process.execPath}\nprocess.stderr.write("Unexpected internal failure\\nAccount: ${syntheticEmailCanary}\\nSecret: ${syntheticSecretCanary}\\n");\nprocess.exit(2);\n`,
      "utf8",
    );
    fs.chmodSync(kimiGenericFailScript, 0o755);

    const kimiSignalScript = path.join(kimiDiagDir, "kimi-signal-fail.mjs");
    fs.writeFileSync(
      kimiSignalScript,
      `#!${process.execPath}\nprocess.stderr.write("Account: ${syntheticEmailCanary}\\nSecret: ${syntheticSecretCanary}\\n");\nprocess.kill(process.pid, "SIGTERM");\n`,
      "utf8",
    );
    fs.chmodSync(kimiSignalScript, 0o755);

    const kimiHangScript = path.join(kimiDiagDir, "kimi-hang.mjs");
    fs.writeFileSync(kimiHangScript, `#!${process.execPath}\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 60_000);\n`, "utf8");
    fs.chmodSync(kimiHangScript, 0o755);

    // Non-executable 0644 file -> EACCES probe failure
    const [kProbeEacces] = await callAdapter(
      kimiPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, KIMI_BINARY: kimiNonExecFile },
      [["agenthub/probe", {}]],
    );
    assert.equal(kProbeEacces.available, false);
    assert.equal(kProbeEacces.binary_path, kimiNonExecFile);
    assert.equal(kProbeEacces.version, null);
    assert.match(kProbeEacces.error || "", /permission error.*EACCES/i);

    // Non-zero exit (code 2) probe failure without stderr canary leaks
    const [kProbeExit2] = await callAdapter(
      kimiPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, KIMI_BINARY: kimiGenericFailScript },
      [["agenthub/probe", {}]],
    );
    const kProbeExit2Serialized = JSON.stringify(kProbeExit2);
    assert.equal(kProbeExit2.available, false);
    assert.equal(kProbeExit2.binary_path, kimiGenericFailScript);
    assert.equal(kProbeExit2.version, null);
    assert.ok((kProbeExit2.error || "").includes("code 2"));
    assert.ok((kProbeExit2.error || "").includes("process exit error"));
    assert.ok(!kProbeExit2Serialized.includes(syntheticEmailCanary));
    assert.ok(!kProbeExit2Serialized.includes(syntheticSecretCanary));

    // SIGTERM probe failure without stderr canary leaks
    const [kProbeSignal] = await callAdapter(
      kimiPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, KIMI_BINARY: kimiSignalScript },
      [["agenthub/probe", {}]],
    );
    const kProbeSignalSerialized = JSON.stringify(kProbeSignal);
    assert.equal(kProbeSignal.available, false);
    assert.equal(kProbeSignal.binary_path, kimiSignalScript);
    assert.equal(kProbeSignal.version, null);
    assert.ok((kProbeSignal.error || "").includes("SIGTERM"));
    assert.ok((kProbeSignal.error || "").includes("signal termination"));
    assert.ok(!kProbeSignalSerialized.includes(syntheticEmailCanary));
    assert.ok(!kProbeSignalSerialized.includes(syntheticSecretCanary));

    // KIMI_PROBE_TIMEOUT_MS timeout probe failure
    const [kProbeTimeout] = await callAdapter(
      kimiPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, KIMI_BINARY: kimiHangScript, KIMI_PROBE_TIMEOUT_MS: "150" },
      [["agenthub/probe", {}]],
    );
    assert.equal(kProbeTimeout.available, false);
    assert.equal(kProbeTimeout.binary_path, kimiHangScript);
    assert.equal(kProbeTimeout.version, null);
    assert.match(kProbeTimeout.error || "", /probe timeout|timed out/i);

    // Spawn EACCES handling: returns -32000 and adapter stays responsive
    const [kSpawnEacces, kSpawnAlive] = await callAdapterRaw(
      kimiPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, KIMI_BINARY: kimiNonExecFile },
      [
        ["session/new", { cwd: tmpHome }],
        ["initialize", { protocolVersion: "1.0" }],
      ],
    );
    assert.equal(kSpawnEacces.error?.code, -32000);
    assert.match(kSpawnEacces.error?.message || "", /EACCES|permission denied/i);
    assert.ok(kSpawnEacces.error?.message?.includes(kimiNonExecFile));
    assert.equal(kSpawnAlive.result?.protocolVersion, "1.0");

    // Sanitized child exit diagnostics: auth vs generic, no stderr canary leaks, no kimi_acp_exited
    const assertSanitizedKimiExit = (resp, expectedCodeText, expectedCategory) => {
      assert.equal(resp.error?.code, -32000);
      const msg = resp.error?.message || "";
      const serialized = JSON.stringify(resp);
      assert.ok(msg.includes(expectedCodeText), `Expected '${expectedCodeText}' in: ${msg}`);
      assert.ok(msg.includes(expectedCategory), `Expected '${expectedCategory}' in: ${msg}`);
      assert.ok(!msg.includes("kimi_acp_exited"), `Legacy kimi_acp_exited present in: ${msg}`);
      assert.ok(!serialized.includes(syntheticEmailCanary), `Email canary leaked: ${serialized}`);
      assert.ok(!serialized.includes(syntheticSecretCanary), `Secret canary leaked: ${serialized}`);
    };

    const [kAuthExitErr] = await callAdapterRaw(
      kimiPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, KIMI_BINARY: kimiAuthFailScript },
      [["session/new", { cwd: tmpHome }]],
    );
    assertSanitizedKimiExit(kAuthExitErr, "code 1", "authentication error");

    const [kGenericExitErr] = await callAdapterRaw(
      kimiPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, KIMI_BINARY: kimiGenericFailScript },
      [["session/new", { cwd: tmpHome }]],
    );
    assertSanitizedKimiExit(kGenericExitErr, "code 2", "process exit error");
    assert.notEqual(kAuthExitErr.error?.message, kGenericExitErr.error?.message);
  }

  // 4i. Control timeout (KIMI_ACP_REQUEST_TIMEOUT_MS) with uninitialized-child SIGTERM recovery
  const controlTimeoutStatePath = path.join(tmpHome, "fake-kimi-control-timeout-state.json");
  const hangInitOnceStatePath = path.join(tmpHome, "fake-kimi-hang-init-once.json");
  const kimiControlTimeoutClient = startKimiInteractiveAdapter(kimiPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    KIMI_BINARY: fakeKimiBin,
    FAKE_KIMI_STATE: controlTimeoutStatePath,
    FAKE_KIMI_HANG_INIT_ONCE_STATE: hangInitOnceStatePath,
    FAKE_KIMI_NEW_IDS: "recovered-01",
    KIMI_ACP_REQUEST_TIMEOUT_MS: "750",
  });
  try {
    const timedOutNew = await kimiControlTimeoutClient.rpc("session/new", { cwd: tmpHome, mcpServers: [] });
    assert.equal(timedOutNew.error?.code, -32000);
    assert.match(timedOutNew.error?.message || "", /timed out/i);
    assert.match(timedOutNew.error?.message || "", /initialize/i);
    assert.equal(JSON.parse(fs.readFileSync(hangInitOnceStatePath, "utf8")).hungOnce, true);

    const recoveredNew = await kimiControlTimeoutClient.rpc("session/new", { cwd: tmpHome, mcpServers: [] });
    assert.equal(recoveredNew.result?.sessionId, "kimi_recovered-01");
  } finally {
    kimiControlTimeoutClient.close();
  }

  // 4j. Prompt timeout (KIMI_ACP_PROMPT_TIMEOUT_MS) with session/cancel forwarding and recovery
  const promptTimeoutStatePath = path.join(tmpHome, "fake-kimi-prompt-timeout-state.json");
  const kimiPromptTimeoutClient = startKimiInteractiveAdapter(kimiPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    KIMI_BINARY: fakeKimiBin,
    FAKE_KIMI_STATE: promptTimeoutStatePath,
    FAKE_KIMI_NEW_IDS: "prompt-timeout-01",
    KIMI_ACP_PROMPT_TIMEOUT_MS: "150",
  });
  try {
    const ptNew = await kimiPromptTimeoutClient.rpc("session/new", { cwd: tmpHome, mcpServers: [] });
    assert.equal(ptNew.result?.sessionId, "kimi_prompt-timeout-01");

    const ptTimedOut = await kimiPromptTimeoutClient.rpc("session/prompt", {
      sessionId: "kimi_prompt-timeout-01",
      prompt: [{ text: "trigger-hang" }],
    });
    assert.equal(ptTimedOut.error?.code, -32000);
    assert.match(ptTimedOut.error?.message || "", /timed out/i);
    assert.match(ptTimedOut.error?.message || "", /session\/prompt/i);

    await new Promise((r) => setTimeout(r, 80));
    const stateAfterPromptTimeout = JSON.parse(fs.readFileSync(promptTimeoutStatePath, "utf8"));
    assert.deepEqual(stateAfterPromptTimeout.cancelled, ["prompt-timeout-01"]);

    kimiPromptTimeoutClient.clearUpdates();
    const ptRecovered = await kimiPromptTimeoutClient.rpc("session/prompt", {
      sessionId: "kimi_prompt-timeout-01",
      prompt: [{ text: "after-prompt-timeout" }],
    });
    assert.equal(ptRecovered.result?.stopReason, "end_turn");
    assert.equal(kimiPromptTimeoutClient.updates.length, 2);
    assert.equal(kimiPromptTimeoutClient.updates[0].update.content.text, "thought-1:after-prompt-timeout");
    assert.equal(kimiPromptTimeoutClient.updates[1].update.content.text, "answer-1:after-prompt-timeout");
  } finally {
    kimiPromptTimeoutClient.close();
  }
  console.log("PASS: kimi_cli ACP plugin fixture test");
}
