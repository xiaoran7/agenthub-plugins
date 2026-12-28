import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import {
  RpcError,
  toPrefixedId,
  toNativeId,
  isValidNativeSessionId,
  resolveSpawnSpec,
  inspectDroidBinary,
  discoverDroidBinary,
  parseBoundedTimeoutMs,
  getProbeTimeoutMs,
  getRequestTimeoutMs,
  getPromptTimeoutMs,
  mapPermissionModeToAutonomyLevel,
  mapFactoryRpcError,
  mapExitCodeToError,
  writeOut,
  sessions,
  writeDroidMessage,
  droidRequest,
  droidRespond,
  settleActiveTurn,
  handleDroidNotification,
  listModels,
  cancelSession,
} from "./support.mjs";
export {
  toPrefixedId,
  toNativeId,
  isValidNativeSessionId,
  resolveSpawnSpec,
  inspectDroidBinary,
  discoverDroidBinary,
  parseBoundedTimeoutMs,
  getProbeTimeoutMs,
  getRequestTimeoutMs,
  getPromptTimeoutMs,
  mapPermissionModeToAutonomyLevel,
  mapFactoryRpcError,
  mapExitCodeToError,
  listModelsFromSettings,
} from "./support.mjs";


const PLUGIN_NAME = "agenthub-factory-droid-acp";
const PLUGIN_VERSION = "1.0.1";
const CHILD_KILL_GRACE_MS = 200;
const activeChildren = new Set();

/**
 * LF-only line reader using StringDecoder.
 * Splits strictly on '\n' and trims a single trailing '\r', so U+2028/U+2029
 * inside JSON string payloads never split a JSON-RPC message.
 */
export function createLfLineReader(stream, onLine, onClose) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const emit = (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    onLine(line);
  };
  const onData = (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      emit(line);
      idx = buffer.indexOf("\n");
    }
  };
  const onEnd = () => {
    buffer += decoder.end();
    if (buffer.length > 0) {
      const remaining = buffer;
      buffer = "";
      emit(remaining);
    }
    if (onClose) onClose();
  };
  stream.on("data", onData);
  stream.on("end", onEnd);
  return () => {
    stream.off("data", onData);
    stream.off("end", onEnd);
  };
}

