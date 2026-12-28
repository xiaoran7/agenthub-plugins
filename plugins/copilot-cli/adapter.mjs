import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-copilot-cli-acp";
const PLUGIN_VERSION = "1.0.1";
const ACP_PROTOCOL_VERSION = 1;
const SESSION_PREFIX = "copilot_";
const MAX_STDERR_BYTES = 4096;
const MAX_VERSION_BUFFER_BYTES = 1024 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const DEFAULT_KILL_GRACE_MS = 500;

function resolveTimeoutMs(envName, fallbackMs, env = process.env) {
  const raw = String(env?.[envName] || "").trim();
  if (!/^\d+$/.test(raw)) return fallbackMs;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_TIMEOUT_MS
    ? parsed
    : fallbackMs;
}

function formatDuration(ms) {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

const CAPABILITIES = Object.freeze({
  discover: false,
  launch: true,
  resume: false,
  models: false,
  history: false,
  approvals: true,
});

function toPrefixedId(id) {
  if (!id) return "";
  const str = String(id);
  return str.startsWith(SESSION_PREFIX) ? str : `${SESSION_PREFIX}${str}`;
}

function toNativeId(id) {
  if (!id) return "";
  const str = String(id);
  return str.startsWith(SESSION_PREFIX) ? str.slice(SESSION_PREFIX.length) : str;
}

function childEnv(baseEnv = process.env) {
  return {
    ...baseEnv,
    COPILOT_AUTO_UPDATE: "false",
  };
}

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath, platform = process.platform) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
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
    options: platform === "win32" ? { windowsHide: true } : {},
  };
}

function inspectOverridePath(overridePath, platform = process.platform) {
  try {
    if (!fs.existsSync(overridePath)) {
      return {
        binary: null,
        error: `COPILOT_CLI_BIN points to a path that does not exist: ${overridePath}. Update or unset COPILOT_CLI_BIN, install \`@github/copilot\`, and run \`copilot login\`.`,
      };
    }
    const stat = fs.statSync(overridePath);
    if (!stat.isFile()) {
      return {
        binary: null,
        error: `COPILOT_CLI_BIN must point to a file, not a directory: ${overridePath}. Update or unset COPILOT_CLI_BIN to use default copilot discovery.`,
      };
    }
    if (platform !== "win32") {
      try {
        fs.accessSync(overridePath, fs.constants.X_OK);
      } catch (accessErr) {
        const code =
          accessErr && typeof accessErr === "object" && "code" in accessErr && accessErr.code
            ? String(accessErr.code)
            : "EACCES";
        return {
          binary: null,
          error: `COPILOT_CLI_BIN points to a non-executable file (permission error: ${code}): ${overridePath}. Ensure the binary is executable (for example, chmod +x) or update or unset COPILOT_CLI_BIN.`,
        };
      }
    }
    return { binary: overridePath, error: null };
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err && err.code
        ? String(err.code)
        : "unknown";
    return {
      binary: null,
      error: `COPILOT_CLI_BIN cannot be accessed (${code}): ${overridePath}. Update or unset COPILOT_CLI_BIN and try again.`,
    };
  }
}

export function inspectCopilotBinary(env = process.env, platform = process.platform) {
  const override = String(env?.COPILOT_CLI_BIN || "").trim();
  if (override) {
    return inspectOverridePath(override, platform);
  }

  const pathEnv = String(env?.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `copilot${ext}`);
      if (isExecutableFile(full, platform)) return { binary: full, error: null };
    }
  }

  const home = String(env?.USERPROFILE || env?.HOME || os.homedir() || "").trim();
  if (home) {
    const candidates =
      platform === "win32"
        ? [
            path.join(home, "AppData", "Roaming", "npm", "copilot.cmd"),
            path.join(home, ".local", "bin", "copilot.exe"),
            path.join(home, ".local", "bin", "copilot"),
          ]
        : [
            path.join(home, ".local", "bin", "copilot"),
            path.join(home, ".local", "bin", "copilot.exe"),
            path.join(home, "AppData", "Roaming", "npm", "copilot.cmd"),
          ];
    for (const candidate of candidates) {
      if (isExecutableFile(candidate, platform)) return { binary: candidate, error: null };
    }
  }

  return {
    binary: null,
    error: missingBinaryDiagnostic(),
  };
}

