import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { startAdapterSession } from "./adapter-rpc-client.mjs";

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
  assert.ok(qMissingProbe.result.error.includes("QWEN_BINARY"), "Expected missing probe error to name QWEN_BINARY");
  assert.ok(
    qMissingProbe.result.error.includes(qwenMissingEnv.QWEN_BINARY),
    "Expected missing probe error to include invalid path",
  );
  assert.equal(qMissingNew.error?.code, -32000);
  assert.equal(qMissingNew.error?.data?.code, "QWEN_CLI_NOT_FOUND");
  assert.ok(
    String(qMissingNew.error?.message || "").includes("QWEN_BINARY"),
    "Expected missing session/new error to name QWEN_BINARY",
  );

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

  // Interactive adapter session with shared LF-only UTF-8 reader
  const qwenPluginDir = path.join(rootDir, "plugins/qwen-code");
  const qPermissionRequests = [];
  let onThoughtInFlight = null;
  const qwenSession = startAdapterSession(
    qwenPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GEMINI_CLI_HOME: tmpHome,
      QWEN_BINARY: fakeQwenPath,
    },
    {
      onRequest: (msg) => {
        if (msg.method === "session/request_permission") {
          qPermissionRequests.push(msg);
          qwenSession.respond(msg.id, { outcome: { outcome: "selected", optionId: "allow_once" } });
        }
      },
      onNotification: (msg) => {
        if (
          msg.method === "session/update" &&
          msg.params?.update?.content?.text === "in_flight_for_cancel" &&
          onThoughtInFlight
        ) {
          const cb = onThoughtInFlight;
          onThoughtInFlight = null;
          cb();
        }
      },
    },
  );

  try {
    const probeRes = await qwenSession.rpcRaw("agenthub/probe", {});
    assert.equal(probeRes.result?.available, true);
    assert.equal(probeRes.result?.binary_path, fakeQwenPath);
    assert.equal(probeRes.result?.version, "0.32.0");
    assert.equal(probeRes.result?.error, null);

    // Session new with _meta.model preserving qwen-route:v1:
    const newRes = await qwenSession.rpcRaw("session/new", {
      cwd: "/tmp/qwenproj",
      mcpServers: [],
      _meta: { model: "qwen-route:v1:qwen3-coder-plus" },
    });
    assert.equal(newRes.result?.sessionId, "qwen_live_001");
    assert.equal(newRes.result?.models?.currentModelId, "qwen-route:v1:qwen3-coder-plus");

    // Session load with prefix rewriting
    const loadRes = await qwenSession.rpcRaw("session/load", {
      sessionId: "qwen_live_001",
      cwd: "/tmp/qwenproj",
      mcpServers: [],
    });
    assert.equal(loadRes.result?.sessionId, "qwen_live_001");
    assert.equal(loadRes.result?.cwd, "/tmp/qwenproj");

    // Set mode
    const modeRes = await qwenSession.rpcRaw("session/set_mode", { sessionId: "qwen_live_001", modeId: "yolo" });
    assert.equal(modeRes.result?.modeId, "yolo");

    // Turn 1
    const turn1Res = await qwenSession.rpcRaw("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "turn1" }],
    });
    assert.equal(turn1Res.result?.stopReason, "end_turn");
    assert.equal(turn1Res.result?.activeModel, "qwen-route:v1:qwen3-coder-plus");
    assert.equal(turn1Res.result?.activeMode, "yolo");

    // Turn 2 with _meta.model switch
    const turn2Res = await qwenSession.rpcRaw("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "turn2" }],
      _meta: { model: "qwen-route:v1:qwen3-max" },
    });
    assert.equal(turn2Res.result?.stopReason, "end_turn");
    assert.equal(turn2Res.result?.activeModel, "qwen-route:v1:qwen3-max");

    // session/set_model fallback to session/set_config_option (configId: "model")
    const fallbackModelRes = await qwenSession.rpcRaw("session/set_model", {
      sessionId: "qwen_live_001",
      modelId: "qwen-route:v1:fallback-config-model",
    });
    assert.equal(fallbackModelRes.result?.configId, "model");
    assert.equal(fallbackModelRes.result?.value, "qwen-route:v1:fallback-config-model");

    // Chinese multi-byte UTF-8 chunk splitting + U+2028 / U+2029 preservation
    const zhRes = await qwenSession.rpcRaw("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "chinese_split" }],
    });
    assert.equal(zhRes.result?.stopReason, "end_turn");
    const zhUpdate = qwenSession.notifications.find((n) => n.params?.update?.content?.text === chinesePayload);
    assert.ok(zhUpdate, "Expected intact multi-byte Chinese UTF-8 + U+2028/U+2029 chunk");
    assert.equal(zhUpdate.params.sessionId, "qwen_live_001");

    // Tool call & tool_call_update field preservation
    const toolRes = await qwenSession.rpcRaw("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "tool_flow" }],
    });
    assert.equal(toolRes.result?.stopReason, "end_turn");
    const tcStart = qwenSession.notifications.find((n) => n.params?.update?.sessionUpdate === "tool_call");
    const tcEnd = qwenSession.notifications.find((n) => n.params?.update?.sessionUpdate === "tool_call_update");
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
    const permRes = await qwenSession.rpcRaw("session/prompt", {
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
    const cancelPromptPromise = qwenSession.rpcRaw("session/prompt", {
      sessionId: "qwen_live_001",
      prompt: [{ type: "text", text: "slow_cancel" }],
    });
    await inFlightReady;
    qwenSession.notify("session/cancel", { sessionId: "qwen_live_001" });
    const cancelRes = await cancelPromptPromise;
    assert.equal(cancelRes.result?.stopReason, "cancelled");
  } finally {
    await qwenSession.closeGracefully();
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

  // 4a. Concurrent cold-start session/new sends initialize only once and returns distinct sessionIds
  const concBin = createConcurrencyFixture("fake-qwen-concurrent.mjs", false);
  const concSession = startAdapterSession(qwenPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    QWEN_BINARY: concBin,
  });
  try {
    const [resA, resB] = await Promise.all([
      concSession.rpcRaw("session/new", { cwd: "/tmp/qwen-conc-a", mcpServers: [] }),
      concSession.rpcRaw("session/new", { cwd: "/tmp/qwen-conc-b", mcpServers: [] }),
    ]);
    assert.equal(resA.error, undefined, `Expected no error on first concurrent session/new: ${JSON.stringify(resA.error)}`);
    assert.equal(resB.error, undefined, `Expected no error on second concurrent session/new: ${JSON.stringify(resB.error)}`);
    assert.ok(resA.result?.sessionId?.startsWith("qwen_conc_"));
    assert.ok(resB.result?.sessionId?.startsWith("qwen_conc_"));
    assert.notEqual(resA.result.sessionId, resB.result.sessionId);
    assert.equal(resA.result.initCount, 1);
    assert.equal(resB.result.initCount, 1);
  } finally {
    await concSession.closeGracefully();
  }

  // 4b. Failed initialize clears cached Promise so subsequent concurrent retry succeeds
  const retryBin = createConcurrencyFixture("fake-qwen-init-retry.mjs", true);
  const retrySession = startAdapterSession(qwenPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    QWEN_BINARY: retryBin,
  });
  try {
    const [failA, failB] = await Promise.all([
      retrySession.rpcRaw("session/new", { cwd: "/tmp/qwen-retry-a", mcpServers: [] }),
      retrySession.rpcRaw("session/new", { cwd: "/tmp/qwen-retry-b", mcpServers: [] }),
    ]);
    assert.equal(failA.error?.message, "transient_init_failure");
    assert.equal(failB.error?.message, "transient_init_failure");

    const [okA, okB] = await Promise.all([
      retrySession.rpcRaw("session/new", { cwd: "/tmp/qwen-retry-c", mcpServers: [] }),
      retrySession.rpcRaw("session/new", { cwd: "/tmp/qwen-retry-d", mcpServers: [] }),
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
    await retrySession.closeGracefully();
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

  let onSetModelHeld = null;
  let onCancelReceived = null;
  const prepSession = startAdapterSession(
    qwenPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      QWEN_BINARY: prepCancelBin,
    },
    {
      onNotification: (msg) => {
        if (msg.method === "session/update") {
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
      },
    },
  );

  try {
    const prepNewRes = await prepSession.rpcRaw("session/new", { cwd: "/tmp/qwen-prep-cancel", mcpServers: [] });
    assert.equal(prepNewRes.result?.sessionId, "qwen_prep_cancel_1");

    const setModelHeldReady = new Promise((resolve) => {
      onSetModelHeld = resolve;
    });
    const cancelReceivedReady = new Promise((resolve) => {
      onCancelReceived = resolve;
    });

    const cancelledTurnPromise = prepSession.rpcRaw("session/prompt", {
      sessionId: "qwen_prep_cancel_1",
      prompt: [{ type: "text", text: "should_not_dispatch" }],
      _meta: { model: "qwen3-max-delayed" },
    });

    await setModelHeldReady;
    prepSession.notify("session/cancel", { sessionId: "qwen_prep_cancel_1" });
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
    const nextTurnRes = await prepSession.rpcRaw("session/prompt", {
      sessionId: "qwen_prep_cancel_1",
      prompt: [{ type: "text", text: "turn_after_cancel" }],
    });
    assert.equal(nextTurnRes.error, undefined);
    assert.equal(nextTurnRes.result?.stopReason, "end_turn");
    assert.equal(nextTurnRes.result?.promptCount, 1);
    assert.equal(nextTurnRes.result?.text, "turn_after_cancel");
  } finally {
    await prepSession.closeGracefully();
  }

  // 4e. Hardened probe validation, sanitized stderr exit categories, and configurable RPC timeouts
  // Directory QWEN_BINARY override
  const dirOverridePath = path.join(tmpHome, "qwen-dir-override");
  fs.mkdirSync(dirOverridePath, { recursive: true });
  const [dirProbeResp, dirNewResp] = await callAdapterRaw(
    qwenPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, QWEN_BINARY: dirOverridePath, PATH: "" },
    [
      ["agenthub/probe", {}],
      ["session/new", { cwd: "/tmp/qwenproj", mcpServers: [] }],
    ],
  );
  assert.equal(dirProbeResp.result?.available, false);
  assert.equal(dirProbeResp.result?.binary_path, null);
  assert.ok(dirProbeResp.result?.error?.includes("QWEN_BINARY"));
  assert.ok(dirProbeResp.result?.error?.includes(dirOverridePath));
  assert.ok(/directory/i.test(dirProbeResp.result?.error || ""));
  assert.equal(dirNewResp.error?.code, -32000);
  assert.equal(dirNewResp.error?.data?.code, "QWEN_CLI_NOT_FOUND");
  assert.ok(String(dirNewResp.error?.message || "").includes("QWEN_BINARY"));
  assert.ok(String(dirNewResp.error?.message || "").includes(dirOverridePath));

  // Non-executable 0644 QWEN_BINARY (POSIX non-root)
  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    const nonExecBin = path.join(tmpHome, "qwen-nonexec");
    fs.writeFileSync(nonExecBin, "#!/bin/sh\necho 0.32.0\n", { mode: 0o644 });
    const [nonExecProbeResp, nonExecNewResp] = await callAdapterRaw(
      qwenPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, QWEN_BINARY: nonExecBin, PATH: "" },
      [
        ["agenthub/probe", {}],
        ["session/new", { cwd: "/tmp/qwenproj", mcpServers: [] }],
      ],
    );
    assert.equal(nonExecProbeResp.result?.available, false);
    assert.equal(nonExecProbeResp.result?.binary_path, null);
    assert.equal(nonExecProbeResp.result?.version, null);
    assert.ok(/permission error/i.test(nonExecProbeResp.result?.error || ""));
    assert.ok((nonExecProbeResp.result?.error || "").includes("EACCES"));
    assert.ok(/permission denied/i.test(nonExecNewResp.error?.message || ""));
    assert.ok((nonExecNewResp.error?.message || "").includes("QWEN_BINARY"));
  }

  // Non-zero exit during qwen --version (must not report available: true or leak raw stderr)
  const failingProbeBin = path.join(tmpHome, "qwen-probe-fail.mjs");
  fs.writeFileSync(
    failingProbeBin,
    `#!${process.execPath}
process.stderr.write("401 Unauthorized token=SECRET_PROBE_LEAK_CANARY\\n");
process.exit(2);
`,
    { mode: 0o755 },
  );
  const [failProbeResp] = await callAdapterRaw(
    qwenPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, QWEN_BINARY: failingProbeBin, PATH: "" },
    [["agenthub/probe", {}]],
  );
  assert.equal(failProbeResp.result?.available, false);
  assert.equal(failProbeResp.result?.binary_path, null);
  assert.equal(failProbeResp.result?.version, null);
  assert.ok((failProbeResp.result?.error || "").includes("exited with code 2"));
  assert.ok((failProbeResp.result?.error || "").includes("authentication error"));
  assert.ok(!(failProbeResp.result?.error || "").includes("SECRET_PROBE_LEAK_CANARY"));

  // Timed-out qwen --version honoring QWEN_PROBE_TIMEOUT_MS
  const slowProbeBin = path.join(tmpHome, "qwen-probe-timeout.mjs");
  fs.writeFileSync(
    slowProbeBin,
    `#!${process.execPath}
process.on("SIGTERM", () => {});
setTimeout(() => {
  process.stdout.write("0.32.0\\n");
  process.exit(0);
}, 2000);
`,
    { mode: 0o755 },
  );
  const [timeoutProbeResp] = await callAdapterRaw(
    qwenPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      QWEN_BINARY: slowProbeBin,
      QWEN_PROBE_TIMEOUT_MS: "120",
      PATH: "",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(timeoutProbeResp.result?.available, false);
  assert.equal(timeoutProbeResp.result?.binary_path, null);
  assert.equal(timeoutProbeResp.result?.version, null);
  assert.ok(/timed out/i.test(timeoutProbeResp.result?.error || ""));
  assert.ok((timeoutProbeResp.result?.error || "").includes("probe timeout"));

  // Invalid timeout env vars (zero, negative, non-numeric) fall back to defaults cleanly
  const [invalidTimeoutProbeResp] = await callAdapterRaw(
    qwenPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      QWEN_BINARY: fakeQwenPath,
      QWEN_PROBE_TIMEOUT_MS: "0",
      QWEN_ACP_REQUEST_TIMEOUT_MS: "-10",
      QWEN_ACP_PROMPT_TIMEOUT_MS: "not-a-number",
      PATH: "",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(invalidTimeoutProbeResp.result?.available, true);
  assert.equal(invalidTimeoutProbeResp.result?.version, "0.32.0");

  // Sanitized stderr exit categories (verify fixed categories and zero secret leaks)
  const crashBin = path.join(tmpHome, "qwen-crash-categories.mjs");
  fs.writeFileSync(
    crashBin,
    `#!${process.execPath}
const exitCode = Number(process.env.FAKE_QWEN_EXIT_CODE || "1");
const stderrMsg = process.env.FAKE_QWEN_STDERR || "";
if (stderrMsg) process.stderr.write(stderrMsg + "\\n");
process.exit(exitCode);
`,
    { mode: 0o755 },
  );
  const exitCategoryCases = [
    {
      exitCode: "1",
      stderr: "401 Unauthorized api_key=SECRET_AUTH_CANARY_111",
      expectedCategory: "authentication error",
      canary: "SECRET_AUTH_CANARY_111",
    },
    {
      exitCode: "1",
      stderr: "EACCES permission denied path=/secret/SECRET_PERM_CANARY_222",
      expectedCategory: "permission error",
      canary: "SECRET_PERM_CANARY_222",
    },
    {
      exitCode: "127",
      stderr: "Cannot find module SECRET_DEP_CANARY_333",
      expectedCategory: "missing binary or dependency",
      canary: "SECRET_DEP_CANARY_333",
    },
    {
      exitCode: "1",
      stderr: "429 Too Many Requests token=SECRET_NET_CANARY_444",
      expectedCategory: "network or rate-limit error",
      canary: "SECRET_NET_CANARY_444",
    },
    {
      exitCode: "2",
      stderr: "unexpected fatal crash detail=SECRET_RAW_CANARY_555",
      expectedCategory: "process exit error",
      canary: "SECRET_RAW_CANARY_555",
    },
  ];
  for (const tc of exitCategoryCases) {
    const [crashRes] = await callAdapterRaw(
      qwenPluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        QWEN_BINARY: crashBin,
        FAKE_QWEN_EXIT_CODE: tc.exitCode,
        FAKE_QWEN_STDERR: tc.stderr,
        PATH: "",
      },
      [["session/new", { cwd: "/tmp/qwenproj", mcpServers: [] }]],
    );
    const errMsg = String(crashRes.error?.message || "");
    assert.ok(
      errMsg.includes(tc.expectedCategory),
      `Expected '${tc.expectedCategory}' in exit error, got: ${errMsg}`,
    );
    assert.ok(
      errMsg.includes(`exited with code ${tc.exitCode}`),
      `Expected exit code ${tc.exitCode} in exit error, got: ${errMsg}`,
    );
    assert.ok(!errMsg.includes(tc.canary), `Secret canary leaked into JSON-RPC error: ${errMsg}`);
    assert.ok(!errMsg.includes("qwen_acp_exited"), `Bare qwen_acp_exited should not appear: ${errMsg}`);
  }

  // Uninitialized handshake timeout: kills hung child with SIGTERM, clears childInitPromises, and recovers
  const initHangStatePath = path.join(tmpHome, "qwen-init-hang-state.txt");
  const initHangBin = path.join(tmpHome, "qwen-init-hang.mjs");
  fs.writeFileSync(
    initHangBin,
    `#!${process.execPath}
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

const statePath = ${JSON.stringify(initHangStatePath)};
const prev = fs.existsSync(statePath) ? Number(fs.readFileSync(statePath, "utf8").trim() || "0") : 0;
const attempt = prev + 1;
fs.writeFileSync(statePath, String(attempt), "utf8");

if (attempt === 1) {
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
} else {
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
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
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-qwen-recover", version: "0.32.0" } } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "recovered_1" } });
        }
      }
      idx = buf.indexOf("\\n");
    }
  });
}
`,
    { mode: 0o755 },
  );
  const initHangSession = startAdapterSession(qwenPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    QWEN_BINARY: initHangBin,
    QWEN_ACP_REQUEST_TIMEOUT_MS: "750",
  });
  try {
    const timedOutInitRes = await initHangSession.rpcRaw("session/new", { cwd: "/tmp/qwen-hang", mcpServers: [] });
    assert.ok(timedOutInitRes.error, "Expected hung initialize to time out");
    assert.ok(/timed out/i.test(timedOutInitRes.error.message));
    assert.ok(timedOutInitRes.error.message.includes("initialize"));

    const recoveredNewRes = await initHangSession.rpcRaw("session/new", { cwd: "/tmp/qwen-hang", mcpServers: [] });
    assert.equal(recoveredNewRes.error, undefined, `Expected clean respawn recovery: ${JSON.stringify(recoveredNewRes.error)}`);
    assert.equal(recoveredNewRes.result?.sessionId, "qwen_recovered_1");
    assert.equal(fs.readFileSync(initHangStatePath, "utf8").trim(), "2");
  } finally {
    await initHangSession.closeGracefully();
  }

  // session/prompt timeout sends session/cancel notification for params.sessionId
  const promptTimeoutCancelLog = path.join(tmpHome, "qwen-prompt-timeout-cancel.log");
  const promptTimeoutBin = path.join(tmpHome, "qwen-prompt-timeout.mjs");
  fs.writeFileSync(
    promptTimeoutBin,
    `#!${process.execPath}
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

const cancelLog = ${JSON.stringify(promptTimeoutCancelLog)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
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
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-qwen-timeout", version: "0.32.0" } } });
      } else if (msg.method === "session/new") {
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "timeout_sess_1" } });
      } else if (msg.method === "session/cancel") {
        fs.appendFileSync(cancelLog, JSON.stringify(msg) + "\\n", "utf8");
      } else if (msg.method === "session/prompt") {
        // Intentionally hang to trigger QWEN_ACP_PROMPT_TIMEOUT_MS
      }
    }
    idx = buf.indexOf("\\n");
  }
});
`,
    { mode: 0o755 },
  );
  const promptTimeoutSession = startAdapterSession(qwenPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    QWEN_BINARY: promptTimeoutBin,
    QWEN_ACP_PROMPT_TIMEOUT_MS: "150",
  });
  try {
    const ptNewRes = await promptTimeoutSession.rpcRaw("session/new", { cwd: "/tmp/qwen-pt", mcpServers: [] });
    assert.equal(ptNewRes.result?.sessionId, "qwen_timeout_sess_1");

    const ptPromptRes = await promptTimeoutSession.rpcRaw("session/prompt", {
      sessionId: "qwen_timeout_sess_1",
      prompt: [{ type: "text", text: "hang_forever" }],
    });
    assert.ok(ptPromptRes.error, "Expected hung session/prompt to time out");
    assert.ok(/timed out/i.test(ptPromptRes.error.message));
    assert.ok(ptPromptRes.error.message.includes("session/prompt"));

    // Wait briefly for child process to flush cancel log
    let cancelRecorded = false;
    for (let i = 0; i < 40; i += 1) {
      if (fs.existsSync(promptTimeoutCancelLog)) {
        const entries = fs
          .readFileSync(promptTimeoutCancelLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l));
        if (entries.some((e) => e.method === "session/cancel" && e.params?.sessionId === "timeout_sess_1")) {
          cancelRecorded = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(cancelRecorded, "Expected session/cancel notification to be sent on session/prompt timeout");
  } finally {
    await promptTimeoutSession.closeGracefully();
  }

  // 4f. Async discovery, stat-keyed summary cache, sidecar invalidation, QWEN_RUNTIME_DIR switch & symlink rejection
  const qwenSupport = await import(pathToFileURL(path.join(rootDir, "plugins/qwen-code/support.mjs")).href);
  const { discoverSessions: qwenDiscoverSessions, loadHistory: qwenLoadHistory } = qwenSupport;

  const cacheRootA = path.join(tmpHome, "qwen-cache-root-a");
  const cacheRootB = path.join(tmpHome, "qwen-cache-root-b");
  const cacheOutside = path.join(tmpHome, "qwen-cache-outside");
  const chatsA1 = path.join(cacheRootA, "projects", "proj-a1", "chats");
  const chatsA2 = path.join(cacheRootA, "projects", "proj-a2", "chats");
  const chatsB1 = path.join(cacheRootB, "projects", "proj-b1", "chats");
  fs.mkdirSync(chatsA1, { recursive: true });
  fs.mkdirSync(chatsA2, { recursive: true });
  fs.mkdirSync(chatsB1, { recursive: true });
  fs.mkdirSync(cacheOutside, { recursive: true });

  const makeQwenTranscript = ({ userText, model = "qwen3-coder-plus", ts = "2026-12-26T10:00:00Z", promptTokens = 120 }) =>
    [
      JSON.stringify({
        type: "user",
        timestamp: ts,
        message: { role: "user", parts: [{ text: userText }] },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: ts,
        model,
        usageMetadata: {
          promptTokenCount: promptTokens,
          cachedContentTokenCount: 20,
          candidatesTokenCount: 40,
        },
        message: { role: "model", parts: [{ text: `reply:${userText}` }] },
      }),
    ].join("\n") + "\n";

  const sessAJsonl = path.join(chatsA1, "cache_a.jsonl");
  const sessACwd = path.join(chatsA1, "cache_a.cwd.json");
  const sessATitle = path.join(chatsA1, "cache_a.title.json");
  const sessDeleteJsonl = path.join(chatsA1, "cache_del.jsonl");
  const sessBJsonl = path.join(chatsB1, "cache_b.jsonl");

  fs.writeFileSync(sessAJsonl, makeQwenTranscript({ userText: "initial prompt A" }));
  fs.writeFileSync(sessACwd, JSON.stringify({ cwd: "/tmp/cache-a-v1" }));
  fs.writeFileSync(sessATitle, JSON.stringify({ title: "Sidecar Title v1" }));
  fs.writeFileSync(sessDeleteJsonl, makeQwenTranscript({ userText: "will be deleted" }));
  fs.writeFileSync(sessBJsonl, makeQwenTranscript({ userText: "root B session" }));

  const realSessAJsonl = fs.realpathSync(sessAJsonl);
  const realSessACwd = fs.realpathSync(sessACwd);
  const realSessATitle = fs.realpathSync(sessATitle);

  const prevRuntimeDir = process.env.QWEN_RUNTIME_DIR;
  const prevQwenBinary = process.env.QWEN_BINARY;
  const prevPathEnv = process.env.PATH;
  const origReadFile = fsp.readFile;
  const readCounts = new Map();
  const failReadOnce = new Map();

  try {
    fsp.readFile = async function instrumentedReadFile(filePath, ...rest) {
      const key = String(filePath);
      readCounts.set(key, (readCounts.get(key) || 0) + 1);
      if (failReadOnce.has(key)) {
        const code = failReadOnce.get(key);
        failReadOnce.delete(key);
        const err = new Error(`Simulated ${code}`);
        err.code = code;
        throw err;
      }
      return origReadFile.call(this, filePath, ...rest);
    };

    // 1) Warm cache reuse + dynamic resumable recomputation
    process.env.QWEN_RUNTIME_DIR = cacheRootA;
    process.env.QWEN_BINARY = path.join(tmpHome, "nonexistent-qwen-bin");
    process.env.PATH = "";
    readCounts.clear();

    const discCold = await qwenDiscoverSessions();
    assert.equal(discCold.length, 2);
    const coldA = discCold.find((s) => s.id === "qwen_cache_a");
    assert.equal(coldA?.cwd, "/tmp/cache-a-v1");
    assert.equal(coldA?.title, "Sidecar Title v1");
    assert.equal(coldA?.prompt_tokens, 100);
    assert.equal(coldA?.resumable, false);
    assert.equal(readCounts.get(realSessAJsonl), 1);
    assert.equal(readCounts.get(realSessACwd), 1);
    assert.equal(readCounts.get(realSessATitle), 1);

    // Warm call with same files must reuse cached summary (0 extra reads)
    const discWarm = await qwenDiscoverSessions();
    const warmA = discWarm.find((s) => s.id === "qwen_cache_a");
    assert.deepEqual(warmA, coldA);
    assert.equal(readCounts.get(realSessAJsonl), 1, "Warm discoverSessions must reuse cached transcript summary");
    assert.equal(readCounts.get(realSessACwd), 1, "Warm discoverSessions must not re-read unchanged .cwd.json");
    assert.equal(readCounts.get(realSessATitle), 1, "Warm discoverSessions must not re-read unchanged .title.json");

    // Toggling QWEN_BINARY recomputes resumable without invalidating cached summary
    process.env.QWEN_BINARY = fakeQwenPath;
    const discResumableTrue = await qwenDiscoverSessions();
    assert.equal(
      discResumableTrue.find((s) => s.id === "qwen_cache_a")?.resumable,
      true,
      "resumable must be computed dynamically from discoverQwenBinary()",
    );
    assert.equal(readCounts.get(realSessAJsonl), 1, "Changing QWEN_BINARY must not invalidate cached summary");
    process.env.QWEN_BINARY = path.join(tmpHome, "nonexistent-qwen-bin");
    const discResumableFalse = await qwenDiscoverSessions();
    assert.equal(discResumableFalse.find((s) => s.id === "qwen_cache_a")?.resumable, false);
    assert.equal(readCounts.get(realSessAJsonl), 1);

    // 2) Transcript update + same-length atomic replacement preserving mtime invalidates cache
    fs.writeFileSync(
      sessAJsonl,
      makeQwenTranscript({ userText: "updated prompt A v2", ts: "2026-12-26T10:05:00Z", promptTokens: 220 }),
    );
    const tV2 = new Date("2026-12-26T10:05:00Z");
    fs.utimesSync(sessAJsonl, tV2, tV2);
    const discAfterTranscriptUpdate = await qwenDiscoverSessions();
    const updatedA = discAfterTranscriptUpdate.find((s) => s.id === "qwen_cache_a");
    assert.equal(updatedA?.prompt_tokens, 200);
    assert.equal(readCounts.get(realSessAJsonl), 2, "Transcript update must invalidate cache");

    // Same-length atomic replacement preserving mtimeMs must invalidate via (ino, ctimeMs)
    const atomicContent1 = makeQwenTranscript({ userText: "atomic-body-1", ts: "2026-12-26T10:06:00Z", promptTokens: 320 });
    const atomicContent2 = makeQwenTranscript({ userText: "atomic-body-2", ts: "2026-12-26T10:06:00Z", promptTokens: 420 });
    assert.equal(Buffer.byteLength(atomicContent1, "utf8"), Buffer.byteLength(atomicContent2, "utf8"));
    const tAtomic = new Date("2026-12-26T10:06:00Z");
    const atomicTmp = path.join(chatsA1, ".cache_a.tmp");
    fs.writeFileSync(sessAJsonl, atomicContent1);
    fs.utimesSync(sessAJsonl, tAtomic, tAtomic);
    const discAtomic1 = await qwenDiscoverSessions();
    assert.equal(discAtomic1.find((s) => s.id === "qwen_cache_a")?.prompt_tokens, 300);

    fs.writeFileSync(atomicTmp, atomicContent2);
    fs.utimesSync(atomicTmp, tAtomic, tAtomic);
    fs.renameSync(atomicTmp, sessAJsonl);
    const discAtomic2 = await qwenDiscoverSessions();
    assert.equal(
      discAtomic2.find((s) => s.id === "qwen_cache_a")?.prompt_tokens,
      400,
      "Same-length atomic replacement preserving mtime must invalidate cache via (ino, ctimeMs)",
    );

    // 3) Sidecar (.cwd.json / .title.json) edits, removals, and additions invalidate cache
    fs.writeFileSync(sessACwd, JSON.stringify({ cwd: "/tmp/cache-a-v2" }));
    fs.writeFileSync(sessATitle, JSON.stringify({ title: "Sidecar Title v2" }));
    const tSidecar = new Date("2026-12-26T10:07:00Z");
    fs.utimesSync(sessACwd, tSidecar, tSidecar);
    fs.utimesSync(sessATitle, tSidecar, tSidecar);
    const discSidecarEdited = await qwenDiscoverSessions();
    const editedSidecarA = discSidecarEdited.find((s) => s.id === "qwen_cache_a");
    assert.equal(editedSidecarA?.cwd, "/tmp/cache-a-v2");
    assert.equal(editedSidecarA?.title, "Sidecar Title v2");

    fs.unlinkSync(sessATitle);
    const discSidecarRemoved = await qwenDiscoverSessions();
    assert.equal(
      discSidecarRemoved.find((s) => s.id === "qwen_cache_a")?.title,
      "atomic-body-2",
      "Removing .title.json must invalidate cache and fall back to user prompt",
    );

    fs.writeFileSync(sessATitle, JSON.stringify({ title: "Sidecar Title v3" }));
    const discSidecarAdded = await qwenDiscoverSessions();
    assert.equal(
      discSidecarAdded.find((s) => s.id === "qwen_cache_a")?.title,
      "Sidecar Title v3",
      "Adding .title.json must invalidate cache",
    );

    // 4) Transient/ENOENT sidecar read error must not cache stale/incomplete entry
    fs.writeFileSync(sessATitle, JSON.stringify({ title: "Sidecar Title v4" }));
    const tSidecarV4 = new Date("2026-12-26T10:08:00Z");
    fs.utimesSync(sessATitle, tSidecarV4, tSidecarV4);
    failReadOnce.set(realSessATitle, "ENOENT");
    const discSidecarTransient = await qwenDiscoverSessions();
    assert.equal(discSidecarTransient.find((s) => s.id === "qwen_cache_a")?.title, "atomic-body-2");
    const discSidecarRecovered = await qwenDiscoverSessions();
    assert.equal(
      discSidecarRecovered.find((s) => s.id === "qwen_cache_a")?.title,
      "Sidecar Title v4",
      "Failed sidecar read must not poison summary cache",
    );

    // 5) Deleted session is pruned from discoverSessions and returns empty history
    const delHistBefore = await qwenLoadHistory("qwen_cache_del");
    assert.equal(delHistBefore.length, 2);
    fs.unlinkSync(sessDeleteJsonl);
    const discAfterDelete = await qwenDiscoverSessions();
    assert.ok(!discAfterDelete.some((s) => s.id === "qwen_cache_del"), "Deleted session must be pruned from discover");
    assert.deepEqual(await qwenLoadHistory("qwen_cache_del"), [], "Deleted session must return empty history");

    // 6) Moved session evicts stale index entry and resolves via fallback scan
    const movedSessA = path.join(chatsA2, "cache_a.jsonl");
    fs.renameSync(sessAJsonl, movedSessA);
    const movedHist = await qwenLoadHistory("qwen_cache_a");
    assert.equal(movedHist[0]?.text, "atomic-body-2");
    fs.renameSync(movedSessA, sessAJsonl);

    // 7) Switching QWEN_RUNTIME_DIR clears both summary cache and sessionPathIndex
    process.env.QWEN_RUNTIME_DIR = cacheRootB;
    assert.deepEqual(
      await qwenLoadHistory("qwen_cache_a"),
      [],
      "Switching QWEN_RUNTIME_DIR must evict stale sessionPathIndex entries from old root",
    );
    const discRootB = await qwenDiscoverSessions();
    assert.equal(discRootB.length, 1);
    assert.equal(discRootB[0].id, "qwen_cache_b");
    const histRootB = await qwenLoadHistory("qwen_cache_b");
    assert.equal(histRootB[0]?.text, "root B session");

    process.env.QWEN_RUNTIME_DIR = cacheRootA;
    const latestMessage = path.join(chatsA1, "shared.jsonl");
    const latestCopy = path.join(chatsA2, "shared.jsonl");
    fs.writeFileSync(latestMessage, makeQwenTranscript({ userText: "latest message", ts: "2026-12-27T10:00:00Z" }));
    fs.writeFileSync(latestCopy, makeQwenTranscript({ userText: "older copy" }));
    fs.utimesSync(latestMessage, 1700000000, 1700000000);
    fs.utimesSync(latestCopy, 1700000001, 1700000001);
    assert.equal((await qwenLoadHistory("qwen_shared"))[0]?.text, "latest message");
    const shared = (await qwenDiscoverSessions()).filter(session => session.id === "qwen_shared");
    assert.deepEqual(shared.map(session => session.title), ["latest message"]);
    assert.equal((await qwenLoadHistory("qwen_shared"))[0]?.text, "latest message");
    fs.unlinkSync(latestMessage);
    assert.equal((await qwenLoadHistory("qwen_shared"))[0]?.text, "older copy");
    fs.unlinkSync(latestCopy);

    // 8) Symlink escape rejection (cold symlink + replacing already-indexed session/sidecar)
    await qwenDiscoverSessions();
    const outsideTranscript = path.join(cacheOutside, "outside_secret.jsonl");
    const outsideTitle = path.join(cacheOutside, "outside_title.json");
    fs.writeFileSync(outsideTranscript, makeQwenTranscript({ userText: "SYMLINK_ESCAPE_CANARY" }));
    fs.writeFileSync(outsideTitle, JSON.stringify({ title: "SYMLINK_TITLE_CANARY" }));
    const coldSymlinkPath = path.join(chatsA1, "sym_cold.jsonl");
    let symCreated = false;
    try {
      fs.symlinkSync(outsideTranscript, coldSymlinkPath, "file");
      symCreated = true;
    } catch {
      // Symlinks may require elevated privileges on Windows
    }
    if (symCreated) {
      const discColdSym = await qwenDiscoverSessions();
      assert.ok(!discColdSym.some((s) => s.id === "qwen_sym_cold"), "Cold escaping symlink must not be discovered");
      assert.deepEqual(await qwenLoadHistory("qwen_sym_cold"), [], "Cold escaping symlink must return empty history");

      // Replace .title.json with escaping symlink -> must be ignored
      fs.unlinkSync(sessATitle);
      fs.symlinkSync(outsideTitle, sessATitle, "file");
      const discSymTitle = await qwenDiscoverSessions();
      assert.equal(
        discSymTitle.find((s) => s.id === "qwen_cache_a")?.title,
        "atomic-body-2",
        "Escaping symlink sidecar must be rejected",
      );

      // Replace already-indexed .jsonl with escaping symlink -> must fail closed on indexed loadHistory
      fs.unlinkSync(sessAJsonl);
      fs.symlinkSync(outsideTranscript, sessAJsonl, "file");
      assert.deepEqual(
        await qwenLoadHistory("qwen_cache_a"),
        [],
        "Previously indexed session replaced with escaping symlink must be rejected",
      );
      const discReplacedSym = await qwenDiscoverSessions();
      assert.ok(
        !discReplacedSym.some((s) => s.id === "qwen_cache_a"),
        "Session replaced with escaping symlink must not be discovered",
      );
    }
  } finally {
    fsp.readFile = origReadFile;
    if (prevRuntimeDir === undefined) delete process.env.QWEN_RUNTIME_DIR;
    else process.env.QWEN_RUNTIME_DIR = prevRuntimeDir;
    if (prevQwenBinary === undefined) delete process.env.QWEN_BINARY;
    else process.env.QWEN_BINARY = prevQwenBinary;
    if (prevPathEnv === undefined) delete process.env.PATH;
    else process.env.PATH = prevPathEnv;
  }

  // 4g. Hardening regressions (1.0.1):
  //     1) 0644 non-executable PATH shadowing, 2) binary_path: null on probe failure,
  //     3) noisy stdout version sanitization, 4) Windows %~dp0 .cmd shim resolution,
  //     5) SIGTERM-ignoring child reaping on stdin EOF & SIGTERM,
  //     6) session-scoped permission decline on session/cancel & post-init control timeout kill+respawn
  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code !== "ESRCH";
    }
  };
  const waitForPidDead = async (pid, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return true;
      await new Promise((r) => setTimeout(r, 30));
    }
    return !isPidAlive(pid);
  };

  // (1) 0644 non-executable file in earlier PATH dir must not shadow later 0755 executable
  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    const shadowDir1 = path.join(tmpHome, "qwen-path-shadow-1");
    const shadowDir2 = path.join(tmpHome, "qwen-path-shadow-2");
    fs.mkdirSync(shadowDir1, { recursive: true });
    fs.mkdirSync(shadowDir2, { recursive: true });
    const shadowNonExec = path.join(shadowDir1, "qwen");
    const shadowValidExec = path.join(shadowDir2, "qwen");
    fs.writeFileSync(shadowNonExec, "#!/bin/sh\necho 9.9.9\n", { mode: 0o644 });
    fs.writeFileSync(
      shadowValidExec,
      `#!${process.execPath}\nprocess.stdout.write("0.32.4\\n");\n`,
      { mode: 0o755 },
    );

    const [shadowProbeResp] = await callAdapterRaw(
      qwenPluginDir,
      {
        HOME: path.join(tmpHome, "empty-home-for-shadow"),
        USERPROFILE: path.join(tmpHome, "empty-home-for-shadow"),
        PATH: `${shadowDir1}${path.delimiter}${shadowDir2}`,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(shadowProbeResp.result?.available, true);
    assert.equal(shadowProbeResp.result?.binary_path, shadowValidExec);
    assert.equal(shadowProbeResp.result?.version, "0.32.4");

    // Only 0644 in PATH -> unavailable with binary_path: null and discoverSessions resumable: false
    const [onlyShadowProbeResp, onlyShadowDiscResp] = await callAdapterRaw(
      qwenPluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        QWEN_RUNTIME_DIR: runtimeDir,
        PATH: shadowDir1,
      },
      [
        ["agenthub/probe", {}],
        ["agenthub/discover", {}],
      ],
    );
    assert.equal(onlyShadowProbeResp.result?.available, false);
    assert.equal(onlyShadowProbeResp.result?.binary_path, null);
    assert.equal(onlyShadowDiscResp.result?.sessions?.[0]?.resumable, false);
  }

  // (3) Noisy stdout (WARNING / banner) version sanitization
  const bannerOnlyProbeBin = path.join(tmpHome, "qwen-probe-banner-only.mjs");
  fs.writeFileSync(
    bannerOnlyProbeBin,
    `#!${process.execPath}
process.stdout.write("WARNING: telemetry disabled\\nWelcome to Qwen Code! secret=BANNER_CANARY\\n");
`,
    { mode: 0o755 },
  );
  const [bannerOnlyProbeResp] = await callAdapterRaw(
    qwenPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, QWEN_BINARY: bannerOnlyProbeBin, PATH: "" },
    [["agenthub/probe", {}]],
  );
  assert.equal(bannerOnlyProbeResp.result?.available, true);
  assert.equal(bannerOnlyProbeResp.result?.binary_path, bannerOnlyProbeBin);
  assert.equal(
    bannerOnlyProbeResp.result?.version,
    null,
    `Expected banner-only stdout to yield null version, got: ${bannerOnlyProbeResp.result?.version}`,
  );

  const noisySemverProbeBin = path.join(tmpHome, "qwen-probe-noisy-semver.mjs");
  fs.writeFileSync(
    noisySemverProbeBin,
    `#!${process.execPath}
process.stdout.write("WARNING: telemetry disabled\\nqwen-code v0.32.5-rc.1\\n");
`,
    { mode: 0o755 },
  );
  const [noisySemverProbeResp] = await callAdapterRaw(
    qwenPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, QWEN_BINARY: noisySemverProbeBin, PATH: "" },
    [["agenthub/probe", {}]],
  );
  assert.equal(noisySemverProbeResp.result?.available, true);
  assert.equal(noisySemverProbeResp.result?.version, "0.32.5-rc.1");

  // (4) Windows %~dp0 .cmd shim resolution (without trailing %) & shell metacharacter guard
  const { resolveSpawnSpec: resolveQwenSpawn } = qwenSupport;
  const winShimDir = path.join(tmpHome, "qwen-win-shim");
  const winShimTarget = path.join(winShimDir, "node_modules", "@qwen-code", "qwen-code", "dist", "index.js");
  fs.mkdirSync(path.dirname(winShimTarget), { recursive: true });
  fs.writeFileSync(winShimTarget, "console.log('ok');\n", "utf8");

  const tildeDp0Cmd = path.join(winShimDir, "qwen.cmd");
  fs.writeFileSync(
    tildeDp0Cmd,
    `@ECHO off\r\n"node.exe" "%~dp0\\node_modules\\@qwen-code\\qwen-code\\dist\\index.js" %*\r\n`,
    "utf8",
  );
  const resolvedTildeDp0 = resolveQwenSpawn(tildeDp0Cmd, ["--acp"], "win32");
  assert.equal(resolvedTildeDp0.command, process.execPath);
  assert.deepEqual(resolvedTildeDp0.args, [winShimTarget, "--acp"]);
  assert.equal(resolvedTildeDp0.options?.shell, undefined);
  assert.equal(resolvedTildeDp0.options?.windowsHide, true);

  const dp0PercentCmd = path.join(winShimDir, "qwen-dp0.cmd");
  fs.writeFileSync(
    dp0PercentCmd,
    `@ECHO off\r\n"node.exe" "%dp0%\\node_modules\\@qwen-code\\qwen-code\\dist\\index.js" %*\r\n`,
    "utf8",
  );
  const resolvedDp0 = resolveQwenSpawn(dp0PercentCmd, ["--acp"], "win32");
  assert.equal(resolvedDp0.command, process.execPath);
  assert.deepEqual(resolvedDp0.args, [winShimTarget, "--acp"]);
  assert.equal(resolvedDp0.options?.shell, undefined);

  const basedirCmd = path.join(winShimDir, "qwen-basedir.cmd");
  fs.writeFileSync(
    basedirCmd,
    `@ECHO off\r\n"node.exe" "%_basedir%\\node_modules\\@qwen-code\\qwen-code\\dist\\index.js" %*\r\n`,
    "utf8",
  );
  const resolvedBasedir = resolveQwenSpawn(basedirCmd, ["--acp"], "win32");
  assert.equal(resolvedBasedir.command, process.execPath);
  assert.deepEqual(resolvedBasedir.args, [winShimTarget, "--acp"]);
  assert.equal(resolvedBasedir.options?.shell, undefined);

  const opaqueCmd = path.join(winShimDir, "qwen-opaque.cmd");
  fs.writeFileSync(opaqueCmd, "@ECHO off\r\necho opaque\r\n", "utf8");
  assert.throws(
    () => resolveQwenSpawn(opaqueCmd, ["--acp", "&calc"], "win32"),
    /Unsafe shell metacharacter/,
  );
  assert.throws(
    () => resolveQwenSpawn(path.join(winShimDir, "bad&name.cmd"), ["--acp"], "win32"),
    /Unsafe shell metacharacter/,
  );

  // (5) SIGTERM-ignoring child reaping on host stdin EOF and SIGTERM signal
  if (process.platform !== "win32") {
    const createStubbornChild = (fileName, pidFile) => {
      const binPath = path.join(tmpHome, fileName);
      fs.writeFileSync(
        binPath,
        `#!${process.execPath}
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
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
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0", agentInfo: { name: "stubborn-qwen", version: "0.32.0" } } });
      } else if (msg.method === "session/new") {
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "stubborn_1" } });
      }
    }
    idx = buf.indexOf("\\n");
  }
});
setInterval(() => {}, 1000);
`,
        { mode: 0o755 },
      );
      return binPath;
    };

    // 5a. Host stdin EOF reaps SIGTERM-ignoring child via SIGKILL escalation
    const eofPidFile = path.join(tmpHome, "qwen-eof-child.pid");
    const eofBin = createStubbornChild("qwen-stubborn-eof.mjs", eofPidFile);
    const eofSession = startAdapterSession(qwenPluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      QWEN_BINARY: eofBin,
      QWEN_SHUTDOWN_GRACE_MS: "150",
    });
    const eofNew = await eofSession.rpcRaw("session/new", { cwd: "/tmp/qwen-eof", mcpServers: [] });
    assert.equal(eofNew.result?.sessionId, "qwen_stubborn_1");
    const eofChildPid = Number(fs.readFileSync(eofPidFile, "utf8").trim());
    assert.ok(Number.isInteger(eofChildPid) && eofChildPid > 0);
    assert.equal(isPidAlive(eofChildPid), true);
    await eofSession.closeGracefully();
    const eofDead = await waitForPidDead(eofChildPid, 2000);
    assert.equal(eofDead, true, `Expected SIGTERM-ignoring child PID ${eofChildPid} to be reaped on stdin EOF`);

    // 5b. SIGTERM to adapter reaps SIGTERM-ignoring child via SIGKILL escalation
    const sigPidFile = path.join(tmpHome, "qwen-sigterm-child.pid");
    const sigBin = createStubbornChild("qwen-stubborn-sigterm.mjs", sigPidFile);
    const sigSession = startAdapterSession(qwenPluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      QWEN_BINARY: sigBin,
      QWEN_SHUTDOWN_GRACE_MS: "150",
    });
    try {
      const sigNew = await sigSession.rpcRaw("session/new", { cwd: "/tmp/qwen-sig", mcpServers: [] });
      assert.equal(sigNew.result?.sessionId, "qwen_stubborn_1");
      const sigChildPid = Number(fs.readFileSync(sigPidFile, "utf8").trim());
      assert.ok(Number.isInteger(sigChildPid) && sigChildPid > 0);
      assert.equal(isPidAlive(sigChildPid), true);
      const adapterExited = new Promise((resolve) => {
        sigSession.child.once("exit", resolve);
      });
      sigSession.child.kill("SIGTERM");
      await adapterExited;
      const sigDead = await waitForPidDead(sigChildPid, 2000);
      assert.equal(sigDead, true, `Expected SIGTERM-ignoring child PID ${sigChildPid} to be reaped on adapter SIGTERM`);
    } finally {
      await sigSession.closeGracefully();
    }
  }

  // (6a) Session-scoped permission decline on session/cancel without affecting other sessions
  const permCancelLogPath = path.join(tmpHome, "qwen-perm-cancel.log");
  const permCancelBin = path.join(tmpHome, "qwen-perm-cancel.mjs");
  fs.writeFileSync(
    permCancelBin,
    `#!${process.execPath}
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

const logPath = ${JSON.stringify(permCancelLogPath)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const record = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n", "utf8");
let sessionSeq = 0;
const pendingPerms = new Map();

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
      if (msg.id !== undefined && msg.method === undefined) {
        record({ type: "perm_reply", id: msg.id, result: msg.result ?? null, error: msg.error ?? null });
        const cb = pendingPerms.get(String(msg.id));
        if (cb) {
          pendingPerms.delete(String(msg.id));
          cb(msg);
        }
      } else if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0", agentInfo: { name: "perm-cancel-qwen", version: "0.32.0" } } });
      } else if (msg.method === "session/new") {
        sessionSeq += 1;
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "psess_" + sessionSeq } });
      } else if (msg.method === "session/cancel") {
        record({ type: "cancel", sessionId: msg.params?.sessionId || null });
      } else if (msg.method === "session/prompt") {
        const sid = String(msg.params?.sessionId || "");
        const text = String(msg.params?.prompt?.[0]?.text || "");
        const permId = text === "ask_a_reject_opt" ? 77 : text === "ask_a_no_reject_opt" ? 78 : 88;
        const options =
          text === "ask_a_no_reject_opt"
            ? [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }]
            : [
                { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
              ];
        pendingPerms.set(String(permId), (reply) => {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              stopReason: reply.error ? "cancelled" : "end_turn",
              permReply: reply.result ?? null,
              permError: reply.error ?? null,
            },
          });
        });
        send({
          jsonrpc: "2.0",
          id: permId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc_" + permId, title: "Run tool " + permId },
            options,
          },
        });
      }
    }
    idx = buf.indexOf("\\n");
  }
});
`,
    { mode: 0o755 },
  );

  const pendingHostPerms = [];
  let onHostPermCount = null;
  const permCancelSession = startAdapterSession(
    qwenPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, QWEN_BINARY: permCancelBin },
    {
      onRequest: (msg) => {
        if (msg.method === "session/request_permission") {
          pendingHostPerms.push(msg);
          if (onHostPermCount) onHostPermCount();
        }
      },
    },
  );
  try {
    const newA = await permCancelSession.rpcRaw("session/new", { cwd: "/tmp/qwen-pa", mcpServers: [] });
    const newB = await permCancelSession.rpcRaw("session/new", { cwd: "/tmp/qwen-pb", mcpServers: [] });
    assert.equal(newA.result?.sessionId, "qwen_psess_1");
    assert.equal(newB.result?.sessionId, "qwen_psess_2");

    const waitForHostPerms = (count) =>
      new Promise((resolve) => {
        const check = () => {
          if (pendingHostPerms.length >= count) {
            onHostPermCount = null;
            resolve();
          }
        };
        onHostPermCount = check;
        check();
      });

    const promptA = permCancelSession.rpcRaw("session/prompt", {
      sessionId: "qwen_psess_1",
      prompt: [{ type: "text", text: "ask_a_reject_opt" }],
    });
    const promptB = permCancelSession.rpcRaw("session/prompt", {
      sessionId: "qwen_psess_2",
      prompt: [{ type: "text", text: "ask_b" }],
    });
    await waitForHostPerms(2);

    // Cancel session A -> must decline perm 77 with reject_once without touching session B's perm 88
    const cancelAResp = await permCancelSession.rpcRaw("session/cancel", { sessionId: "qwen_psess_1" });
    assert.equal(cancelAResp.result?.cancelled, true);

    const resA = await promptA;
    assert.deepEqual(resA.result?.permReply, { outcome: { outcome: "selected", optionId: "reject_once" } });

    // Session B's pending permission must still be active and approvable by host
    const permB = pendingHostPerms.find((p) => p.params?.sessionId === "qwen_psess_2");
    assert.ok(permB, "Expected pending permission for session B");
    permCancelSession.respond(permB.id, { outcome: { outcome: "selected", optionId: "allow_once" } });
    const resB = await promptB;
    assert.deepEqual(resB.result?.permReply, { outcome: { outcome: "selected", optionId: "allow_once" } });

    // Also verify fail-closed JSON-RPC error when no reject option is advertised
    const promptANoReject = permCancelSession.rpcRaw("session/prompt", {
      sessionId: "qwen_psess_1",
      prompt: [{ type: "text", text: "ask_a_no_reject_opt" }],
    });
    await waitForHostPerms(3);
    permCancelSession.notify("session/cancel", { sessionId: "qwen_psess_1" });
    const resANoReject = await promptANoReject;
    assert.equal(resANoReject.result?.stopReason, "cancelled");
    assert.equal(resANoReject.result?.permError?.code, -32000);
  } finally {
    await permCancelSession.closeGracefully();
  }

  // (6b) Post-init control RPC timeout kills wedged child (even if ignoring SIGTERM) and respawns cleanly
  const postInitStatePath = path.join(tmpHome, "qwen-post-init-state.txt");
  const postInitPidPath = path.join(tmpHome, "qwen-post-init-child1.pid");
  const postInitBin = path.join(tmpHome, "qwen-post-init-timeout.mjs");
  fs.writeFileSync(
    postInitBin,
    `#!${process.execPath}
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

process.on("SIGTERM", () => {});
const statePath = ${JSON.stringify(postInitStatePath)};
const pidPath = ${JSON.stringify(postInitPidPath)};
const prev = fs.existsSync(statePath) ? Number(fs.readFileSync(statePath, "utf8").trim() || "0") : 0;
const attempt = prev + 1;
fs.writeFileSync(statePath, String(attempt), "utf8");
if (attempt === 1) {
  fs.writeFileSync(pidPath, String(process.pid), "utf8");
}

let newCount = 0;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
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
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0", agentInfo: { name: "post-init-qwen", version: "0.32.0" } } });
      } else if (msg.method === "session/new") {
        newCount += 1;
        if (attempt === 1 && newCount === 2) {
          // Wedge after initialization on second session/new
          return;
        }
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "pi_" + attempt + "_" + newCount } });
      }
    }
    idx = buf.indexOf("\\n");
  }
});
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );

  const postInitSession = startAdapterSession(qwenPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    QWEN_BINARY: postInitBin,
    QWEN_ACP_REQUEST_TIMEOUT_MS: "180",
    QWEN_SHUTDOWN_GRACE_MS: "150",
  });
  try {
    const firstNew = await postInitSession.rpcRaw("session/new", { cwd: "/tmp/qwen-pi1", mcpServers: [] });
    assert.equal(firstNew.result?.sessionId, "qwen_pi_1_1");
    const firstChildPid = Number(fs.readFileSync(postInitPidPath, "utf8").trim());
    assert.ok(Number.isInteger(firstChildPid) && firstChildPid > 0);

    // Second session/new wedges after initialize -> must time out, kill wedged child, and clear state
    const wedgedNew = await postInitSession.rpcRaw("session/new", { cwd: "/tmp/qwen-pi2", mcpServers: [] });
    assert.ok(wedgedNew.error, "Expected post-init wedged session/new to time out");
    assert.ok(/timed out/i.test(wedgedNew.error.message));
    assert.ok(wedgedNew.error.message.includes("session/new"));

    if (process.platform !== "win32") {
      const wedgedDead = await waitForPidDead(firstChildPid, 2000);
      assert.equal(wedgedDead, true, `Expected wedged post-init child PID ${firstChildPid} to be reaped`);
    }

    // Subsequent session/new must respawn a fresh child and succeed
    const respawnedNew = await postInitSession.rpcRaw("session/new", { cwd: "/tmp/qwen-pi3", mcpServers: [] });
    assert.equal(respawnedNew.error, undefined, `Expected respawned session/new to succeed: ${JSON.stringify(respawnedNew.error)}`);
    assert.equal(respawnedNew.result?.sessionId, "qwen_pi_2_1");
    assert.equal(fs.readFileSync(postInitStatePath, "utf8").trim(), "2");
  } finally {
    await postInitSession.closeGracefully();
  }

  console.log("PASS: qwen_code ACP plugin fixture & fake-CLI tests");
}
