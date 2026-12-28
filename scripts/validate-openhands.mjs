import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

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
    const manifest = JSON.parse(fs.readFileSync(path.join(ohPluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: ohPluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        OPENHANDS_BINARY: fakeOhBin,
        OPENHANDS_SANDBOX_ROOT: "/workspace",
        FAKE_OH_PID_FILE: fakeOhPidFile,
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const updates = [];
    const permRequests = [];
    let nextId = 1;

    let onUpdate = null;
    let onPerm = null;

    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
      } else if (msg.method === "session/update") {
        updates.push(msg.params);
        if (onUpdate) onUpdate(msg.params);
      } else if (msg.method === "session/request_permission") {
        permRequests.push(msg);
        if (onPerm) onPerm(msg);
        if (autoApprovePermissions) {
          child.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { outcome: { outcome: "selected", optionId: "allow_once" } },
            }) + "\n",
          );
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
    const replyPerm = (permId, optionId = "allow_once") => {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: permId,
          result: { outcome: { outcome: "selected", optionId } },
        }) + "\n",
      );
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
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        const promptLine = JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "session/prompt",
          params: promptParams,
        });
        const cancelLine = JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: promptParams.sessionId, ...cancelParams },
        });
        child.stdin.write(`${promptLine}\n${cancelLine}\n`);
      });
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

    return { child, rpc, notify, replyPerm, waitForPerm, rpcPromptWithImmediateCancel, updates, permRequests, waitForUpdate };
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

  console.log("PASS: openhands ACP plugin fixture, path-mapping, streaming, cancel, concurrent init, diagnostics, timeouts & cleanup tests");
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const registry = JSON.parse(fs.readFileSync(path.join(rootDir, "registry.json"), "utf8"));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-openhands-validate-"));

  function callAdapterRaw(pluginDir, envOverrides, requests) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, manifest.runtime.args, {
        cwd: pluginDir,
        env: { ...process.env, ...envOverrides },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const responses = new Map();
      let stderr = "";
      child.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
      });
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        const msg = JSON.parse(trimmed);
        if (msg.id !== undefined) {
          responses.set(msg.id, msg);
          if (responses.size === requests.length) {
            child.kill();
          }
        }
      });
      child.on("close", () => {
        if (responses.size !== requests.length) {
          reject(
            new Error(
              `Expected ${requests.length} responses from ${pluginDir}, got ${responses.size}. stderr: ${stderr}`,
            ),
          );
          return;
        }
        resolve(requests.map((_, idx) => responses.get(idx + 1)));
      });
      requests.forEach(([method, params], idx) => {
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id: idx + 1, method, params: params ?? {} }) + "\n",
        );
      });
    });
  }

  async function callAdapter(pluginDir, envOverrides, requests) {
    const raw = await callAdapterRaw(pluginDir, envOverrides, requests);
    return raw.map((msg) => {
      assert.equal(msg.error, undefined, `Unexpected RPC error from ${pluginDir}: ${JSON.stringify(msg.error)}`);
      return msg.result;
    });
  }

  try {
    await validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}