export function discoverCopilotBinary(env = process.env, platform = process.platform) {
  return inspectCopilotBinary(env, platform).binary;
}

function isAuthError(code, message) {
  const text = String(message || "");
  if (code === -32000 && /auth|login|sign\s*in|credential|token|unauthorized/i.test(text)) {
    return true;
  }
  return /authentication required|not authenticated|unauthenticated|login required|run [`']?copilot login[`']?/i.test(
    text,
  );
}

export function formatAuthDiagnostic(rawMessage) {
  const detail = String(rawMessage || "").trim();
  const base =
    "GitHub Copilot CLI authentication required. Run `copilot login` in your terminal to sign in, then retry.";
  if (!detail || /copilot login/i.test(detail)) {
    return detail || base;
  }
  return `${base} (${detail})`;
}

function isStdioFlagRejected(stderrText, errorMessage) {
  const combined = `${stderrText || ""}\n${errorMessage || ""}`;
  return /--stdio/i.test(combined) && /(unknown|unrecognized|invalid|unexpected)\s+(option|flag|argument)/i.test(combined);
}

function missingBinaryDiagnostic() {
  return "GitHub Copilot CLI (`copilot`) was not found via COPILOT_CLI_BIN, PATH, or default install locations. Install `@github/copilot` and run `copilot login`.";
}

function createStderrCollector(limit = MAX_STDERR_BYTES) {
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

function classifyCopilotExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run `copilot --version` in a terminal to check your installation.",
    };
  }
  const text = String(stderrText || "");
  if (
    /\b(unauthenticated|unauthorized|auth(?:entication|orization)?\s*(?:required|failed|error|expired)|invalid\s+(?:token|credentials?|api[\s_-]?key)|please\s+(?:sign\s*in|log\s*in|login|authenticate)|not\s+(?:logged|signed)\s+in|copilot\s+login|401)\b/i.test(
      text,
    )
  ) {
    return {
      category: "authentication error",
      hint: "Run `copilot login` in your terminal to sign in, then retry.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run `copilot --version` in a terminal to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found|shared\s+libraries)\b/i.test(
      text,
    )
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that `@github/copilot` is installed properly or update COPILOT_CLI_BIN.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run `copilot --version` in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run `copilot --version` in a terminal to inspect local diagnostics and check your installation or authentication.",
  };
}

function formatCopilotExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyCopilotExitDiagnostics(code, signal, stderrText);
  return createRpcError(-32000, `GitHub Copilot CLI ACP process ${status} (${category}). ${hint}`);
}

function formatCopilotSpawnError(err) {
  const code = err && typeof err === "object" && "code" in err && err.code ? String(err.code) : "";
  if (code === "EACCES" || code === "EPERM") {
    return createRpcError(
      -32000,
      `Failed to launch GitHub Copilot CLI (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update COPILOT_CLI_BIN.`,
    );
  }
  if (code === "ENOENT") {
    return createRpcError(
      -32000,
      "Failed to launch GitHub Copilot CLI (missing binary or dependency: ENOENT). Verify that `@github/copilot` is installed properly or update COPILOT_CLI_BIN.",
    );
  }
  if (code === "ENOEXEC") {
    return createRpcError(
      -32000,
      "Failed to launch GitHub Copilot CLI (invalid executable: ENOEXEC). Verify that COPILOT_CLI_BIN points to a runnable executable.",
    );
  }
  return createRpcError(
    -32000,
    `Failed to launch GitHub Copilot CLI (spawn error${code ? `: ${code}` : ""}). Verify that \`@github/copilot\` is installed and COPILOT_CLI_BIN points to a valid executable.`,
  );
}

