import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";
import { callAdapter as sharedCallAdapter, callAdapterRaw as sharedCallAdapterRaw } from "./adapter-rpc-client.mjs";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter }) {
  // 4. Pi Coding Agent isolated fake-CLI & offline JSONL v3 fixture suite
  const piEntry = registry.plugins.find((p) => p.id === "pi_coding_agent");
  assert.ok(piEntry, "pi_coding_agent missing from registry.json");
  assert.equal(piEntry.session_prefix, "pi_agent_");
  assert.deepEqual(piEntry.aliases, ["pi-coding-agent", "pi_agent", "pi_cli"]);
  assert.equal(piEntry.capabilities?.approvals, false);
  assert.equal(piEntry.capabilities?.discover, true);
  assert.equal(piEntry.capabilities?.launch, true);
  assert.equal(piEntry.capabilities?.resume, true);
  assert.equal(piEntry.capabilities?.models, true);
  assert.equal(piEntry.capabilities?.history, true);

  function createLfAdapterSession(pluginDir, envOverrides) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const pending = new Map();
    const updates = [];
    let nextId = 1;
    let stderr = "";
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });

    const decoder = new StringDecoder("utf8");
    let buf = "";
    const handleLine = (rawLine) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.method === "session/update") {
        updates.push(msg.params);
        return;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
      }
    };
    child.stdout.on("data", (chunk) => {
      buf += decoder.write(chunk);
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        handleLine(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        idx = buf.indexOf("\n");
      }
    });
    child.stdout.on("end", () => {
      buf += decoder.end();
      if (buf.length > 0) {
        handleLine(buf);
        buf = "";
      }
    });

    const rpcRaw = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const rpc = async (method, params = {}) => {
      const res = await rpcRaw(method, params);
      if (res.error) throw new Error(res.error.message);
      return res.result;
    };

    const notify = (method, params = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    };

    const closeGracefully = () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) {
          resolve(child.exitCode);
          return;
        }
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve(-1);
        }, 4000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        child.stdin.end();
      });

    return { child, updates, rpcRaw, rpc, notify, closeGracefully, getStderr: () => stderr };
  }

  const piAgentDir = path.join(tmpHome, ".pi", "agent");
  const piSessionsDir = path.join(piAgentDir, "sessions");
  const piCwdDir = path.join(piSessionsDir, "--tmp-piproj--");
  fs.mkdirSync(piCwdDir, { recursive: true });
  fs.writeFileSync(
    path.join(piAgentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-5",
      enabledModels: ["openai/gpt-5"],
    }),
  );
  fs.writeFileSync(
    path.join(piAgentDir, "models.json"),
    JSON.stringify({
      providers: {
        local_ollama: {
          models: [{ id: "qwen3-coder", name: "Qwen3 Coder", contextWindow: 131072 }],
        },
      },
    }),
  );

  // Seed JSONL v3 tree session with an abandoned branch + active branch
  const seededPiSessionFile = path.join(piCwdDir, "2026-12-26T10-00-00-000Z_s_pi_tree_1.jsonl");
  fs.writeFileSync(
    seededPiSessionFile,
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "s_pi_tree_1",
        timestamp: "2026-12-26T10:00:00.000Z",
        cwd: "/tmp/piproj",
      }),
      JSON.stringify({
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: "2026-12-26T10:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text: "inspect repo" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "e2_abandoned",
        parentId: "e1",
        timestamp: "2026-12-26T10:00:02.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "ABANDONED_BRANCH_MARKER" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "e2_active",
        parentId: "e1",
        timestamp: "2026-12-26T10:00:03.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          content: [
            { type: "thinking", thinking: "checking files" },
            { type: "toolCall", id: "call_ls", name: "bash", arguments: { command: "ls -la" } },
            { type: "text", text: "Active branch summary" },
          ],
          usage: { input: 80, output: 40, cacheRead: 10, totalTokens: 130 },
        },
      }),
      JSON.stringify({
        type: "message",
        id: "e3",
        parentId: "e2_active",
        timestamp: "2026-12-26T10:00:04.000Z",
        message: {
          role: "toolResult",
          toolCallId: "call_ls",
          toolName: "bash",
          content: [{ type: "text", text: "README.md\nplugins" }],
          isError: false,
        },
      }),
      JSON.stringify({
        type: "session_info",
        id: "e4",
        parentId: "e3",
        timestamp: "2026-12-26T10:00:05.000Z",
        name: "Pi Branched Session",
      }),
      JSON.stringify({
        type: "model_change",
        id: "e5",
        parentId: "e4",
        timestamp: "2026-12-26T10:00:06.000Z",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
      }),
    ].join("\n") + "\n",
  );

  // 4a. Missing binary probe + offline local models fallback + offline discover & branched history
  const piOfflineEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PI_CODING_AGENT_DIR: piAgentDir,
    PI_BINARY: path.join(tmpHome, "nonexistent-pi-binary"),
    PATH: "",
  };
  const [pInit, pProbeMissing, pDiscOffline, pModelsFallback, pHistOffline] = await callAdapter(
    path.join(rootDir, "plugins/pi-coding-agent"),
    piOfflineEnv,
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "pi_agent_s_pi_tree_1" }],
    ],
  );
  assert.equal(pInit.protocolVersion, "1.0");
  assert.equal(pInit.capabilities?.approvals, false);
  assert.equal(pProbeMissing.available, false);
  assert.ok(typeof pProbeMissing.error === "string" && pProbeMissing.error.length > 0);
  assert.equal(pDiscOffline.sessions.length, 1);
  assert.equal(pDiscOffline.sessions[0].id, "pi_agent_s_pi_tree_1");
  assert.equal(pDiscOffline.sessions[0].cwd, "/tmp/piproj");
  assert.equal(pDiscOffline.sessions[0].title, "Pi Branched Session");
  assert.equal(pDiscOffline.sessions[0].model, "anthropic/claude-sonnet-4-5");
  assert.equal(pDiscOffline.sessions[0].total_tokens, 130);
  assert.ok(pModelsFallback.models.some((m) => m.id === "anthropic/claude-sonnet-4-5"));
  assert.ok(pModelsFallback.models.some((m) => m.id === "local_ollama/qwen3-coder"));
  assert.equal(pHistOffline.items.length, 4);
  assert.equal(pHistOffline.items[0].type, "userMessage");
  assert.equal(pHistOffline.items[0].text, "inspect repo");
  assert.equal(pHistOffline.items[1].type, "thinking");
  assert.equal(pHistOffline.items[2].type, "commandExecution");
  assert.equal(pHistOffline.items[2].output, "README.md\nplugins");
  assert.equal(pHistOffline.items[2].status, "completed");
  assert.equal(pHistOffline.items[3].type, "agentMessage");
  assert.equal(pHistOffline.items[3].text, "Active branch summary");
  assert.ok(!pHistOffline.items.some((i) => String(i.text || "").includes("ABANDONED_BRANCH_MARKER")));

  // 4b. Security: path traversal & symlink escape rejection across history, load, prompt, cancel
  const piOutsideDir = path.join(tmpHome, "pi-outside");
  fs.mkdirSync(piOutsideDir, { recursive: true });
  const piOutsideFile = path.join(piOutsideDir, "2026-12-26T10-00-00-000Z_sym_escape.jsonl");
  fs.writeFileSync(
    piOutsideFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "sym_escape", cwd: "/canary/pi/outside" }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "CANARY_PI_SYMLINK_SECRET" }] },
      }),
    ].join("\n") + "\n",
  );
  const piSymlinkFile = path.join(piCwdDir, "2026-12-26T10-00-00-000Z_sym_escape.jsonl");
  let piSymlinkCreated = false;
  try {
    fs.symlinkSync(piOutsideFile, piSymlinkFile, "file");
    piSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }
  const piSecRequests = [
    ["agenthub/history", { sessionId: "pi_agent_../../../pi-outside" }],
    ["agenthub/history", { sessionId: "../pi-outside" }],
    ["agenthub/history", { sessionId: "pi_agent_-flag" }],
    ["session/load", { sessionId: "pi_agent_../../../pi-outside" }],
    ["session/load", { sessionId: "-flag" }],
    ["session/prompt", { sessionId: "pi_agent_../../../pi-outside", prompt: [{ text: "hi" }] }],
    ["session/cancel", { sessionId: "pi_agent_../../../pi-outside" }],
  ];
  if (piSymlinkCreated) {
    piSecRequests.push(
      ["agenthub/history", { sessionId: "pi_agent_sym_escape" }],
      ["session/load", { sessionId: "pi_agent_sym_escape" }],
    );
  }
  const piSecResps = await callAdapterRaw(
    path.join(rootDir, "plugins/pi-coding-agent"),
    piOfflineEnv,
    piSecRequests,
  );
  assert.deepEqual(piSecResps[0].result?.items, []);
  assert.deepEqual(piSecResps[1].result?.items, []);
  assert.deepEqual(piSecResps[2].result?.items, []);
  assert.equal(piSecResps[3].error?.code, -32602);
  assert.equal(piSecResps[4].error?.code, -32602);
  assert.equal(piSecResps[5].error?.code, -32602);
  assert.equal(piSecResps[6].error?.code, -32602);
  if (piSymlinkCreated) {
    assert.deepEqual(piSecResps[7].result?.items, []);
    assert.notEqual(piSecResps[8].result?.cwd, "/canary/pi/outside");
  }

  // 4c. Live isolated fake Pi CLI fixture testing all RPC capabilities
  const fakePiDir = path.join(tmpHome, "fake-pi-bin");
  fs.mkdirSync(fakePiDir, { recursive: true });
  const fakePiScript = path.join(fakePiDir, "fake-pi.mjs");
  const fakePiLog = path.join(tmpHome, "fake-pi-log.jsonl");
  const fakePiPidFile = path.join(tmpHome, "fake-pi.pid");
  fs.writeFileSync(
    fakePiScript,
    `#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write((process.env.FAKE_PI_VERSION || "1.12.0") + "\\n");
  process.exit(0);
}

const logFile = process.env.FAKE_PI_LOG_FILE || "";
const logEvent = (obj) => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(obj) + "\\n");
};

const pidFile = process.env.FAKE_PI_PID_FILE || "";
if (pidFile && !args.includes("--no-session")) {
  fs.writeFileSync(pidFile, String(process.pid));
}

const getArgValue = (flag) => {
  const i = args.indexOf(flag);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : null;
};

const noSession = args.includes("--no-session");
const offline = args.includes("--offline") || process.env.PI_OFFLINE === "1";
let sessionFile = getArgValue("--session");
const sessionDir = getArgValue("--session-dir") || path.join(process.env.PI_CODING_AGENT_DIR || path.join(process.env.HOME || ".", ".pi", "agent"), "sessions");
let sessionId = "fake_pi_sess_" + crypto.randomUUID().slice(0, 8);
let lastEntryId = null;
let entrySeq = 0;
let turnCount = 0;
let waitingAbort = null;
let waitingUiResponse = null;

logEvent({ kind: "spawn", args, offline, pid: process.pid });

function ensureSessionFile() {
  if (noSession) return;
  if (sessionFile && fs.existsSync(sessionFile)) {
    const lines = fs.readFileSync(sessionFile, "utf8").split("\\n").filter(Boolean);
    for (const l of lines) {
      const obj = JSON.parse(l);
      if (obj.type === "session" && obj.id) sessionId = obj.id;
      if (obj.id && obj.type !== "session") lastEntryId = obj.id;
    }
    return;
  }
  const encodedCwd = "--" + process.cwd().replace(/^[/\\\\]+/, "").replace(/[/\\\\:]/g, "-") + "--";
  const dir = path.join(sessionDir, encodedCwd);
  fs.mkdirSync(dir, { recursive: true });
  sessionFile = path.join(dir, "2026-12-26T11-00-00-000Z_" + sessionId + ".jsonl");
  fs.writeFileSync(
    sessionFile,
    JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() }) + "\\n",
  );
}

function appendEntry(entry) {
  if (noSession || !sessionFile) return;
  entrySeq += 1;
  const id = "f_" + process.pid + "_" + entrySeq;
  const full = { ...entry, id, parentId: lastEntryId, timestamp: new Date().toISOString() };
  lastEntryId = id;
  fs.appendFileSync(sessionFile, JSON.stringify(full) + "\\n");
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

ensureSessionFile();

const decoder = new StringDecoder("utf8");
let buf = "";
const handleLine = (raw) => {
  const line = raw.endsWith("\\r") ? raw.slice(0, -1) : raw;
  if (!line.trim().startsWith("{")) return;
  const cmd = JSON.parse(line);
  logEvent({ kind: "cmd", type: cmd.type, cmd });

  if (cmd.type === "get_state") {
    if (process.env.FAKE_PI_HANG_STATE) return;
    emit({ type: "response", id: cmd.id, command: "get_state", success: true, data: { sessionId, sessionFile } });
    return;
  }
  if (cmd.type === "get_available_models") {
    emit({
      type: "response",
      id: cmd.id,
      command: "get_available_models",
      success: true,
      data: {
        models: [
          { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", contextWindow: 200000 },
          { provider: "openai", id: "gpt-5", name: "GPT-5", contextWindow: 256000 },
        ],
      },
    });
    return;
  }
  if (cmd.type === "set_model") {
    const finishSetModel = () => {
      appendEntry({ type: "model_change", provider: cmd.provider, modelId: cmd.modelId });
      emit({ type: "response", id: cmd.id, command: "set_model", success: true, data: { provider: cmd.provider, id: cmd.modelId } });
    };
    if (cmd.modelId === "slow-model") {
      setTimeout(finishSetModel, 60);
    } else {
      finishSetModel();
    }
    return;
  }
  if (cmd.type === "switch_session") {
    sessionFile = cmd.sessionPath;
    ensureSessionFile();
    emit({ type: "response", id: cmd.id, command: "switch_session", success: true, data: { cancelled: false } });
    return;
  }
  if (cmd.type === "extension_ui_response") {
    if (waitingUiResponse && cmd.id === waitingUiResponse.id) {
      const done = waitingUiResponse.done;
      waitingUiResponse = null;
      done(cmd);
    }
    return;
  }
  if (cmd.type === "abort_retry") {
    emit({ type: "response", id: cmd.id, command: "abort_retry", success: true });
    return;
  }
  if (cmd.type === "abort") {
    emit({ type: "response", id: cmd.id, command: "abort", success: true });
    if (waitingAbort) {
      const done = waitingAbort;
      waitingAbort = null;
      done();
    }
    return;
  }
  if (cmd.type === "prompt") {
    const message = String(cmd.message || "");
    if (message.includes("__EXTENSION_UI__")) {
      emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
      emit({ type: "extension_ui_request", id: "ui_notify_1", method: "notify", message: "info banner" });
      emit({ type: "extension_ui_request", method: "confirm", title: "missing id should be ignored" });
      waitingUiResponse = {
        id: "ui_confirm_1",
        done: (resp) => {
          emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ui-cancelled:" + String(Boolean(resp.cancelled)) } });
          emit({ type: "agent_end", willRetry: false });
          emit({ type: "agent_settled", aborted: false });
        },
      };
      emit({ type: "extension_ui_request", id: "ui_confirm_1", method: "confirm", title: "Proceed?" });
      return;
    }
    if (message.includes("__CANCEL_DURING_RETRY__")) {
      emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
      emit({ type: "agent_end", willRetry: true });
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3 });
      waitingAbort = () => {
        emit({ type: "auto_retry_end", attempt: 1, success: false });
        emit({ type: "agent_end", willRetry: false });
        emit({ type: "agent_settled", aborted: true });
      };
      return;
    }
    if (message.includes("__HANG_PROMPT__")) {
      emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
      waitingAbort = () => emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "stale-timeout-output" } });
      return;
    }
    if (message.includes("__HANDLED__")) {
      emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "handled" } });
      return;
    }
    if (message.includes("__DELAYED_HANDLED__")) {
      setTimeout(() => {
        emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "handled" } });
      }, 50);
      return;
    }
    if (message.includes("__CANCEL_LATE_RESPONSE__")) {
      const promptId = cmd.id;
      waitingAbort = () => {
        emit({ type: "agent_end", willRetry: false });
        emit({ type: "agent_settled", aborted: true });
        setTimeout(() => {
          emit({ type: "response", id: promptId, command: "prompt", success: false, error: "late-aborted-response" });
        }, 20);
      };
      return;
    }
    if (message.includes("__RETRY__")) {
      emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
      appendEntry({ type: "message", message: { role: "user", content: [{ type: "text", text: message }] } });
      emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "analyzing retry" } });
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "part1 " } });
      emit({ type: "agent_end", willRetry: true });
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3 });
      setTimeout(() => {
        emit({ type: "auto_retry_end", attempt: 1, success: true });
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "part2\\u2028sep1\\u2029sep2" } });
        emit({ type: "tool_execution_start", toolCallId: "tc_ok", toolName: "bash", args: { command: "echo hi" } });
        emit({ type: "tool_execution_update", toolCallId: "tc_ok", partialResult: { content: [{ type: "text", text: "running" }] } });
        emit({ type: "tool_execution_end", toolCallId: "tc_ok", result: { content: [{ type: "text", text: "hi" }] }, isError: false });
        emit({ type: "tool_execution_start", toolCallId: "tc_fail", toolName: "read", args: { path: "missing.txt" } });
        emit({ type: "tool_execution_end", toolCallId: "tc_fail", result: { content: [{ type: "text", text: "not found" }] }, isError: true });
        emit({ type: "message_end", message: { role: "assistant", usage: { input: 50, output: 25, cacheRead: 10, cacheWrite: 0, totalTokens: 85 } } });
        appendEntry({
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: "part1 part2" }], usage: { input: 50, output: 25, cacheRead: 10, totalTokens: 85 } },
        });
        emit({ type: "agent_end", willRetry: false });
        emit({ type: "agent_settled", aborted: false });
      }, 40);
      return;
    }
    if (message.includes("__CANCEL__")) {
      emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "cancelling..." } });
      waitingAbort = () => {
        emit({ type: "agent_end", willRetry: false });
        emit({ type: "agent_settled", aborted: true });
      };
      return;
    }
    turnCount += 1;
    emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
    appendEntry({ type: "message", message: { role: "user", content: [{ type: "text", text: message }] } });
    const reply = "turn-" + turnCount + ":" + message;
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } });
    emit({ type: "usage", usage: { input: 10, output: 5, totalTokens: 15 } });
    appendEntry({ type: "message", message: { role: "assistant", content: [{ type: "text", text: reply }] } });
    emit({ type: "agent_end", willRetry: false });
    emit({ type: "agent_settled", aborted: false });
  }
};

process.stdin.on("data", (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    handleLine(buf.slice(0, idx));
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
  }
});
process.stdin.on("end", () => {
  buf += decoder.end();
  if (buf.length > 0) handleLine(buf);
  process.exit(0);
});
`,
    "utf8",
  );
  let fakePiBin = fakePiScript;
  if (process.platform === "win32") {
    fakePiBin = path.join(fakePiDir, "pi.cmd");
    fs.writeFileSync(fakePiBin, `@ECHO off\r\n"%_prog%" "%dp0%\\fake-pi.mjs" %*\r\n`);
  } else {
    fs.chmodSync(fakePiScript, 0o755);
  }

  const piWorkDir = path.join(tmpHome, "pi-workspace");
  fs.mkdirSync(piWorkDir, { recursive: true });
  const piLiveEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PI_CODING_AGENT_DIR: piAgentDir,
    PI_BINARY: fakePiBin,
    FAKE_PI_LOG_FILE: fakePiLog,
    FAKE_PI_PID_FILE: fakePiPidFile,
  };

  const piClient = createLfAdapterSession(path.join(rootDir, "plugins/pi-coding-agent"), piLiveEnv);
  let createdPiSessionId = "";
  let childPid = 0;
  try {
    const probeOk = await piClient.rpc("agenthub/probe", {});
    assert.equal(probeOk.available, true);
    assert.equal(probeOk.version, "1.12.0");

    const rpcModels = await piClient.rpc("agenthub/models", {});
    assert.equal(rpcModels.models.length, 2);
    assert.equal(rpcModels.models[0].id, "anthropic/claude-sonnet-4-5");
    assert.equal(rpcModels.models[1].id, "openai/gpt-5");

    // Verify get_available_models used offline mode
    const spawnLogsAfterModels = fs
      .readFileSync(fakePiLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(
      spawnLogsAfterModels.some((e) => e.kind === "spawn" && e.offline === true && e.args.includes("--no-session")),
      "Expected agenthub/models to spawn pi with --offline/--no-session",
    );

    const newSess = await piClient.rpc("session/new", {
      cwd: piWorkDir,
      _meta: { model: "openai/gpt-5" },
    });
    createdPiSessionId = newSess.sessionId;
    assert.ok(createdPiSessionId.startsWith("pi_agent_"));
    childPid = Number(fs.readFileSync(fakePiPidFile, "utf8").trim());
    assert.ok(childPid > 0);

    // Test disposition: "handled" immediate resolution
    const handledOutcome = await piClient.rpc("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__HANDLED__" }],
    });
    assert.equal(handledOutcome.stopReason, "end_turn");

    // Test retry survival + U+2028/U+2029 LF-only framing + thinking + tools + usage
    const retryOutcome = await piClient.rpc("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__RETRY__" }],
    });
    assert.equal(retryOutcome.stopReason, "end_turn");

    const textChunks = piClient.updates
      .filter((u) => u.update?.sessionUpdate === "agent_message_chunk")
      .map((u) => u.update.content.text);
    assert.ok(textChunks.includes("part1 "), "Missing pre-retry chunk");
    assert.ok(
      textChunks.includes("part2\u2028sep1\u2029sep2"),
      "Missing post-retry chunk with literal U+2028/U+2029",
    );
    assert.ok(
      piClient.updates.some(
        (u) => u.update?.sessionUpdate === "agent_thought_chunk" && u.update.content.text === "analyzing retry",
      ),
      "Missing thinking_delta update",
    );
    assert.ok(
      piClient.updates.some(
        (u) => u.update?.sessionUpdate === "tool_call" && u.update.toolCallId === "tc_ok" && u.update.status === "in_progress",
      ),
      "Missing tool_execution_start update",
    );
    assert.ok(
      piClient.updates.some(
        (u) => u.update?.sessionUpdate === "tool_call_update" && u.update.toolCallId === "tc_ok" && u.update.status === "completed",
      ),
      "Missing tool_execution_end completed update",
    );
    assert.ok(
      piClient.updates.some(
        (u) => u.update?.sessionUpdate === "tool_call_update" && u.update.toolCallId === "tc_fail" && u.update.status === "failed",
      ),
      "Missing tool_execution_end failed update",
    );
    assert.ok(
      piClient.updates.some(
        (u) => u.update?.sessionUpdate === "usage_update" && u.update.usage?.totalTokens === 85,
      ),
      "Missing usage_update notification",
    );

    // Verify set_model was sent with { provider: "openai", modelId: "gpt-5" }
    const allLogs = fs
      .readFileSync(fakePiLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(
      allLogs.some((e) => e.kind === "cmd" && e.type === "set_model" && e.cmd.provider === "openai" && e.cmd.modelId === "gpt-5"),
      "Expected RPC set_model with provider/modelId",
    );

    // Two-turn follow-up on the same persistent child
    const followUpOutcome = await piClient.rpc("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "second-turn-check" }],
    });
    assert.equal(followUpOutcome.stopReason, "end_turn");
    assert.ok(
      piClient.updates.some(
        (u) => u.update?.sessionUpdate === "agent_message_chunk" && u.update.content.text === "turn-1:second-turn-check",
      ),
      "Missing second-turn follow-up reply",
    );

    // Cancel via RPC abort -> agent_settled({ aborted: true }) -> stopReason: "cancelled"
    const cancelPromptPromise = piClient.rpc("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__CANCEL__" }],
    });
    await new Promise((r) => setTimeout(r, 40));
    piClient.notify("session/cancel", { sessionId: createdPiSessionId });
    const cancelOutcome = await cancelPromptPromise;
    assert.equal(cancelOutcome.stopReason, "cancelled");

    // Regression: concurrent prompts, cancel during async set_model, and late-arriving prompt response must never hang or clobber turns
    const withTimeout = (promise, ms, label) =>
      Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout after ${ms}ms: ${label}`)), ms)),
      ]);

    // 1. Concurrent prompts on same session with 50ms delayed disposition="handled" responses
    const conc1 = piClient.rpcRaw("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__DELAYED_HANDLED__ #1" }],
    });
    const conc2 = piClient.rpcRaw("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__DELAYED_HANDLED__ #2" }],
    });
    const [concRes1, concRes2] = await withTimeout(
      Promise.all([conc1, conc2]),
      1500,
      "concurrent delayed handled prompts",
    );
    assert.equal(concRes1.result?.stopReason, "end_turn");
    assert.equal(concRes2.error?.code, -32000);

    // 2. Concurrent prompt rejected while first prompt is still in async set_model, and cancel settles first cleanly
    const slowModelPrompt1 = piClient.rpcRaw("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__DELAYED_HANDLED__ slow-model" }],
      _meta: { model: "openai/slow-model" },
    });
    const slowModelPrompt2 = piClient.rpcRaw("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__DELAYED_HANDLED__ concurrent-during-set-model" }],
    });
    const slowModelRes2 = await withTimeout(slowModelPrompt2, 1500, "concurrent prompt during set_model");
    assert.equal(slowModelRes2.error?.code, -32000);
    piClient.notify("session/cancel", { sessionId: createdPiSessionId });
    const slowModelRes1 = await withTimeout(slowModelPrompt1, 1500, "cancel during set_model");
    assert.equal(slowModelRes1.result?.stopReason, "cancelled");

    // 3. Cancelled prompt whose late error response arrives while a subsequent prompt is active must not clobber or fail the new turn
    const lateCancelPrompt = piClient.rpcRaw("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__CANCEL_LATE_RESPONSE__" }],
    });
    await new Promise((r) => setTimeout(r, 20));
    piClient.notify("session/cancel", { sessionId: createdPiSessionId });
    const lateCancelRes = await withTimeout(lateCancelPrompt, 1500, "cancel with late prompt response");
    assert.equal(lateCancelRes.result?.stopReason, "cancelled");

    const afterLateCancelRes = await withTimeout(
      piClient.rpcRaw("session/prompt", {
        sessionId: createdPiSessionId,
        prompt: [{ text: "__DELAYED_HANDLED__ after-late-cancel" }],
      }),
      1500,
      "subsequent prompt during late response from cancelled turn",
    );
    assert.equal(afterLateCancelRes.result?.stopReason, "end_turn");

    // 4. extension_ui_request (confirm + notify + missing-id) auto-cancels without hanging session/prompt
    const uiOutcome = await withTimeout(
      piClient.rpc("session/prompt", {
        sessionId: createdPiSessionId,
        prompt: [{ text: "__EXTENSION_UI__" }],
      }),
      1500,
      "extension_ui_request auto-cancel",
    );
    assert.equal(uiOutcome.stopReason, "end_turn");
    assert.ok(
      piClient.updates.some(
        (u) => u.update?.sessionUpdate === "agent_message_chunk" && u.update.content.text === "ui-cancelled:true",
      ),
      "Expected confirm extension_ui_request to receive cancelled: true",
    );
    const uiLogs = fs
      .readFileSync(fakePiLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((e) => e.kind === "cmd" && e.type === "extension_ui_response");
    assert.equal(uiLogs.length, 1, "Expected extension_ui_response only for valid blocking confirm request");
    assert.equal(uiLogs[0].cmd.id, "ui_confirm_1");
    assert.equal(uiLogs[0].cmd.cancelled, true);

    // 5. Cancelling during auto_retry_start sends abort_retry before abort
    const logsBeforeRetryCancel = fs
      .readFileSync(fakePiLog, "utf8")
      .split("\n")
      .filter(Boolean).length;
    const retryCancelPromise = piClient.rpc("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__CANCEL_DURING_RETRY__" }],
    });
    await new Promise((r) => setTimeout(r, 40));
    piClient.notify("session/cancel", { sessionId: createdPiSessionId });
    const retryCancelOutcome = await withTimeout(
      retryCancelPromise,
      1500,
      "cancel during auto_retry_start",
    );
    assert.equal(retryCancelOutcome.stopReason, "cancelled");
    const retryCancelCmds = fs
      .readFileSync(fakePiLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .slice(logsBeforeRetryCancel)
      .map((l) => JSON.parse(l))
      .filter((e) => e.kind === "cmd")
      .map((e) => e.type);
    const abortRetryIdx = retryCancelCmds.indexOf("abort_retry");
    const abortIdx = retryCancelCmds.indexOf("abort");
    assert.ok(abortRetryIdx !== -1, "Expected abort_retry to be sent when cancelling during retry");
    assert.ok(abortIdx !== -1, "Expected abort to be sent after abort_retry");
    assert.ok(abortRetryIdx < abortIdx, "Expected abort_retry to be sent before abort");
  } finally {
    const exitCode = await piClient.closeGracefully();
    assert.equal(exitCode, 0, `Pi adapter did not exit cleanly on stdin EOF: ${piClient.getStderr()}`);
  }

  // Verify persistent fake Pi child exited cleanly after adapter stdin EOF
  await new Promise((r) => setTimeout(r, 150));
  let childStillAlive = false;
  try {
    process.kill(childPid, 0);
    childStillAlive = true;
  } catch {
    childStillAlive = false;
  }
  assert.equal(childStillAlive, false, `Fake Pi child process ${childPid} was not cleaned up on adapter exit`);

  // 4d. Post-restart offline discover, history & session/load + session/cancel round-trip
  const [postRestartDisc, postRestartHist] = await callAdapter(
    path.join(rootDir, "plugins/pi-coding-agent"),
    piOfflineEnv,
    [
      ["agenthub/discover", {}],
      ["agenthub/history", { sessionId: createdPiSessionId }],
    ],
  );
  assert.ok(
    postRestartDisc.sessions.some((s) => s.id === createdPiSessionId),
    `Expected agenthub/discover to round-trip created session ${createdPiSessionId}`,
  );
  assert.ok(postRestartHist.items.some((i) => i.type === "userMessage" && i.text === "second-turn-check"));
  assert.ok(postRestartHist.items.some((i) => i.type === "agentMessage" && i.text === "turn-1:second-turn-check"));

  const piResumeClient = createLfAdapterSession(path.join(rootDir, "plugins/pi-coding-agent"), piLiveEnv);
  try {
    const loaded = await piResumeClient.rpc("session/load", { sessionId: createdPiSessionId });
    assert.equal(loaded.sessionId, createdPiSessionId);
    const resumedOutcome = await piResumeClient.rpc("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "resumed-turn" }],
    });
    assert.equal(resumedOutcome.stopReason, "end_turn");
    assert.ok(
      piResumeClient.updates.some(
        (u) => u.update?.sessionUpdate === "agent_message_chunk" && u.update.content.text === "turn-1:resumed-turn",
      ),
      "Missing resumed turn reply",
    );
    const resumedCancelPromise = piResumeClient.rpc("session/prompt", {
      sessionId: createdPiSessionId,
      prompt: [{ text: "__CANCEL__" }],
    });
    await new Promise((r) => setTimeout(r, 40));
    piResumeClient.notify("session/cancel", { sessionId: createdPiSessionId });
    const resumedCancelOutcome = await resumedCancelPromise;
    assert.equal(resumedCancelOutcome.stopReason, "cancelled");
    const resumeLogs = fs
      .readFileSync(fakePiLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(
      resumeLogs.some((e) => e.kind === "spawn" && e.args.includes("--session")),
      "Expected resumed session to launch with --session <path>",
    );
  } finally {
    await piResumeClient.closeGracefully();
  }

  // 4e. Sanitized CLI failure diagnostics: raw stderr must never leak into JSON-RPC errors
  const fakeFailingPiScript = path.join(fakePiDir, "fake-pi-failing.mjs");
  const piSyntheticEmail = "synth-owner-42@example.invalid";
  const piSyntheticPath = "/home/synth-user/.pi/private/credentials-99.json";
  const piSyntheticMarker = "PI_PRIVATE_DIAG_TOKEN_73915";
  fs.writeFileSync(
    fakeFailingPiScript,
    `#!/usr/bin/env node
