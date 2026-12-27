import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-cursor-cli-acp";
const PLUGIN_VERSION = "1.0.0";
const SESSION_PREFIX = "cursor_";
const PROTOCOL_VERSION = 1;

const DECLARED_CAPABILITIES = Object.freeze({
  discover: false,
  launch: true,
  resume: true,
  models: false,
  history: false,
  approvals: true,
});

const MISSING_CLI_HINT =
  "Cursor CLI (cursor-agent) not found. Install from https://cursor.com/install or set CURSOR_AGENT_BINARY.";

const AUTH_ACTION_HINT = 'Run "cursor-agent login" or set CURSOR_API_KEY in the environment.';

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`;
}

function toNativeId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
}

function isRegularFile(filePath) {
  try {
    return Boolean(filePath) && fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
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
      if (isRegularFile(candidate)) {
        return candidate;
      }
    }
  } catch {
    // Fall through to cmd.exe wrapper.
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
    if (unsafe.test(String(bin))) {
      throw new Error("Unsafe shell metacharacter in Windows command path");
    }
    for (const arg of args) {
      if (unsafe.test(String(arg))) {
        throw new Error("Unsafe shell metacharacter in Windows command argument");
      }
    }
    return {
      command: "cmd.exe",
      args: ["/d", "/s", "/c", bin, ...args],
      options: { windowsHide: true },
    };
  }
  return {
    command: bin,
    args,
    options: {},
  };
}

function verifyAgentCandidate(candidatePath, platform = process.platform, env = process.env) {
  try {
    const real = fs.realpathSync(candidatePath);
    if (/cursor-agent/i.test(real)) {
      return true;
    }
  } catch {
    // Ignore realpath failure and fall back to --help inspection.
  }

  try {
    const spec = resolveSpawnSpec(candidatePath, ["--help"], platform);
    const out = spawnSync(spec.command, spec.args, {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...env, CI: "1", NO_COLOR: "1" },
      ...spec.options,
    });
    const combined = `${out.stdout || ""}\n${out.stderr || ""}`;
    return /\bcursor\b/i.test(combined);
  } catch {
    return false;
  }
}

export function discoverCursorBinary(
  env = process.env,
  platform = process.platform,
  verifyCandidate = verifyAgentCandidate,
) {
  const override = (env.CURSOR_AGENT_BINARY || env.CURSOR_CLI_BINARY || "").trim();
  if (override) {
    return isRegularFile(override) ? override : null;
  }

  const home = env.USERPROFILE || env.HOME || os.homedir();
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const pathDelim = platform === "win32" ? ";" : ":";
  const exts = platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];

  const primaryCandidates = [];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || pathMod.join(home, "AppData", "Local");
    primaryCandidates.push(
      pathMod.join(localAppData, "cursor-agent", "cursor-agent.cmd"),
      pathMod.join(localAppData, "cursor-agent", "cursor-agent.exe"),
      pathMod.join(home, ".local", "bin", "cursor-agent.cmd"),
      pathMod.join(home, ".local", "bin", "cursor-agent.exe"),
    );
  } else {
    primaryCandidates.push(
      pathMod.join(home, ".local", "bin", "cursor-agent"),
      pathMod.join(home, ".local", "share", "cursor-agent", "cursor-agent"),
      pathMod.join(home, ".local", "share", "cursor-agent"),
    );
  }

  for (const candidate of primaryCandidates) {
    if (isRegularFile(candidate)) return candidate;
  }

  const pathDirs = (env.PATH || "").split(pathDelim).filter(Boolean);
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const full = pathMod.join(dir, `cursor-agent${ext}`);
      if (isRegularFile(full)) return full;
    }
  }

  // Verified fallback to `agent` only after confirming it belongs to Cursor CLI.
  const fallbackCandidates = [];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || pathMod.join(home, "AppData", "Local");
    fallbackCandidates.push(
      pathMod.join(localAppData, "cursor-agent", "agent.cmd"),
      pathMod.join(localAppData, "cursor-agent", "agent.exe"),
    );
  } else {
    fallbackCandidates.push(pathMod.join(home, ".local", "bin", "agent"));
  }
  for (const dir of pathDirs) {
    for (const ext of exts) {
      fallbackCandidates.push(pathMod.join(dir, `agent${ext}`));
    }
  }

  const seenFallback = new Set();
  for (const candidate of fallbackCandidates) {
    if (seenFallback.has(candidate)) continue;
    seenFallback.add(candidate);
    if (!isRegularFile(candidate)) continue;
    if (verifyCandidate(candidate, platform, env)) {
      return candidate;
    }
  }

  return null;
}

function parseFirstLine(text, maxLen = 80) {
  const first = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return first ? first.slice(0, maxLen) : null;
}

function probeCursorCli() {
  const bin = discoverCursorBinary();
  if (!bin) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: MISSING_CLI_HINT,
    };
  }

  const nonInteractiveEnv = { ...process.env, CI: "1", NO_COLOR: "1" };
  let version = null;
  try {
    const versionSpec = resolveSpawnSpec(bin, ["--version"]);
    const out = spawnSync(versionSpec.command, versionSpec.args, {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "pipe"],
      env: nonInteractiveEnv,
      ...versionSpec.options,
    });
    if (out.status === 0) {
      version = parseFirstLine(out.stdout || out.stderr);
    }
  } catch {
    // Keep version null if --version fails.
  }

  let authenticated = null;
  try {
    const statusSpec = resolveSpawnSpec(bin, ["status"]);
    const out = spawnSync(statusSpec.command, statusSpec.args, {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "pipe"],
      env: nonInteractiveEnv,
      ...statusSpec.options,
    });
    const combined = `${out.stdout || ""}\n${out.stderr || ""}`;
    if (/not\s+logged\s+in|unauthenticated|login\s+required|authentication\s+required/i.test(combined)) {
      authenticated = false;
    } else if (/logged\s+in|authenticated/i.test(combined) && out.status === 0) {
      authenticated = true;
    }
  } catch {
    // Non-blocking status check is best-effort.
  }

  const result = {
    available: true,
    binary_path: bin,
    version,
    error: null,
  };
  if (authenticated !== null) {
    result.authenticated = authenticated;
  }
  return result;
}

class ChildRpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = "ChildRpcError";
    this.code = typeof code === "number" ? code : -32000;
    this.data = data;
  }
}

function formatRpcError(err) {
  const code = err instanceof ChildRpcError ? err.code : -32000;
  const rawMessage = err instanceof Error ? err.message : String(err);
  const data = err instanceof ChildRpcError ? err.data : undefined;

  const isAuthError =
    code === -32000 &&
    (/auth|login|unauthenticated|credential|api[_ ]?key/i.test(rawMessage) ||
      Boolean(data && typeof data === "object" && Array.isArray(data.authMethods)));

  let message = rawMessage || "cursor_cli_acp_error";
  if (isAuthError && !/cursor-agent login/i.test(message) && !/CURSOR_API_KEY/.test(message)) {
    message = `${message}. ${AUTH_ACTION_HINT}`;
  }

  return { code, message, data };
}

function writeOut(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  writeOut({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) {
    error.data = data;
  }
  writeOut({ jsonrpc: "2.0", id, error });
}

let childProc = null;
let childInitialized = false;
let childInitPromise = null;
let childNextId = 1;
const childPending = new Map();
const hostPermissions = new Map();
const activePromptTurns = new Map();

function registerPromptTurn(nativeSessionId) {
  const turn = {
    sessionId: nativeSessionId,
    cancelled: false,
    dispatched: false,
  };
  let turns = activePromptTurns.get(nativeSessionId);
  if (!turns) {
    turns = new Set();
    activePromptTurns.set(nativeSessionId, turns);
  }
  turns.add(turn);
  return turn;
}

function unregisterPromptTurn(nativeSessionId, turn) {
  const turns = activePromptTurns.get(nativeSessionId);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    activePromptTurns.delete(nativeSessionId);
  }
}

export function classifyChildExit(code, signal, stderrText = "") {
  const text = String(stderrText || "");
  const exitCode = typeof code === "number" ? code : null;
  const exitSignal = signal ? String(signal) : null;

  let category = "process_error";
  let hint = 'Run "cursor-agent status" locally to inspect CLI diagnostics and retry.';

  if (
    /not\s+logged\s+in|unauthenticated|authentication\s+required|login\s+required|invalid\s+api[_ ]?key|missing\s+api[_ ]?key|unauthorized/i.test(
      text,
    )
  ) {
    category = "auth_required";
    hint = AUTH_ACTION_HINT;
  } else if (exitCode === 127 || /command\s+not\s+found|\benoent\b/i.test(text)) {
    category = "cli_not_found";
    hint = MISSING_CLI_HINT;
  } else if (exitSignal) {
    category = "terminated_by_signal";
    hint = 'Retry the request or run "cursor-agent status" locally to check CLI diagnostics.';
  } else if (exitCode === 0) {
    category = "unexpected_exit";
    hint = 'Retry the request or verify "cursor-agent acp" support locally.';
  }

  const message = `cursor-agent acp exited (category=${category}, code=${exitCode ?? "null"}, signal=${exitSignal ?? "null"}). ${hint}`;
  return {
    category,
    exitCode,
    signal: exitSignal,
    message,
    data: {
      category,
      exitCode,
      signal: exitSignal,
    },
  };
}

function resetChildState(reason, data) {
  for (const [, pending] of childPending.entries()) {
    pending.reject(new ChildRpcError(-32000, reason, data));
  }
  childPending.clear();
  hostPermissions.clear();
  childProc = null;
  childInitialized = false;
  childInitPromise = null;
}

function ensureCursorChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverCursorBinary();
  if (!bin) {
    throw new ChildRpcError(-32000, MISSING_CLI_HINT);
  }
  const spec = resolveSpawnSpec(bin, ["acp"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });
  childProc = proc;
  childInitialized = false;
  childInitPromise = null;

  let stderrTail = "";
  proc.stderr?.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2048);
  });

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const pending = childPending.get(String(msg.id));
      if (pending) {
        childPending.delete(String(msg.id));
        if (msg.error) {
          pending.reject(
            new ChildRpcError(
              msg.error.code,
              msg.error.message || "cursor_acp_error",
              msg.error.data,
            ),
          );
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }

    if (msg.method === "session/update") {
      const nextParams = msg.params && typeof msg.params === "object" ? { ...msg.params } : msg.params;
      if (nextParams && nextParams.sessionId) {
        nextParams.sessionId = toPrefixedId(String(nextParams.sessionId));
      }
      writeOut({ ...msg, params: nextParams });
      return;
    }

    if (msg.method === "session/request_permission") {
      const hostReqId = `cursorperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      hostPermissions.set(hostReqId, msg.id);
      const nextParams = msg.params && typeof msg.params === "object" ? { ...msg.params } : msg.params;
      if (nextParams && nextParams.sessionId) {
        nextParams.sessionId = toPrefixedId(String(nextParams.sessionId));
      }
      writeOut({ ...msg, id: hostReqId, params: nextParams });
    }
  });

  proc.on("error", (err) => {
    if (childProc === proc) {
      const errCode =
        err && typeof err === "object" && "code" in err && err.code
          ? String(err.code)
          : "SPAWN_ERROR";
      resetChildState(
        `cursor-agent acp spawn failed (category=spawn_error, code=${errCode}). ${MISSING_CLI_HINT}`,
        { category: "spawn_error", code: errCode },
      );
    }
  });

  proc.on("close", (code, signal) => {
    if (childProc === proc) {
      const exitInfo = classifyChildExit(code, signal, stderrTail);
      resetChildState(exitInfo.message, exitInfo.data);
    }
  });

  return proc;
}

