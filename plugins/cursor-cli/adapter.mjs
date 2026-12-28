import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-cursor-cli-acp";
const PLUGIN_VERSION = "1.0.1";
const SESSION_PREFIX = "cursor_";
const PROTOCOL_VERSION = 1;
const STDERR_CAPTURE_LIMIT = 4096;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const PROBE_MAX_BUFFER = 1024 * 1024;

function resolveTimeoutMs(envName, fallbackMs, env = process.env) {
  const raw = (env[envName] || "").trim();
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : fallbackMs;
}

function formatDuration(ms) {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

function createStderrCollector(limit = STDERR_CAPTURE_LIMIT) {
  let text = "";
  let bytes = 0;
  return {
    append(chunk) {
      if (bytes >= limit) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      const remaining = limit - bytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      text += slice.toString("utf8");
      bytes += slice.length;
    },
    getText() {
      return text.trim();
    },
  };
}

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
      killSignal: "SIGKILL",
      maxBuffer: PROBE_MAX_BUFFER,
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

export function inspectCursorBinary(
  env = process.env,
  platform = process.platform,
  verifyCandidate = verifyAgentCandidate,
) {
  const agentOverride = (env.CURSOR_AGENT_BINARY || "").trim();
  const cliOverride = (env.CURSOR_CLI_BINARY || "").trim();
  const overrideVar = agentOverride ? "CURSOR_AGENT_BINARY" : cliOverride ? "CURSOR_CLI_BINARY" : null;
  const override = agentOverride || cliOverride;
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error: `${overrideVar} path not found: ${override}. Update or unset ${overrideVar} to use default Cursor CLI discovery.`,
        };
      }
      const stat = fs.statSync(override);
      if (!stat.isFile()) {
        const kind = stat.isDirectory() ? "a directory" : "not a regular file";
        return {
          binary: null,
          error: `${overrideVar} must point to a file, not ${kind}: ${override}. Update or unset ${overrideVar} to use default Cursor CLI discovery.`,
        };
      }
      return { binary: override, error: null };
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err && err.code ? String(err.code) : null;
      if (code === "ENOENT") {
        return {
          binary: null,
          error: `${overrideVar} path not found: ${override}. Update or unset ${overrideVar} to use default Cursor CLI discovery.`,
        };
      }
      return {
        binary: null,
        error: `${overrideVar} cannot be accessed (${override}${code ? `, ${code}` : ""}). Update or unset ${overrideVar} and try again.`,
      };
    }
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
    if (isRegularFile(candidate)) return { binary: candidate, error: null };
  }

  const pathDirs = (env.PATH || "").split(pathDelim).filter(Boolean);
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const full = pathMod.join(dir, `cursor-agent${ext}`);
      if (isRegularFile(full)) return { binary: full, error: null };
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
      return { binary: candidate, error: null };
    }
  }

  return { binary: null, error: MISSING_CLI_HINT };
}

export function discoverCursorBinary(
  env = process.env,
  platform = process.platform,
  verifyCandidate = verifyAgentCandidate,
) {
  return inspectCursorBinary(env, platform, verifyCandidate).binary;
}

function parseFirstLine(text, maxLen = 80) {
  const first = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return first ? first.slice(0, maxLen) : null;
}

function classifyCursorProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" && "code" in err && err.code ? String(err.code) : undefined;
  if (code === "ETIMEDOUT") {
    return `Cursor CLI version probe timed out after ${formatDuration(timeoutMs)} (category=probe_timeout, code=ETIMEDOUT). Run "cursor-agent --version" locally to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Cursor CLI version probe failed (category=permission_error, code=${code}). Ensure the binary is executable (for example, chmod +x) or update CURSOR_AGENT_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Cursor CLI version probe failed (category=cli_not_found, code=ENOENT). Verify that Cursor CLI is installed properly or update CURSOR_AGENT_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Cursor CLI version probe failed (category=invalid_executable, code=ENOEXEC). Verify that CURSOR_AGENT_BINARY points to a runnable executable.";
  }
  return `Cursor CLI version probe failed (category=spawn_error${code ? `, code=${code}` : ""}). Verify that Cursor CLI is installed and CURSOR_AGENT_BINARY points to a valid executable.`;
}

function probeCursorCli() {
  const { binary: bin, error: discoverError } = inspectCursorBinary();
  if (!bin) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: discoverError || MISSING_CLI_HINT,
    };
  }

  const probeTimeoutMs = resolveTimeoutMs("CURSOR_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  const nonInteractiveEnv = { ...process.env, CI: "1", NO_COLOR: "1" };

  let versionSpec;
  try {
    versionSpec = resolveSpawnSpec(bin, ["--version"]);
  } catch {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error:
        "Cursor CLI version probe failed (category=invalid_executable). Verify CURSOR_AGENT_BINARY points to a valid executable.",
    };
  }

  const versionOut = spawnSync(versionSpec.command, versionSpec.args, {
    encoding: "utf8",
    timeout: probeTimeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: PROBE_MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
    env: nonInteractiveEnv,
    ...versionSpec.options,
  });

  if (versionOut.error) {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: classifyCursorProbeSpawnError(versionOut.error, probeTimeoutMs),
    };
  }

  if (versionOut.signal) {
    const stderrText = String(versionOut.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const exitInfo = classifyChildExit(versionOut.status, versionOut.signal, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `Cursor CLI version probe terminated by signal ${versionOut.signal} (category=${exitInfo.category}). Retry or run "cursor-agent --version" locally to inspect CLI diagnostics.`,
    };
  }

  if (versionOut.status !== 0) {
    const stderrText = String(versionOut.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const exitInfo = classifyChildExit(versionOut.status, null, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `Cursor CLI version probe exited with code ${versionOut.status ?? "unknown"} (category=${exitInfo.category}). Run "cursor-agent --version" locally to inspect CLI diagnostics.`,
    };
  }

  const version = parseFirstLine(versionOut.stdout);

  let authenticated = null;
  try {
    const statusSpec = resolveSpawnSpec(bin, ["status"]);
    const statusOut = spawnSync(statusSpec.command, statusSpec.args, {
      encoding: "utf8",
      timeout: probeTimeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: PROBE_MAX_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
      env: nonInteractiveEnv,
      ...statusSpec.options,
    });
    if (!statusOut.error && !statusOut.signal) {
      const combined = `${statusOut.stdout || ""}\n${statusOut.stderr || ""}`;
      if (/not\s+logged\s+in|unauthenticated|login\s+required|authentication\s+required/i.test(combined)) {
        authenticated = false;
      } else if (/logged\s+in|authenticated/i.test(combined) && statusOut.status === 0) {
        authenticated = true;
      }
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
let childRl = null;
let childInitialized = false;
let childInitPromise = null;
let childInitProc = null;
let childNextId = 1;
const childPending = new Map();
const hostPermissions = new Map();
const activePromptTurns = new Map();

function isChildAlive(proc = childProc) {
  return Boolean(proc && !proc.killed && proc.exitCode === null && proc.signalCode === null);
}

function writeChildStdin(proc, payload) {
  if (!isChildAlive(proc) || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
    throw new ChildRpcError(-32000, "Cursor CLI child stdin is not writable");
  }
  proc.stdin.write(JSON.stringify(payload) + "\n");
}

function clearSessionHostPermissions(nativeSessionId) {
  if (!nativeSessionId) return;
  for (const [hostReqId, entry] of hostPermissions.entries()) {
    if (entry && entry.sessionId === nativeSessionId) {
      hostPermissions.delete(hostReqId);
    }
  }
}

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

function reapStalledChild(proc, rlToClose) {
  if (childProc === proc) {
    childProc = null;
    childInitialized = false;
    hostPermissions.clear();
  }
  if (childInitProc === proc) {
    childInitPromise = null;
    childInitProc = null;
  }
  if (rlToClose) {
    try {
      rlToClose.close();
    } catch {
      // Ignore readline close errors.
    }
    if (childRl === rlToClose) {
      childRl = null;
    }
  }
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Ignore reap errors.
    }
  }
}

function ensureCursorChild() {
  if (isChildAlive(childProc)) {
    return childProc;
  }
  const { binary: bin, error: discoverError } = inspectCursorBinary();
  if (!bin) {
    throw new ChildRpcError(-32000, discoverError || MISSING_CLI_HINT);
  }
  const spec = resolveSpawnSpec(bin, ["acp"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });
  childProc = proc;
  childInitialized = false;
  childInitPromise = null;
  childInitProc = null;

  const stderrCollector = createStderrCollector(STDERR_CAPTURE_LIMIT);
  proc.stderr?.on("data", (chunk) => {
    stderrCollector.append(chunk);
  });
  proc.stdin?.on("error", () => {
    // Handled by proc error/close listeners and guarded stdin writes.
  });

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  childRl = rl;

  let closed = false;
  const failPendingForChild = (reason, data) => {
    for (const [reqId, pending] of childPending.entries()) {
      if (pending.proc !== proc) continue;
      childPending.delete(reqId);
      clearTimeout(pending.timer);
      pending.reject(new ChildRpcError(-32000, reason, data));
    }
    try {
      rl.close();
    } catch {
      // Ignore readline close errors.
    }
    if (childRl === rl) {
      childRl = null;
    }
    if (childProc === proc) {
      hostPermissions.clear();
      childProc = null;
      childInitialized = false;
    }
    if (childInitProc === proc) {
      childInitPromise = null;
      childInitProc = null;
    }
  };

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
      if (pending && pending.proc === proc) {
        childPending.delete(String(msg.id));
        clearTimeout(pending.timer);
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

    if (childProc !== proc) return;

    if (msg.method === "session/update") {
      const nextParams = msg.params && typeof msg.params === "object" ? { ...msg.params } : msg.params;
      if (nextParams && nextParams.sessionId) {
        nextParams.sessionId = toPrefixedId(String(nextParams.sessionId));
      }
      writeOut({ ...msg, params: nextParams });
      return;
    }

    if (msg.method === "session/request_permission") {
      const nativeSessionId = toNativeId(String(msg.params?.sessionId || ""));
      const hostReqId = `cursorperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      hostPermissions.set(hostReqId, { childReqId: msg.id, sessionId: nativeSessionId, proc });
      const nextParams = msg.params && typeof msg.params === "object" ? { ...msg.params } : msg.params;
      if (nextParams && nextParams.sessionId) {
        nextParams.sessionId = toPrefixedId(nativeSessionId);
      }
      writeOut({ ...msg, id: hostReqId, params: nextParams });
    }
  });

  proc.on("error", (err) => {
    if (closed) return;
    closed = true;
    const errCode =
      err && typeof err === "object" && "code" in err && err.code
        ? String(err.code)
        : "SPAWN_ERROR";
    failPendingForChild(
      `cursor-agent acp spawn failed (category=spawn_error, code=${errCode}). ${MISSING_CLI_HINT}`,
      { category: "spawn_error", code: errCode },
    );
  });

  proc.on("close", (code, signal) => {
    if (closed) return;
    closed = true;
    const exitInfo = classifyChildExit(code, signal, stderrCollector.getText());
    failPendingForChild(exitInfo.message, exitInfo.data);
  });

  return proc;
}

