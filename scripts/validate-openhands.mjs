import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  callAdapter as sharedCallAdapter,
  callAdapterRaw as sharedCallAdapterRaw,
  startAdapterSession,
} from "./adapter-rpc-client.mjs";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter }) {
  // 4. OpenHands CLI ACP plugin synthetic & fake-CLI tests (container-free)
  const ohEntry = registry.plugins.find((p) => p.id === "openhands");
  assert.ok(ohEntry, "openhands missing from registry.json");
  assert.equal(ohEntry.session_prefix, "openhands_");
  assert.equal(ohEntry.min_runner_version, "2.8.0");
  assert.equal(ohEntry.capabilities?.approvals, true);
  assert.deepEqual(ohEntry.runtime?.binary_hints, ["openhands"]);

  const ohPluginDir = path.join(rootDir, "plugins/openhands");
  const {
    resolveSpawnSpec: resolveOhSpawn,
    isValidSessionUuid: isOhUuid,
    mapHostPathToSandbox,
    mapSandboxPathToHost,
  } = await import(pathToFileURL(path.join(ohPluginDir, "adapter.mjs")).href);

  // 4a. Direct unit checks for UUID validation & bidirectional path mapping
  const ohHostRoot = path.join(tmpHome, "oh-workspace");
  const ohOutsideDir = path.join(tmpHome, "oh-outside");
  fs.mkdirSync(path.join(ohHostRoot, "src"), { recursive: true });
  fs.mkdirSync(ohOutsideDir, { recursive: true });
  fs.writeFileSync(path.join(ohHostRoot, "src", "main.js"), "console.log('ok');\n");
  fs.writeFileSync(path.join(ohOutsideDir, "secret.txt"), "TOP_SECRET\n");
  const ohEscapeLink = path.join(ohHostRoot, "escape-link");
  let ohSymlinkCreated = false;
  try {
    fs.symlinkSync(ohOutsideDir, ohEscapeLink, "dir");
    ohSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  assert.equal(isOhUuid("11111111-2222-4333-8444-555555555555"), true);
  assert.equal(isOhUuid("../outside"), false);
  assert.equal(isOhUuid("not-a-uuid"), false);
  assert.equal(
    mapHostPathToSandbox(path.join(ohHostRoot, "src", "main.js"), ohHostRoot, "/workspace"),
    "/workspace/src/main.js",
  );
  assert.equal(
    mapSandboxPathToHost("/workspace/src/main.js", ohHostRoot, "/workspace"),
    path.join(ohHostRoot, "src", "main.js"),
  );
  assert.throws(() =>
    mapHostPathToSandbox(path.join(ohHostRoot, "..", "oh-outside", "secret.txt"), ohHostRoot, "/workspace"),
  );
  assert.throws(() =>
    mapSandboxPathToHost("/workspace/../../etc/passwd", ohHostRoot, "/workspace"),
  );
  assert.throws(() =>
    mapSandboxPathToHost("/etc/passwd", ohHostRoot, "/workspace"),
  );
  if (ohSymlinkCreated) {
    assert.throws(() =>
      mapHostPathToSandbox(path.join(ohEscapeLink, "secret.txt"), ohHostRoot, "/workspace"),
    );
    assert.throws(() =>
      mapSandboxPathToHost("/workspace/escape-link/secret.txt", ohHostRoot, "/workspace"),
    );
  }

  // 4b. Explicit OPENHANDS_BINARY override diagnostics (missing path, directory, and unset fallback)
  const ohMissingPath = path.join(tmpHome, "does-not-exist-openhands");
  const ohMissingEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PATH: "",
    OPENHANDS_BINARY: ohMissingPath,
  };
  const [ohInitMissing, ohProbeMissing] = await callAdapter(ohPluginDir, ohMissingEnv, [
    ["initialize", { protocolVersion: 1 }],
    ["agenthub/probe", {}],
  ]);
  assert.equal(ohInitMissing.protocolVersion, 1);
  assert.equal(ohProbeMissing.available, false);
  assert.equal(ohProbeMissing.binary_path, null);
  assert.equal(ohProbeMissing.version, null);
  assert.ok(ohProbeMissing.error.includes("OPENHANDS_BINARY"));
  assert.ok(ohProbeMissing.error.includes(ohMissingPath));

  const ohOverrideDir = path.join(tmpHome, "oh-override-dir");
  fs.mkdirSync(ohOverrideDir, { recursive: true });
  const [ohProbeDirOverride] = await callAdapter(
    ohPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", OPENHANDS_BINARY: ohOverrideDir },
    [["agenthub/probe", {}]],
  );
  assert.equal(ohProbeDirOverride.available, false);
  assert.equal(ohProbeDirOverride.binary_path, null);
  assert.equal(ohProbeDirOverride.version, null);
  assert.ok(ohProbeDirOverride.error.includes("OPENHANDS_BINARY"));
  assert.ok(ohProbeDirOverride.error.includes(ohOverrideDir));

  const [ohProbeUnsetMissing] = await callAdapter(
    ohPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", OPENHANDS_BINARY: "" },
    [["agenthub/probe", {}]],
  );
  assert.equal(ohProbeUnsetMissing.available, false);
  assert.equal(ohProbeUnsetMissing.binary_path, null);
  assert.equal(ohProbeUnsetMissing.version, null);
  assert.match(ohProbeUnsetMissing.error || "", /openhands CLI not found/i);

  // 4c. Local persistence discover / history / models + malformed & symlink rejection
  const ohPersistDir = path.join(tmpHome, ".openhands");
  const validConvUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const nonexistentUuid = "12345678-1234-4123-8123-123456789abc";
  const ohConvEventsDir = path.join(ohPersistDir, "conversations", validConvUuid, "events");
  fs.mkdirSync(ohConvEventsDir, { recursive: true });
  fs.writeFileSync(
    path.join(ohPersistDir, "conversations", validConvUuid, "base_state.json"),
    JSON.stringify({
      workspace: { working_dir: ohHostRoot },
      agent: { llm: { model: "claude-sonnet-4-5" } },
    }),
  );
  fs.writeFileSync(
    path.join(ohConvEventsDir, "event-00001.json"),
    JSON.stringify({
      kind: "MessageEvent",
      source: "user",
      timestamp: "2026-12-20T10:00:00Z",
      llm_message: { role: "user", content: [{ type: "text", text: "Fix path mapping bug" }] },
    }),
  );
  fs.writeFileSync(
    path.join(ohConvEventsDir, "event-00002.json"),
    JSON.stringify({
      kind: "MessageEvent",
      source: "agent",
      timestamp: "2026-12-20T10:00:05Z",
      thought: "Inspecting workspace paths",
      llm_message: { role: "assistant", content: "Path mapping fixed." },
    }),
  );
  fs.writeFileSync(
    path.join(ohPersistDir, "agent_settings.json"),
    JSON.stringify({ llm: { model: "claude-sonnet-4-5" } }),
  );

  // Symlinked UUID conversation pointing outside persistence dir
  const symlinkConvUuid = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const outsideConvDir = path.join(tmpHome, "outside-oh-conv");
  fs.mkdirSync(path.join(outsideConvDir, "events"), { recursive: true });
  fs.writeFileSync(
    path.join(outsideConvDir, "events", "event-00001.json"),
    JSON.stringify({ source: "user", message: "CANARY_OH_SYMLINK_ESCAPE" }),
  );
  let ohConvSymlinkCreated = false;
  try {
    fs.symlinkSync(outsideConvDir, path.join(ohPersistDir, "conversations", symlinkConvUuid), "dir");
    ohConvSymlinkCreated = true;
  } catch {
    // ignore on platforms without symlink permissions
  }

  const ohPersistEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PATH: "",
    OPENHANDS_BINARY: path.join(tmpHome, "does-not-exist-openhands"),
    OPENHANDS_PERSISTENCE_DIR: ohPersistDir,
    LLM_MODEL: "gpt-5-codex",
  };
  const [ohDisc, ohModels, ohHist, ohHistMissing] = await callAdapter(ohPluginDir, ohPersistEnv, [
    ["agenthub/discover", {}],
    ["agenthub/models", {}],
    ["agenthub/history", { sessionId: `openhands_${validConvUuid}` }],
    ["agenthub/history", { sessionId: `openhands_${nonexistentUuid}` }],
  ]);
  assert.equal(ohDisc.sessions.length, 1);
  assert.equal(ohDisc.sessions[0].id, `openhands_${validConvUuid}`);
  assert.equal(ohDisc.sessions[0].title, "Fix path mapping bug");
  assert.equal(ohDisc.sessions[0].model, "claude-sonnet-4-5");
  assert.equal(ohDisc.sessions[0].cwd, ohHostRoot);
  assert.deepEqual(
    ohModels.models.map((m) => m.id),
    ["claude-sonnet-4-5", "gpt-5-codex"],
  );
  assert.equal(ohHist.items.length, 3);
  assert.equal(ohHist.items[0].type, "userMessage");
  assert.equal(ohHist.items[1].type, "thinking");
  assert.equal(ohHist.items[2].type, "agentMessage");
  assert.deepEqual(ohHistMissing.items, []);

  const ohSecReqs = [
    ["agenthub/history", { sessionId: "openhands_../../../outside" }],
    ["agenthub/history", { sessionId: "not-a-uuid" }],
    ["agenthub/history", { sessionId: "openhands_-flag" }],
    ["session/load", { sessionId: "openhands_../../../outside" }],
    ["session/load", { sessionId: "not-a-uuid" }],
    ["session/prompt", { sessionId: "not-a-uuid", prompt: [{ type: "text", text: "hi" }] }],
    ["session/set_mode", { sessionId: "not-a-uuid", modeId: "code" }],
  ];
  if (ohConvSymlinkCreated) {
    ohSecReqs.push(["agenthub/history", { sessionId: `openhands_${symlinkConvUuid}` }]);
  }
  const ohSecResps = await callAdapterRaw(ohPluginDir, ohPersistEnv, ohSecReqs);
  for (const resp of ohSecResps) {
    assert.equal(resp.error?.code, -32602, `Expected -32602 for malformed/escaping id, got ${JSON.stringify(resp)}`);
  }

  // 4d. Fake openhands CLI (`--version` and `acp`) for live stdio protocol, streaming, cancel & EOF reclamation
  const fakeOhBin = path.join(tmpHome, "fake-openhands");
  const fakeOhPidFile = path.join(tmpHome, "fake-oh.pid");
  const fakeOhInitCountFile = path.join(tmpHome, "fake-oh-init-count.txt");
  const fakeOhScript = `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("OpenHands CLI 1.16.0\\n");
  process.exit(0);
}
if (args[0] !== "acp") {
  process.stderr.write("Unsupported subcommand\\n");
  process.exit(2);
}
if (process.env.FAKE_OH_PID_FILE) {
  fs.writeFileSync(process.env.FAKE_OH_PID_FILE, String(process.pid), "utf8");
}
if (process.env.FAKE_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {
    // Intentionally ignore SIGTERM to verify SIGKILL escalation
  });
}

const SESSION_UUID = "22222222-3333-4444-8555-666666666666";
const initDelayMs = Number(process.env.FAKE_INIT_DELAY_MS || "0");
const rejectDupInit = process.env.FAKE_REJECT_DUP_INIT === "1";
const failFirstInit = process.env.FAKE_FAIL_FIRST_INIT === "1";
const multiSession = process.env.FAKE_MULTI_SESSION === "1";
const cancelMode = process.env.FAKE_CANCEL_MODE === "1";
const hangInitOnceFile = process.env.FAKE_HANG_INIT_ONCE_FILE || "";
const hangSetMode = process.env.FAKE_HANG_SET_MODE === "1";
const manualPermMode = process.env.FAKE_MANUAL_PERM_MODE === "1";
const logFile = process.env.FAKE_LOG_FILE || "";
let initCount = 0;
let initSucceeded = false;
let initInFlight = false;
let sessionSeq = 0;
let turnCount = 0;
let pendingTurn2 = null;
let pendingPerm = null;
const pendingPermsById = new Map();
const pendingPromptsBySession = new Map();
let permCounter = 0;

function logEvent(obj) {
  if (logFile) {
    fs.appendFileSync(logFile, JSON.stringify(obj) + "\\n", "utf8");
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.id !== undefined && msg.method === undefined && pendingPermsById.has(msg.id)) {
    const entry = pendingPermsById.get(msg.id);
    pendingPermsById.delete(msg.id);
    pendingPromptsBySession.delete(entry.sessionId);
    logEvent({ method: "permission_reply", sessionId: entry.sessionId, permId: msg.id });
    send({ jsonrpc: "2.0", id: entry.promptReqId, result: { stopReason: "end_turn" } });
    return;
  }

  if (msg.id !== undefined && msg.method === undefined && pendingPerm && msg.id === pendingPerm.permId) {
    const { promptReqId, sessionId } = pendingPerm;
    pendingPerm = null;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          title: "Edit main.js",
          locations: [
            { path: "/workspace/src/main.js", line: 1 },
            { path: "/workspace/../../etc/passwd", line: 1 },
            { path: "/workspace/escape-link/secret.txt", line: 1 },
          ],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 1 complete (approved)" },
        },
      },
    });
    send({ jsonrpc: "2.0", id: promptReqId, result: { stopReason: "end_turn" } });
    return;
  }

  if (msg.method === "initialize") {
    initCount += 1;
    if (process.env.FAKE_INIT_COUNT_FILE) {
      fs.writeFileSync(process.env.FAKE_INIT_COUNT_FILE, String(initCount), "utf8");
    }
    if (msg.params?.protocolVersion !== 1) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Expected integer protocolVersion 1" } });
      return;
    }
    if (rejectDupInit && (initSucceeded || initInFlight)) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "duplicate initialize" } });
      return;
    }
    if (hangInitOnceFile) {
      let hungOnce = false;
      try {
        hungOnce = JSON.parse(fs.readFileSync(hangInitOnceFile, "utf8")).hungOnce === true;
      } catch {
        hungOnce = false;
      }
      if (!hungOnce) {
        fs.writeFileSync(hangInitOnceFile, JSON.stringify({ hungOnce: true, pid: process.pid }), "utf8");
        setInterval(() => {}, 60_000);
        return;
      }
    }
    initInFlight = true;
    const finishInit = () => {
      initInFlight = false;
      if (failFirstInit && initCount === 1) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "transient initialize failure" } });
        return;
      }
      initSucceeded = true;
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    };
    if (initDelayMs > 0) {
      setTimeout(finishInit, initDelayMs);
    } else {
      finishInit();
    }
    return;
  }

  if (msg.method === "session/new") {
    if (msg.params?.cwd !== "/workspace") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Expected sandbox cwd /workspace" } });
      return;
    }
    sessionSeq += 1;
    const sid = multiSession
      ? \`22222222-3333-4444-8555-\${String(sessionSeq).padStart(12, "0")}\`
      : SESSION_UUID;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }

  if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
    return;
  }

  if (msg.method === "session/set_mode") {
    if (hangSetMode) {
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { modeId: msg.params.modeId } });
    return;
  }

  if (msg.method === "session/cancel") {
    logEvent({ method: "session/cancel", sessionId: msg.params?.sessionId || null });
    const targetSid = msg.params?.sessionId || "";
    if (targetSid && pendingPromptsBySession.has(targetSid)) {
      const reqId = pendingPromptsBySession.get(targetSid);
      pendingPromptsBySession.delete(targetSid);
      send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "cancelled" } });
      return;
    }
    if (pendingTurn2) {
      const reqId = pendingTurn2;
      pendingTurn2 = null;
      send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const promptText = String(msg.params?.prompt?.[0]?.text || "");
    logEvent({ method: "session/prompt", sessionId: msg.params?.sessionId || null, text: promptText });
    if (manualPermMode) {
      if (promptText.includes("WAIT_PERM")) {
        const permId = \`child-perm-\${++permCounter}\`;
        pendingPermsById.set(permId, { promptReqId: msg.id, sessionId: msg.params.sessionId });
        pendingPromptsBySession.set(msg.params.sessionId, msg.id);
        send({
          jsonrpc: "2.0",
          id: permId,
          method: "session/request_permission",
          params: {
            sessionId: msg.params.sessionId,
            toolCall: { title: "Manual approval", locations: [{ path: "/workspace/src/main.js" }] },
            options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
          },
        });
        return;
      }
      if (promptText.includes("HANG_PROMPT")) {
        return;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (cancelMode) {
      if (promptText.includes("HOLD")) {
        pendingTurn2 = msg.id;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "In-flight streaming..." },
            },
          },
        });
        return;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    turnCount += 1;
    if (turnCount === 1) {
      const resourceItem = (msg.params?.prompt || []).find((p) => p.type === "resource_link");
      if (!resourceItem || resourceItem.path !== "/workspace/src/main.js" || resourceItem.uri !== "file:///workspace/src/main.js") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unmapped prompt resource path: " + JSON.stringify(resourceItem) } });
        return;
      }
      const permId = "child-perm-1";
      pendingPerm = { permId, promptReqId: msg.id, sessionId: msg.params.sessionId };
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { title: "Edit main.js", locations: [{ path: "/workspace/src/main.js" }] },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
        },
      });
      return;
    }
    pendingTurn2 = msg.id;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 streaming..." },
        },
      },
    });
  }
});

// Keep event loop alive even if stdin closes, simulating upstream OpenHands-CLI infinite wait loop
setInterval(() => {}, 1000);
`;
  fs.writeFileSync(fakeOhBin, fakeOhScript, { mode: 0o755 });

  async function runOpenHandsLiveSession(extraEnv = {}, { autoApprovePermissions = true } = {}) {
    const updates = [];
    const permRequests = [];
    let onUpdate = null;
    let onPerm = null;

    const session = startAdapterSession(
      ohPluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        OPENHANDS_BINARY: fakeOhBin,
        OPENHANDS_SANDBOX_ROOT: "/workspace",
        FAKE_OH_PID_FILE: fakeOhPidFile,
        ...extraEnv,
      },
      {
        onNotification: (msg) => {
          if (msg.method === "session/update") {
            updates.push(msg.params);
            if (onUpdate) onUpdate(msg.params);
          }
        },
        onRequest: (msg) => {
          if (msg.method === "session/request_permission") {
            permRequests.push(msg);
            if (onPerm) onPerm(msg);
            if (autoApprovePermissions) {
              session.respond(msg.id, { outcome: { outcome: "selected", optionId: "allow_once" } });
            }
          }
        },
      },
    );

    const replyPerm = (permId, optionId = "allow_once") => {
      session.respond(permId, { outcome: { outcome: "selected", optionId } });
    };
    const waitForPerm = (predicate) =>
      new Promise((resolve) => {
        const existing = permRequests.find(predicate);
        if (existing) {
          resolve(existing);
          return;
        }
        onPerm = (p) => {
          if (predicate(p)) {
            onPerm = null;
            resolve(p);
          }
        };
      });
    const rpcPromptWithImmediateCancel = (promptParams, cancelParams = {}) =>
      session.writeBatch([
        {
          request: true,
          method: "session/prompt",
          params: promptParams,
        },
        {
          method: "session/cancel",
          params: { sessionId: promptParams.sessionId, ...cancelParams },
        },
      ])[0];
    const waitForUpdate = (predicate) =>
      new Promise((resolve) => {
        const existing = updates.find(predicate);
        if (existing) {
          resolve(existing);
          return;
        }
        onUpdate = (u) => {
          if (predicate(u)) {
            onUpdate = null;
            resolve(u);
          }
        };
      });

    return {
      child: session.child,
      rpc: session.rpcRaw,
      notify: session.notify,
      replyPerm,
      waitForPerm,
      rpcPromptWithImmediateCancel,
      updates,
      permRequests,
      waitForUpdate,
    };
  }

  // Test full two-turn session + permission + path mapping + cancel + EOF reclamation
  if (fs.existsSync(fakeOhPidFile)) fs.unlinkSync(fakeOhPidFile);
  const live = await runOpenHandsLiveSession();
  const ohProbeOk = await live.rpc("agenthub/probe", {});
  assert.equal(ohProbeOk.result?.available, true);
  assert.equal(ohProbeOk.result?.version, "OpenHands CLI 1.16.0");

  const ohNew = await live.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] });
  assert.equal(ohNew.result?.sessionId, "openhands_22222222-3333-4444-8555-666666666666");
  assert.equal(ohNew.result?.cwd, ohHostRoot);

  const ohLoad = await live.rpc("session/load", {
    sessionId: ohNew.result.sessionId,
    cwd: ohHostRoot,
    mcpServers: [],
  });
  assert.equal(ohLoad.result?.sessionId, ohNew.result.sessionId);

  const ohMode = await live.rpc("session/set_mode", {
    sessionId: ohNew.result.sessionId,
    modeId: "code",
  });
  assert.equal(ohMode.result?.modeId, "code");

  const turn1 = await live.rpc("session/prompt", {
    sessionId: ohNew.result.sessionId,
    prompt: [
      { type: "text", text: "Edit main.js" },
      {
        type: "resource_link",
        path: path.join(ohHostRoot, "src", "main.js"),
        uri: pathToFileURL(path.join(ohHostRoot, "src", "main.js")).href,
      },
    ],
  });
  assert.equal(turn1.result?.stopReason, "end_turn");
  assert.equal(live.permRequests.length, 1);
  assert.equal(live.permRequests[0].params.sessionId, ohNew.result.sessionId);
  assert.equal(
    live.permRequests[0].params.toolCall.locations[0].path,
    path.join(ohHostRoot, "src", "main.js"),
  );
  const toolUpdate = live.updates.find((u) => u.update?.sessionUpdate === "tool_call");
  assert.ok(toolUpdate, "Expected tool_call session/update");
  assert.equal(toolUpdate.sessionId, ohNew.result.sessionId);
  // Only the contained /workspace/src/main.js location should survive; traversal & symlink escapes must be stripped
  assert.deepEqual(
    toolUpdate.update.locations.map((l) => l.path),
    [path.join(ohHostRoot, "src", "main.js")],
  );

  // Prompt traversal & symlink escape rejection end-to-end
  const promptTrav = await live.rpc("session/prompt", {
    sessionId: ohNew.result.sessionId,
    prompt: [{ type: "resource_link", path: path.join(ohHostRoot, "..", "oh-outside", "secret.txt") }],
  });
  assert.equal(promptTrav.error?.code, -32602);
  if (ohSymlinkCreated) {
    const promptSym = await live.rpc("session/prompt", {
      sessionId: ohNew.result.sessionId,
      prompt: [{ type: "resource_link", path: path.join(ohEscapeLink, "secret.txt") }],
    });
    assert.equal(promptSym.error?.code, -32602);
  }

  // Turn 2 + session/cancel
  const turn2Promise = live.rpc("session/prompt", {
    sessionId: ohNew.result.sessionId,
    prompt: [{ type: "text", text: "Start long task" }],
  });
  await live.waitForUpdate(
    (u) => u.update?.sessionUpdate === "agent_message_chunk" && u.update?.content?.text === "Turn 2 streaming...",
  );
  live.notify("session/cancel", { sessionId: ohNew.result.sessionId });
  const turn2 = await turn2Promise;
  assert.equal(turn2.result?.stopReason, "cancelled");

  // EOF child-process reclamation check (PID liveness)
  const fakePid1 = Number(fs.readFileSync(fakeOhPidFile, "utf8").trim());
  assert.ok(Number.isInteger(fakePid1) && fakePid1 > 0);
  const adapterExit1 = new Promise((resolve) => live.child.once("exit", resolve));
  live.child.stdin.end();
  await adapterExit1;
  assert.throws(() => process.kill(fakePid1, 0), { code: "ESRCH" });

  // SIGTERM -> SIGKILL escalation check when child ignores SIGTERM
  fs.unlinkSync(fakeOhPidFile);
  const stubborn = await runOpenHandsLiveSession({
    FAKE_IGNORE_SIGTERM: "1",
    OPENHANDS_KILL_GRACE_MS: "80",
  });
  const stubbornNew = await stubborn.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] });
  assert.equal(stubbornNew.result?.sessionId, "openhands_22222222-3333-4444-8555-666666666666");
  const fakePid2 = Number(fs.readFileSync(fakeOhPidFile, "utf8").trim());
  assert.ok(Number.isInteger(fakePid2) && fakePid2 > 0);
  const adapterExit2 = new Promise((resolve) => stubborn.child.once("exit", resolve));
  stubborn.child.stdin.end();
  await adapterExit2;
  assert.throws(() => process.kill(fakePid2, 0), { code: "ESRCH" });

  // Concurrent cold-start session/new must deduplicate initialize handshake per child instance
  if (fs.existsSync(fakeOhPidFile)) fs.unlinkSync(fakeOhPidFile);
  if (fs.existsSync(fakeOhInitCountFile)) fs.unlinkSync(fakeOhInitCountFile);
  const concurrent = await runOpenHandsLiveSession({
    FAKE_INIT_DELAY_MS: "150",
    FAKE_REJECT_DUP_INIT: "1",
    FAKE_MULTI_SESSION: "1",
    FAKE_INIT_COUNT_FILE: fakeOhInitCountFile,
  });
  const [concNew1, concNew2] = await Promise.all([
    concurrent.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] }),
    concurrent.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] }),
  ]);
  assert.equal(concNew1.error, undefined, `Unexpected error on concurrent session/new #1: ${JSON.stringify(concNew1)}`);
  assert.equal(concNew2.error, undefined, `Unexpected error on concurrent session/new #2: ${JSON.stringify(concNew2)}`);
  assert.ok(concNew1.result?.sessionId?.startsWith("openhands_"));
  assert.ok(concNew2.result?.sessionId?.startsWith("openhands_"));
  assert.notEqual(concNew1.result.sessionId, concNew2.result.sessionId);
  assert.equal(Number(fs.readFileSync(fakeOhInitCountFile, "utf8").trim()), 1);

  // Killing the child resets init state so the next session/new spawns and handshakes a fresh child once
  const concPid1 = Number(fs.readFileSync(fakeOhPidFile, "utf8").trim());
  assert.ok(Number.isInteger(concPid1) && concPid1 > 0);
  process.kill(concPid1, "SIGKILL");
  for (let i = 0; i < 40; i += 1) {
    try {
      process.kill(concPid1, 0);
      await new Promise((r) => setTimeout(r, 10));
    } catch {
      break;
    }
  }
  await new Promise((r) => setTimeout(r, 30));
  const concAfterCrash = await concurrent.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] });
  assert.equal(concAfterCrash.error, undefined, `Unexpected error after child exit: ${JSON.stringify(concAfterCrash)}`);
  assert.ok(concAfterCrash.result?.sessionId?.startsWith("openhands_"));
  const concPid2 = Number(fs.readFileSync(fakeOhPidFile, "utf8").trim());
  assert.notEqual(concPid2, concPid1);
  assert.equal(Number(fs.readFileSync(fakeOhInitCountFile, "utf8").trim()), 1);
  const adapterExit3 = new Promise((resolve) => concurrent.child.once("exit", resolve));
  concurrent.child.stdin.end();
  await adapterExit3;
  assert.throws(() => process.kill(concPid2, 0), { code: "ESRCH" });

  // Failed cold-start initialize clears shared Promise so subsequent concurrent requests can retry cleanly
  if (fs.existsSync(fakeOhPidFile)) fs.unlinkSync(fakeOhPidFile);
  if (fs.existsSync(fakeOhInitCountFile)) fs.unlinkSync(fakeOhInitCountFile);
  const retryable = await runOpenHandsLiveSession({
    FAKE_INIT_DELAY_MS: "50",
    FAKE_FAIL_FIRST_INIT: "1",
    FAKE_REJECT_DUP_INIT: "1",
    FAKE_MULTI_SESSION: "1",
    FAKE_INIT_COUNT_FILE: fakeOhInitCountFile,
  });
  const [failNew1, failNew2] = await Promise.all([
    retryable.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] }),
    retryable.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] }),
  ]);
  assert.equal(failNew1.error?.code, -32000);
  assert.equal(failNew2.error?.code, -32000);
  assert.equal(Number(fs.readFileSync(fakeOhInitCountFile, "utf8").trim()), 1);

  const [retryNew1, retryNew2] = await Promise.all([
    retryable.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] }),
    retryable.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] }),
  ]);
  assert.equal(retryNew1.error, undefined, `Unexpected error on retry session/new #1: ${JSON.stringify(retryNew1)}`);
  assert.equal(retryNew2.error, undefined, `Unexpected error on retry session/new #2: ${JSON.stringify(retryNew2)}`);
  assert.ok(retryNew1.result?.sessionId?.startsWith("openhands_"));
  assert.ok(retryNew2.result?.sessionId?.startsWith("openhands_"));
  assert.notEqual(retryNew1.result.sessionId, retryNew2.result.sessionId);
  assert.equal(Number(fs.readFileSync(fakeOhInitCountFile, "utf8").trim()), 2);
  const retryPid = Number(fs.readFileSync(fakeOhPidFile, "utf8").trim());
  const adapterExit4 = new Promise((resolve) => retryable.child.once("exit", resolve));
  retryable.child.stdin.end();
  await adapterExit4;
  assert.throws(() => process.kill(retryPid, 0), { code: "ESRCH" });

  // Same-batch immediate cancel (session/prompt + session/cancel in single stdin.write),
  // in-flight cancel, and subsequent normal turn regression
  const fakeOhCancelLogFile = path.join(tmpHome, "fake-openhands-cancel.log");
  if (fs.existsSync(fakeOhPidFile)) fs.unlinkSync(fakeOhPidFile);
  if (fs.existsSync(fakeOhCancelLogFile)) fs.unlinkSync(fakeOhCancelLogFile);
  const ohCancelSession = await runOpenHandsLiveSession({
    FAKE_CANCEL_MODE: "1",
    FAKE_LOG_FILE: fakeOhCancelLogFile,
  });
  const cancelNew = await ohCancelSession.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] });
  assert.equal(cancelNew.result?.sessionId, "openhands_22222222-3333-4444-8555-666666666666");

  // 1) Same-batch prompt + notification cancel: must resolve cancelled and NEVER dispatch to CLI
  const immediateCancelRes = await ohCancelSession.rpcPromptWithImmediateCancel({
    sessionId: cancelNew.result.sessionId,
    prompt: [{ type: "text", text: "Should never reach CLI" }],
  });
  assert.equal(immediateCancelRes.result?.stopReason, "cancelled");
  const readCancelLog = () =>
    fs.existsSync(fakeOhCancelLogFile)
      ? fs
          .readFileSync(fakeOhCancelLogFile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  assert.deepEqual(
    readCancelLog().filter((e) => e.method === "session/prompt"),
    [],
    "Same-batch cancelled prompt must not be dispatched to CLI",
  );

  // 2) Next turn after same-batch cancel must dispatch and finish normally
  const afterImmediateRes = await ohCancelSession.rpc("session/prompt", {
    sessionId: cancelNew.result.sessionId,
    prompt: [{ type: "text", text: "Normal turn after immediate cancel" }],
  });
  assert.equal(afterImmediateRes.result?.stopReason, "end_turn");
  assert.deepEqual(
    readCancelLog()
      .filter((e) => e.method === "session/prompt")
      .map((e) => e.text),
    ["Normal turn after immediate cancel"],
  );

  // 3) In-flight cancel: once dispatched to CLI, cancel notification must still be forwarded
  const inFlightPromise = ohCancelSession.rpc("session/prompt", {
    sessionId: cancelNew.result.sessionId,
    prompt: [{ type: "text", text: "HOLD in-flight task" }],
  });
  await ohCancelSession.waitForUpdate(
    (u) => u.update?.sessionUpdate === "agent_message_chunk" && u.update?.content?.text === "In-flight streaming...",
  );
  ohCancelSession.notify("session/cancel", { sessionId: cancelNew.result.sessionId });
  const inFlightRes = await inFlightPromise;
  assert.equal(inFlightRes.result?.stopReason, "cancelled");

  // 4) Next turn after in-flight cancel must still succeed
  const afterInFlightRes = await ohCancelSession.rpc("session/prompt", {
    sessionId: cancelNew.result.sessionId,
    prompt: [{ type: "text", text: "Normal turn after in-flight cancel" }],
  });
  assert.equal(afterInFlightRes.result?.stopReason, "end_turn");
  const finalCancelLog = readCancelLog();
  assert.deepEqual(
    finalCancelLog.filter((e) => e.method === "session/prompt").map((e) => e.text),
    [
      "Normal turn after immediate cancel",
      "HOLD in-flight task",
      "Normal turn after in-flight cancel",
    ],
  );
  assert.equal(
    finalCancelLog.filter((e) => e.method === "session/cancel").length,
    1,
    "Only the in-flight cancel should be forwarded to CLI",
  );

  const cancelPid = Number(fs.readFileSync(fakeOhPidFile, "utf8").trim());
  const adapterExit5 = new Promise((resolve) => ohCancelSession.child.once("exit", resolve));
  ohCancelSession.child.stdin.end();
  await adapterExit5;
  assert.throws(() => process.kill(cancelPid, 0), { code: "ESRCH" });

  // 4e. Hardened probe negative paths, EACCES launch recovery, and sanitized child exit diagnostics (POSIX)
  const syntheticEmailCanary = "openhands.user+diag@example.invalid";
  const syntheticSecretCanary = "OPENHANDS_PRIVATE_CANARY_sk_test_9f8e7d";

  if (process.platform !== "win32") {
    const ohDiagDir = path.join(tmpHome, "oh-diag-fixtures");
    fs.mkdirSync(ohDiagDir, { recursive: true });

    const ohNonExecFile = path.join(ohDiagDir, "openhands-non-exec");
    fs.writeFileSync(ohNonExecFile, "#!/bin/sh\necho OpenHands CLI 1.16.0\n", "utf8");
    fs.chmodSync(ohNonExecFile, 0o644);

    const ohAuthFailScript = path.join(ohDiagDir, "openhands-auth-fail.mjs");
    fs.writeFileSync(
      ohAuthFailScript,
      `#!${process.execPath}\nprocess.stderr.write("Authentication failed: invalid API key\\nAccount: ${syntheticEmailCanary}\\nSECRET_TOKEN=${syntheticSecretCanary}\\n" + "x".repeat(6000));\nprocess.exit(1);\n`,
      "utf8",
    );
    fs.chmodSync(ohAuthFailScript, 0o755);

    const ohGenericFailScript = path.join(ohDiagDir, "openhands-generic-fail.mjs");
    fs.writeFileSync(
      ohGenericFailScript,
      `#!${process.execPath}\nprocess.stderr.write("Unexpected internal failure\\nAccount: ${syntheticEmailCanary}\\nSECRET_TOKEN=${syntheticSecretCanary}\\n");\nprocess.exit(2);\n`,
      "utf8",
    );
    fs.chmodSync(ohGenericFailScript, 0o755);

    const ohSignalScript = path.join(ohDiagDir, "openhands-signal-fail.mjs");
    fs.writeFileSync(
      ohSignalScript,
      `#!${process.execPath}\nprocess.stderr.write("Account: ${syntheticEmailCanary}\\nSECRET_TOKEN=${syntheticSecretCanary}\\n");\nprocess.kill(process.pid, "SIGTERM");\n`,
      "utf8",
    );
    fs.chmodSync(ohSignalScript, 0o755);

    const ohHangScript = path.join(ohDiagDir, "openhands-hang.mjs");
    fs.writeFileSync(
      ohHangScript,
      `#!${process.execPath}\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 60_000);\n`,
      "utf8",
    );
    fs.chmodSync(ohHangScript, 0o755);

    const noisyVersionScript = path.join(ohDiagDir, "openhands-noisy-version.mjs");
    fs.writeFileSync(
      noisyVersionScript,
      `#!${process.execPath}\nprocess.stderr.write("SECRET_TOKEN=${syntheticSecretCanary}\\n");\n`,
      { mode: 0o755 },
    );
    const [noisyProbe] = await callAdapter(
      ohPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, OPENHANDS_BINARY: noisyVersionScript },
      [["agenthub/probe", {}]],
    );
    assert.equal(noisyProbe.available, true);
    assert.equal(noisyProbe.version, null);
    assert.ok(!JSON.stringify(noisyProbe).includes(syntheticSecretCanary));

    // 0644 non-executable file -> EACCES probe failure
    const [ohProbeEacces] = await callAdapter(
      ohPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, OPENHANDS_BINARY: ohNonExecFile },
      [["agenthub/probe", {}]],
    );
    assert.equal(ohProbeEacces.available, false);
    assert.equal(ohProbeEacces.binary_path, ohNonExecFile);
    assert.equal(ohProbeEacces.version, null);
    assert.match(ohProbeEacces.error || "", /permission error.*EACCES/i);

    // Non-zero exit (code 1 auth & code 2 generic) probe failure without stderr canary leaks
    const [ohProbeAuthFail] = await callAdapter(
      ohPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, OPENHANDS_BINARY: ohAuthFailScript },
      [["agenthub/probe", {}]],
    );
    const ohProbeAuthSerialized = JSON.stringify(ohProbeAuthFail);
    assert.equal(ohProbeAuthFail.available, false);
    assert.equal(ohProbeAuthFail.binary_path, ohAuthFailScript);
    assert.equal(ohProbeAuthFail.version, null);
    assert.ok((ohProbeAuthFail.error || "").includes("code 1"));
    assert.ok((ohProbeAuthFail.error || "").includes("authentication error"));
    assert.ok(!ohProbeAuthSerialized.includes(syntheticEmailCanary));
    assert.ok(!ohProbeAuthSerialized.includes(syntheticSecretCanary));

    const [ohProbeExit2] = await callAdapter(
      ohPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, OPENHANDS_BINARY: ohGenericFailScript },
      [["agenthub/probe", {}]],
    );
    const ohProbeExit2Serialized = JSON.stringify(ohProbeExit2);
    assert.equal(ohProbeExit2.available, false);
    assert.equal(ohProbeExit2.binary_path, ohGenericFailScript);
    assert.equal(ohProbeExit2.version, null);
    assert.ok((ohProbeExit2.error || "").includes("code 2"));
    assert.ok((ohProbeExit2.error || "").includes("process exit error"));
    assert.ok(!ohProbeExit2Serialized.includes(syntheticEmailCanary));
    assert.ok(!ohProbeExit2Serialized.includes(syntheticSecretCanary));

    // SIGTERM probe failure without stderr canary leaks
    const [ohProbeSignal] = await callAdapter(
      ohPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, OPENHANDS_BINARY: ohSignalScript },
      [["agenthub/probe", {}]],
    );
    const ohProbeSignalSerialized = JSON.stringify(ohProbeSignal);
    assert.equal(ohProbeSignal.available, false);
    assert.equal(ohProbeSignal.binary_path, ohSignalScript);
    assert.equal(ohProbeSignal.version, null);
    assert.ok((ohProbeSignal.error || "").includes("SIGTERM"));
    assert.ok((ohProbeSignal.error || "").includes("signal termination"));
    assert.ok(!ohProbeSignalSerialized.includes(syntheticEmailCanary));
    assert.ok(!ohProbeSignalSerialized.includes(syntheticSecretCanary));

    // OPENHANDS_PROBE_TIMEOUT_MS timeout probe failure (SIGKILL kills SIGTERM-ignoring hang script)
    const [ohProbeTimeout] = await callAdapter(
      ohPluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        OPENHANDS_BINARY: ohHangScript,
        OPENHANDS_PROBE_TIMEOUT_MS: "150",
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(ohProbeTimeout.available, false);
    assert.equal(ohProbeTimeout.binary_path, ohHangScript);
    assert.equal(ohProbeTimeout.version, null);
    assert.match(ohProbeTimeout.error || "", /probe timeout|timed out/i);

    // Spawn EACCES handling: returns -32000 and adapter stays alive & responsive
    const [ohSpawnEacces, ohSpawnAlive] = await callAdapterRaw(
      ohPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, OPENHANDS_BINARY: ohNonExecFile },
      [
        ["session/new", { cwd: ohHostRoot }],
        ["initialize", { protocolVersion: 1 }],
      ],
    );
    assert.equal(ohSpawnEacces.error?.code, -32000);
    assert.match(ohSpawnEacces.error?.message || "", /EACCES|permission denied/i);
    assert.ok(ohSpawnEacces.error?.message?.includes(ohNonExecFile));
    assert.equal(ohSpawnAlive.result?.protocolVersion, 1);

    // Sanitized child exit diagnostics: auth vs generic vs signal, no stderr canary leaks, no openhands_acp_exited
    const assertSanitizedOhExit = (resp, expectedCodeText, expectedCategory) => {
      assert.equal(resp.error?.code, -32000);
      const msg = resp.error?.message || "";
      const serialized = JSON.stringify(resp);
      assert.ok(msg.includes(expectedCodeText), `Expected '${expectedCodeText}' in: ${msg}`);
      assert.ok(msg.includes(expectedCategory), `Expected '${expectedCategory}' in: ${msg}`);
      assert.ok(!msg.includes("openhands_acp_exited"), `Legacy openhands_acp_exited present in: ${msg}`);
      assert.ok(!serialized.includes(syntheticEmailCanary), `Email canary leaked: ${serialized}`);
      assert.ok(!serialized.includes(syntheticSecretCanary), `Secret canary leaked: ${serialized}`);
    };

    const [ohAuthExitErr] = await callAdapterRaw(
      ohPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, OPENHANDS_BINARY: ohAuthFailScript },
      [["session/new", { cwd: ohHostRoot }]],
    );
    assertSanitizedOhExit(ohAuthExitErr, "code 1", "authentication error");

    const [ohGenericExitErr] = await callAdapterRaw(
      ohPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, OPENHANDS_BINARY: ohGenericFailScript },
      [["session/new", { cwd: ohHostRoot }]],
    );
    assertSanitizedOhExit(ohGenericExitErr, "code 2", "process exit error");
    assert.notEqual(ohAuthExitErr.error?.message, ohGenericExitErr.error?.message);

    const [ohSignalExitErr] = await callAdapterRaw(
      ohPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, OPENHANDS_BINARY: ohSignalScript },
      [["session/new", { cwd: ohHostRoot }]],
    );
    assertSanitizedOhExit(ohSignalExitErr, "SIGTERM", "signal termination");
  }

  // 4f. Control/handshake timeout (OPENHANDS_REQUEST_TIMEOUT_MS) recycles child & recovers cleanly
  const hangInitOnceFile = path.join(tmpHome, "fake-oh-hang-init-once.json");
  if (fs.existsSync(hangInitOnceFile)) fs.unlinkSync(hangInitOnceFile);
  if (fs.existsSync(fakeOhPidFile)) fs.unlinkSync(fakeOhPidFile);
  const initTimeoutSession = await runOpenHandsLiveSession({
    FAKE_HANG_INIT_ONCE_FILE: hangInitOnceFile,
    FAKE_IGNORE_SIGTERM: "1",
    OPENHANDS_REQUEST_TIMEOUT_MS: "250",
    OPENHANDS_KILL_GRACE_MS: "2000",
  });
  const initTimedOut = await initTimeoutSession.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] });
  assert.equal(initTimedOut.error?.code, -32000);
  assert.match(initTimedOut.error?.message || "", /timed out/i);
  assert.match(initTimedOut.error?.message || "", /initialize/i);
  const hungInfo = JSON.parse(fs.readFileSync(hangInitOnceFile, "utf8"));
  assert.equal(hungInfo.hungOnce, true);

  // Subsequent session/new spawns a fresh child and succeeds even while/after stale child exits
  const initRecovered = await initTimeoutSession.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] });
  assert.equal(initRecovered.error, undefined, `Expected clean recovery after handshake timeout: ${JSON.stringify(initRecovered)}`);
  assert.equal(initRecovered.result?.sessionId, "openhands_22222222-3333-4444-8555-666666666666");
  const recoveredPid = Number(fs.readFileSync(fakeOhPidFile, "utf8").trim());
  assert.notEqual(recoveredPid, hungInfo.pid);

  // Old hung child must be terminated
  for (let i = 0; i < 40; i += 1) {
    try {
      process.kill(hungInfo.pid, 0);
      await new Promise((r) => setTimeout(r, 10));
    } catch {
      break;
    }
  }
  assert.throws(() => process.kill(hungInfo.pid, 0), { code: "ESRCH" });

  const adapterExit6 = new Promise((resolve) => initTimeoutSession.child.once("exit", resolve));
  initTimeoutSession.child.stdin.end();
  await adapterExit6;
  assert.throws(() => process.kill(recoveredPid, 0), { code: "ESRCH" });

  // Non-handshake control RPC timeout (session/set_mode)
  if (fs.existsSync(fakeOhPidFile)) fs.unlinkSync(fakeOhPidFile);
  const modeTimeoutSession = await runOpenHandsLiveSession({
    FAKE_HANG_SET_MODE: "1",
    OPENHANDS_REQUEST_TIMEOUT_MS: "200",
  });
  const modeTimeoutNew = await modeTimeoutSession.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] });
  assert.equal(modeTimeoutNew.result?.sessionId, "openhands_22222222-3333-4444-8555-666666666666");
  const modeTimedOut = await modeTimeoutSession.rpc("session/set_mode", {
    sessionId: modeTimeoutNew.result.sessionId,
    modeId: "code",
  });
  assert.equal(modeTimedOut.error?.code, -32000);
  assert.match(modeTimedOut.error?.message || "", /timed out/i);
  assert.match(modeTimedOut.error?.message || "", /session\/set_mode/i);
  const modeTimeoutPid = Number(fs.readFileSync(fakeOhPidFile, "utf8").trim());
  const adapterExit7 = new Promise((resolve) => modeTimeoutSession.child.once("exit", resolve));
  modeTimeoutSession.child.stdin.end();
  await adapterExit7;
  assert.throws(() => process.kill(modeTimeoutPid, 0), { code: "ESRCH" });

  // 4g. Prompt timeout (OPENHANDS_PROMPT_TIMEOUT_MS) & session-scoped hostPermissions cleanup on cancel/timeout
  const permLogFile = path.join(tmpHome, "fake-openhands-perm-scope.log");
  if (fs.existsSync(permLogFile)) fs.unlinkSync(permLogFile);
  if (fs.existsSync(fakeOhPidFile)) fs.unlinkSync(fakeOhPidFile);
  const permScopeSession = await runOpenHandsLiveSession(
    {
      FAKE_MULTI_SESSION: "1",
      FAKE_MANUAL_PERM_MODE: "1",
      FAKE_LOG_FILE: permLogFile,
      OPENHANDS_PROMPT_TIMEOUT_MS: "250",
    },
    { autoApprovePermissions: false },
  );
  const readPermLog = () =>
    fs.existsSync(permLogFile)
      ? fs
          .readFileSync(permLogFile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];

  const sessA = await permScopeSession.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] });
  const sessB = await permScopeSession.rpc("session/new", { cwd: ohHostRoot, mcpServers: [] });
  assert.ok(sessA.result?.sessionId?.startsWith("openhands_"));
  assert.ok(sessB.result?.sessionId?.startsWith("openhands_"));
  assert.notEqual(sessA.result.sessionId, sessB.result.sessionId);

  // Trigger pending permissions concurrently on session A and session B
  const promptAPromise = permScopeSession.rpc("session/prompt", {
    sessionId: sessA.result.sessionId,
    prompt: [{ type: "text", text: "WAIT_PERM session A" }],
  });
  const permA = await permScopeSession.waitForPerm((p) => p.params?.sessionId === sessA.result.sessionId);

  const promptBPromise = permScopeSession.rpc("session/prompt", {
    sessionId: sessB.result.sessionId,
    prompt: [{ type: "text", text: "WAIT_PERM session B" }],
  });
  const permB = await permScopeSession.waitForPerm((p) => p.params?.sessionId === sessB.result.sessionId);

  // Cancel session A: must drop ONLY session A's hostPermission and preserve session B's
  permScopeSession.notify("session/cancel", { sessionId: sessA.result.sessionId });
  const promptARes = await promptAPromise;
  assert.equal(promptARes.result?.stopReason, "cancelled");

  // Stale permission reply for cancelled session A must be ignored, while session B's approval succeeds
  permScopeSession.replyPerm(permA.id, "allow_once");
  permScopeSession.replyPerm(permB.id, "allow_once");
  const promptBRes = await promptBPromise;
  assert.equal(promptBRes.result?.stopReason, "end_turn");

  const permRepliesAfterCancel = readPermLog().filter((e) => e.method === "permission_reply");
  assert.equal(permRepliesAfterCancel.length, 1);
  assert.equal(permRepliesAfterCancel[0].sessionId, sessB.result.sessionId.replace(/^openhands_/, ""));

  // Prompt timeout on session A: returns timeout error, sends session/cancel, clears A's pending permission, and recovers
  const timedOutPrompt = await permScopeSession.rpc("session/prompt", {
    sessionId: sessA.result.sessionId,
    prompt: [{ type: "text", text: "HANG_PROMPT" }],
  });
  assert.equal(timedOutPrompt.error?.code, -32000);
  assert.match(timedOutPrompt.error?.message || "", /timed out/i);
  assert.match(timedOutPrompt.error?.message || "", /session\/prompt/i);
  await new Promise((r) => setTimeout(r, 60));

  const cancelsAfterTimeout = readPermLog().filter((e) => e.method === "session/cancel");
  assert.equal(cancelsAfterTimeout.length, 2);
  assert.equal(cancelsAfterTimeout[1].sessionId, sessA.result.sessionId.replace(/^openhands_/, ""));

  // Subsequent normal turn on session A succeeds after timeout
  const recoveredTurnA = await permScopeSession.rpc("session/prompt", {
    sessionId: sessA.result.sessionId,
    prompt: [{ type: "text", text: "Normal turn after timeout" }],
  });
  assert.equal(recoveredTurnA.result?.stopReason, "end_turn");

  const permScopePid = Number(fs.readFileSync(fakeOhPidFile, "utf8").trim());
  const adapterExit8 = new Promise((resolve) => permScopeSession.child.once("exit", resolve));
  permScopeSession.child.stdin.end();
  await adapterExit8;
  assert.throws(() => process.kill(permScopePid, 0), { code: "ESRCH" });

  // 4h. Async discovery/history caching, selective invalidation, symlink rejection, EIO recovery & concurrent RPC
  const {
    discoverSessions: ohDiscoverSessions,
    loadHistory: ohLoadHistory,
  } = await import(pathToFileURL(path.join(ohPluginDir, "support.mjs")).href);

  const ohCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-oh-cache-"));
  const ohOtherRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-oh-other-"));
  const ohOutsideCanaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-oh-canary-"));
  const prevOhPersistDir = process.env.OPENHANDS_PERSISTENCE_DIR;
  const prevOhBinary = process.env.OPENHANDS_BINARY;
  const origReadFile = fs.promises.readFile;

  try {
    const conv1Uuid = "11111111-aaaa-4bbb-8ccc-111111111111";
    const conv2Uuid = "22222222-aaaa-4bbb-8ccc-222222222222";
    const convRetryUuid = "33333333-aaaa-4bbb-8ccc-333333333333";

    const conv1Dir = path.join(ohCacheRoot, "conversations", conv1Uuid);
    const conv1Events = path.join(conv1Dir, "events");
    const conv2Dir = path.join(ohCacheRoot, "conversations", conv2Uuid);
    const conv2Events = path.join(conv2Dir, "events");
    fs.mkdirSync(conv1Events, { recursive: true });
    fs.mkdirSync(conv2Events, { recursive: true });

    const conv1Meta = path.join(conv1Dir, "base_state.json");
    const conv1Ev1 = path.join(conv1Events, "event-00001.json");
    const conv1Ev2 = path.join(conv1Events, "event-00002.json");
    const conv2Meta = path.join(conv2Dir, "base_state.json");
    const conv2Ev1 = path.join(conv2Events, "event-00001.json");
    const conv2Ev2 = path.join(conv2Events, "event-00002.json");

    fs.writeFileSync(
      conv1Meta,
      JSON.stringify({ workspace: { working_dir: "/workspace/oh-one" }, agent: { llm: { model: "claude-sonnet-4-5" } } }),
    );
    fs.writeFileSync(
      conv1Ev1,
      JSON.stringify({
        kind: "MessageEvent",
        source: "user",
        timestamp: "2026-12-26T10:00:00Z",
        llm_message: { role: "user", content: "Conv1 Prompt V1" },
      }),
    );
    fs.writeFileSync(
      conv1Ev2,
      JSON.stringify({
        kind: "MessageEvent",
        source: "agent",
        timestamp: "2026-12-26T10:00:05Z",
        llm_message: { role: "assistant", content: "Conv1 Reply V1" },
      }),
    );
    fs.writeFileSync(
      conv2Meta,
      JSON.stringify({ workspace: { working_dir: "/workspace/oh-two" }, agent: { llm: { model: "gpt-5-codex" } } }),
    );
    fs.writeFileSync(
      conv2Ev1,
      JSON.stringify({
        kind: "MessageEvent",
        source: "user",
        timestamp: "2026-12-26T09:00:00Z",
        llm_message: { role: "user", content: "Conv2 Prompt V1" },
      }),
    );
    fs.writeFileSync(
      conv2Ev2,
      JSON.stringify({
        kind: "MessageEvent",
        source: "agent",
        timestamp: "2026-12-26T09:00:05Z",
        llm_message: { role: "assistant", content: "Conv2 Reply V1" },
      }),
    );

    const conv1BaselineTime = new Date("2026-12-26T10:00:00Z");
    const conv2BaselineTime = new Date("2026-12-26T09:00:00Z");
    for (const p of [conv1Meta, conv1Ev1, conv1Ev2, conv1Events, conv1Dir]) {
      fs.utimesSync(p, conv1BaselineTime, conv1BaselineTime);
    }
    for (const p of [conv2Meta, conv2Ev1, conv2Ev2, conv2Events, conv2Dir]) {
      fs.utimesSync(p, conv2BaselineTime, conv2BaselineTime);
    }

    const realConv1Meta = fs.realpathSync(conv1Meta);
    const realConv1Ev1 = fs.realpathSync(conv1Ev1);
    const realConv1Ev2 = fs.realpathSync(conv1Ev2);
    const realConv2Meta = fs.realpathSync(conv2Meta);
    const realConv2Ev1 = fs.realpathSync(conv2Ev1);
    const realConv2Ev2 = fs.realpathSync(conv2Ev2);

    const readCounts = new Map();
    const failOncePaths = new Set();
    fs.promises.readFile = async function patchedOhReadFile(filePath, ...rest) {
      const key = String(filePath);
      readCounts.set(key, (readCounts.get(key) || 0) + 1);
      if (failOncePaths.has(key)) {
        failOncePaths.delete(key);
        const err = new Error("transient openhands read failure");
        err.code = "EIO";
        throw err;
      }
      return origReadFile.call(this, filePath, ...rest);
    };

    process.env.OPENHANDS_PERSISTENCE_DIR = ohCacheRoot;
    process.env.OPENHANDS_BINARY = path.join(tmpHome, "does-not-exist-openhands");

    // Cold discover reads every metadata and event file once
    const discCold = await ohDiscoverSessions();
    assert.equal(discCold.length, 2);
    assert.equal(discCold[0].id, `openhands_${conv1Uuid}`);
    assert.equal(discCold[0].title, "Conv1 Prompt V1");
    assert.equal(discCold[0].model, "claude-sonnet-4-5");
    assert.equal(discCold[1].id, `openhands_${conv2Uuid}`);
    assert.equal(discCold[1].title, "Conv2 Prompt V1");
    for (const p of [realConv1Meta, realConv1Ev1, realConv1Ev2, realConv2Meta, realConv2Ev1, realConv2Ev2]) {
      assert.equal(readCounts.get(p), 1, `Expected 1 cold read for ${p}`);
    }

    // Warm discover hits summary cache with 0 additional readFile calls
    const discWarm = await ohDiscoverSessions();
    assert.equal(discWarm.length, 2);
    assert.equal(discWarm[0].title, "Conv1 Prompt V1");
    for (const p of [realConv1Meta, realConv1Ev1, realConv1Ev2, realConv2Meta, realConv2Ev1, realConv2Ev2]) {
      assert.equal(readCounts.get(p), 1, `Expected 0 extra warm reads for ${p}`);
    }

    // Warm loadHistory hits eventRecordCache with 0 additional readFile calls
    const histWarm = await ohLoadHistory(`openhands_${conv1Uuid}`);
    assert.deepEqual(histWarm, [
      { id: "oh_hist_1", type: "userMessage", text: "Conv1 Prompt V1" },
      { id: "oh_hist_2", type: "agentMessage", text: "Conv1 Reply V1" },
    ]);
    assert.equal(readCounts.get(realConv1Ev1), 1);
    assert.equal(readCounts.get(realConv1Ev2), 1);

    // Editing conv1Ev1 in-place invalidates ONLY conv1Ev1 (and conv1 summary), leaving untouched files cached
    fs.writeFileSync(
      conv1Ev1,
      JSON.stringify({
        kind: "MessageEvent",
        source: "user",
        timestamp: "2026-12-26T10:10:00Z",
        llm_message: { role: "user", content: "Conv1 Prompt V2 Updated" },
      }),
    );
    const discAfterEvEdit = await ohDiscoverSessions();
    assert.equal(discAfterEvEdit.find((s) => s.id === `openhands_${conv1Uuid}`)?.title, "Conv1 Prompt V2 Updated");
    assert.equal(readCounts.get(realConv1Ev1), 2);
    assert.equal(readCounts.get(realConv1Ev2), 1);
    assert.equal(readCounts.get(realConv1Meta), 1);
    assert.equal(readCounts.get(realConv2Meta), 1);
    assert.equal(readCounts.get(realConv2Ev1), 1);
    assert.equal(readCounts.get(realConv2Ev2), 1);

    const histAfterEvEdit = await ohLoadHistory(`openhands_${conv1Uuid}`);
    assert.equal(histAfterEvEdit[0]?.text, "Conv1 Prompt V2 Updated");
    assert.equal(readCounts.get(realConv1Ev1), 2);
    assert.equal(readCounts.get(realConv1Ev2), 1);

    // Editing conv1Meta invalidates ONLY conv1Meta
    fs.writeFileSync(
      conv1Meta,
      JSON.stringify({ workspace: { working_dir: "/workspace/oh-one-v2" }, agent: { llm: { model: "claude-opus-4-5" } } }),
    );
    const discAfterMetaEdit = await ohDiscoverSessions();
    const conv1AfterMeta = discAfterMetaEdit.find((s) => s.id === `openhands_${conv1Uuid}`);
    assert.equal(conv1AfterMeta?.model, "claude-opus-4-5");
    assert.equal(conv1AfterMeta?.cwd, "/workspace/oh-one-v2");
    assert.equal(readCounts.get(realConv1Meta), 2);
    assert.equal(readCounts.get(realConv1Ev1), 2);
    assert.equal(readCounts.get(realConv1Ev2), 1);
    assert.equal(readCounts.get(realConv2Meta), 1);

    // Deleting conv1Ev2 updates history and summary without re-reading conv1Ev1
    fs.unlinkSync(conv1Ev2);
    const discAfterEvDel = await ohDiscoverSessions();
    assert.equal(discAfterEvDel.find((s) => s.id === `openhands_${conv1Uuid}`)?.title, "Conv1 Prompt V2 Updated");
    assert.equal(readCounts.get(realConv1Ev1), 2);
    const histAfterEvDel = await ohLoadHistory(`openhands_${conv1Uuid}`);
    assert.deepEqual(histAfterEvDel, [
      { id: "oh_hist_1", type: "userMessage", text: "Conv1 Prompt V2 Updated" },
    ]);

    // Switching OPENHANDS_PERSISTENCE_DIR to a directory with no conversations clears caches and isolates history
    process.env.OPENHANDS_PERSISTENCE_DIR = ohOtherRoot;
    assert.deepEqual(await ohDiscoverSessions(), []);
    assert.deepEqual(await ohLoadHistory(`openhands_${conv1Uuid}`), []);

    // Switching back re-populates from disk (proving caches were cleared) and then hits cache again
    process.env.OPENHANDS_PERSISTENCE_DIR = ohCacheRoot;
    const discAfterSwitchBack = await ohDiscoverSessions();
    assert.equal(discAfterSwitchBack.length, 2);
    assert.equal(readCounts.get(realConv1Ev1), 3);
    const discWarmAfterSwitchBack = await ohDiscoverSessions();
    assert.equal(discWarmAfterSwitchBack.length, 2);
    assert.equal(readCounts.get(realConv1Ev1), 3);

    // Live symlink replacement rejection for cached event file, events directory, and conversation directory
    const outsideEvFile = path.join(ohOutsideCanaryRoot, "canary-event.json");
    const outsideEventsDir = path.join(ohOutsideCanaryRoot, "canary-events");
    const outsideConvCanary = path.join(ohOutsideCanaryRoot, "canary-conv");
    fs.mkdirSync(outsideEventsDir, { recursive: true });
    fs.mkdirSync(path.join(outsideConvCanary, "events"), { recursive: true });
    fs.writeFileSync(
      outsideEvFile,
      JSON.stringify({ kind: "MessageEvent", source: "user", llm_message: { role: "user", content: "CANARY_FILE_SYMLINK" } }),
    );
    fs.writeFileSync(
      path.join(outsideEventsDir, "event-00001.json"),
      JSON.stringify({ kind: "MessageEvent", source: "user", llm_message: { role: "user", content: "CANARY_EVENTS_DIR_SYMLINK" } }),
    );
    fs.writeFileSync(
      path.join(outsideConvCanary, "events", "event-00001.json"),
      JSON.stringify({ kind: "MessageEvent", source: "user", llm_message: { role: "user", content: "CANARY_CONV_DIR_SYMLINK" } }),
    );

    let symSupported = false;
    try {
      fs.unlinkSync(conv2Ev1);
      fs.symlinkSync(outsideEvFile, conv2Ev1);
      symSupported = true;
    } catch {
      // Symlinks may require elevated privileges on Windows
    }

    if (symSupported) {
      const discAfterEvSym = await ohDiscoverSessions();
      assert.ok(!JSON.stringify(discAfterEvSym).includes("CANARY_FILE_SYMLINK"));
      const histAfterEvSym = await ohLoadHistory(`openhands_${conv2Uuid}`);
      assert.ok(!JSON.stringify(histAfterEvSym).includes("CANARY_FILE_SYMLINK"));

      // Replace cached events dir with symlink
      fs.rmSync(conv2Events, { recursive: true, force: true });
      fs.symlinkSync(outsideEventsDir, conv2Events, "dir");
      const discAfterEventsDirSym = await ohDiscoverSessions();
      assert.ok(!JSON.stringify(discAfterEventsDirSym).includes("CANARY_EVENTS_DIR_SYMLINK"));
      assert.deepEqual(await ohLoadHistory(`openhands_${conv2Uuid}`), []);

      // Replace cached conversation dir with symlink
      fs.rmSync(conv2Dir, { recursive: true, force: true });
      fs.symlinkSync(outsideConvCanary, conv2Dir, "dir");
      const discAfterConvSym = await ohDiscoverSessions();
      assert.equal(discAfterConvSym.some((s) => s.id === `openhands_${conv2Uuid}`), false);
      await assert.rejects(
        () => ohLoadHistory(`openhands_${conv2Uuid}`),
        (err) => err && err.code === -32602,
      );
    }

    // Transient EIO during discoverSessions must not poison event, metadata, or summary caches
    const convRetryDir = path.join(ohCacheRoot, "conversations", convRetryUuid);
    const convRetryEvents = path.join(convRetryDir, "events");
    fs.mkdirSync(convRetryEvents, { recursive: true });
    const convRetryMeta = path.join(convRetryDir, "base_state.json");
    const convRetryEv1 = path.join(convRetryEvents, "event-00001.json");
    fs.writeFileSync(
      convRetryMeta,
      JSON.stringify({ workspace: { working_dir: "/workspace/oh-retry" }, agent: { llm: { model: "retry-model-1" } } }),
    );
    fs.writeFileSync(
      convRetryEv1,
      JSON.stringify({
        kind: "MessageEvent",
        source: "user",
        timestamp: "2026-12-26T12:00:00Z",
        llm_message: { role: "user", content: "Recovered OpenHands Title" },
      }),
    );
    const realRetryMeta = fs.realpathSync(convRetryMeta);
    const realRetryEv1 = fs.realpathSync(convRetryEv1);
    readCounts.clear();
    failOncePaths.add(realRetryMeta);
    failOncePaths.add(realRetryEv1);

    const discEio = await ohDiscoverSessions();
    const retryEioEntry = discEio.find((s) => s.id === `openhands_${convRetryUuid}`);
    assert.ok(retryEioEntry, "Conversation directory should still be listed on transient file EIO");
    assert.equal(retryEioEntry.title, null);
    assert.equal(readCounts.get(realRetryMeta), 1);
    assert.equal(readCounts.get(realRetryEv1), 1);

    // Next discover retries both files and recovers full metadata and title
    const discRecovered = await ohDiscoverSessions();
    const retryRecovered = discRecovered.find((s) => s.id === `openhands_${convRetryUuid}`);
    assert.equal(retryRecovered?.title, "Recovered OpenHands Title");
    assert.equal(retryRecovered?.model, "retry-model-1");
    assert.equal(retryRecovered?.cwd, "/workspace/oh-retry");
    assert.equal(readCounts.get(realRetryMeta), 2);
    assert.equal(readCounts.get(realRetryEv1), 2);

    // Subsequent discover hits cache with 0 additional reads
    const discCachedAfterEio = await ohDiscoverSessions();
    assert.equal(discCachedAfterEio.find((s) => s.id === `openhands_${convRetryUuid}`)?.title, "Recovered OpenHands Title");
    assert.equal(readCounts.get(realRetryMeta), 2);
    assert.equal(readCounts.get(realRetryEv1), 2);
  } finally {
    fs.promises.readFile = origReadFile;
    if (prevOhPersistDir === undefined) delete process.env.OPENHANDS_PERSISTENCE_DIR;
    else process.env.OPENHANDS_PERSISTENCE_DIR = prevOhPersistDir;
    if (prevOhBinary === undefined) delete process.env.OPENHANDS_BINARY;
    else process.env.OPENHANDS_BINARY = prevOhBinary;
    fs.rmSync(ohCacheRoot, { recursive: true, force: true });
    fs.rmSync(ohOtherRoot, { recursive: true, force: true });
    fs.rmSync(ohOutsideCanaryRoot, { recursive: true, force: true });
  }

  // Concurrent RPC responsiveness: agenthub/models must not stall behind a multi-conversation cold agenthub/discover
  const ohConcRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-oh-conc-"));
  try {
    fs.writeFileSync(
      path.join(ohConcRoot, "agent_settings.json"),
      JSON.stringify({ llm: { model: "claude-sonnet-4-5" } }),
    );
    const pad = "x".repeat(2000);
    for (let c = 0; c < 40; c += 1) {
      const uuid = `44444444-5555-4666-8777-${String(c).padStart(12, "0")}`;
      const evDir = path.join(ohConcRoot, "conversations", uuid, "events");
      fs.mkdirSync(evDir, { recursive: true });
      for (let e = 0; e < 30; e += 1) {
        fs.writeFileSync(
          path.join(evDir, `event-${String(e).padStart(5, "0")}.json`),
          JSON.stringify({
            kind: "MessageEvent",
            source: e % 2 === 0 ? "user" : "agent",
            timestamp: "2026-12-26T10:00:00Z",
            llm_message: { role: e % 2 === 0 ? "user" : "assistant", content: `conv ${c} ev ${e} ${pad}` },
          }),
        );
      }
    }

    const ohConcSession = startAdapterSession(ohPluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      OPENHANDS_BINARY: path.join(tmpHome, "does-not-exist-openhands"),
      OPENHANDS_PERSISTENCE_DIR: ohConcRoot,
    });
    try {
      await ohConcSession.rpc("initialize", { protocolVersion: 1 });
      const completionOrder = [];
      const discP = ohConcSession.rpc("agenthub/discover", {}).then((res) => {
        completionOrder.push("discover");
        return res;
      });
      const modelsP = ohConcSession.rpc("agenthub/models", {}).then((res) => {
        completionOrder.push("models");
        return res;
      });
      const [concDisc, concModels] = await Promise.all([discP, modelsP]);
      assert.equal(concDisc.sessions.length, 40);
      assert.deepEqual(
        concModels.models.map((m) => m.id),
        ["claude-sonnet-4-5"],
      );
      assert.equal(
        completionOrder[0],
        "models",
        `Expected concurrent agenthub/models to complete before cold discover, got order: ${completionOrder.join(" -> ")}`,
      );
    } finally {
      ohConcSession.close();
    }
  } finally {
    fs.rmSync(ohConcRoot, { recursive: true, force: true });
  }

  console.log("PASS: openhands ACP plugin fixture, path-mapping, streaming, cancel, concurrent init, diagnostics, timeouts & cleanup tests");
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const registry = JSON.parse(fs.readFileSync(path.join(rootDir, "registry.json"), "utf8"));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-openhands-validate-"));

  try {
    await validate({
      rootDir,
      registry,
      tmpHome,
      callAdapterRaw: sharedCallAdapterRaw,
      callAdapter: sharedCallAdapter,
    });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}
