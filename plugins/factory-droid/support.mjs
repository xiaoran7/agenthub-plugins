import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FACTORY_API_VERSION = "1.0.0";
const FACTORY_PROTOCOL_VERSION = "1.509.0";
const SESSION_PREFIX = "droid_";
const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const MISSING_CLI_HINT =
  "Factory Droid CLI (droid) not found. Set DROID_BINARY or install droid@1.42.0 in PATH or ~/.local/bin.";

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

export function parseBoundedTimeoutMs(envName, fallbackMs, minMs, maxMs) {
  const raw = (process.env[envName] || "").trim();
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= minMs && parsed <= maxMs) return parsed;
  return fallbackMs;
}

export function getProbeTimeoutMs() {
  return parseBoundedTimeoutMs("DROID_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS, 50, 30_000);
}

export function getRequestTimeoutMs() {
  return parseBoundedTimeoutMs("DROID_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS, 50, 300_000);
}

export function getPromptTimeoutMs() {
  return parseBoundedTimeoutMs("DROID_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS, 50, 3_600_000);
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
    for (const arg of [bin, ...args]) {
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

function isExecutableFile(candidate, platform = process.platform) {
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    return false;
  }
  if (platform !== "win32") {
    fs.accessSync(candidate, fs.constants.X_OK);
  }
  return true;
}

export function inspectDroidBinary(platform = process.platform) {
  const override = (process.env.DROID_BINARY || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          reason: "binary_not_found",
          error: `DROID_BINARY points to a path that does not exist: ${override}. Update or unset DROID_BINARY to use default Factory Droid CLI discovery.`,
        };
      }
      if (!fs.statSync(override).isFile()) {
        return {
          binary: null,
          reason: "binary_not_executable",
          error: `DROID_BINARY must point to a file, not a directory: ${override}. Update or unset DROID_BINARY to use default Factory Droid CLI discovery.`,
        };
      }
      if (platform !== "win32") {
        try {
          fs.accessSync(override, fs.constants.X_OK);
        } catch {
          return {
            binary: null,
            reason: "binary_not_executable",
            error: `DROID_BINARY is not executable: ${override}. Run chmod +x or update DROID_BINARY.`,
          };
        }
      }
      return { binary: override, reason: null, error: null };
    } catch {
      return {
        binary: null,
        reason: "binary_inaccessible",
        error: `DROID_BINARY cannot be accessed: ${override}. Update or unset DROID_BINARY and try again.`,
      };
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
      if (isExecutableFile(c, platform)) return { binary: c, reason: null, error: null };
    } catch {
      // ignore inaccessible or non-executable candidate
    }
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `droid${ext}`);
      try {
        if (isExecutableFile(full, platform)) return { binary: full, reason: null, error: null };
      } catch {
        // ignore inaccessible or non-executable candidate
      }
    }
  }
  return {
    binary: null,
    reason: "binary_not_found",
    error: MISSING_CLI_HINT,
  };
}

export function discoverDroidBinary(platform = process.platform) {
  return inspectDroidBinary(platform).binary;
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

function sendUpdate(nativeId, update) {
  writeOut({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: toPrefixedId(nativeId), update },
  });
}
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

function droidRequest(session, method, params = {}, timeoutMs = getRequestTimeoutMs()) {
  return new Promise((resolve, reject) => {
    const id = `req_${session.nextRpcId++}`;
    const timer = setTimeout(() => {
      session.pendingRequests.delete(id);
      reject(new RpcError(-32000, `Factory Droid RPC timeout waiting for ${method}`, { category: "request_timeout" }));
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
      if (!session.activeTurn || session.activeTurn.cancelled) break;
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
      if (!session.activeTurn || session.activeTurn.cancelled) break;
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
      if (!session.activeTurn || session.activeTurn.cancelled) break;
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

async function cancelSession(nativeId, onEscalate = null) {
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
        if (typeof onEscalate === "function") {
          onEscalate(session);
        } else if (session.child && !session.child.killed) {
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

export { RpcError, writeOut, sessions, writeDroidMessage, droidRequest, droidRespond, settleActiveTurn, handleDroidNotification, listModels, cancelSession };