function sendResult(id, result) {
  writeOut({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  writeOut({ jsonrpc: "2.0", id, error });
}

let hostSupportsApprovals = false;
let hostPermCounter = 1;
const hostPendingPermissions = new Map();

function handleDroidPermissionRequest(session, msg) {
  const reqId = msg.id;
  const params = msg.params || {};
  const toolUse = params.toolUse && typeof params.toolUse === "object" ? params.toolUse : {};
  const toolName = String(params.toolName || toolUse.name || params.tool || "Tool");
  const rawInput = params.input || toolUse.input || {};
  const options = Array.isArray(params.options) ? params.options : [];
  const allowOption =
    options.find((o) => {
      const val = typeof o === "string" ? o : String(o?.id || o?.optionId || o?.value || "");
      return val && val !== "cancel" && !val.startsWith("reject");
    }) || "proceed_once";
  const allowOptionId =
    typeof allowOption === "string"
      ? allowOption
      : String(allowOption.id || allowOption.optionId || allowOption.value || "proceed_once");

  // In read-only mode (autonomyLevel === "off"), deny mutations immediately
  // unless the ACP host explicitly supports interactive permission approval.
  if (session.autonomyLevel === "off" && !hostSupportsApprovals) {
    droidRespond(session, reqId, {
      selectedOption: "cancel",
      reason: "user_declined",
    });
    return;
  }

  const hostReqId = `droid_perm_${hostPermCounter++}`;
  hostPendingPermissions.set(hostReqId, {
    session,
    turn: session.activeTurn,
    childReqId: reqId,
    allowOptionId,
  });

  writeOut({
    jsonrpc: "2.0",
    id: hostReqId,
    method: "session/request_permission",
    params: {
      sessionId: toPrefixedId(session.nativeId),
      toolCall: {
        toolCallId: String(params.toolUseId || toolUse.id || hostReqId),
        kind: rawInput.file_path || rawInput.path ? "edit" : "execute",
        title: String(params.reason || toolName),
        rawInput,
      },
      options: [
        { optionId: "allow_once", kind: "allow_once", name: "Allow" },
        { optionId: "reject_once", kind: "reject_once", name: "Decline" },
      ],
    },
  });
}

function isChildAlive(child) {
  return Boolean(child && child.exitCode === null && child.signalCode === null);
}

function reapChildProcess(child, { graceMs = CHILD_KILL_GRACE_MS } = {}) {
  if (!child) return Promise.resolve();
  try {
    child.stdin?.end();
  } catch {
    // ignore
  }
  if (!isChildAlive(child)) {
    activeChildren.delete(child);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let killTimer;
    let doneTimer;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(doneTimer);
      activeChildren.delete(child);
      resolve();
    };
    child.once("exit", finish);
    child.once("close", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    killTimer = setTimeout(() => {
      if (isChildAlive(child)) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }, graceMs);
    killTimer.unref?.();
    doneTimer = setTimeout(finish, graceMs + 150);
    doneTimer.unref?.();
  });
}

function terminateSessionChild(
  session,
  { graceMs = CHILD_KILL_GRACE_MS, closeGracefully = false, reasonError = null } = {},
) {
  if (!session) return Promise.resolve();
  const child = session.child;

  if (closeGracefully && child && isChildAlive(child)) {
    try {
      writeDroidMessage(session, {
        id: `close_${session.nextRpcId++}`,
        method: "droid.close_session",
        params: { sessionId: session.nativeId },
      });
    } catch {
      // ignore
    }
  }

  session.child = null;
  session.initialized = false;

  for (const [hostReqId, entry] of hostPendingPermissions) {
    if (entry.session === session) {
      hostPendingPermissions.delete(hostReqId);
    }
  }

  const pendingErr =
    reasonError || new RpcError(-32005, "Factory Droid process terminated", { category: "disconnected" });
  for (const [, pending] of session.pendingRequests) {
    clearTimeout(pending.timer);
    pending.reject(pendingErr);
  }
  session.pendingRequests.clear();

  return reapChildProcess(child, { graceMs });
}

function spawnDroidProcess(session) {
  const inspection = inspectDroidBinary();
  if (!inspection.binary) {
    throw new RpcError(-32004, inspection.error, {
      reason: inspection.reason || "binary_not_found",
    });
  }
  const binary = inspection.binary;

  const cwd = session.cwd && fs.existsSync(session.cwd) ? session.cwd : process.cwd();
  const args = [
    "exec",
    "--input-format",
    "stream-jsonrpc",
    "--output-format",
    "stream-jsonrpc",
    "--cwd",
    cwd,
  ];
  const spawnSpec = resolveSpawnSpec(binary, args);
  const child = spawn(spawnSpec.command, spawnSpec.args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    ...spawnSpec.options,
  });

  activeChildren.add(child);
  child.once("exit", () => activeChildren.delete(child));
  child.once("close", () => activeChildren.delete(child));
  child.stdin.on("error", () => {});

  session.child = child;
  session.initialized = false;

  // Drain stderr to prevent pipe backpressure without forwarding raw local diagnostics to the ACP host.
  child.stderr.resume();

  createLfLineReader(child.stdout, (line) => {
    if (session.child !== child) return;
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    // Response to an adapter->droid request
    if (msg.id !== undefined && msg.method === undefined) {
      const pending = session.pendingRequests.get(msg.id);
      if (pending) {
        session.pendingRequests.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) {
          pending.reject(mapFactoryRpcError(msg.error));
        } else {
          pending.resolve(msg.result ?? {});
        }
      }
      return;
    }

    // Bidirectional request from droid->adapter
    if (msg.id !== undefined && msg.method === "droid.request_permission") {
      if (!session.activeTurn || session.activeTurn.cancelled) {
        droidRespond(session, msg.id, { selectedOption: "cancel", reason: "user_declined" });
        return;
      }
      handleDroidPermissionRequest(session, msg);
      return;
    }

    // Notification from droid->adapter
    if (msg.method === "droid.session_notification") {
      handleDroidNotification(session, msg);
    }
  });

  child.on("error", (err) => {
    if (session.child !== child) return;
    session.child = null;
    session.initialized = false;
    const rpcErr = new RpcError(-32000, `Failed to spawn Factory Droid: ${err.message}`);
    for (const [, pending] of session.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(rpcErr);
    }
    session.pendingRequests.clear();
    settleActiveTurn(session, null, rpcErr);
  });

  child.on("close", (code, signal) => {
    if (session.child !== child) return;
    session.child = null;
    session.initialized = false;

    // Clean up any pending permissions tied to this exited session
    for (const [hostReqId, entry] of hostPendingPermissions) {
      if (entry.session === session) {
        hostPendingPermissions.delete(hostReqId);
      }
    }

    const exitErr = code === 0 && !signal ? null : mapExitCodeToError(code, signal);

    for (const [, pending] of session.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(exitErr || new RpcError(-32005, "Factory Droid process closed before responding"));
    }
    session.pendingRequests.clear();

    if (session.activeTurn) {
      if (session.activeTurn.cancelled) {
        settleActiveTurn(session, { stopReason: "cancelled" });
      } else if (code === 0 && !signal) {
        settleActiveTurn(session, { stopReason: "end_turn" });
      } else {
        settleActiveTurn(session, null, exitErr);
      }
    }
  });

  return child;
}