import { StringDecoder } from "node:string_decoder";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("pi 1.12.0\\n");
  process.exit(0);
}

const decoder = new StringDecoder("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    if (line.trim().startsWith("{")) {
      const cmd = JSON.parse(line);
      if (cmd.type === "get_state") {
        process.stdout.write(
          JSON.stringify({
            type: "response",
            id: cmd.id,
            command: "get_state",
            success: true,
            data: { sessionId: "11111111-2222-4333-8444-555555555555" },
          }) + "\\n",
        );
      } else if (cmd.type === "prompt") {
        const mode = String(cmd.message || "");
        if (mode.includes("AUTH_FAIL")) {
          process.stderr.write(
            "Authentication failed for ${piSyntheticEmail} using ${piSyntheticPath} (${piSyntheticMarker})\\n",
          );
        } else {
          process.stderr.write(
            "Internal crash for ${piSyntheticEmail} at ${piSyntheticPath} token=${piSyntheticMarker}\\n",
          );
        }
        process.exit(2);
      }
    }
    idx = buf.indexOf("\\n");
  }
});
`,
    { mode: 0o755 },
  );
  let fakeFailingPiBin = fakeFailingPiScript;
  if (process.platform === "win32") {
    fakeFailingPiBin = path.join(fakePiDir, "pi-failing.cmd");
    fs.writeFileSync(fakeFailingPiBin, `@ECHO off\r\n"%_prog%" "%dp0%\\fake-pi-failing.mjs" %*\r\n`);
  } else {
    fs.chmodSync(fakeFailingPiScript, 0o755);
  }

  const piFailingEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PI_CODING_AGENT_DIR: piAgentDir,
    PI_BINARY: fakeFailingPiBin,
  };
  const piFailClient = createLfAdapterSession(path.join(rootDir, "plugins/pi-coding-agent"), piFailingEnv);
  try {
    const failSessAuth = await piFailClient.rpc("session/new", { cwd: tmpHome });
    assert.equal(failSessAuth.sessionId, "pi_agent_11111111-2222-4333-8444-555555555555");
    const authErrResp = await piFailClient.rpcRaw("session/prompt", {
      sessionId: failSessAuth.sessionId,
      prompt: [{ text: "AUTH_FAIL" }],
    });
    assert.equal(authErrResp.error?.code, -32000);
    const serializedAuthErr = JSON.stringify(authErrResp);
    assert.ok(!serializedAuthErr.includes(piSyntheticEmail), "Raw stderr email leaked into JSON-RPC error");
    assert.ok(!serializedAuthErr.includes(piSyntheticPath), "Raw stderr path leaked into JSON-RPC error");
    assert.ok(!serializedAuthErr.includes(piSyntheticMarker), "Raw stderr private marker leaked into JSON-RPC error");
    assert.match(authErrResp.error.message, /exited with code 2/i);
    assert.match(authErrResp.error.message, /authentication error/i);

    const failSessGeneric = await piFailClient.rpc("session/new", { cwd: tmpHome });
    const genericErrResp = await piFailClient.rpcRaw("session/prompt", {
      sessionId: failSessGeneric.sessionId,
      prompt: [{ text: "GENERIC_FAIL" }],
    });
    assert.equal(genericErrResp.error?.code, -32000);
    const serializedGenericErr = JSON.stringify(genericErrResp);
    assert.ok(!serializedGenericErr.includes(piSyntheticEmail), "Raw stderr email leaked into generic JSON-RPC error");
    assert.ok(!serializedGenericErr.includes(piSyntheticPath), "Raw stderr path leaked into generic JSON-RPC error");
    assert.ok(!serializedGenericErr.includes(piSyntheticMarker), "Raw stderr marker leaked into generic JSON-RPC error");
    assert.match(genericErrResp.error.message, /exited with code 2/i);
    assert.match(genericErrResp.error.message, /process exit error/i);
  } finally {
    await piFailClient.closeGracefully();
  }

  // 4f. Probe hardening: 0644 non-executable (+ recovery without restart), exit-2 canary non-leak,
  //     directory PI_BINARY override, missing PI_CODING_AGENT_BINARY override, and PI_PROBE_TIMEOUT_MS
  const nodeBinPath = path.dirname(process.execPath);
  if (process.platform !== "win32") {
    const nonExecPiScript = path.join(fakePiDir, "fake-pi-nonexec.mjs");
    fs.writeFileSync(
      nonExecPiScript,
      `#!/usr/bin/env node\nprocess.stdout.write("1.12.0\\n");\nprocess.exit(0);\n`,
      { mode: 0o644 },
    );
    fs.chmodSync(nonExecPiScript, 0o644);
    const nonExecClient = createLfAdapterSession(path.join(rootDir, "plugins/pi-coding-agent"), {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PI_CODING_AGENT_DIR: piAgentDir,
      PI_BINARY: nonExecPiScript,
      PATH: nodeBinPath,
    });
    try {
      const probeDenied = await nonExecClient.rpc("agenthub/probe", {});
      assert.equal(probeDenied.available, false);
      assert.equal(probeDenied.binary_path, nonExecPiScript);
      assert.equal(probeDenied.version, null);
      assert.match(probeDenied.error, /permission|EACCES/i);

      // Fix permissions on disk without restarting the adapter: failed probes must not be cached
      fs.chmodSync(nonExecPiScript, 0o755);
      const probeRecovered = await nonExecClient.rpc("agenthub/probe", {});
      assert.equal(probeRecovered.available, true);
      assert.equal(probeRecovered.version, "1.12.0");
      assert.equal(probeRecovered.error, null);
    } finally {
      await nonExecClient.closeGracefully();
    }
  }

  const probeExit2Script = path.join(fakePiDir, "fake-pi-probe-exit2.mjs");
  const probeCanary = "PI_PROBE_SECRET_CANARY_98231";
  fs.writeFileSync(
    probeExit2Script,
    `#!/usr/bin/env node\nprocess.stderr.write("Fatal error for ${piSyntheticEmail} ${piSyntheticPath} ${probeCanary}\\n");\nprocess.exit(2);\n`,
    { mode: 0o755 },
  );
  let probeExit2Bin = probeExit2Script;
  if (process.platform === "win32") {
    probeExit2Bin = path.join(fakePiDir, "pi-probe-exit2.cmd");
    fs.writeFileSync(probeExit2Bin, `@ECHO off\r\n"%_prog%" "%dp0%\\fake-pi-probe-exit2.mjs" %*\r\n`);
  } else {
    fs.chmodSync(probeExit2Script, 0o755);
  }
  const [probeExit2] = await callAdapter(
    path.join(rootDir, "plugins/pi-coding-agent"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PI_CODING_AGENT_DIR: piAgentDir,
      PI_BINARY: probeExit2Bin,
      PATH: nodeBinPath,
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(probeExit2.available, false);
  assert.equal(probeExit2.version, null);
  assert.match(probeExit2.error, /exited with code 2/i);
  const serializedProbeExit2 = JSON.stringify(probeExit2);
  assert.ok(!serializedProbeExit2.includes(probeCanary), "Raw stderr canary leaked into probe error");
  assert.ok(!serializedProbeExit2.includes(piSyntheticEmail), "Raw stderr email leaked into probe error");
  assert.ok(!serializedProbeExit2.includes(piSyntheticPath), "Raw stderr path leaked into probe error");

  const [probeDirOverride] = await callAdapter(
    path.join(rootDir, "plugins/pi-coding-agent"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PI_CODING_AGENT_DIR: piAgentDir,
      PI_BINARY: fakePiDir,
      PATH: "",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(probeDirOverride.available, false);
  assert.equal(probeDirOverride.binary_path, null);
  assert.ok(probeDirOverride.error.includes("PI_BINARY"), "Directory override error must name PI_BINARY");
  assert.ok(probeDirOverride.error.includes(fakePiDir), "Directory override error must name the invalid directory path");
  assert.match(probeDirOverride.error, /directory/i);

  const missingAltPath = path.join(tmpHome, "missing-pi-coding-agent-binary");
  const [probeAltMissing] = await callAdapter(
    path.join(rootDir, "plugins/pi-coding-agent"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PI_CODING_AGENT_DIR: piAgentDir,
      PI_BINARY: "",
      PI_CODING_AGENT_BINARY: missingAltPath,
      PATH: "",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(probeAltMissing.available, false);
  assert.ok(probeAltMissing.error.includes("PI_CODING_AGENT_BINARY"), "Override error must name PI_CODING_AGENT_BINARY");
  assert.ok(probeAltMissing.error.includes(missingAltPath), "Override error must name the missing path");

  const probeSlowScript = path.join(fakePiDir, "fake-pi-probe-slow.mjs");
  fs.writeFileSync(
    probeSlowScript,
    `#!/usr/bin/env node\nsetTimeout(() => { process.stdout.write("1.12.0\\n"); process.exit(0); }, 2000);\n`,
    { mode: 0o755 },
  );
  let probeSlowBin = probeSlowScript;
  if (process.platform === "win32") {
    probeSlowBin = path.join(fakePiDir, "pi-probe-slow.cmd");
    fs.writeFileSync(probeSlowBin, `@ECHO off\r\n"%_prog%" "%dp0%\\fake-pi-probe-slow.mjs" %*\r\n`);
  } else {
    fs.chmodSync(probeSlowScript, 0o755);
  }
  const [probeTimedOut] = await callAdapter(
    path.join(rootDir, "plugins/pi-coding-agent"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PI_CODING_AGENT_DIR: piAgentDir,
      PI_BINARY: probeSlowBin,
      PI_PROBE_TIMEOUT_MS: "200",
      PATH: nodeBinPath,
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(probeTimedOut.available, false);
  assert.equal(probeTimedOut.version, null);
  assert.match(probeTimedOut.error, /timed out/i);

  // 4g. PI_PROMPT_TIMEOUT_MS prompt timeout triggers abort and rejects cleanly
  const piTimeoutLog = path.join(tmpHome, "fake-pi-timeout-log.jsonl");
  const piTimeoutClient = createLfAdapterSession(path.join(rootDir, "plugins/pi-coding-agent"), {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PI_CODING_AGENT_DIR: piAgentDir,
    PI_BINARY: fakePiBin,
    FAKE_PI_LOG_FILE: piTimeoutLog,
    PI_PROMPT_TIMEOUT_MS: "750",
  });
  try {
    const timeoutSess = await piTimeoutClient.rpc("session/new", { cwd: piWorkDir });
    const timeoutResp = await piTimeoutClient.rpcRaw("session/prompt", {
      sessionId: timeoutSess.sessionId,
      prompt: [{ text: "__HANG_PROMPT__" }],
    });
    assert.equal(timeoutResp.error?.code, -32000);
    assert.match(timeoutResp.error?.message || "", /timed out/i);
    const next = await piTimeoutClient.rpc("session/prompt", {
      sessionId: timeoutSess.sessionId,
      prompt: [{ text: "after-timeout" }],
    });
    assert.equal(next.stopReason, "end_turn");
    assert.ok(!JSON.stringify(piTimeoutClient.updates).includes("stale-timeout-output"));
    assert.ok(JSON.stringify(piTimeoutClient.updates).includes("after-timeout"));
    const timeoutLogs = fs
      .readFileSync(piTimeoutLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(
      timeoutLogs.some((e) => e.kind === "cmd" && e.type === "abort"),
      "Expected prompt timeout to send abort to Pi child process",
    );
    assert.ok(timeoutLogs.some((event) => event.kind === "spawn" && event.args.includes("--session")));
  } finally {
    await piTimeoutClient.closeGracefully();
  }

  const stalled = createLfAdapterSession(path.join(rootDir, "plugins/pi-coding-agent"), {
    ...piLiveEnv, FAKE_PI_HANG_STATE: "1", PI_RPC_REQUEST_TIMEOUT_MS: "500",
  });
  try {
    const response = await stalled.rpcRaw("session/new", { cwd: piWorkDir });
    assert.equal(response.error?.code, -32000);
    assert.match(response.error.message, /timeout waiting for get_state/);
  } finally {
    await stalled.closeGracefully();
  }

  // 4h. Async session scanning, (mtimeMs, size, ctimeMs, ino) transcript cache, nativeId index,
  //     same-length atomic replacement invalidation, header-ID mismatch fallback, duplicate mtime
  //     selection, moved/deleted eviction, transient read-error recovery, and symlink escape rejection
  const {
    discoverSessions: piDiscoverSessions,
    findSessionRecord: piFindSessionRecord,
    loadHistory: piLoadHistory,
  } = await import(pathToFileURL(path.join(rootDir, "plugins/pi-coding-agent/support.mjs")).href);

  const cacheTestRoot = path.join(tmpHome, "pi-async-cache-suite");
  const sessionsRootA = path.join(cacheTestRoot, "sessions-a");
  const sessionsRootB = path.join(cacheTestRoot, "sessions-b");
  const sessionsEmpty = path.join(cacheTestRoot, "sessions-empty");
  const outsideCacheDir = path.join(cacheTestRoot, "outside");
  const groupA = path.join(sessionsRootA, "--tmp-proj-a--");
  const groupB = path.join(sessionsRootA, "--tmp-proj-b--");
  fs.mkdirSync(groupA, { recursive: true });
  fs.mkdirSync(groupB, { recursive: true });
  fs.mkdirSync(sessionsRootB, { recursive: true });
  fs.mkdirSync(sessionsEmpty, { recursive: true });
  fs.mkdirSync(outsideCacheDir, { recursive: true });

  const makePiTranscript = ({ id, cwd = "/tmp/proj-a", title, userText, ts = "2026-12-26T12:00:00.000Z" }) => {
    const lines = [
      JSON.stringify({ type: "session", version: 3, id, timestamp: ts, cwd }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: ts,
        message: { role: "user", content: [{ type: "text", text: userText }] },
      }),
    ];
    if (title) {
      lines.push(
        JSON.stringify({
          type: "session_info",
          id: "m2",
          parentId: "m1",
          timestamp: ts,
          name: title,
        }),
      );
    }
    return lines.join("\n") + "\n";
  };

  const fastFile = path.join(groupA, "2026-12-26T12-00-00-000Z_s_fast_1.jsonl");
  const otherFile = path.join(groupA, "2026-12-26T12-00-01-000Z_s_other_1.jsonl");
  const mismatchFile = path.join(groupA, "2026-12-26T12-00-02-000Z_unrelated_name.jsonl");
  const dupOlderFile = path.join(groupA, "2026-12-26T12-00-03-000Z_s_dup_1.jsonl");
  const dupNewerFile = path.join(groupB, "2026-12-26T12-00-04-000Z_s_dup_1.jsonl");
  const rootBFile = path.join(sessionsRootB, "2026-12-26T12-00-05-000Z_s_root_b.jsonl");

  fs.writeFileSync(fastFile, makePiTranscript({ id: "s_fast_1", title: "Fast v1", userText: "fast msg v1" }));
  fs.writeFileSync(otherFile, makePiTranscript({ id: "s_other_1", title: "Other", userText: "other msg" }));
  fs.writeFileSync(
    mismatchFile,
    makePiTranscript({ id: "s_header_mismatch", title: "Header Mismatch", userText: "mismatch msg" }),
  );
  fs.writeFileSync(dupOlderFile, makePiTranscript({ id: "s_dup_1", title: "Dup Older", userText: "dup older" }));
  fs.writeFileSync(dupNewerFile, makePiTranscript({ id: "s_dup_1", title: "Dup Newer", userText: "dup newer" }));
  const tOld = new Date("2026-12-26T12:00:10.000Z");
  const tNew = new Date("2026-12-26T12:00:20.000Z");
  fs.utimesSync(dupOlderFile, tOld, tOld);
  fs.utimesSync(dupNewerFile, tNew, tNew);
  fs.writeFileSync(rootBFile, makePiTranscript({ id: "s_root_b", cwd: "/tmp/proj-root-b", title: "Root B", userText: "root b msg" }));

  const realFastFile = fs.realpathSync(fastFile);
  const realOtherFile = fs.realpathSync(otherFile);
  const realMismatchFile = fs.realpathSync(mismatchFile);
  const realDupOlderFile = fs.realpathSync(dupOlderFile);
  const realDupNewerFile = fs.realpathSync(dupNewerFile);

  const prevSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  const origReadFile = fsp.readFile;
  const readCounts = new Map();
  const failReadOnce = new Set();

  try {
    fsp.readFile = async function instrumentedReadFile(filePath, ...rest) {
      const key = String(filePath);
      readCounts.set(key, (readCounts.get(key) || 0) + 1);
      if (failReadOnce.has(key)) {
        failReadOnce.delete(key);
        const err = new Error("Simulated transient EIO");
        err.code = "EIO";
        throw err;
      }
      return origReadFile.call(this, filePath, ...rest);
    };

    // 1) Warm discoverSessions hits (mtimeMs, size, ctimeMs, ino) cache; transcript update invalidates cache
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionsRootA;
    readCounts.clear();
    const discCold = await piDiscoverSessions();
    assert.ok(discCold.some((s) => s.id === "pi_agent_s_fast_1" && s.title === "Fast v1"));
    assert.equal(readCounts.get(realFastFile), 1);

    const discWarm = await piDiscoverSessions();
    assert.ok(discWarm.some((s) => s.id === "pi_agent_s_fast_1" && s.title === "Fast v1"));
    assert.equal(readCounts.get(realFastFile), 1, "Warm discoverSessions should hit parsed transcript cache");

    // Update transcript file content + mtime -> must invalidate cache
    fs.writeFileSync(
      fastFile,
      makePiTranscript({
        id: "s_fast_1",
        title: "Fast v2 updated",
        userText: "fast msg v2 updated",
        ts: "2026-12-26T12:05:00.000Z",
      }),
    );
    const tUpdated = new Date("2026-12-26T12:05:00.000Z");
    fs.utimesSync(fastFile, tUpdated, tUpdated);
    const discAfterUpdate = await piDiscoverSessions();
    assert.ok(
      discAfterUpdate.some((s) => s.id === "pi_agent_s_fast_1" && s.title === "Fast v2 updated"),
      "Updated transcript should invalidate cache",
    );
    assert.equal(readCounts.get(realFastFile), 2);
    const fastHistUpdated = await piLoadHistory("pi_agent_s_fast_1");
    assert.deepEqual(fastHistUpdated, [{ id: "pi_hist_1", type: "userMessage", text: "fast msg v2 updated" }]);
    assert.equal(readCounts.get(realFastFile), 2, "Indexed loadHistory should reuse cached parsed transcript");

    // 1b) Same-length atomic replacement preserving mtime must invalidate cache via (ino, ctimeMs)
    const replaceFile = path.join(groupA, "2026-12-26T12-00-06-000Z_replace_slot.jsonl");
    const replaceTmp = path.join(groupA, ".replace_slot.tmp");
    const tReplaceFixed = new Date("2026-12-26T12:06:00.000Z");
    const contentReplaceA = makePiTranscript({
      id: "s_replace_a",
      title: "Replace A",
      userText: "replace body A",
      ts: "2026-12-26T12:06:00.000Z",
    });
    const contentReplaceB = makePiTranscript({
      id: "s_replace_b",
      title: "Replace B",
      userText: "replace body B",
      ts: "2026-12-26T12:06:00.000Z",
    });
    const contentReplaceC = makePiTranscript({
      id: "s_replace_c",
      title: "Replace C",
      userText: "replace body C",
      ts: "2026-12-26T12:06:00.000Z",
    });
    assert.equal(
      Buffer.byteLength(contentReplaceA, "utf8"),
      Buffer.byteLength(contentReplaceB, "utf8"),
      "Synthetic replacement fixtures A and B must have identical byte length",
    );
    assert.equal(
      Buffer.byteLength(contentReplaceB, "utf8"),
      Buffer.byteLength(contentReplaceC, "utf8"),
      "Synthetic replacement fixtures B and C must have identical byte length",
    );

    fs.writeFileSync(replaceFile, contentReplaceA);
    fs.utimesSync(replaceFile, tReplaceFixed, tReplaceFixed);
    const statReplaceA = fs.statSync(replaceFile);
    const realReplaceFile = fs.realpathSync(replaceFile);

    const foundReplaceA = await piFindSessionRecord("s_replace_a");
    assert.equal(foundReplaceA?.filePath, realReplaceFile);
    assert.equal(foundReplaceA?.parsed?.nativeId, "s_replace_a");
    const readsAfterA = readCounts.get(realReplaceFile) || 0;
    assert.equal(readsAfterA, 1);

    // Warm lookup of A hits cache
    const foundReplaceAWarm = await piFindSessionRecord("s_replace_a");
    assert.equal(foundReplaceAWarm?.parsed?.nativeId, "s_replace_a");
    assert.equal(readCounts.get(realReplaceFile), readsAfterA, "Warm lookup of session A should hit cache");

    // Atomically replace path with equal-length session B preserving mtime
    fs.writeFileSync(replaceTmp, contentReplaceB);
    fs.utimesSync(replaceTmp, tReplaceFixed, tReplaceFixed);
    fs.renameSync(replaceTmp, replaceFile);
    const statReplaceB = fs.statSync(replaceFile);
    assert.equal(statReplaceB.size, statReplaceA.size, "Replaced file B must match size of A");
    assert.equal(statReplaceB.mtimeMs, statReplaceA.mtimeMs, "Replaced file B must preserve mtimeMs of A");

    // Query B first -> must hit new session B; then query A -> must miss (invalidated)
    const foundReplaceB = await piFindSessionRecord("s_replace_b");
    assert.equal(foundReplaceB?.filePath, realReplaceFile, "findSessionRecord(B) must find equal-length replaced session");
    assert.equal(foundReplaceB?.parsed?.nativeId, "s_replace_b");
    const histReplaceB = await piLoadHistory("pi_agent_s_replace_b");
    assert.deepEqual(histReplaceB, [{ id: "pi_hist_1", type: "userMessage", text: "replace body B" }]);
    assert.equal(
      await piFindSessionRecord("s_replace_a"),
      null,
      "findSessionRecord(A) must not return stale session after equal-length atomic replacement",
    );
    const discAfterReplaceB = await piDiscoverSessions();
    assert.ok(discAfterReplaceB.some((s) => s.id === "pi_agent_s_replace_b" && s.title === "Replace B"));
    assert.ok(!discAfterReplaceB.some((s) => s.id === "pi_agent_s_replace_a"));

    // Reverse query order: replace B with equal-length C preserving mtime, query old B first then new C
    fs.writeFileSync(replaceTmp, contentReplaceC);
    fs.utimesSync(replaceTmp, tReplaceFixed, tReplaceFixed);
    fs.renameSync(replaceTmp, replaceFile);
    assert.equal(
      await piFindSessionRecord("s_replace_b"),
      null,
      "Querying old session B first after equal-length atomic replacement must invalidate cache",
    );
    const foundReplaceC = await piFindSessionRecord("s_replace_c");
    assert.equal(foundReplaceC?.filePath, realReplaceFile);
    assert.equal(foundReplaceC?.parsed?.nativeId, "s_replace_c");
    fs.unlinkSync(replaceFile);

    // 2) Duplicate nativeId selects newest mtimeMs, and reflects mtime updates
    const dupFound1 = await piFindSessionRecord("s_dup_1");
    assert.equal(dupFound1?.filePath, realDupNewerFile);
    const dupHist1 = await piLoadHistory("pi_agent_s_dup_1");
    assert.equal(dupHist1[0]?.text, "dup newer");

    const tNewest = new Date("2026-12-26T12:10:00.000Z");
    fs.utimesSync(dupOlderFile, tNewest, tNewest);
    const dupFound2 = await piFindSessionRecord("s_dup_1");
    assert.equal(dupFound2?.filePath, realDupOlderFile, "Duplicate nativeId should pick newest mtimeMs");

    // 3) Cold filename fast path reads only matching filename, not unrelated transcripts
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionsEmpty;
    assert.deepEqual(await piDiscoverSessions(), []);
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionsRootA;
    readCounts.clear();
    const fastColdFound = await piFindSessionRecord("s_fast_1");
    assert.equal(fastColdFound?.filePath, realFastFile);
    assert.equal(readCounts.get(realFastFile), 1);
    assert.equal(readCounts.get(realOtherFile) || 0, 0, "Filename fast path must avoid reading unrelated files");

    // 4) Header-ID mismatch fallback scan finds file and indexes it for subsequent lookups
    const mismatchFound = await piFindSessionRecord("s_header_mismatch");
    assert.equal(mismatchFound?.filePath, realMismatchFile);
    const mismatchHist = await piLoadHistory("pi_agent_s_header_mismatch");
    assert.equal(mismatchHist[0]?.text, "mismatch msg");
    readCounts.clear();
    const mismatchIndexed = await piFindSessionRecord("s_header_mismatch");
    assert.equal(mismatchIndexed?.filePath, realMismatchFile);
    assert.equal(readCounts.get(realOtherFile) || 0, 0, "Indexed mismatch lookup must not re-read unrelated files");

    // 5) Moved file eviction + deleted file pruning + PI_CODING_AGENT_SESSION_DIR switch eviction
    const movedFile = path.join(groupB, "2026-12-26T12-00-00-000Z_s_fast_1.jsonl");
    fs.renameSync(fastFile, movedFile);
    const realMovedFile = fs.realpathSync(movedFile);
    const movedFound = await piFindSessionRecord("s_fast_1");
    assert.equal(movedFound?.filePath, realMovedFile, "Moved file should evict stale index path and resolve new path");

    fs.unlinkSync(movedFile);
    const discAfterDelete = await piDiscoverSessions();
    assert.ok(!discAfterDelete.some((s) => s.id === "pi_agent_s_fast_1"), "Deleted file must be pruned from discover");
    assert.equal(await piFindSessionRecord("s_fast_1"), null, "Deleted file must not be returned by findSessionRecord");

    // Switching PI_CODING_AGENT_SESSION_DIR must evict entries from previous root
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionsRootB;
    assert.equal(
      await piFindSessionRecord("s_header_mismatch"),
      null,
      "Switching PI_CODING_AGENT_SESSION_DIR must evict stale index entries from old root",
    );
    const rootBFound = await piFindSessionRecord("s_root_b");
    assert.equal(rootBFound?.parsed?.nativeId, "s_root_b");

    // 6) Transient read-error recovery (must never cache null on EIO)
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionsEmpty;
    assert.deepEqual(await piDiscoverSessions(), []);
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionsRootA;
    readCounts.clear();
    failReadOnce.add(realOtherFile);

    const discEio = await piDiscoverSessions();
    assert.ok(!discEio.some((s) => s.id === "pi_agent_s_other_1"));
    assert.equal(readCounts.get(realOtherFile), 1);

    const discRecovered = await piDiscoverSessions();
    assert.ok(discRecovered.some((s) => s.id === "pi_agent_s_other_1" && s.title === "Other"));
    assert.equal(readCounts.get(realOtherFile), 2, "Transient read error during discoverSessions must retry");

    // Indexed lookup transient EIO recovery after file change
    fs.writeFileSync(
      otherFile,
      makePiTranscript({ id: "s_other_1", title: "Other v2", userText: "other recovered msg" }),
    );
    const tOtherNew = new Date("2026-12-26T12:15:00.000Z");
    fs.utimesSync(otherFile, tOtherNew, tOtherNew);
    readCounts.clear();
    failReadOnce.add(realOtherFile);

    const histEio = await piLoadHistory("pi_agent_s_other_1");
    assert.deepEqual(histEio, []);
    assert.equal(readCounts.get(realOtherFile), 1);

    const histRecovered = await piLoadHistory("pi_agent_s_other_1");
    assert.deepEqual(histRecovered, [{ id: "pi_hist_1", type: "userMessage", text: "other recovered msg" }]);
    assert.equal(readCounts.get(realOtherFile), 2, "Transient read error during indexed loadHistory must retry");

    // 7) Symlink escape rejection (both cold and replacing a previously indexed file)
    const outsideSecretFile = path.join(outsideCacheDir, "2026-12-26T12-00-00-000Z_s_sym_cache.jsonl");
    fs.writeFileSync(
      outsideSecretFile,
      makePiTranscript({ id: "s_sym_cache", cwd: "/canary/outside", title: "Secret", userText: "SYMLINK_SECRET" }),
    );
    const symEscapePath = path.join(groupA, "2026-12-26T12-00-00-000Z_s_sym_cache.jsonl");
    let createdSym = false;
    try {
      fs.symlinkSync(outsideSecretFile, symEscapePath, "file");
      createdSym = true;
    } catch {
      // Symlinks may require elevated privileges on Windows
    }
    if (createdSym) {
      const discSym = await piDiscoverSessions();
      assert.ok(!discSym.some((s) => s.id === "pi_agent_s_sym_cache"), "Escaping symlink must not be discovered");
      assert.equal(await piFindSessionRecord("s_sym_cache"), null, "Escaping symlink must not be found");
      assert.deepEqual(await piLoadHistory("pi_agent_s_sym_cache"), []);

      // Replace an already-indexed real file with an escaping symlink -> must be rejected & evicted
      fs.unlinkSync(otherFile);
      fs.symlinkSync(outsideSecretFile, otherFile, "file");
      assert.equal(
        await piFindSessionRecord("s_other_1"),
        null,
        "Previously indexed file replaced by escaping symlink must be rejected",
      );
      assert.deepEqual(await piLoadHistory("pi_agent_s_other_1"), []);
    }
  } finally {
    fsp.readFile = origReadFile;
    if (prevSessionDir === undefined) {
      delete process.env.PI_CODING_AGENT_SESSION_DIR;
    } else {
      process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionDir;
    }
  }

  console.log("PASS: pi_coding_agent ACP plugin fixture test");
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const registry = JSON.parse(fs.readFileSync(path.join(rootDir, "registry.json"), "utf8"));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-pi-coding-agent-validate-"));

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