function classifyCopilotProbeSpawnError(err, timeoutMs, label = "version probe") {
  const code = err && typeof err === "object" && "code" in err && err.code ? String(err.code) : "";
  if (code === "ETIMEDOUT") {
    return `GitHub Copilot CLI ${label} timed out after ${formatDuration(timeoutMs)} (probe timeout). Run \`copilot --version\` in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `GitHub Copilot CLI ${label} failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update COPILOT_CLI_BIN.`;
  }
  if (code === "ENOENT") {
    return `GitHub Copilot CLI ${label} failed (missing binary or dependency: ENOENT). Verify that \`@github/copilot\` is installed properly or update COPILOT_CLI_BIN.`;
  }
  if (code === "ENOEXEC") {
    return `GitHub Copilot CLI ${label} failed (invalid executable: ENOEXEC). Verify that COPILOT_CLI_BIN points to a runnable executable.`;
  }
  return `GitHub Copilot CLI ${label} failed (spawn error${code ? `: ${code}` : ""}). Verify that \`@github/copilot\` is installed and COPILOT_CLI_BIN points to a valid executable.`;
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

function createRpcError(code, message, data) {
  const err = new Error(message || "copilot_acp_error");
  err.code = typeof code === "number" ? code : -32000;
  if (data !== undefined) err.data = data;
  return err;
}

let activeChild = null;
let initPromise = null;
let childNextId = 1;
const sessionMap = new Map();
const activeTurns = new Map();

function resolveSessionIds(rawSessionId) {
  const rawSid = String(rawSessionId || "");
  const nativeSid = sessionMap.get(rawSid) || toNativeId(rawSid);
  const sessionKey = nativeSid ? toPrefixedId(nativeSid) : rawSid;
  return { rawSid, nativeSid, sessionKey };
}

function registerTurn(sessionKey, turn) {
  let turns = activeTurns.get(sessionKey);
  if (!turns) {
    turns = new Set();
    activeTurns.set(sessionKey, turns);
  }
  turns.add(turn);
}

function unregisterTurn(sessionKey, turn) {
  const turns = activeTurns.get(sessionKey);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    activeTurns.delete(sessionKey);
  }
}

function isInstanceAlive(instance) {
  return Boolean(
    instance &&
      instance.proc &&
      !instance.proc.killed &&
      instance.proc.exitCode === null &&
      instance.proc.signalCode === null,
  );
}

function isInstanceReady(instance) {
  return Boolean(isInstanceAlive(instance) && instance.initialized);
}

function writeChildStdin(instance, payload) {
  if (
    !isInstanceAlive(instance) ||
    !instance.proc.stdin ||
    instance.proc.stdin.destroyed ||
    !instance.proc.stdin.writable
  ) {
    throw createRpcError(-32000, "GitHub Copilot CLI child stdin is not writable");
  }
  instance.proc.stdin.write(JSON.stringify(payload) + "\n");
}

function clearSessionPermissions(instance, sessionKey) {
  if (!instance || !sessionKey) return;
  for (const [hostReqId, entry] of instance.permissions.entries()) {
    if (entry && entry.sessionKey === sessionKey) {
      instance.permissions.delete(hostReqId);
    }
  }
}

function detachChildInstance(instance) {
  if (activeChild === instance) {
    activeChild = null;
  }
  if (instance) {
    instance.initialized = false;
    instance.permissions.clear();
  }
}

function rejectInstancePending(instance, err) {
  if (!instance) return;
  for (const [, p] of instance.pending.entries()) {
    p.reject(err);
  }
  instance.pending.clear();
}

function forceKillChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill("SIGKILL");
  } catch {
    // ignore
  }
}