function createSessionState({ nativeId, cwd, model, permissionMode }) {
  return {
    nativeId,
    cwd: String(cwd || "."),
    model: model ? String(model) : null,
    permissionMode: permissionMode ? String(permissionMode) : "readOnly",
    autonomyLevel: mapPermissionModeToAutonomyLevel(permissionMode),
    child: null,
    pendingRequests: new Map(),
    activeTurn: null,
    initialized: false,
    nextRpcId: 1,
  };
}

async function ensureSessionLoaded(session) {
  if (isChildAlive(session.child)) {
    if (!session.initialized) throw new RpcError(-32006, "Factory Droid session is already loading");
    return;
  }
  const child = spawnDroidProcess(session);
  try {
    const res = await droidRequest(session, "droid.load_session", {
      sessionId: session.nativeId,
      cwd: session.cwd,
      interactionMode: "auto",
      autonomyLevel: session.autonomyLevel,
      ...(session.model ? { modelId: session.model } : {}),
    });
    if (res?.sessionId && isValidNativeSessionId(String(res.sessionId))) {
      session.nativeId = String(res.sessionId);
    }
    session.initialized = true;
  } catch (err) {
    if (session.child === child) await terminateSessionChild(session, { reasonError: err });
    throw err;
  }
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        const clientCaps = params?.clientCapabilities || {};
        if (
          clientCaps.approvals === true ||
          clientCaps.requestPermission === true ||
          params?._meta?.interactiveApprovals === true
        ) {
          hostSupportsApprovals = true;
        }
        sendResult(id, {
          protocolVersion: "1.0",
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: true },
          capabilities: {
            discover: false,
            launch: true,
            resume: true,
            models: true,
            history: false,
            approvals: true,
            images: false,
            cancel: true,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const inspection = inspectDroidBinary();
        if (!inspection.binary) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error: inspection.error,
          });
          break;
        }
        const binary = inspection.binary;
        const probeTimeoutMs = getProbeTimeoutMs();
        let probeSpec;
        try {
          probeSpec = resolveSpawnSpec(binary, ["--version"]);
        } catch {
          sendResult(id, {
            available: false,
            binary_path: binary,
            version: null,
            error: "Factory Droid CLI binary path could not be safely resolved for probing.",
          });
          break;
        }
        const out = spawnSync(probeSpec.command, probeSpec.args, {
          encoding: "utf8",
          timeout: probeTimeoutMs,
          maxBuffer: 1024 * 1024,
          killSignal: "SIGKILL",
          ...probeSpec.options,
        });
        if (out.error) {
          const code = out.error.code || "spawn_error";
          const error =
            code === "ETIMEDOUT"
              ? `Factory Droid CLI probe timed out after ${probeTimeoutMs}ms. Verify the droid binary responds to '--version'.`
              : code === "EACCES"
                ? "Factory Droid CLI binary is not executable (EACCES). Check file permissions or DROID_BINARY."
                : `Failed to execute Factory Droid CLI probe (${code}). Verify the droid binary installation.`;
          sendResult(id, {
            available: false,
            binary_path: binary,
            version: null,
            error,
          });
          break;
        }
        if (out.signal) {
          sendResult(id, {
            available: false,
            binary_path: binary,
            version: null,
            error: `Factory Droid CLI probe was terminated by signal ${out.signal}. Verify the droid binary installation.`,
          });
          break;
        }
        if (out.status !== 0) {
          sendResult(id, {
            available: false,
            binary_path: binary,
            version: null,
            error: `Factory Droid CLI probe failed with exit code ${out.status}. Run 'droid --version' to verify local CLI health.`,
          });
          break;
        }
        const firstLine = (out.stdout || "").trim().split(/\r?\n/, 1)[0].trim();
        const version = /^(?:(?:factory )?droid\s+)?v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?$/i.test(firstLine)
          ? firstLine.slice(0, 80)
          : null;
        sendResult(id, {
          available: true,
          binary_path: binary,
          version,
          error: null,
        });
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: [] });
        break;
      }
      case "agenthub/history": {
        sendResult(id, { items: [] });
        break;
      }
      case "agenthub/models": {
        const models = await listModels();
        sendResult(id, { models });
        break;
      }
      case "session/new": {
        const cwd = String(params?.cwd || ".");
        const meta = params?._meta || {};
        const provisionalId = crypto.randomUUID();
        const session = createSessionState({
          nativeId: provisionalId,
          cwd,
          model: meta.model || null,
          permissionMode: meta.permissionMode || "readOnly",
        });
        spawnDroidProcess(session);
        let res;
        try {
          res = await droidRequest(session, "droid.initialize_session", {
            cwd,
            interactionMode: "auto",
            autonomyLevel: session.autonomyLevel,
            ...(session.model ? { modelId: session.model } : {}),
          });
        } catch (err) {
          await terminateSessionChild(session, { reasonError: err });
          throw err;
        }
        const returnedId = String(res?.sessionId || res?.session?.id || provisionalId).trim();
        session.nativeId = isValidNativeSessionId(returnedId) ? returnedId : provisionalId;
        session.initialized = true;
        sessions.set(session.nativeId, session);
        sendResult(id, { sessionId: toPrefixedId(session.nativeId) });
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const meta = params?._meta || {};
        let session = sessions.get(nativeId);
        if (!session) {
          session = createSessionState({
            nativeId,
            cwd: String(params?.cwd || "."),
            model: meta.model || null,
            permissionMode: meta.permissionMode || "readOnly",
          });
          sessions.set(nativeId, session);
        } else {
          if (params?.cwd) session.cwd = String(params.cwd);
          if (meta.model) session.model = String(meta.model);
          if (meta.permissionMode) {
            session.permissionMode = String(meta.permissionMode);
            session.autonomyLevel = mapPermissionModeToAutonomyLevel(meta.permissionMode);
          }
        }
        await ensureSessionLoaded(session);
        sendResult(id, { sessionId: toPrefixedId(session.nativeId), cwd: session.cwd });
        break;
      }
      case "session/prompt": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const meta = params?._meta || {};
        let session = sessions.get(nativeId);
        if (!session) {
          session = createSessionState({
            nativeId,
            cwd: String(meta.cwd || "."),
            model: meta.model || null,
            permissionMode: meta.permissionMode || "readOnly",
          });
          sessions.set(nativeId, session);
        }
        if (meta.model) session.model = String(meta.model);
        if (meta.permissionMode) {
          session.permissionMode = String(meta.permissionMode);
          session.autonomyLevel = mapPermissionModeToAutonomyLevel(meta.permissionMode);
        }

        if (session.activeTurn) {
          sendError(id, -32006, "Another prompt is already active for this session");
          break;
        }

        const text = (Array.isArray(params?.prompt) ? params.prompt : [])
          .map((p) => (typeof p?.text === "string" ? p.text : ""))
          .filter(Boolean)
          .join("\n");

        let turn;
        const promptTimeoutMs = getPromptTimeoutMs();
        const turnPromise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (session.activeTurn === turn) {
              session.activeTurn = null;
              if (turn.timer) clearTimeout(turn.timer);
              if (turn.cancelEscalationTimer) clearTimeout(turn.cancelEscalationTimer);
              const timeoutErr = new RpcError(-32000, "Factory Droid prompt timeout");
              void terminateSessionChild(session, { reasonError: timeoutErr }).finally(() => {
                reject(timeoutErr);
              });
            }
          }, promptTimeoutMs);
          turn = {
            resolve,
            reject,
            timer,
            cancelled: false,
            dispatched: false,
            cancelEscalationTimer: null,
          };
          session.activeTurn = turn;
        });

        try {
          await ensureSessionLoaded(session);
        } catch (err) {
          if (turn.cancelled) {
            if (session.activeTurn === turn) {
              settleActiveTurn(session, { stopReason: "cancelled" });
            }
            const outcome = await turnPromise;
            sendResult(id, outcome);
            break;
          }
          if (session.activeTurn === turn) {
            settleActiveTurn(session, null, err);
          }
          await turnPromise;
          break;
        }

        if (turn.cancelled) {
          if (session.activeTurn === turn) {
            settleActiveTurn(session, { stopReason: "cancelled" });
          }
          const outcome = await turnPromise;
          sendResult(id, outcome);
          break;
        }

        turn.dispatched = true;
        try {
          await droidRequest(session, "droid.add_user_message", {
            sessionId: session.nativeId,
            text,
            ...(session.model ? { modelId: session.model } : {}),
          });
        } catch (err) {
          if (session.activeTurn === turn) {
            if (err?.data?.category === "request_timeout") {
              await terminateSessionChild(session, { reasonError: err });
            }
            if (err?.code === -32800 && turn.cancelled) {
              settleActiveTurn(session, { stopReason: "cancelled" });
            } else {
              settleActiveTurn(session, null, err);
            }
          }
        }

        const outcome = await turnPromise;
        sendResult(id, outcome);
        break;
      }
      case "session/cancel": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const cancelled = await cancelSession(nativeId, (targetSession) => {
          void terminateSessionChild(targetSession);
        });
        sendResult(id, { cancelled });
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    if (err instanceof RpcError) {
      sendError(id, err.code, err.message, err.data);
    } else {
      sendError(id, -32000, err instanceof Error ? err.message : String(err));
    }
  }
}