function childRequest(method, params) {
  const proc = ensureCursorChild();
  const id = childNextId++;
  const timeoutMs =
    method === "session/prompt"
      ? resolveTimeoutMs("CURSOR_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
      : resolveTimeoutMs("CURSOR_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = childPending.get(String(id));
      if (!pending) return;
      childPending.delete(String(id));
      if (method === "session/prompt" && params?.sessionId) {
        const nativeSessionId = toNativeId(String(params.sessionId));
        clearSessionHostPermissions(nativeSessionId);
        try {
          writeChildStdin(proc, {
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: nativeSessionId },
          });
        } catch {
          // Ignore cancel write failures on dead/unwritable child.
        }
      } else if ((method === "initialize" || !childInitialized) && childProc === proc) {
        reapStalledChild(proc, childRl);
      }
      reject(
        new ChildRpcError(
          -32000,
          `Cursor CLI request '${method}' timed out after ${formatDuration(timeoutMs)}. Run "cursor-agent status" locally to inspect CLI diagnostics and retry.`,
          { category: "timeout", method, timeoutMs },
        ),
      );
    }, timeoutMs);
    childPending.set(String(id), { resolve, reject, timer, proc });
    try {
      writeChildStdin(proc, { jsonrpc: "2.0", id, method, params });
    } catch (err) {
      childPending.delete(String(id));
      clearTimeout(timer);
      reject(
        err instanceof ChildRpcError
          ? err
          : new ChildRpcError(
              -32000,
              `Failed to send '${method}' request to Cursor CLI. Retry or restart the session.`,
            ),
      );
    }
  });
}

async function ensureChildInit() {
  const proc = ensureCursorChild();
  if (childInitialized && childInitProc === proc) return;
  if (childInitPromise && childInitProc === proc) {
    return childInitPromise;
  }
  childInitProc = proc;
  const initPromise = (async () => {
    // Never auto-invoke `authenticate` (browser login flow) in headless ACP mode.
    await childRequest("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "AgentHub", version: "2.8.0" },
      clientCapabilities: {},
    });
    if (childProc === proc) {
      childInitialized = true;
    }
  })().catch((err) => {
    if (childInitProc === proc) {
      childInitPromise = null;
      childInitProc = null;
    }
    throw err;
  });
  childInitPromise = initPromise;
  await initPromise;
}

function forwardCancel(params = {}) {
  if (!isChildAlive(childProc)) return false;
  const nextParams = {
    ...params,
    sessionId: toNativeId(String(params.sessionId || "")),
  };
  try {
    writeChildStdin(childProc, { jsonrpc: "2.0", method: "session/cancel", params: nextParams });
    return true;
  } catch {
    return false;
  }
}

function cancelSession(params = {}) {
  const nativeSessionId = toNativeId(String(params.sessionId || ""));
  clearSessionHostPermissions(nativeSessionId);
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
          try {
            await ensureChildInit();
          } catch (initErr) {
            if (turn.cancelled) {
              sendResult(id, { stopReason: "cancelled" });
              break;
            }
            throw initErr;
          }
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
      const permEntry = hostPermissions.get(String(msg.id));
      if (permEntry && isChildAlive(childProc) && permEntry.proc === childProc) {
        hostPermissions.delete(String(msg.id));
        const reply = { jsonrpc: "2.0", id: permEntry.childReqId };
        if (msg.error !== undefined) {
          reply.error = msg.error;
        } else {
          reply.result = msg.result;
        }
        try {
          writeChildStdin(childProc, reply);
        } catch {
          // Ignore reply write failures if child exited.
        }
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
    if (childProc && childProc.exitCode === null && childProc.signalCode === null) {
      try {
        childProc.kill();
      } catch {
        // Ignore cleanup errors.
      }
    }
    process.exit(0);
  });
}