function childRequest(method, params) {
  const proc = ensureCursorChild();
  const id = childNextId++;
  return new Promise((resolve, reject) => {
    childPending.set(String(id), { resolve, reject });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function ensureChildInit() {
  ensureCursorChild();
  if (childInitialized) return;
  if (!childInitPromise) {
    childInitPromise = (async () => {
      // Never auto-invoke `authenticate` (browser login flow) in headless ACP mode.
      await childRequest("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "AgentHub", version: "2.8.0" },
        clientCapabilities: {},
      });
      childInitialized = true;
    })().catch((err) => {
      childInitPromise = null;
      throw err;
    });
  }
  await childInitPromise;
}

function forwardCancel(params = {}) {
  if (!childProc || childProc.killed || childProc.exitCode !== null) return false;
  const nextParams = {
    ...params,
    sessionId: toNativeId(String(params.sessionId || "")),
  };
  childProc.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n",
  );
  return true;
}

function cancelSession(params = {}) {
  const nativeSessionId = toNativeId(String(params.sessionId || ""));
  const turns = activePromptTurns.get(nativeSessionId);
  let cancelledPending = false;
  let hasDispatched = false;

  if (turns && turns.size > 0) {
    for (const turn of turns) {
      turn.cancelled = true;
      if (turn.dispatched) {
        hasDispatched = true;
      } else {
        cancelledPending = true;
      }
    }
  }

  if (cancelledPending && !hasDispatched) {
    return true;
  }

  return forwardCancel(params);
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: true },
          capabilities: { ...DECLARED_CAPABILITIES },
        });
        break;
      }
      case "agenthub/probe": {
        sendResult(id, probeCursorCli());
        break;
      }
      case "session/new": {
        await ensureChildInit();
        const nextParams = {
          ...params,
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/new", nextParams);
        const sid = res?.sessionId ? toPrefixedId(String(res.sessionId)) : "";
        sendResult(id, { ...(res || {}), sessionId: sid });
        break;
      }
      case "session/load": {
        await ensureChildInit();
        const nativeSessionId = toNativeId(String(params.sessionId || ""));
        const nextParams = {
          ...params,
          sessionId: nativeSessionId,
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/load", nextParams);
        const sid = toPrefixedId(String(res?.sessionId || nativeSessionId));
        sendResult(id, { ...(res || {}), sessionId: sid });
        break;
      }
      case "session/prompt": {
        const nativeSessionId = toNativeId(String(params.sessionId || ""));
        const turn = registerPromptTurn(nativeSessionId);
        try {
          await ensureChildInit();
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          turn.dispatched = true;
          const nextParams = {
            ...params,
            sessionId: nativeSessionId,
          };
          const res = await childRequest("session/prompt", nextParams);
          sendResult(id, res);
        } finally {
          unregisterPromptTurn(nativeSessionId, turn);
        }
        break;
      }
      case "session/cancel": {
        const cancelled = cancelSession(params);
        sendResult(id, { cancelled });
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const formatted = formatRpcError(err);
    sendError(id, formatted.code, formatted.message, formatted.data);
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const childReqId = hostPermissions.get(String(msg.id));
      if (childReqId !== undefined && childProc && !childProc.killed && childProc.exitCode === null) {
        hostPermissions.delete(String(msg.id));
        const reply = { jsonrpc: "2.0", id: childReqId };
        if (msg.error !== undefined) {
          reply.error = msg.error;
        } else {
          reply.result = msg.result;
        }
        childProc.stdin.write(JSON.stringify(reply) + "\n");
      }
      return;
    }

    if (msg.method === "session/cancel" && msg.id === undefined) {
      cancelSession(msg.params || {});
      return;
    }

    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  rl.on("close", () => {
    if (childProc && !childProc.killed) {
      try {
        childProc.kill();
      } catch {
        // Ignore cleanup errors.
      }
    }
    process.exit(0);
  });
}