async function shutdownAllSessions() {
  const tasks = [];
  const unbound = new Set(activeChildren);
  for (const session of sessions.values()) {
    if (session.child) {
      unbound.delete(session.child);
      tasks.push(terminateSessionChild(session, { closeGracefully: true }));
    }
  }
  for (const child of unbound) {
    tasks.push(reapChildProcess(child));
  }
  await Promise.allSettled(tasks);
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  createLfLineReader(
    process.stdin,
    (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      // Response from ACP host to our bidirectional session/request_permission
      if (msg.id !== undefined && msg.method === undefined) {
        const pendingPerm = hostPendingPermissions.get(String(msg.id));
        if (pendingPerm) {
          hostPendingPermissions.delete(String(msg.id));
          const outcome = msg.result?.outcome || {};
          const optId = String(outcome.optionId || "");
          const allow = outcome.outcome === "selected" && optId === "allow_once" &&
            pendingPerm.session.activeTurn === pendingPerm.turn && !pendingPerm.turn.cancelled;
          if (allow) {
            droidRespond(pendingPerm.session, pendingPerm.childReqId, {
              selectedOption: pendingPerm.allowOptionId,
            });
          } else {
            droidRespond(pendingPerm.session, pendingPerm.childReqId, {
              selectedOption: "cancel",
              reason: "user_declined",
            });
          }
        }
        return;
      }

      // Notification form of session/cancel (no id)
      if (msg.method === "session/cancel" && msg.id === undefined) {
        const nativeId = toNativeId(typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "");
        if (isValidNativeSessionId(nativeId)) {
          void cancelSession(nativeId, (targetSession) => {
            void terminateSessionChild(targetSession);
          });
        }
        return;
      }

      if (msg.id !== undefined && msg.method) {
        void handleRequest(msg);
      }
    },
    () => {
      shutdownAndExit(0);
    },
  );

  let shuttingDown = false;
  function shutdownAndExit(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdownAllSessions().finally(() => {
      process.exit(exitCode);
    });
  }

  process.on("SIGINT", () => {
    shutdownAndExit(0);
  });
  process.on("SIGTERM", () => {
    shutdownAndExit(0);
  });
  process.on("exit", () => {
    for (const child of activeChildren) {
      if (isChildAlive(child)) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  });
}