function terminateChildProcess(proc, { graceMs = DEFAULT_KILL_GRACE_MS, immediate = false } = {}) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    if (proc.stdin && !proc.stdin.destroyed) {
      proc.stdin.end();
    }
  } catch {
    // ignore
  }
  if (immediate) {
    forceKillChild(proc);
    return;
  }
  try {
    proc.kill("SIGTERM");
  } catch {
    // ignore
  }
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const killTimer = setTimeout(() => {
    forceKillChild(proc);
  }, graceMs);
  killTimer.unref?.();
  const clearKillTimer = () => clearTimeout(killTimer);
  proc.once("exit", clearKillTimer);
  proc.once("error", clearKillTimer);
}

function recycleChildInstance(instance, err, { immediate = false } = {}) {
  if (!instance) return;
  detachChildInstance(instance);
  if (err) {
    rejectInstancePending(instance, err);
  }
  try {
    instance.rl?.close();
  } catch {
    // ignore
  }
  terminateChildProcess(instance.proc, { immediate });
}

let shutdownPromise = null;
async function shutdownAndExit(exitCode = 0) {
  if (shutdownPromise) {
    await shutdownPromise;
    process.exit(exitCode);
    return;
  }
  shutdownPromise = (async () => {
    const instance = activeChild;
    if (!instance) return;
    detachChildInstance(instance);
    rejectInstancePending(instance, createRpcError(-32000, "GitHub Copilot CLI adapter shutting down"));
    try {
      instance.rl?.close();
    } catch {
      // ignore
    }
    const proc = instance.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.end();
      }
    } catch {
      // ignore
    }
    const waitExit = new Promise((resolve) => {
      proc.once("exit", () => resolve(true));
      proc.once("error", () => resolve(true));
    });
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    let graceTimer;
    const exitedInGrace = await Promise.race([
      waitExit,
      new Promise((resolve) => {
        graceTimer = setTimeout(() => resolve(false), DEFAULT_KILL_GRACE_MS);
      }),
    ]);
    if (graceTimer) clearTimeout(graceTimer);
    if (!exitedInGrace && proc.exitCode === null && proc.signalCode === null) {
      forceKillChild(proc);
      let killTimer;
      await Promise.race([
        waitExit,
        new Promise((resolve) => {
          killTimer = setTimeout(() => resolve(false), 200);
        }),
      ]);
      if (killTimer) clearTimeout(killTimer);
    }
  })();
  await shutdownPromise;
  process.exit(exitCode);
}

