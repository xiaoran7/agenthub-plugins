import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter }) {
  // 4. Qwen Code isolated fake-CLI, streaming, model switching, tool result & ~/.qwen isolation tests
  const qwenEntry = registry.plugins.find((p) => p.id === "qwen_code");
  assert.ok(qwenEntry, "Missing qwen_code entry in registry.json");
  assert.equal(qwenEntry.session_prefix, "qwen_");
  assert.deepEqual(qwenEntry.aliases, ["qwen", "qwencode"]);
  assert.equal(qwenEntry.runtime?.transport, "acp_stdio");
  assert.deepEqual(qwenEntry.runtime?.binary_hints, ["qwen"]);

  // 4a. History & sidecars under ~/.qwen + negative isolation check against ~/.gemini (already created in step 3)
  const qwenProjChats = path.join(tmpHome, ".qwen", "projects", "tmp-qwenproj", "chats");
  fs.mkdirSync(qwenProjChats, { recursive: true });
  fs.writeFileSync(path.join(qwenProjChats, "sess_001.cwd.json"), JSON.stringify({ cwd: "/tmp/qwenproj" }));
  fs.writeFileSync(path.join(qwenProjChats, "sess_001.title.json"), JSON.stringify({ title: "通义千问测试会话" }));
  fs.writeFileSync(
    path.join(qwenProjChats, "sess_001.jsonl"),
    [
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-26T00:00:00Z",
        message: { role: "user", parts: [{ text: "请运行单元测试" }] },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-26T00:00:01Z",
        model: "qwen-route:v1:qwen3-coder-plus",
        usageMetadata: {
          promptTokenCount: 200,
          cachedContentTokenCount: 50,
          candidatesTokenCount: 60,
          thoughtsTokenCount: 20,
        },
        message: {
          role: "model",
          parts: [
            { thought: true, text: "先执行测试命令" },
            { functionCall: { id: "call_1", name: "run_shell_command", args: { command: "npm test" } } },
          ],
        },
      }),
      JSON.stringify({
        type: "tool_result",
        timestamp: "2026-12-26T00:00:02Z",
        toolCallResult: {
          callId: "call_1",
          name: "run_shell_command",
          status: "completed",
          resultDisplay: "PASS 4/4 tests",
          rawOutput: { exitCode: 0, passed: 4 },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-26T00:00:03Z",
        model: "qwen-route:v1:qwen3-coder-plus",
        message: { role: "model", parts: [{ text: "所有测试已通过。" }] },
      }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(tmpHome, ".qwen", "settings.json"),
    JSON.stringify({
      model: { name: "qwen-route:v1:qwen3-coder-plus" },
      models: ["qwen-route:v1:qwen3-max"],
    }),
  );

  // Symlink escape guard test under ~/.qwen
  const qwenOutsideFile = path.join(tmpHome, "outside-qwen.jsonl");
  fs.writeFileSync(qwenOutsideFile, JSON.stringify({ type: "user", text: "CANARY_QWEN_ESCAPE" }) + "\n");
  const qwenSymlinkFile = path.join(qwenProjChats, "sym_escape.jsonl");
  let qwenSymlinkCreated = false;
  try {
    fs.symlinkSync(qwenOutsideFile, qwenSymlinkFile);
    qwenSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  // 4b. Missing CLI check + isolation from ~/.gemini
  const qwenMissingEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    GEMINI_CLI_HOME: tmpHome,
    QWEN_BINARY: path.join(tmpHome, "does-not-exist", "qwen"),
    PATH: "",
  };
  const qwenMissingResps = await callAdapterRaw(path.join(rootDir, "plugins/qwen-code"), qwenMissingEnv, [
    ["initialize", { protocolVersion: "1.0" }],
    ["agenthub/probe", {}],
    ["agenthub/discover", {}],
    ["agenthub/models", {}],
    ["agenthub/history", { sessionId: "qwen_sess_001" }],
    ["agenthub/history", { sessionId: "qwen_gem_abc" }],
    ["agenthub/history", { sessionId: "qwen_../../../outside-qwen" }],
    ["agenthub/history", { sessionId: "qwen_-flag" }],
    ...(qwenSymlinkCreated ? [["agenthub/history", { sessionId: "qwen_sym_escape" }]] : []),
    ["session/new", { cwd: "/tmp/qwenproj", mcpServers: [] }],
  ]);
  const [
    qInit,
    qMissingProbe,
    qDisc,
    qModels,
    qHist,
    qHistGem,
    qHistTrav,
    qHistDash,
    ...qRest
  ] = qwenMissingResps;
  const qHistSymlink = qwenSymlinkCreated ? qRest[0] : null;
  const qMissingNew = qwenSymlinkCreated ? qRest[1] : qRest[0];

  assert.equal(qInit.result?.protocolVersion, "1.0");
  assert.equal(qMissingProbe.result?.available, false);
  assert.equal(qMissingProbe.result?.binary_path, null);
  assert.ok(typeof qMissingProbe.result?.error === "string" && qMissingProbe.result.error.length > 0);
  assert.equal(qMissingNew.error?.code, -32000);
  assert.equal(qMissingNew.error?.data?.code, "QWEN_CLI_NOT_FOUND");

  // Isolation: ~/.gemini session (gem_abc) must NEVER appear in qwen_code discover or history
  assert.equal(qDisc.result?.sessions?.length, 1);
  assert.equal(qDisc.result.sessions[0].id, "qwen_sess_001");
  assert.equal(qDisc.result.sessions[0].cwd, "/tmp/qwenproj");
  assert.equal(qDisc.result.sessions[0].title, "通义千问测试会话");
  assert.equal(qDisc.result.sessions[0].model, "qwen-route:v1:qwen3-coder-plus");
  assert.equal(qDisc.result.sessions[0].prompt_tokens, 150);
  assert.equal(qDisc.result.sessions[0].completion_tokens, 80);
  assert.equal(qDisc.result.sessions[0].cache_read_tokens, 50);
  assert.ok(!qDisc.result.sessions.some((s) => s.id.includes("gem_abc")));
  assert.deepEqual(
    qModels.result?.models?.map((m) => m.id),
    ["qwen-route:v1:qwen3-coder-plus", "qwen-route:v1:qwen3-max"],
  );
  assert.equal(qHist.result?.items?.length, 4);
  assert.equal(qHist.result.items[0].type, "userMessage");
  assert.equal(qHist.result.items[1].type, "thinking");
  assert.equal(qHist.result.items[2].type, "commandExecution");
  assert.equal(qHist.result.items[2].toolCallId, "call_1");
  assert.equal(qHist.result.items[2].output, "PASS 4/4 tests");
  assert.equal(qHist.result.items[2].status, "completed");
  assert.deepEqual(qHist.result.items[2].rawOutput, { exitCode: 0, passed: 4 });
  assert.equal(qHist.result.items[3].type, "agentMessage");
  assert.equal(qHist.result.items[3].text, "所有测试已通过。");
  assert.deepEqual(qHistGem.result?.items, []);
  assert.deepEqual(qHistTrav.result?.items, []);
  assert.deepEqual(qHistDash.result?.items, []);
  if (qwenSymlinkCreated) {
    assert.deepEqual(qHistSymlink.result?.items, []);
  }

  // 4c. QWEN_RUNTIME_DIR override isolation check
  const runtimeDir = path.join(tmpHome, "custom-qwen-runtime");
  const rtChats = path.join(runtimeDir, "projects", "rt-proj", "chats");
  fs.mkdirSync(rtChats, { recursive: true });
  fs.writeFileSync(path.join(rtChats, "rt_sess_1.cwd.json"), JSON.stringify("/tmp/rt-proj"));
  fs.writeFileSync(
    path.join(rtChats, "rt_sess_1.jsonl"),
    JSON.stringify({ type: "user", text: "runtime dir session" }) + "\n",
  );
  const [qRtDisc] = await callAdapter(
    path.join(rootDir, "plugins/qwen-code"),
    { HOME: tmpHome, USERPROFILE: tmpHome, QWEN_RUNTIME_DIR: runtimeDir, QWEN_BINARY: path.join(tmpHome, "none") },
    [["agenthub/discover", {}]],
  );
  assert.equal(qRtDisc.sessions.length, 1);
  assert.equal(qRtDisc.sessions[0].id, "qwen_rt_sess_1");
  assert.equal(qRtDisc.sessions[0].cwd, "/tmp/rt-proj");

  // 4d. Isolated fake qwen --acp CLI interactive session tests
  const fakeQwenBinDir = path.join(tmpHome, "fake-qwen-bin");
  fs.mkdirSync(fakeQwenBinDir, { recursive: true });
  const fakeQwenPath = path.join(fakeQwenBinDir, "qwen");
  const chinesePayload = "你好，通义千问！多字节分片\u2028行分隔与\u2029段分隔完成";
  const fakeQwenScript = `#!${process.execPath}
import { StringDecoder } from "node:string_decoder";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("0.32.0\\n");
  process.exit(0);
}
if (!args.includes("--acp")) {
  process.stderr.write("Expected --acp flag\\n");
  process.exit(2);
}

let currentModel = "qwen3-coder-default";
let currentMode = "default";
const pendingPrompts = new Map();
const pendingPermissions = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const decoder = new StringDecoder("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    let line = buf.slice(0, idx);
    if (line.endsWith("\\r")) line = line.slice(0, -1);
    buf = buf.slice(idx + 1);
    handleLine(line);
    idx = buf.indexOf("\\n");
  }
});

function handleLine(line) {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.id !== undefined && msg.method === undefined) {
    const perm = pendingPermissions.get(String(msg.id));
    if (perm) {
      pendingPermissions.delete(String(msg.id));
      perm(msg.result);
    }
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = String(msg.params?.sessionId || "");
    const active = pendingPrompts.get(sid);
    if (active) {
      clearTimeout(active.timer);
      pendingPrompts.delete(sid);
      send({ jsonrpc: "2.0", id: active.id, result: { stopReason: "cancelled", activeModel: currentModel } });
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-qwen", version: "0.32.0" } } });
    return;
  }
  if (method === "session/new") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: "live_001",
        models: { currentModelId: currentModel, availableModels: [{ modelId: currentModel }] },
        modes: { currentModeId: currentMode, availableModes: [{ id: "default" }, { id: "yolo" }] },
      },
    });
    return;
  }
  if (method === "session/load") {
    send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, cwd: params.cwd || "/tmp/qwenproj" } });
    return;
  }
  if (method === "session/set_model") {
    if (params.modelId === "qwen-route:v1:fallback-config-model") {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: session/set_model" } });
      return;
    }
    currentModel = String(params.modelId || "");
    send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, modelId: currentModel } });
    return;
  }
  if (method === "session/set_config_option") {
    if (params.configId === "model") currentModel = String(params.value || "");
    send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, configId: params.configId, value: params.value } });
    return;
  }
  if (method === "session/set_mode") {
    currentMode = String(params.modeId || "");
    send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, modeId: currentMode } });
    return;
  }
  if (method === "session/prompt") {
    const text = String(params.prompt?.[0]?.text || "");
    const sid = String(params.sessionId || "");
    if (text === "turn1" || text === "turn2") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text + ":" + currentModel + ":" + currentMode } },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", activeModel: currentModel, activeMode: currentMode } });
      return;
    }
    if (text === "chinese_split") {
      const frame = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ${JSON.stringify(chinesePayload)} } },
        },
      }) + "\\n";
      const raw = Buffer.from(frame, "utf8");
      const targetBytes = Buffer.from("通", "utf8");
      const splitAt = raw.indexOf(targetBytes) + 1;
      process.stdout.write(raw.subarray(0, splitAt));
      setTimeout(() => {
        process.stdout.write(raw.subarray(splitAt));
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }, 15);
      return;
    }
    if (text === "tool_flow") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_qwen_1",
            title: "Run unit tests",
            kind: "execute",
            status: "in_progress",
            locations: [{ path: "src/app.ts", line: 12 }],
            rawInput: { command: "npm test" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_qwen_1",
            title: "Run unit tests",
            kind: "execute",
            status: "completed",
            locations: [{ path: "src/app.ts", line: 12 }],
            rawInput: { command: "npm test" },
            content: [{ type: "content", content: { type: "text", text: "All 4 tests passed" } }],
            rawOutput: { exitCode: 0, stdout: "All 4 tests passed" },
          },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text === "need_permission") {
      const permId = "child_perm_1";
      pendingPermissions.set(permId, (permRes) => {
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", permissionOutcome: permRes?.outcome || null } });
      });
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc_perm_1", title: "Write config" },
          options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
        },
      });
      return;
    }
    if (text === "slow_cancel") {
      const timer = setTimeout(() => {
        pendingPrompts.delete(sid);
        send({ jsonrpc: "2.0", id, result: { stopReason: "timeout" } });
      }, 5000);
      pendingPrompts.set(sid, { id, timer });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "in_flight_for_cancel" } },
        },
      });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method " + method } });
}
`;
  fs.writeFileSync(fakeQwenPath, fakeQwenScript, { mode: 0o755 });

  // Interactive adapter session with strict UTF-8 \n reader
  const qwenPluginDir = path.join(rootDir, "plugins/qwen-code");
  const qwenManifest = JSON.parse(fs.readFileSync(path.join(qwenPluginDir, "plugin.json"), "utf8"));
  const qwenChild = spawn(process.execPath, qwenManifest.runtime.args, {
    cwd: qwenPluginDir,
    env: {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GEMINI_CLI_HOME: tmpHome,
      QWEN_BINARY: fakeQwenPath,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const qPending = new Map();
  const qNotifications = [];
  const qPermissionRequests = [];
  let qNextId = 1;
  let onThoughtInFlight = null;

  const qDecoder = new StringDecoder("utf8");
  let qOutBuf = "";
  qwenChild.stdout.on("data", (chunk) => {
    qOutBuf += qDecoder.write(chunk);
    let nl = qOutBuf.indexOf("\n");
    while (nl !== -1) {
      let line = qOutBuf.slice(0, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      qOutBuf = qOutBuf.slice(nl + 1);
      const t = line.trim();
      if (t.startsWith("{")) {
        const msg = JSON.parse(t);
        if (msg.id !== undefined && msg.method === undefined && qPending.has(msg.id)) {
          const p = qPending.get(msg.id);
          qPending.delete(msg.id);
          p.resolve(msg);
        } else if (msg.method === "session/request_permission") {
          qPermissionRequests.push(msg);
          qwenChild.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { outcome: { outcome: "selected", optionId: "allow_once" } },
            }) + "\n",
          );
        } else if (msg.method === "session/update") {
          qNotifications.push(msg);
          if (msg.params?.update?.content?.text === "in_flight_for_cancel" && onThoughtInFlight) {
            const cb = onThoughtInFlight;
            onThoughtInFlight = null;
            cb();
          }
        }
      }
      nl = qOutBuf.indexOf("\n");
    }
  });

  const qRpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = qNextId++;
      qPending.set(id, { resolve });
      qwenChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    const probeRes = await qRpc("agenthub/probe", {});
    assert.equal(probeRes.result?.available, true);
    assert.equal(probeRes.result?.binary_path, fakeQwenPath);
    assert.equal(probeRes.result?.version, "0.32.0");
    assert.equal(probeRes.result?.error, null);

    // Session new with _meta.model preserving qwen-route:v1:
    const newRes = await qRpc("session/new", {
      cwd: "/tmp/qwenproj",
      mcpServers: [],
      _meta: { model: "qwen-route:v1:qwen3-coder-plus" },
    });
    assert.equal(newRes.result?.sessionId, "qwen_live_001");
    assert.equal(newRes.result?.models?.currentModelId, "qwen-route:v1:qwen3-coder-plus");

    // Session load with prefix rewriting
    const loadRes = await qRpc("session/load", {
      sessionId: "qwen_live_001",
      cwd: "/tmp/qwenproj",
      mcpServers: [],
    });
    assert.equal(loadRes.result?.sessionId, "qwen_live_001");
    assert.equal(loadRes.result?.cwd, "/tmp/qwenproj");

    // Set mode
    const modeRes = await qRpc("session/set_mode", { sessionId: "qwen_live_001", modeId: "yolo" });
    assert.equal(modeRes.result?.modeId, "yolo");

    // Turn 1
    const turn1Res = await qRpc("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "turn1" }],
    });
    assert.equal(turn1Res.result?.stopReason, "end_turn");
    assert.equal(turn1Res.result?.activeModel, "qwen-route:v1:qwen3-coder-plus");
    assert.equal(turn1Res.result?.activeMode, "yolo");

    // Turn 2 with _meta.model switch
    const turn2Res = await qRpc("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "turn2" }],
      _meta: { model: "qwen-route:v1:qwen3-max" },
    });
    assert.equal(turn2Res.result?.stopReason, "end_turn");
    assert.equal(turn2Res.result?.activeModel, "qwen-route:v1:qwen3-max");

    // session/set_model fallback to session/set_config_option (configId: "model")
    const fallbackModelRes = await qRpc("session/set_model", {
      sessionId: "qwen_live_001",
      modelId: "qwen-route:v1:fallback-config-model",
    });
    assert.equal(fallbackModelRes.result?.configId, "model");
    assert.equal(fallbackModelRes.result?.value, "qwen-route:v1:fallback-config-model");

    // Chinese multi-byte UTF-8 chunk splitting + U+2028 / U+2029 preservation
    const zhRes = await qRpc("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "chinese_split" }],
    });
    assert.equal(zhRes.result?.stopReason, "end_turn");
    const zhUpdate = qNotifications.find((n) => n.params?.update?.content?.text === chinesePayload);
    assert.ok(zhUpdate, "Expected intact multi-byte Chinese UTF-8 + U+2028/U+2029 chunk");
    assert.equal(zhUpdate.params.sessionId, "qwen_live_001");

    // Tool call & tool_call_update field preservation
    const toolRes = await qRpc("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "tool_flow" }],
    });
    assert.equal(toolRes.result?.stopReason, "end_turn");
    const tcStart = qNotifications.find((n) => n.params?.update?.sessionUpdate === "tool_call");
    const tcEnd = qNotifications.find((n) => n.params?.update?.sessionUpdate === "tool_call_update");
    assert.equal(tcStart?.params?.sessionId, "qwen_live_001");
    assert.equal(tcStart?.params?.update?.toolCallId, "tc_qwen_1");
    assert.equal(tcStart?.params?.update?.title, "Run unit tests");
    assert.equal(tcStart?.params?.update?.kind, "execute");
    assert.deepEqual(tcStart?.params?.update?.locations, [{ path: "src/app.ts", line: 12 }]);
    assert.deepEqual(tcStart?.params?.update?.rawInput, { command: "npm test" });
    assert.equal(tcEnd?.params?.update?.status, "completed");
    assert.deepEqual(tcEnd?.params?.update?.content, [
      { type: "content", content: { type: "text", text: "All 4 tests passed" } },
    ]);
    assert.deepEqual(tcEnd?.params?.update?.rawOutput, { exitCode: 0, stdout: "All 4 tests passed" });

    // Permission prompt bridging
    const permRes = await qRpc("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "need_permission" }],
    });
    assert.equal(permRes.result?.stopReason, "end_turn");
    assert.deepEqual(permRes.result?.permissionOutcome, { outcome: "selected", optionId: "allow_once" });
    assert.equal(qPermissionRequests.length, 1);
    assert.equal(qPermissionRequests[0].params?.sessionId, "qwen_live_001");

    // Cancel forwarding
    const inFlightReady = new Promise((resolve) => {
      onThoughtInFlight = resolve;
    });
    const cancelPromptPromise = qRpc("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "slow_cancel" }],
    });
    await inFlightReady;
    qwenChild.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "qwen_live_001" } }) + "\n",
    );
    const cancelRes = await cancelPromptPromise;
    assert.equal(cancelRes.result?.stopReason, "cancelled");
  } finally {
    qwenChild.kill();
  }

  // Concurrent cold-start initialize deduplication & failure retry regression tests
  const createConcurrencyFixture = (fileName, failFirstInit) => {
    const fixturePath = path.join(tmpHome, fileName);
    const script = `#!${process.execPath}
import { StringDecoder } from "node:string_decoder";
const args = process.argv.slice(2);
if (!args.includes("--acp")) process.exit(2);

let initCount = 0;
let initSuccessCount = 0;
let sessionSeq = 0;
const failFirst = ${failFirstInit ? "true" : "false"};

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const decoder = new StringDecoder("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    let line = buf.slice(0, idx);
    if (line.endsWith("\\r")) line = line.slice(0, -1);
    buf = buf.slice(idx + 1);
    const t = line.trim();
    if (t.startsWith("{")) {
      const msg = JSON.parse(t);
      if (msg.method === "initialize") {
        initCount += 1;
        if (failFirst && initCount === 1) {
          setTimeout(() => {
            send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "transient_init_failure" } });
          }, 50);
        } else if (initSuccessCount >= 1) {
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "duplicate initialize" } });
        } else {
          const attempt = initCount;
          setTimeout(() => {
            if (initSuccessCount >= 1) {
              send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "duplicate initialize" } });
              return;
            }
            initSuccessCount += 1;
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: "1.0", agentInfo: { name: "fake-qwen-concurrent", version: "0.32.0" }, attempt },
            });
          }, 150);
        }
      } else if (msg.method === "session/new") {
        sessionSeq += 1;
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            sessionId: "conc_" + sessionSeq,
            initCount,
            initSuccessCount,
          },
        });
      }
    }
    idx = buf.indexOf("\\n");
  }
});
`;
    fs.writeFileSync(fixturePath, script, { mode: 0o755 });
    return fixturePath;
  };

  const spawnQwenAdapter = (binaryPath) => {
    const child = spawn(process.execPath, qwenManifest.runtime.args, {
      cwd: qwenPluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        QWEN_BINARY: binaryPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const pending = new Map();
    let nextId = 1;
    const dec = new StringDecoder("utf8");
    let outBuf = "";
    child.stdout.on("data", (chunk) => {
      outBuf += dec.write(chunk);
      let nl = outBuf.indexOf("\n");
      while (nl !== -1) {
        let line = outBuf.slice(0, nl);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        outBuf = outBuf.slice(nl + 1);
        const t = line.trim();
        if (t.startsWith("{")) {
          const msg = JSON.parse(t);
          if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            p.resolve(msg);
          }
        }
        nl = outBuf.indexOf("\n");
      }
    });
    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    return { child, rpc };
  };

  // 4a. Concurrent cold-start session/new sends initialize only once and returns distinct sessionIds
  const concBin = createConcurrencyFixture("fake-qwen-concurrent.mjs", false);
  const concHarness = spawnQwenAdapter(concBin);
  try {
    const [resA, resB] = await Promise.all([
      concHarness.rpc("session/new", { cwd: "/tmp/qwen-conc-a", mcpServers: [] }),
      concHarness.rpc("session/new", { cwd: "/tmp/qwen-conc-b", mcpServers: [] }),
    ]);
    assert.equal(resA.error, undefined, `Expected no error on first concurrent session/new: ${JSON.stringify(resA.error)}`);
    assert.equal(resB.error, undefined, `Expected no error on second concurrent session/new: ${JSON.stringify(resB.error)}`);
    assert.ok(resA.result?.sessionId?.startsWith("qwen_conc_"));
    assert.ok(resB.result?.sessionId?.startsWith("qwen_conc_"));
    assert.notEqual(resA.result.sessionId, resB.result.sessionId);
    assert.equal(resA.result.initCount, 1);
    assert.equal(resB.result.initCount, 1);
  } finally {
    concHarness.child.kill();
  }

  // 4b. Failed initialize clears cached Promise so subsequent concurrent retry succeeds
  const retryBin = createConcurrencyFixture("fake-qwen-init-retry.mjs", true);
  const retryHarness = spawnQwenAdapter(retryBin);
  try {
    const [failA, failB] = await Promise.all([
      retryHarness.rpc("session/new", { cwd: "/tmp/qwen-retry-a", mcpServers: [] }),
      retryHarness.rpc("session/new", { cwd: "/tmp/qwen-retry-b", mcpServers: [] }),
    ]);
    assert.equal(failA.error?.message, "transient_init_failure");
    assert.equal(failB.error?.message, "transient_init_failure");

    const [okA, okB] = await Promise.all([
      retryHarness.rpc("session/new", { cwd: "/tmp/qwen-retry-c", mcpServers: [] }),
      retryHarness.rpc("session/new", { cwd: "/tmp/qwen-retry-d", mcpServers: [] }),
    ]);
    assert.equal(okA.error, undefined, `Expected retry session/new A to succeed: ${JSON.stringify(okA.error)}`);
    assert.equal(okB.error, undefined, `Expected retry session/new B to succeed: ${JSON.stringify(okB.error)}`);
    assert.ok(okA.result?.sessionId?.startsWith("qwen_conc_"));
    assert.ok(okB.result?.sessionId?.startsWith("qwen_conc_"));
    assert.notEqual(okA.result.sessionId, okB.result.sessionId);
    assert.equal(okA.result.initCount, 2);
    assert.equal(okB.result.initCount, 2);
    assert.equal(okA.result.initSuccessCount, 1);
    assert.equal(okB.result.initSuccessCount, 1);
  } finally {
    retryHarness.child.kill();
  }

  // 4c. Cancel during delayed _meta.model preparation must not dispatch session/prompt and must allow next turn
  const prepCancelLogPath = path.join(tmpHome, "qwen-prep-cancel.log");
  const prepCancelBin = path.join(tmpHome, "fake-qwen-prep-cancel.mjs");
  const prepCancelScript = `#!${process.execPath}
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
const args = process.argv.slice(2);
if (!args.includes("--acp")) process.exit(2);

const logPath = ${JSON.stringify(prepCancelLogPath)};
let heldSetModel = null;
let promptCount = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
function record(entry) {
  fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n", "utf8");
}

const decoder = new StringDecoder("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    let line = buf.slice(0, idx);
    if (line.endsWith("\\r")) line = line.slice(0, -1);
    buf = buf.slice(idx + 1);
    const t = line.trim();
    if (t.startsWith("{")) {
      const msg = JSON.parse(t);
      const { id, method, params = {} } = msg;
      record({ method, sessionId: params.sessionId || null });
      if (method === "initialize") {
        send({ jsonrpc: "2.0", id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-qwen-prep", version: "0.32.0" } } });
      } else if (method === "session/new") {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            sessionId: "prep_cancel_1",
            models: { currentModelId: "qwen3-coder-plus" },
          },
        });
      } else if (method === "session/set_model") {
        heldSetModel = { id, sessionId: params.sessionId, modelId: params.modelId };
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "set_model_held" } },
          },
        });
      } else if (method === "session/cancel") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "cancel_received" } },
          },
        });
        if (heldSetModel && heldSetModel.sessionId === params.sessionId) {
          const released = heldSetModel;
          heldSetModel = null;
          send({ jsonrpc: "2.0", id: released.id, result: { modelId: released.modelId } });
        }
      } else if (method === "session/prompt") {
        promptCount += 1;
        const text = params.prompt?.[0]?.text || "";
        record({ method: "session/prompt:detail", promptCount, text });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", promptCount, text } });
      }
    }
    idx = buf.indexOf("\\n");
  }
});
`;
  fs.writeFileSync(prepCancelBin, prepCancelScript, { mode: 0o755 });

  const prepChild = spawn(process.execPath, qwenManifest.runtime.args, {
    cwd: qwenPluginDir,
    env: {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      QWEN_BINARY: prepCancelBin,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const prepPending = new Map();
  let prepNextId = 1;
  let onSetModelHeld = null;
  let onCancelReceived = null;
  const prepDec = new StringDecoder("utf8");
  let prepOutBuf = "";
  prepChild.stdout.on("data", (chunk) => {
    prepOutBuf += prepDec.write(chunk);
    let nl = prepOutBuf.indexOf("\n");
    while (nl !== -1) {
      let line = prepOutBuf.slice(0, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      prepOutBuf = prepOutBuf.slice(nl + 1);
      const t = line.trim();
      if (t.startsWith("{")) {
        const msg = JSON.parse(t);
        if (msg.id !== undefined && msg.method === undefined && prepPending.has(msg.id)) {
          const p = prepPending.get(msg.id);
          prepPending.delete(msg.id);
          p.resolve(msg);
        } else if (msg.method === "session/update") {
          const txt = msg.params?.update?.content?.text;
          if (txt === "set_model_held" && onSetModelHeld) {
            const cb = onSetModelHeld;
            onSetModelHeld = null;
            cb();
          } else if (txt === "cancel_received" && onCancelReceived) {
            const cb = onCancelReceived;
            onCancelReceived = null;
            cb();
          }
        }
      }
      nl = prepOutBuf.indexOf("\n");
    }
  });
  const prepRpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = prepNextId++;
      prepPending.set(id, { resolve });
      prepChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    const prepNewRes = await prepRpc("session/new", { cwd: "/tmp/qwen-prep-cancel", mcpServers: [] });
    assert.equal(prepNewRes.result?.sessionId, "qwen_prep_cancel_1");

    const setModelHeldReady = new Promise((resolve) => {
      onSetModelHeld = resolve;
    });
    const cancelReceivedReady = new Promise((resolve) => {
      onCancelReceived = resolve;
    });

    const cancelledTurnPromise = prepRpc("session/prompt", {
      sessionId: "qwen_prep_cancel_1",
      prompt: [{ type: "text", text: "should_not_dispatch" }],
      _meta: { model: "qwen3-max-delayed" },
    });

    await setModelHeldReady;
    prepChild.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "qwen_prep_cancel_1" },
      }) + "\n",
    );
    await cancelReceivedReady;

    const cancelledTurnRes = await cancelledTurnPromise;
    assert.equal(cancelledTurnRes.error, undefined);
    assert.equal(cancelledTurnRes.result?.stopReason, "cancelled");

    const logAfterCancel = fs
      .readFileSync(prepCancelLogPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const promptsAfterCancel = logAfterCancel.filter((e) => e.method === "session/prompt");
    assert.equal(promptsAfterCancel.length, 0, "Expected 0 child session/prompt dispatches after preparation cancel");

    // Next turn on the same session should complete normally
    const nextTurnRes = await prepRpc("session/prompt", {
      sessionId: "qwen_prep_cancel_1",
      prompt: [{ type: "text", text: "turn_after_cancel" }],
    });
    assert.equal(nextTurnRes.error, undefined);
    assert.equal(nextTurnRes.result?.stopReason, "end_turn");
    assert.equal(nextTurnRes.result?.promptCount, 1);
    assert.equal(nextTurnRes.result?.text, "turn_after_cancel");
  } finally {
    prepChild.kill();
  }
  console.log("PASS: qwen_code ACP plugin fixture & fake-CLI tests");
}
