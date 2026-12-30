import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  discoverPiAgentDir,
  toPrefixedId,
  toNativeId,
  isValidNativeSessionId,
  resolveSpawnSpec,
  attachLfLineReader,
  inspectPiBinary,
  discoverPiBinary,
  isVersionAtLeast,
  probePiBinary,
  probeBinaryVersion,
  resolveTimeoutMs,
  formatDuration,
  classifyPiExitDiagnostics,
  readJsonSafe,
  decodeEncodedCwdDirName,
  formatToolCommand,
  findSessionRecord,
  discoverSessions,
  loadHistory,
  listLocalFallbackModels,
  normalizeRpcModels,
  inferToolKind,
  formatToolResultOutput,
  sessionState,
  terminateChildProcess,
} from "./support.mjs";
export { isValidNativeSessionId, resolveSpawnSpec, attachLfLineReader } from "./support.mjs";


const PLUGIN_NAME = "agenthub-pi-coding-agent-acp";
const PLUGIN_VERSION = "1.0.0";
const DEFAULT_RPC_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const LEGACY_AGENT_END_GRACE_MS = 120;
const BLOCKING_EXTENSION_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);

let cachedAvailableModels = [];

function parseModelTarget(rawModel) {
  const clean = String(rawModel || "").trim();
  if (!clean) return null;
  const slashIdx = clean.indexOf("/");
  if (slashIdx > 0) {
    return { provider: clean.slice(0, slashIdx), modelId: clean.slice(slashIdx + 1) };
  }
  for (const m of cachedAvailableModels) {
    if (m.model_id === clean || m.id === clean) {
      return { provider: m.provider || "", modelId: m.model_id || clean };
    }
  }
  const settings = readJsonSafe(path.join(discoverPiAgentDir(), "settings.json"));
  const defaultProvider = typeof settings?.defaultProvider === "string" ? settings.defaultProvider.trim() : "";
  return { provider: defaultProvider, modelId: clean };
}

function writeOut(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  writeOut({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  writeOut({ jsonrpc: "2.0", id, error: { code, message } });
}

function sendUpdate(sessionId, update) {
  writeOut({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: toPrefixedId(sessionId), update },
  });
}

function emitUsageUpdate(nativeId, usage) {
  if (!usage || typeof usage !== "object") return;
  const inputTokens = Number(usage.input ?? usage.inputTokens ?? 0);
  const outputTokens = Number(usage.output ?? usage.outputTokens ?? 0);
  const cacheReadTokens = Number(usage.cacheRead ?? usage.cacheReadTokens ?? 0);
  const cacheWriteTokens = Number(usage.cacheWrite ?? usage.cacheWriteTokens ?? 0);
  const totalTokens = Number(
    usage.totalTokens ?? usage.total ?? inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  );
  sendUpdate(nativeId, {
    sessionUpdate: "usage_update",
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
    },
  });
}
// Set<PiRpcClient> for clean shutdown on stdin EOF/exit
const activeClients = new Set();

const STDERR_CAPTURE_LIMIT = 4096;