function spawnCopilotChild(bin, acpArgs) {
  const spec = resolveSpawnSpec(bin, acpArgs);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: childEnv(),
    ...spec.options,
  });

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const stderrCollector = createStderrCollector(MAX_STDERR_BYTES);
  const instance = {
    proc,
    rl,
    acpArgs: [...acpArgs],
    initialized: false,
    closed: false,
    stderrCollector,
    pending: new Map(),
    permissions: new Map(),
  };

  activeChild = instance;

  if (proc.stdin) {
    proc.stdin.on("error", () => {
      // ignore broken pipe errors when child exits early
    });
  }

  if (proc.stderr) {
    proc.stderr.on("data", (chunk) => {
      stderrCollector.append(chunk);
    });
  }

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && msg.method === undefined) {
      const p = instance.pending.get(String(msg.id));
      if (p) {
        instance.pending.delete(String(msg.id));
        if (msg.error) {
          p.reject(createRpcError(msg.error.code, msg.error.message, msg.error.data));
        } else {
          p.resolve(msg.result ?? null);
        }
      }
      return;
    }

    if (activeChild !== instance) return;

    if (msg.method === "session/update" && msg.params?.sessionId) {
      msg.params.sessionId = toPrefixedId(msg.params.sessionId);
      writeOut(msg);
      return;
    }

    if (msg.method === "session/request_permission" && hasId) {
      const hostReqId = `copilotperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const nextParams = msg.params ? { ...msg.params } : {};
      let sessionKey = "";
      if (nextParams.sessionId) {
        sessionKey = toPrefixedId(nextParams.sessionId);
        nextParams.sessionId = sessionKey;
      }
      instance.permissions.set(hostReqId, { childReqId: msg.id, sessionKey });
      writeOut({ ...msg, id: hostReqId, params: nextParams });
    }
  });

  const settleInstanceClose = (err) => {
    if (instance.closed) return;
    instance.closed = true;
    rejectInstancePending(instance, err);
    detachChildInstance(instance);
    try {
      rl.close();
    } catch {
      // ignore
    }
  };

  proc.on("error", (err) => {
    settleInstanceClose(formatCopilotSpawnError(err));
  });

  proc.on("exit", (code, signal) => {
    settleInstanceClose(formatCopilotExitError(code, signal, stderrCollector.getText()));
  });

  proc.on("close", () => {
    try {
      rl.close();
    } catch {
      // ignore
    }
  });

  return instance;
}

function childRequest(instance, method, params, timeoutMs = 0) {
  if (!isInstanceAlive(instance)) {
    return Promise.reject(createRpcError(-32000, "GitHub Copilot CLI ACP process is not running"));
  }
  const id = childNextId++;
  return new Promise((resolve, reject) => {
    let timer = null;
    const wrappedResolve = (val) => {
      if (timer) clearTimeout(timer);
      resolve(val);
    };
    const wrappedReject = (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        instance.pending.delete(String(id));
        wrappedReject(
          createRpcError(
            -32000,
            `Timed out waiting for Copilot CLI response to ${method} after ${formatDuration(timeoutMs)}`,
            { timedOut: true, method },
          ),
        );
      }, timeoutMs);
    }

    instance.pending.set(String(id), { resolve: wrappedResolve, reject: wrappedReject });
    try {
      writeChildStdin(instance, { jsonrpc: "2.0", id, method, params });
    } catch (err) {
      instance.pending.delete(String(id));
      wrappedReject(
        err instanceof Error && typeof err.code === "number"
          ? err
          : createRpcError(-32000, err instanceof Error ? err.message : String(err)),
      );
    }
  });
}

async function ensureChildInit() {
  if (isInstanceReady(activeChild)) {
    return activeChild;
  }

  if (initPromise) {
    return initPromise;
  }

  const currentInit = (async () => {
    const { binary: bin, error: inspectError } = inspectCopilotBinary();
    if (!bin) {
      throw createRpcError(-32000, inspectError || missingBinaryDiagnostic());
    }

    const requestTimeoutMs = resolveTimeoutMs("COPILOT_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
    const initParams = {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientInfo: { name: "AgentHub", version: "2.8.0" },
      clientCapabilities: {},
    };

    const candidates = [
      ["--acp", "--stdio"],
      ["--acp"],
    ];

    let lastErr = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const acpArgs = candidates[i];
      if (activeChild) {
        const stale = activeChild;
        recycleChildInstance(stale, null, { immediate: false });
      }
      const instance = spawnCopilotChild(bin, acpArgs);
      try {
        await childRequest(instance, "initialize", initParams, requestTimeoutMs);
        if (!isInstanceAlive(instance) || activeChild !== instance) {
          throw createRpcError(-32000, "GitHub Copilot CLI ACP process exited during initialize");
        }
        instance.initialized = true;
        return instance;
      } catch (err) {
        lastErr = err;
        const stderrSnapshot = instance.stderrCollector.getText();
        const timedOut = Boolean(err?.data?.timedOut);
        recycleChildInstance(instance, null, { immediate: timedOut });
        const canFallback = !timedOut && i === 0 && isStdioFlagRejected(stderrSnapshot, err?.message);
        if (!canFallback) {
          throw err;
        }
      }
    }

    throw lastErr || createRpcError(-32000, "Failed to initialize GitHub Copilot CLI ACP server");
  })();

  initPromise = currentInit;
  try {
    return await currentInit;
  } finally {
    if (initPromise === currentInit) {
      initPromise = null;
    }
  }
}

async function probeAcpInitialize(bin, acpArgs, timeoutMs) {
  let spec;
  try {
    spec = resolveSpawnSpec(bin, acpArgs);
  } catch {
    return {
      ok: false,
      stderr: "",
      rpcError: false,
      error:
        "GitHub Copilot CLI ACP probe failed (invalid executable specification). Verify COPILOT_CLI_BIN points to a valid executable.",
      code: -32000,
    };
  }
  return new Promise((resolve) => {
    let settled = false;
    const stderrCollector = createStderrCollector(MAX_STDERR_BYTES);
    let proc;
    try {
      proc = spawn(spec.command, spec.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: childEnv(),
        ...spec.options,
      });
    } catch (err) {
      resolve({
        ok: false,
        stderr: "",
        rpcError: false,
        error: classifyCopilotProbeSpawnError(err, timeoutMs, `ACP probe (${acpArgs.join(" ")})`),
        code: -32000,
      });
      return;
    }

    const finish = (outcome, { immediateKill = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        rl.close();
      } catch {
        // ignore
      }
      if (immediateKill && proc.exitCode === null && proc.signalCode === null) {
        let done = false;
        const complete = () => {
          if (done) return;
          done = true;
          clearTimeout(reapTimer);
          resolve(outcome);
        };
        proc.once("exit", complete);
        proc.once("error", complete);
        const reapTimer = setTimeout(complete, 250);
        reapTimer.unref?.();
        forceKillChild(proc);
        return;
      }
      terminateChildProcess(proc, { graceMs: 200, immediate: false });
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      finish(
        {
          ok: false,
          stderr: stderrCollector.getText(),
          rpcError: false,
          timedOut: true,
          error: `GitHub Copilot CLI ACP probe (${acpArgs.join(" ")}) timed out after ${formatDuration(timeoutMs)} (probe timeout). Run \`copilot --version\` in a terminal to verify the CLI is responsive.`,
          code: -32000,
        },
        { immediateKill: true },
      );
    }, timeoutMs);

    if (proc.stdin) {
      proc.stdin.on("error", () => {
        // ignore broken pipe
      });
    }

    if (proc.stderr) {
      proc.stderr.on("data", (chunk) => {
        stderrCollector.append(chunk);
      });
    }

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
      if (msg.id === 1 && msg.method === undefined) {
        if (msg.error) {
          finish({
            ok: false,
            stderr: stderrCollector.getText(),
            rpcError: true,
            error: msg.error.message || "Copilot CLI ACP initialize error",
            code: typeof msg.error.code === "number" ? msg.error.code : -32000,
          });
        } else {
          finish({
            ok: true,
            stderr: stderrCollector.getText(),
            rpcError: false,
            result: msg.result ?? null,
          });
        }
      }
    });

    proc.on("error", (err) => {
      finish({
        ok: false,
        stderr: stderrCollector.getText(),
        rpcError: false,
        error: classifyCopilotProbeSpawnError(err, timeoutMs, `ACP probe (${acpArgs.join(" ")})`),
        code: -32000,
      });
    });

    proc.on("exit", (code, signal) => {
      const stderrText = stderrCollector.getText();
      const status = signal
        ? `terminated by signal ${signal}`
        : `exited with code ${code ?? "unknown"}`;
      const { category, hint } = classifyCopilotExitDiagnostics(code, signal, stderrText);
      finish({
        ok: false,
        stderr: stderrText,
        rpcError: false,
        exitCategory: category,
        error: `GitHub Copilot CLI ACP probe (${acpArgs.join(" ")}) ${status} (${category}). ${hint}`,
        code: -32000,
      });
    });

    try {
      if (!proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
        throw new Error("Copilot CLI probe stdin is not writable");
      }
      proc.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: ACP_PROTOCOL_VERSION,
            clientInfo: { name: "AgentHub", version: "2.8.0" },
            clientCapabilities: {},
          },
        }) + "\n",
      );
    } catch (err) {
      finish({
        ok: false,
        stderr: stderrCollector.getText(),
        rpcError: false,
        error: classifyCopilotProbeSpawnError(err, timeoutMs, `ACP probe (${acpArgs.join(" ")})`),
        code: -32000,
      });
    }
  });
}

