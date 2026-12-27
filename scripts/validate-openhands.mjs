import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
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

  // 4b. Missing binary probe check
  const ohMissingEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PATH: "",
    OPENHANDS_BINARY: path.join(tmpHome, "does-not-exist-openhands"),
  };
  const [ohInitMissing, ohProbeMissing] = await callAdapter(ohPluginDir, ohMissingEnv, [
    ["initialize", { protocolVersion: 1 }],
    ["agenthub/probe", {}],
  ]);
  assert.equal(ohInitMissing.protocolVersion, 1);
  assert.equal(ohProbeMissing.available, false);
  assert.equal(ohProbeMissing.binary_path, null);
  assert.ok(typeof ohProbeMissing.error === "string" && ohProbeMissing.error.length > 0);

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
const logFile = process.env.FAKE_LOG_FILE || "";
let initCount = 0;
let initSucceeded = false;
let initInFlight = false;
let sessionSeq = 0;
let turnCount = 0;
let pendingTurn2 = null;
let pendingPerm = null;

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
    send({ jsonrpc: "2.0", id: msg.id, result: { modeId: msg.params.modeId } });
    return;
  }

  if (msg.method === "session/cancel") {
    logEvent({ method: "session/cancel", sessionId: msg.params?.sessionId || null });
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

  async function runOpenHandsLiveSession(extraEnv = {}) {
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
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: { outcome: "selected", optionId: "allow_once" } },
          }) + "\n",
        );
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

    return { child, rpc, notify, rpcPromptWithImmediateCancel, updates, permRequests, waitForUpdate };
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
  console.log("PASS: openhands ACP plugin fixture, path-mapping, streaming, cancel, concurrent init & cleanup tests");
}
