import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-factory-droid-acp";
const PLUGIN_VERSION = "1.0.0";
const FACTORY_API_VERSION = "1.0.0";
const FACTORY_PROTOCOL_VERSION = "1.509.0";
const SESSION_PREFIX = "droid_";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

class RpcError extends Error {
  constructor(code, message, data = undefined) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function factoryHomeDir() {
  const override = (process.env.FACTORY_HOME || "").trim();
  return override || path.join(homeDir(), ".factory");
}

function getCancelGraceMs() {
  const raw = Number(process.env.DROID_CANCEL_GRACE_MS);
  if (Number.isFinite(raw) && raw >= 50 && raw <= 30_000) return raw;
  return 1_500;
}

export function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`;
}

export function toNativeId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
}

export function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (nativeId === "." || nativeId === ".." || nativeId.includes("\0")) return false;
  return NATIVE_SESSION_ID_RE.test(nativeId);
}

function parseNpmCmdTarget(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, "utf8").slice(0, 8192);
    const patterns = [
      /"%(?:dp0|~dp0)%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%_basedir%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /%(?:dp0|~dp0)%[\\/]?([^\s"\r\n]+\.(?:mjs|cjs|js))/i,
    ];
    for (const re of patterns) {
      const match = re.exec(content);
      if (!match) continue;
      const rel = match[1].replace(/^[\\/]+/, "").replace(/\\/g, path.sep);
      const candidate = path.resolve(path.dirname(cmdPath), rel);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  } catch {
    // fall through to cmd shell wrapper
  }
  return null;
}

export function resolveSpawnSpec(bin, args = [], platform = process.platform) {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const jsTarget = parseNpmCmdTarget(bin);
    if (jsTarget) {
      return {
        command: process.execPath,
        args: [jsTarget, ...args],
        options: { windowsHide: true },
      };
    }
    const unsafe = /[\r\n&|<>^%!"']/;
    for (const arg of args) {
      if (unsafe.test(String(arg))) {
        throw new Error("Unsafe shell metacharacter in Windows command argument");
      }
    }
    return {
      command: bin,
      args,
      options: { shell: true, windowsHide: true },
    };
  }
  return {
    command: bin,
    args,
    options: {},
  };
}

export function discoverDroidBinary() {
  const override = (process.env.DROID_BINARY || "").trim();
  if (override) {
    try {
      return fs.existsSync(override) && fs.statSync(override).isFile() ? override : null;
    } catch {
      return null;
    }
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "droid"),
    path.join(home, ".local", "bin", "droid.exe"),
    path.join(home, ".local", "bin", "droid.cmd"),
    path.join(home, ".npm-global", "bin", "droid"),
    path.join(home, "AppData", "Roaming", "npm", "droid.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "droid"),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // ignore inaccessible candidate
    }
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `droid${ext}`);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {
        // ignore inaccessible candidate
      }
    }
  }
  return null;
}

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

export function mapPermissionModeToAutonomyLevel(permissionMode) {
  const mode = String(permissionMode || "").trim();
  switch (mode) {
    case "":
    case "default":
    case "readOnly":
    case "read_only":
    case "off":
      return "off";
    case "acceptEdits":
    case "accept_edits":
    case "low":
      return "low";
    case "bypassPermissions":
    case "bypass_permissions":
    case "medium":
      return "medium";
    case "high":
    case "bypassPermissionsHigh":
    case "full":
      return "high";
    default:
      return "off";
  }
}

export function mapFactoryRpcError(err) {
  const rawCode = typeof err?.code === "number" ? err.code : -32000;
  const rawMessage = String(err?.message || err || "Factory Droid RPC error").trim();
  switch (rawCode) {
    case -32001:
      return new RpcError(-32001, `Factory Droid authentication error: ${rawMessage}`, {
        factoryCode: -32001,
        category: "authentication",
      });
    case -32004:
      return new RpcError(-32004, `Factory Droid resource not found: ${rawMessage}`, {
        factoryCode: -32004,
        category: "not_found",
      });
    case -32005:
      return new RpcError(-32005, `Factory Droid disconnected: ${rawMessage}`, {
        factoryCode: -32005,
        category: "disconnected",
      });
    case -32006:
      return new RpcError(-32006, `Factory Droid session conflict: ${rawMessage}`, {
        factoryCode: -32006,
        category: "conflict",
      });
    case -32800:
      return new RpcError(-32800, `Factory Droid request cancelled: ${rawMessage}`, {
        factoryCode: -32800,
        category: "cancelled",
      });
    default:
      return new RpcError(rawCode, rawMessage, { factoryCode: rawCode });
  }
}

export function mapExitCodeToError(code, signal) {
  if (signal === "SIGHUP" || code === 129) {
    return new RpcError(
      -32800,
      "Factory Droid terminated by SIGHUP (exit code 129). Retry the request or check whether the local CLI session was disconnected.",
      {
        exitCode: 129,
        signal: signal || "SIGHUP",
        category: "signal_terminated",
      },
    );
  }
  if (signal === "SIGINT" || code === 130) {
    return new RpcError(
      -32800,
      "Factory Droid terminated by SIGINT (exit code 130). Retry the request if the interruption was unintended.",
      {
        exitCode: 130,
        signal: signal || "SIGINT",
        category: "signal_terminated",
      },
    );
  }
  if (signal === "SIGTERM" || code === 143) {
    return new RpcError(
      -32800,
      "Factory Droid terminated by SIGTERM (exit code 143). Retry the request if termination was unintended.",
      {
        exitCode: 143,
        signal: signal || "SIGTERM",
        category: "signal_terminated",
      },
    );
  }
  if (code === 2) {
    return new RpcError(
      -32602,
      "Factory Droid exited with invalid CLI arguments (exit code 2). Verify the installed droid CLI version and stream-jsonrpc flags.",
      {
        exitCode: 2,
        category: "invalid_arguments",
      },
    );
  }
  if (code === 1) {
    return new RpcError(
      -32000,
      "Factory Droid exited with a runtime error (exit code 1). Run 'droid --version' or check local Factory Droid CLI configuration and authentication.",
      {
        exitCode: 1,
        category: "runtime_error",
      },
    );
  }
  const signalSuffix = signal ? `, signal ${signal}` : "";
  return new RpcError(
    -32000,
    `Factory Droid exited unexpectedly (exit code ${code ?? "unknown"}${signalSuffix}). Check local Factory Droid CLI status or retry.`,
    {
      exitCode: code,
      signal: signal || null,
      category: "process_exit",
    },
  );
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function normalizeModelsList(rawList, defaultProvider = "factory-droid") {
  const seen = new Set();
  const models = [];
  const add = (entry) => {
    if (!entry) return;
    if (typeof entry === "string") {
      const clean = entry.trim();
      if (!clean || seen.has(clean.toLowerCase())) return;
      seen.add(clean.toLowerCase());
      models.push({
        id: clean,
        name: clean,
        display_name: clean,
        upstream_provider: defaultProvider,
      });
      return;
    }
    if (typeof entry === "object") {
      const id = String(entry.id || entry.modelId || entry.model || "").trim();
      if (!id || seen.has(id.toLowerCase())) return;
      seen.add(id.toLowerCase());
      const displayName = String(entry.displayName || entry.display_name || entry.name || id).trim() || id;
      const provider = String(entry.provider || entry.upstream_provider || defaultProvider).trim() || defaultProvider;
      models.push({
        id,
        name: String(entry.name || id),
        display_name: displayName,
        upstream_provider: provider,
      });
    }
  };
  if (Array.isArray(rawList)) {
    for (const item of rawList) add(item);
  }
  return models;
}

export function listModelsFromSettings() {
  const settingsPath = path.join(factoryHomeDir(), "settings.json");
  const settings = readJsonSafe(settingsPath);
  if (!settings || typeof settings !== "object") return [];
  const raw = [];
  if (typeof settings.model === "string" && settings.model.trim()) {
    raw.push(settings.model.trim());
  }
  if (Array.isArray(settings.customModels)) {
    raw.push(...settings.customModels);
  }
  return normalizeModelsList(raw, "factory-settings");
}

function writeOut(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  writeOut({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  writeOut({ jsonrpc: "2.0", id, error });
}

function sendUpdate(nativeId, update) {
  writeOut({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: toPrefixedId(nativeId), update },
  });
}

let hostSupportsApprovals = false;
let hostPermCounter = 1;
const hostPendingPermissions = new Map();
const sessions = new Map();

function writeDroidMessage(session, payload) {
  if (!session.child || session.child.killed || !session.child.stdin || session.child.stdin.destroyed) {
    throw new RpcError(-32005, "Factory Droid process is not connected", { category: "disconnected" });
  }
  const envelope = {
    jsonrpc: "2.0",
    factoryApiVersion: FACTORY_API_VERSION,
    factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
    ...payload,
  };
  session.child.stdin.write(JSON.stringify(envelope) + "\n");
}

function droidRequest(session, method, params = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const id = `req_${session.nextRpcId++}`;
    const timer = setTimeout(() => {
      session.pendingRequests.delete(id);
      reject(new RpcError(-32000, `Factory Droid RPC timeout waiting for ${method}`));
    }, timeoutMs);
    session.pendingRequests.set(id, { resolve, reject, timer, method });
    try {
      writeDroidMessage(session, { id, method, params });
    } catch (err) {
      session.pendingRequests.delete(id);
      clearTimeout(timer);
      reject(err);
    }
  });
}

function droidRespond(session, reqId, result) {
  try {
    writeDroidMessage(session, { id: reqId, result });
  } catch {
    // ignore if child already exited
  }
}

function settleActiveTurn(session, outcome, err = null) {
  const turn = session.activeTurn;
  if (!turn) return;
  session.activeTurn = null;
  if (turn.timer) clearTimeout(turn.timer);
  if (turn.cancelEscalationTimer) clearTimeout(turn.cancelEscalationTimer);
  if (err) {
    turn.reject(err);
  } else {
    turn.resolve(outcome);
  }
}

function handleDroidNotification(session, msg) {
  const params = msg.params || {};
  const notif =
    params.notification && typeof params.notification === "object"
      ? params.notification
      : params;
  const notifType = String(notif.type || notif.event || "");

  switch (notifType) {
    case "assistant_text_delta": {
      const delta = String(notif.textDelta ?? notif.delta ?? notif.text ?? "");
      if (delta) {
        sendUpdate(session.nativeId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta },
        });
      }
      break;
    }
    case "tool_progress_update": {
      const toolCallId = String(notif.toolUseId || notif.toolCallId || notif.id || "droid_tool");
      const title = String(notif.toolName || notif.name || notif.message || "Tool");
      const update = {
        sessionUpdate: "tool_call",
        toolCallId,
        kind: "execute",
        title,
      };
      if (notif.status) update.status = String(notif.status);
      sendUpdate(session.nativeId, update);
      break;
    }
    case "tool_result": {
      const toolCallId = String(notif.toolUseId || notif.toolCallId || notif.id || "droid_tool");
      const isError = Boolean(notif.isError || notif.error);
      sendUpdate(session.nativeId, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: isError ? "failed" : "completed",
      });
      break;
    }
    case "droid_working_state_changed": {
      const state = String(notif.newState || notif.state || notif.workingState || "");
      if (state === "idle" && session.activeTurn) {
        const stopReason = session.activeTurn.cancelled ? "cancelled" : "end_turn";
        settleActiveTurn(session, { stopReason });
      }
      break;
    }
    case "error": {
      const mapped = mapFactoryRpcError({
        code: typeof notif.code === "number" ? notif.code : -32000,
        message: notif.message || notif.error || "Factory Droid session error",
      });
      if (session.activeTurn) {
        if (mapped.code === -32800 && session.activeTurn.cancelled) {
          settleActiveTurn(session, { stopReason: "cancelled" });
        } else {
          settleActiveTurn(session, null, mapped);
        }
      }
      break;
    }
    default:
      break;
  }
}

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

function spawnDroidProcess(session) {
  const binary = discoverDroidBinary();
  if (!binary) {
    throw new RpcError(
      -32004,
      "Factory Droid CLI (droid) not found. Set DROID_BINARY or install droid@1.42.0 in PATH or ~/.local/bin.",
      { reason: "binary_not_found" },
    );
  }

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

  session.child = child;
  session.initialized = false;

  // Drain stderr to prevent pipe backpressure without forwarding raw local diagnostics to the ACP host.
  child.stderr.resume();

  createLfLineReader(child.stdout, (line) => {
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
      handleDroidPermissionRequest(session, msg);
      return;
    }

    // Notification from droid->adapter
    if (msg.method === "droid.session_notification") {
      handleDroidNotification(session, msg);
    }
  });

  child.on("error", (err) => {
    const rpcErr = new RpcError(-32000, `Failed to spawn Factory Droid: ${err.message}`);
    for (const [, pending] of session.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(rpcErr);
    }
    session.pendingRequests.clear();
    settleActiveTurn(session, null, rpcErr);
    if (session.child === child) session.child = null;
  });

  child.on("close", (code, signal) => {
    if (session.child === child) {
      session.child = null;
      session.initialized = false;
    }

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
  if (session.child && !session.child.killed && session.initialized) {
    return;
  }
  spawnDroidProcess(session);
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
}

async function listModels() {
  for (const session of sessions.values()) {
    if (session.child && !session.child.killed && session.initialized) {
      try {
        const res = await droidRequest(session, "droid.list_models", {}, 5_000);
        const list = Array.isArray(res?.models) ? res.models : Array.isArray(res) ? res : [];
        const normalized = normalizeModelsList(list, "factory-droid");
        if (normalized.length > 0) return normalized;
      } catch {
        // fall back to local settings.json
      }
    }
  }
  return listModelsFromSettings();
}

async function cancelSession(nativeId) {
  const session = sessions.get(nativeId);
  if (!session) return false;
  const turn = session.activeTurn;
  if (!turn) return false;

  turn.cancelled = true;

  if (!turn.dispatched) {
    settleActiveTurn(session, { stopReason: "cancelled" });
    return true;
  }

  const graceMs = getCancelGraceMs();
  if (!turn.cancelEscalationTimer) {
    turn.cancelEscalationTimer = setTimeout(() => {
      if (session.activeTurn === turn) {
        if (session.child && !session.child.killed) {
          try {
            session.child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
        settleActiveTurn(session, { stopReason: "cancelled" });
      }
    }, graceMs);
  }

  if (session.child && !session.child.killed) {
    try {
      await droidRequest(
        session,
        "droid.interrupt_session",
        { sessionId: session.nativeId, reason: "user" },
        graceMs,
      );
    } catch (err) {
      if (err?.code === -32800 && session.activeTurn === turn) {
        settleActiveTurn(session, { stopReason: "cancelled" });
      }
    }
  } else {
    settleActiveTurn(session, { stopReason: "cancelled" });
  }
  return true;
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
        const binary = discoverDroidBinary();
        let version = null;
        if (binary) {
          const probeSpec = resolveSpawnSpec(binary, ["--version"]);
          const out = spawnSync(probeSpec.command, probeSpec.args, {
            encoding: "utf8",
            timeout: 2_500,
            ...probeSpec.options,
          });
          if (out.status === 0) {
            version = (out.stdout || "").trim().slice(0, 80) || null;
          }
        }
        sendResult(id, {
          available: Boolean(binary),
          binary_path: binary,
          version,
          error: binary
            ? null
            : "Factory Droid CLI (droid) not found. Set DROID_BINARY or install droid@1.42.0 in PATH or ~/.local/bin.",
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
        const res = await droidRequest(session, "droid.initialize_session", {
          cwd,
          interactionMode: "auto",
          autonomyLevel: session.autonomyLevel,
          ...(session.model ? { modelId: session.model } : {}),
        });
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
        const turnPromise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (session.activeTurn === turn) {
              settleActiveTurn(session, null, new RpcError(-32000, "Factory Droid prompt timeout"));
            }
          }, DEFAULT_PROMPT_TIMEOUT_MS);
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
        const cancelled = await cancelSession(nativeId);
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

function shutdownAllSessions() {
  for (const session of sessions.values()) {
    if (session.child && !session.child.killed) {
      try {
        writeDroidMessage(session, {
          id: `close_${session.nextRpcId++}`,
          method: "droid.close_session",
          params: { sessionId: session.nativeId },
        });
      } catch {
        // ignore
      }
      try {
        session.child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }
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
          const allow = outcome.outcome === "selected" && !optId.startsWith("reject");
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
          void cancelSession(nativeId);
        }
        return;
      }

      if (msg.id !== undefined && msg.method) {
        void handleRequest(msg);
      }
    },
    () => {
      shutdownAllSessions();
      process.exit(0);
    },
  );
}