async function runProbe() {
  const { binary: bin, error: inspectError } = inspectCopilotBinary();
  if (!bin) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: inspectError || missingBinaryDiagnostic(),
    };
  }

  const probeTimeoutMs = resolveTimeoutMs("COPILOT_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);

  let versionSpec;
  try {
    versionSpec = resolveSpawnSpec(bin, ["--version"]);
  } catch {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error:
        "GitHub Copilot CLI version probe failed (invalid executable specification). Verify COPILOT_CLI_BIN points to a valid executable.",
    };
  }

  const out = spawnSync(versionSpec.command, versionSpec.args, {
    encoding: "utf8",
    timeout: probeTimeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: MAX_VERSION_BUFFER_BYTES,
    env: childEnv(),
    ...versionSpec.options,
  });

  if (out.error) {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: classifyCopilotProbeSpawnError(out.error, probeTimeoutMs, "version probe"),
    };
  }

  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, MAX_STDERR_BYTES);
    const { category, hint } = classifyCopilotExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `GitHub Copilot CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }

  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, MAX_STDERR_BYTES);
    const { category, hint } = classifyCopilotExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `GitHub Copilot CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }

  const firstLine = String(out.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  const version = firstLine ? firstLine.slice(0, 120) : null;

  let acpArgs = ["--acp", "--stdio"];
  let acpProbe = await probeAcpInitialize(bin, acpArgs, probeTimeoutMs);
  if (!acpProbe.ok && !acpProbe.timedOut && isStdioFlagRejected(acpProbe.stderr, acpProbe.error)) {
    acpArgs = ["--acp"];
    acpProbe = await probeAcpInitialize(bin, acpArgs, probeTimeoutMs);
  }

  if (!acpProbe.ok) {
    if (
      acpProbe.exitCategory === "authentication error" ||
      isAuthError(acpProbe.code, acpProbe.error) ||
      isAuthError(acpProbe.code, acpProbe.stderr)
    ) {
      return {
        available: false,
        binary_path: bin,
        version,
        authenticated: false,
        error: formatAuthDiagnostic(acpProbe.rpcError ? acpProbe.error : ""),
      };
    }
    return {
      available: false,
      binary_path: bin,
      version,
      error: acpProbe.error,
    };
  }

  return {
    available: true,
    binary_path: bin,
    version,
    acp_args: acpArgs,
    error: null,
  };
}