function formatPiSpawnError(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return `Failed to launch Pi CLI (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update PI_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Failed to launch Pi CLI (missing binary or dependency: ENOENT). Verify that Pi CLI is installed properly or update PI_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Failed to launch Pi CLI (invalid executable: ENOEXEC). Verify that PI_BINARY points to a runnable executable.";
  }
  return `Failed to launch Pi CLI (spawn error${code ? `: ${code}` : ""}). Verify that Pi CLI is installed and PI_BINARY points to a valid executable.`;
}

function formatPiExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyPiExitDiagnostics(code, signal, stderrText);
  return `Pi CLI RPC process ${status} (${category}). ${hint}`;
}

function createPiRpcClient({ binary, cwd, extraArgs = [], extraEnv = {}, nativeId = null }) {
  const version = probeBinaryVersion(binary);
  const supportsAgentSettled = isVersionAtLeast(version, [1, 12, 0]);
  const args = ["--mode", "rpc", ...extraArgs];
  const sessionDirEnv = (process.env.PI_CODING_AGENT_SESSION_DIR || "").trim();
  if (sessionDirEnv && !extraArgs.includes("--no-session") && !extraArgs.includes("--session-dir")) {
    args.push("--session-dir", sessionDirEnv);
  }
  const spawnSpec = resolveSpawnSpec(binary, args);
  const child = spawn(spawnSpec.command, spawnSpec.args, {
    cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
    env: { ...process.env, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
    ...spawnSpec.options,
  });

  const client = {
    child,
    nativeId,
    supportsAgentSettled,
    nextReqId: 1,
    pending: new Map(),
    stderrBuf: "",
    activeTurn: null,
    exited: false,
    closing: null,
    sendCommand(type, payload = {}) {
      if (client.exited || child.exitCode !== null || child.signalCode !== null) {
        return Promise.reject(new Error("pi RPC child process is not running"));
      }
      const timeoutMs = resolveTimeoutMs("PI_RPC_REQUEST_TIMEOUT_MS", DEFAULT_RPC_REQUEST_TIMEOUT_MS);
      const reqId = `req_${client.nextReqId++}`;
      const cmd = { id: reqId, type, ...payload };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          client.pending.delete(reqId);
          reject(new Error(`pi RPC timeout waiting for ${type} after ${formatDuration(timeoutMs)}`));
        }, timeoutMs);
        client.pending.set(reqId, { resolve, reject, timer, type });
        try {
          child.stdin.write(JSON.stringify(cmd) + "\n");
        } catch (err) {
          clearTimeout(timer);
          client.pending.delete(reqId);
          reject(err);
        }
      });
    },
    close() {
      client.closing ??= terminateChildProcess(child);
      return client.closing;
    },
  };

  activeClients.add(client);

  child.stdin.on("error", () => {
    // Ignore EPIPE if child exits before stdin write finishes.
  });

  child.stderr.on("data", (chunk) => {
    if (client.stderrBuf.length < STDERR_CAPTURE_LIMIT) {
      client.stderrBuf = (client.stderrBuf + chunk.toString("utf8")).slice(0, STDERR_CAPTURE_LIMIT);
    }
  });

  const settleTurn = (outcome, targetTurn = client.activeTurn) => {
    const turn = targetTurn;
    if (!turn || turn.settled) return;
    if (typeof turn.settle === "function") {
      turn.settle(outcome);
      return;
    }
    turn.settled = true;
    if (turn.promptTimer) {
      clearTimeout(turn.promptTimer);
      turn.promptTimer = null;
    }
    if (turn.fallbackTimer) {
      clearTimeout(turn.fallbackTimer);
      turn.fallbackTimer = null;
    }
    if (client.activeTurn === turn) client.activeTurn = null;
    const st = client.nativeId ? sessionState.get(client.nativeId) : null;
    if (st && st.activeTurn === turn) st.activeTurn = null;
    turn.resolve(outcome);
  };

  const failTurn = (err, targetTurn = client.activeTurn) => {
    const turn = targetTurn;
    if (!turn || turn.settled) return;
    if (typeof turn.fail === "function") {
      turn.fail(err);
      return;
    }
    turn.settled = true;
    if (turn.promptTimer) {
      clearTimeout(turn.promptTimer);
      turn.promptTimer = null;
    }
    if (turn.fallbackTimer) {
      clearTimeout(turn.fallbackTimer);
      turn.fallbackTimer = null;
    }
    if (client.activeTurn === turn) client.activeTurn = null;
    const st = client.nativeId ? sessionState.get(client.nativeId) : null;
    if (st && st.activeTurn === turn) st.activeTurn = null;
    turn.reject(err);
  };

  client.settleTurn = settleTurn;
  client.failTurn = failTurn;

  const handleRpcEvent = (event) => {
    if (client.closing) return;
    const type = event.type;
    const sid = client.nativeId;

    if (type === "response") {
      const reqId = event.id !== undefined ? String(event.id) : null;
      if (reqId && client.pending.has(reqId)) {
        const p = client.pending.get(reqId);
        client.pending.delete(reqId);
        clearTimeout(p.timer);
        p.resolve(event);
      }
      return;
    }

    if (type === "extension_ui_request") {
      const hasValidId =
        (typeof event.id === "string" && event.id.length > 0) ||
        (typeof event.id === "number" && Number.isFinite(event.id));
      const method = typeof event.method === "string" ? event.method : "";
      if (hasValidId && BLOCKING_EXTENSION_UI_METHODS.has(method)) {
        if (
          !client.exited &&
          child.exitCode === null &&
          child.signalCode === null &&
          child.stdin &&
          !child.stdin.destroyed &&
          !child.stdin.writableEnded
        ) {
          try {
            child.stdin.write(
              JSON.stringify({ type: "extension_ui_response", id: event.id, cancelled: true }) + "\n",
            );
          } catch {
            // Swallow EPIPE or write errors if child.stdin closes concurrently.
          }
        }
      }
      return;
    }

    if (type === "message_update" && sid) {
      const ame = event.assistantMessageEvent && typeof event.assistantMessageEvent === "object"
        ? event.assistantMessageEvent
        : event;
      if (ame.type === "text_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
        sendUpdate(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: ame.delta },
        });
      } else if (ame.type === "thinking_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
        sendUpdate(sid, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: ame.delta },
        });
      } else if (ame.type === "done" && ame.message?.usage) {
        if (client.activeTurn) client.activeTurn.emittedUsageForTurn = true;
        emitUsageUpdate(sid, ame.message.usage);
      }
      return;
    }

    if (type === "message_end" && sid) {
      if (event.message?.role === "assistant" && event.message?.usage) {
        if (!client.activeTurn?.emittedUsageForTurn) {
          emitUsageUpdate(sid, event.message.usage);
        }
        if (client.activeTurn) client.activeTurn.emittedUsageForTurn = false;
      }
      return;
    }

    if (type === "usage" && sid) {
      emitUsageUpdate(sid, event.usage || event);
      return;
    }

    if (type === "tool_execution_start" && sid) {
      sendUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: String(event.toolCallId || "pi_tool"),
        kind: inferToolKind(event.toolName),
        title: formatToolCommand(event.toolName, event.args),
        status: "in_progress",
        ...(event.args !== undefined ? { rawInput: event.args } : {}),
      });
      return;
    }

    if (type === "tool_execution_update" && sid) {
      const output = formatToolResultOutput(event.partialResult ?? event.result ?? event.output);
      sendUpdate(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId: String(event.toolCallId || "pi_tool"),
        status: "in_progress",
        ...(output ? { rawOutput: output } : {}),
      });
      return;
    }

    if (type === "tool_execution_end" && sid) {
      const output = formatToolResultOutput(event.result ?? event.output);
      sendUpdate(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId: String(event.toolCallId || "pi_tool"),
        status: event.isError ? "failed" : "completed",
        ...(output ? { rawOutput: output } : {}),
      });
      return;
    }

    if (type === "auto_retry_start") {
      if (client.activeTurn) {
        client.activeTurn.retrying = true;
        if (client.activeTurn.fallbackTimer) {
          clearTimeout(client.activeTurn.fallbackTimer);
          client.activeTurn.fallbackTimer = null;
        }
      }
      return;
    }

    if (type === "auto_retry_end") {
      if (client.activeTurn) {
        client.activeTurn.retrying = false;
      }
      return;
    }

    if (type === "agent_end") {
      const turn = client.activeTurn;
      if (!turn || turn.settled) return;
      // Ignore intermediate agent_end when retries will run or are running.
      if (event.willRetry === true || turn.retrying) {
        return;
      }
      // Version-aware fallback: only finish on agent_end for older Pi versions (< 1.12.0)
      // that do not emit agent_settled.
      if (!client.supportsAgentSettled) {
        if (turn.fallbackTimer) clearTimeout(turn.fallbackTimer);
        turn.fallbackTimer = setTimeout(() => {
          if (!turn.settled && !turn.retrying) {
            settleTurn({ stopReason: turn.cancelled ? "cancelled" : "end_turn" }, turn);
          }
        }, LEGACY_AGENT_END_GRACE_MS);
      }
      return;
    }

    if (type === "agent_settled") {
      const turn = client.activeTurn;
      if (!turn || turn.settled) return;
      const aborted = Boolean(event.aborted) || turn.cancelled;
      settleTurn({ stopReason: aborted ? "cancelled" : "end_turn" }, turn);
    }
  };

  attachLfLineReader(child.stdout, (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (parsed && typeof parsed === "object") {
      handleRpcEvent(parsed);
    }
  });

  const handleChildTermination = (errMsg) => {
    if (client.exited) return;
    client.exited = true;
    activeClients.delete(client);
    for (const [, p] of client.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error(errMsg));
    }
    client.pending.clear();
    const turn = client.activeTurn;
    if (turn && !turn.settled) {
      if (turn.cancelled) {
        settleTurn({ stopReason: "cancelled" }, turn);
      } else {
        failTurn(new Error(errMsg), turn);
      }
    }
    if (client.nativeId) {
      const st = sessionState.get(client.nativeId);
      if (st && st.client === client) {
        st.client = null;
      }
    }
  };

  child.on("error", (err) => {
    handleChildTermination(formatPiSpawnError(err));
  });

  child.on("close", (code, signal) => {
    handleChildTermination(formatPiExitError(code, signal, client.stderrBuf));
  });

  return client;
}

async function listModelsViaRpcOrFallback() {
  // 1. Try an existing live RPC client first if available.
  for (const client of activeClients) {
    if (!client.exited && !client.closing && !client.activeTurn) {
      try {
        const res = await client.sendCommand("get_available_models");
        if (res?.success && Array.isArray(res.data?.models)) {
          const normalized = normalizeRpcModels(res.data.models);
          if (normalized.length > 0) {
            cachedAvailableModels = normalized;
            return normalized;
          }
        }
      } catch {
        // Fall through to ephemeral offline RPC or local fallback
      }
      break;
    }
  }

  // 2. Try ephemeral offline `pi --mode rpc --no-session --offline` with PI_OFFLINE=1.
  const binary = discoverPiBinary();
  if (binary) {
    const client = createPiRpcClient({
      binary,
      extraArgs: ["--no-session", "--offline"],
      extraEnv: { PI_OFFLINE: "1" },
    });
    try {
      const res = await client.sendCommand("get_available_models");
      if (res?.success && Array.isArray(res.data?.models)) {
        const normalized = normalizeRpcModels(res.data.models);
        if (normalized.length > 0) {
          cachedAvailableModels = normalized;
          return normalized;
        }
      }
    } catch {
      // Fall back to local settings.json and models.json
    } finally {
      await client.close();
    }
  }

  // 3. Local fallback reading ~/.pi/agent/settings.json and models.json.
  const localModels = listLocalFallbackModels();
  if (localModels.length > 0) {
    cachedAvailableModels = localModels;
  }
  return localModels;
}

async function ensureSessionClient(nativeId) {
  if (!isValidNativeSessionId(nativeId)) {
    throw new Error("Invalid sessionId");
  }
  const st = sessionState.get(nativeId);
  if (st?.client && !st.client.closing && !st.client.exited && st.client.child.exitCode === null && st.client.child.signalCode === null) {
    return st.client;
  }

  const { binary, error } = inspectPiBinary();
  if (!binary) {
    throw new Error(
      error ||
        "pi CLI not found in PATH or ~/.local/bin. Install earendil-works/pi (https://github.com/earendil-works/pi) or set PI_BINARY to its executable path.",
    );
  }

  const cwd = st?.cwd || ".";
  let sessionFile = st?.sessionFile || null;
  if (!sessionFile) {
    const found = await findSessionRecord(nativeId);
    if (found) sessionFile = found.filePath;
  }

  const extraArgs = [];
  if (sessionFile) {
    extraArgs.push("--session", sessionFile);
  }

  const client = createPiRpcClient({
    binary,
    cwd,
    extraArgs,
    nativeId,
  });

  if (st) {
    st.client = client;
    st.appliedModel = null;
    if (sessionFile) st.sessionFile = sessionFile;
  } else {
    sessionState.set(nativeId, {
      cwd,
      model: null,
      appliedModel: null,
      sessionFile,
      client,
      activeTurn: null,
    });
  }
  return client;
}

function runPiPrompt(nativeId, text, meta) {
  if (!isValidNativeSessionId(nativeId)) {
    return Promise.reject(new Error("Invalid sessionId"));
  }
  let st = sessionState.get(nativeId);
  if (!st) {
    st = {
      cwd: ".",
      model: null,
      appliedModel: null,
      sessionFile: null,
      client: null,
      activeTurn: null,
    };
    sessionState.set(nativeId, st);
  }
  if (st.activeTurn && !st.activeTurn.settled) {
    return Promise.reject(new Error("Session already has an active prompt"));
  }

  const promptTimeoutMs = resolveTimeoutMs("PI_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS);

  return new Promise((resolve, reject) => {
    const turn = {
      resolve,
      reject,
      settled: false,
      cancelled: false,
      promptSent: false,
      retrying: false,
      emittedUsageForTurn: false,
      fallbackTimer: null,
      promptTimer: null,
      client: null,
    };

    const finishTurn = (outcome) => {
      if (turn.settled) return;
      turn.settled = true;
      if (turn.promptTimer) {
        clearTimeout(turn.promptTimer);
        turn.promptTimer = null;
      }
      if (turn.fallbackTimer) {
        clearTimeout(turn.fallbackTimer);
        turn.fallbackTimer = null;
      }
      if (turn.client && turn.client.activeTurn === turn) {
        turn.client.activeTurn = null;
      }
      if (st.activeTurn === turn) {
        st.activeTurn = null;
      }
      resolve(outcome);
    };

    const rejectTurn = (err) => {
      if (turn.settled) return;
      turn.settled = true;
      if (turn.promptTimer) {
        clearTimeout(turn.promptTimer);
        turn.promptTimer = null;
      }
      if (turn.fallbackTimer) {
        clearTimeout(turn.fallbackTimer);
        turn.fallbackTimer = null;
      }
      if (turn.client && turn.client.activeTurn === turn) {
        turn.client.activeTurn = null;
      }
      if (st.activeTurn === turn) {
        st.activeTurn = null;
      }
      reject(err);
    };

    turn.settle = finishTurn;
    turn.fail = rejectTurn;

    // Occupy the session synchronously before any async client spawn or model switch.
    st.activeTurn = turn;

    const stopTimedOutClient = () => {
      const activeClient = turn.client || st.client;
      if (
        activeClient &&
        !activeClient.exited &&
        activeClient.child.exitCode === null &&
        activeClient.child.signalCode === null &&
        turn.promptSent
      ) {
        if (turn.retrying) {
          activeClient.sendCommand("abort_retry").catch(() => {});
        }
        activeClient.sendCommand("abort").catch(() => {});
      }
      if (st.client === activeClient) st.client = null;
      if (activeClient) void activeClient.close();
    };

    turn.promptTimer = setTimeout(() => {
      if (turn.settled) return;
      stopTimedOutClient();
      rejectTurn(
        new Error(
          `Pi CLI prompt timed out after ${formatDuration(promptTimeoutMs)}. Retry the request or increase PI_PROMPT_TIMEOUT_MS.`,
        ),
      );
    }, promptTimeoutMs);

    (async () => {
      const client = await ensureSessionClient(nativeId);
      if (turn.settled) return;
      if (turn.cancelled) {
        finishTurn({ stopReason: "cancelled" });
        return;
      }

      turn.client = client;
      client.activeTurn = turn;

      const requestedModel = meta?.model || st.model || null;
      if (requestedModel && requestedModel !== st.appliedModel) {
        const target = parseModelTarget(requestedModel);
        if (target && target.modelId) {
          const setRes = await client.sendCommand("set_model", {
            provider: target.provider,
            modelId: target.modelId,
          });
          if (turn.settled) return;
          if (turn.cancelled) {
            finishTurn({ stopReason: "cancelled" });
            return;
          }
          if (setRes && setRes.success === false) {
            throw new Error(setRes.error || `Failed to set model ${requestedModel}`);
          }
          st.appliedModel = requestedModel;
        }
      }

      if (turn.settled) return;
      if (turn.cancelled) {
        finishTurn({ stopReason: "cancelled" });
        return;
      }

      turn.promptSent = true;
      const res = await client.sendCommand("prompt", { message: text });
      if (turn.settled) return;
      if (!res || res.success === false) {
        rejectTurn(new Error(res?.error || "pi prompt failed"));
        return;
      }
      // Per earendil-works/pi v1.12.0 rpc.md:
      // prompt response is only a command ack (started, queued, handled).
      const disposition = res.data?.disposition;
      if (disposition === "handled") {
        finishTurn({ stopReason: turn.cancelled ? "cancelled" : "end_turn" });
      }
    })().catch((err) => {
      if (turn.settled) return;
      stopTimedOutClient();
      if (turn.cancelled) {
        finishTurn({ stopReason: "cancelled" });
        return;
      }
      rejectTurn(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

async function handleCancel(nativeId) {
  if (!isValidNativeSessionId(nativeId)) return;
  const st = sessionState.get(nativeId);
  const turn = st?.activeTurn;
  if (!turn || turn.settled) return;
  turn.cancelled = true;
  const client = turn.client || st?.client;
  if (!client || client.exited || !turn.promptSent) return;
  if (turn.retrying) {
    try {
      await client.sendCommand("abort_retry");
    } catch {
      // Proceed to abort even if abort_retry fails or is unsupported.
    }
  }
  if (client.exited || turn.settled) return;
  try {
    await client.sendCommand("abort");
  } catch {
    // If abort RPC fails because child already exited, close handler settles the turn.
  }
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: "1.0",
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: true },
          capabilities: {
            discover: true,
            launch: true,
            resume: true,
            models: true,
            history: true,
            approvals: false,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const { binary, error } = inspectPiBinary();
        if (!binary) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error,
          });
          break;
        }
        sendResult(id, probePiBinary(binary));
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: await discoverSessions() });
        break;
      }
      case "agenthub/models": {
        const models = await listModelsViaRpcOrFallback();
        sendResult(id, { models });
        break;
      }
      case "agenthub/history": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendResult(id, { items: [] });
          break;
        }
        sendResult(id, { items: await loadHistory(nativeId) });
        break;
      }
      case "session/new": {
        const { binary, error } = inspectPiBinary();
        if (!binary) {
          sendError(
            id,
            -32000,
            error ||
              "pi CLI not found in PATH or ~/.local/bin. Install earendil-works/pi (https://github.com/earendil-works/pi) or set PI_BINARY to its executable path.",
          );
          break;
        }
        const cwd = String(params?.cwd || ".");
        const requestedModel = params?._meta?.model || null;
        const client = createPiRpcClient({ binary, cwd });
        let nativeId = crypto.randomUUID();
        let sessionFile = null;
        try {
          const stateRes = await client.sendCommand("get_state");
          if (stateRes?.success && stateRes.data) {
            if (typeof stateRes.data.sessionId === "string" && isValidNativeSessionId(stateRes.data.sessionId)) {
              nativeId = stateRes.data.sessionId;
            }
            if (typeof stateRes.data.sessionFile === "string" && stateRes.data.sessionFile) {
              sessionFile = stateRes.data.sessionFile;
            }
          }
        } catch (err) {
          void client.close();
          throw err;
        }
        client.nativeId = nativeId;
        sessionState.set(nativeId, {
          cwd,
          model: requestedModel,
          appliedModel: null,
          sessionFile,
          client,
          activeTurn: null,
        });
        sendResult(id, { sessionId: toPrefixedId(nativeId) });
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const found = await findSessionRecord(nativeId);
        const foundCwd =
          (typeof found?.parsed?.header?.cwd === "string" && found.parsed.header.cwd.trim()) ||
          (found?.groupName ? decodeEncodedCwdDirName(found.groupName) : null) ||
          null;
        const cwd = String(params?.cwd || foundCwd || ".");
        const existing = sessionState.get(nativeId);
        if (existing?.activeTurn && !existing.activeTurn.settled) {
          sendError(id, -32000, "Session already has an active prompt");
          break;
        }
        const sessionFile = found?.filePath || existing?.sessionFile || null;

        if (existing?.client && !existing.client.exited && sessionFile) {
          try {
            await existing.client.sendCommand("switch_session", { sessionPath: sessionFile });
          } catch {
            // Will reconnect with --session on next prompt if needed
          }
        }

        sessionState.set(nativeId, {
          cwd,
          model: existing?.model || null,
          appliedModel: existing?.appliedModel || null,
          sessionFile,
          client: existing?.client && !existing.client.exited ? existing.client : null,
          activeTurn: null,
        });
        sendResult(id, { sessionId: toPrefixedId(nativeId), cwd });
        break;
      }
      case "session/prompt": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const text = (Array.isArray(params?.prompt) ? params.prompt : [])
          .map((p) => (typeof p?.text === "string" ? p.text : ""))
          .filter(Boolean)
          .join("\n");
        const outcome = await runPiPrompt(nativeId, text, params?._meta || {});
        sendResult(id, outcome);
        break;
      }
      case "session/cancel": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        await handleCancel(nativeId);
        sendResult(id, { cancelled: true });
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    sendError(id, -32000, err instanceof Error ? err.message : String(err));
  }
}

let shuttingDown = false;

async function shutdownAllChildren() {
  if (shuttingDown) return;
  shuttingDown = true;
  const clients = Array.from(activeClients);
  await Promise.all(clients.map((c) => c.close()));
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  attachLfLineReader(process.stdin, (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.method === "session/cancel" && msg.id === undefined) {
      const nativeId = toNativeId(typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "");
      void handleCancel(nativeId);
      return;
    }
    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  const handleExitSignal = () => {
    void shutdownAllChildren().finally(() => {
      process.exit(0);
    });
  };

  process.stdin.on("end", handleExitSignal);
  process.on("SIGTERM", handleExitSignal);
  process.on("SIGINT", handleExitSignal);
  process.on("exit", () => {
    for (const client of activeClients) {
      if (client.child && client.child.exitCode === null && client.child.signalCode === null) {
        try {
          client.child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  });
}