function forwardCancel(params = {}) {
  const { nativeSid, sessionKey } = resolveSessionIds(params.sessionId);
  const turns = activeTurns.get(sessionKey);
  let hasDispatchedTurn = false;
  let hasPendingTurn = false;
  let targetInstance = activeChild;

  if (turns && turns.size > 0) {
    for (const turn of turns) {
      turn.cancelled = true;
      if (turn.dispatched) {
        hasDispatchedTurn = true;
        if (turn.instance) {
          targetInstance = turn.instance;
        }
      } else {
        hasPendingTurn = true;
      }
    }
  }

  clearSessionPermissions(targetInstance, sessionKey);

  if (hasPendingTurn && !hasDispatchedTurn) {
    return;
  }

  if (!isInstanceAlive(targetInstance)) return;
  const nextParams = { ...params, sessionId: nativeSid };
  try {
    writeChildStdin(targetInstance, { jsonrpc: "2.0", method: "session/cancel", params: nextParams });
  } catch {
    // ignore broken pipe
  }
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: false },
          capabilities: { ...CAPABILITIES },
        });
        break;
      }
      case "agenthub/probe": {
        sendResult(id, await runProbe());
        break;
      }
      case "session/new": {
        const instance = await ensureChildInit();
        const requestTimeoutMs = resolveTimeoutMs("COPILOT_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
        let res;
        try {
          res = await childRequest(instance, "session/new", params, requestTimeoutMs);
        } catch (err) {
          if (err?.data?.timedOut) {
            recycleChildInstance(instance, err, { immediate: true });
          }
          throw err;
        }
        const nativeSid = res?.sessionId ? String(res.sessionId) : "";
        const prefixedSid = nativeSid ? toPrefixedId(nativeSid) : "";
        if (prefixedSid && nativeSid) {
          sessionMap.set(prefixedSid, nativeSid);
        }
        sendResult(id, { ...(res || {}), sessionId: prefixedSid });
        break;
      }
      case "session/prompt": {
        const { rawSid, nativeSid, sessionKey } = resolveSessionIds(params.sessionId);
        const turn = { cancelled: false, dispatched: false, instance: null };
        registerTurn(sessionKey, turn);
        try {
          const instance = await ensureChildInit();
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          if (rawSid && nativeSid) {
            sessionMap.set(toPrefixedId(nativeSid), nativeSid);
          }
          const nextParams = { ...params, sessionId: nativeSid };
          turn.dispatched = true;
          turn.instance = instance;
          const promptTimeoutMs = resolveTimeoutMs("COPILOT_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS);
          let res;
          try {
            res = await childRequest(instance, "session/prompt", nextParams, promptTimeoutMs);
          } catch (err) {
            if (err?.data?.timedOut) {
              clearSessionPermissions(instance, sessionKey);
              if (nativeSid && isInstanceAlive(instance)) {
                try {
                  writeChildStdin(instance, {
                    jsonrpc: "2.0",
                    method: "session/cancel",
                    params: { sessionId: nativeSid },
                  });
                } catch {
                  // best-effort cancel
                }
              }
            }
            throw err;
          }
          sendResult(id, res ?? {});
        } finally {
          unregisterTurn(sessionKey, turn);
        }
        break;
      }
      case "session/cancel": {
        forwardCancel(params);
        sendResult(id, {});
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const code = typeof err?.code === "number" ? err.code : -32000;
    const rawMsg = err instanceof Error ? err.message : String(err);
    if (isAuthError(code, rawMsg)) {
      sendError(id, -32000, formatAuthDiagnostic(rawMsg));
    } else {
      sendError(id, code, rawMsg);
    }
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

    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && msg.method === undefined) {
      const hostKey = String(msg.id);
      const child = activeChild;
      if (child && child.permissions.has(hostKey)) {
        const entry = child.permissions.get(hostKey);
        child.permissions.delete(hostKey);
        const childReqId = entry?.childReqId;
        if (childReqId !== undefined && childReqId !== null && isInstanceAlive(child)) {
          const reply =
            msg.error !== undefined
              ? { jsonrpc: "2.0", id: childReqId, error: msg.error }
              : { jsonrpc: "2.0", id: childReqId, result: msg.result };
          try {
            writeChildStdin(child, reply);
          } catch {
            // ignore broken pipe
          }
        }
      }
      return;
    }

    if (msg.method === "session/cancel" && !hasId) {
      forwardCancel(msg.params || {});
      return;
    }

    if (hasId && typeof msg.method === "string") {
      void handleRequest(msg);
    }
  });

  rl.on("close", () => {
    void shutdownAndExit(0);
  });

  process.on("SIGINT", () => {
    void shutdownAndExit(0);
  });

  process.on("SIGTERM", () => {
    void shutdownAndExit(0);
  });
}
