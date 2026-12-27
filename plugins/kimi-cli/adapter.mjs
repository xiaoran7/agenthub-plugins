import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-kimi-cli-acp";
const PLUGIN_VERSION = "1.0.0";
const SESSION_PREFIX = "kimi_";
const MISSING_CLI_HINT =
  "kimi CLI not found in PATH or ~/.local/bin. Install @moonshot-ai/kimi-code (e.g. npm install -g @moonshot-ai/kimi-code) or set KIMI_BINARY.";
const STDERR_CAPTURE_LIMIT = 4096;
const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;

function resolveTimeoutMs(envName, fallbackMs) {
  const raw = (process.env[envName] || "").trim();
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallbackMs;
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

const CAPABILITIES = Object.freeze({
  discover: false,
  launch: true,
  resume: true,
  models: false,
  history: false,
  approvals: true,
});

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function toHostSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return "";
  return `${SESSION_PREFIX}${nativeId}`;
}

function toNativeId(hostOrRawId) {
  if (typeof hostOrRawId !== "string" || !hostOrRawId) return "";
  return hostOrRawId.startsWith(SESSION_PREFIX)
    ? hostOrRawId.slice(SESSION_PREFIX.length)
    : hostOrRawId;
}

export function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (
    nativeId === "." ||
    nativeId === ".." ||
    nativeId.includes("..") ||
    nativeId.includes("\0")
  ) {
    return false;
  }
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

function inspectKimiBinary() {
  const override = (process.env.KIMI_BINARY || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error: `KIMI_BINARY points to a path that does not exist: ${override}. Update or unset KIMI_BINARY to use default Kimi CLI discovery.`,
        };
      }
      if (!fs.statSync(override).isFile()) {
        return {
          binary: null,
          error: `KIMI_BINARY must point to a file, not a directory: ${override}. Update or unset KIMI_BINARY to use default Kimi CLI discovery.`,
        };
      }
      return { binary: override, error: null };
    } catch (err) {
      return {
        binary: null,
        error: `KIMI_BINARY cannot be accessed (${override}): ${err instanceof Error ? err.message : String(err)}. Update or unset KIMI_BINARY and try again.`,
      };
    }
  }
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", "kimi"),
    path.join(home, ".local", "bin", "kimi.exe"),
    path.join(home, ".local", "bin", "kimi.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "kimi.cmd"),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return { binary: c, error: null };
    } catch {
      // ignore inaccessible candidate
    }
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `kimi${ext}`);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return { binary: full, error: null };
      } catch {
        // ignore inaccessible candidate
      }
    }
  }
  return {
    binary: null,
    error: MISSING_CLI_HINT,
  };
}

function discoverKimiBinary() {
  return inspectKimiBinary().binary;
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

let childProc = null;
let childInitialized = false;
let childInitPromise = null;
let childNextId = 1;
let permSeq = 1;
const childPending = new Map();
const hostPermissions = new Map();
const suppressedLoadSessions = new Map();
const activePromptTurns = new Map();

function registerPromptTurn(nativeId) {
  const turn = { cancelled: false, dispatched: false };
  let turns = activePromptTurns.get(nativeId);
  if (!turns) {
    turns = new Set();
    activePromptTurns.set(nativeId, turns);
  }
  turns.add(turn);
  return turn;
}

function unregisterPromptTurn(nativeId, turn) {
  const turns = activePromptTurns.get(nativeId);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    activePromptTurns.delete(nativeId);
  }
}

function cancelPromptTurns(nativeId) {
  const turns = activePromptTurns.get(nativeId);
  if (!turns || turns.size === 0) {
    return { shouldForward: true };
  }
  let hasDispatched = false;
  for (const turn of turns) {
    turn.cancelled = true;
    if (turn.dispatched) {
      hasDispatched = true;
    }
  }
  return { shouldForward: hasDispatched };
}

function isChildAlive(proc = childProc) {
  return Boolean(proc && !proc.killed && proc.exitCode === null && proc.signalCode === null);
}

function formatKimiSpawnError(bin, err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES") {
    return new Error(
      `Failed to launch Kimi CLI (${bin}): permission denied (EACCES). Ensure the binary is executable (for example, chmod +x) or update KIMI_BINARY.`,
    );
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Failed to launch Kimi CLI (${bin}): ${detail}. Verify that Kimi CLI is installed and KIMI_BINARY points to a valid executable.`,
  );
}

function classifyKimiExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'kimi' in a terminal to check your installation.",
    };
  }
  const text = String(stderrText || "");
  if (
    /\b(unauthenticated|unauthorized|auth(?:entication|orization)?\s*(?:required|failed|error|expired)|invalid\s+api[\s_-]?key|api[\s_-]?key\s+(?:missing|invalid|required)|please\s+(?:sign\s*in|log\s*in|login|authenticate)|not\s+(?:logged|signed)\s+in|401)\b/i.test(
      text,
    )
  ) {
    return {
      category: "authentication error",
      hint: "Run 'kimi' in a terminal to sign in or refresh your credentials.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'kimi' in a terminal to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Kimi CLI is installed properly or update KIMI_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'kimi' in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'kimi' in a terminal to inspect local diagnostics and check your installation or authentication.",
  };
}

function formatKimiExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyKimiExitDiagnostics(code, signal, stderrText);
  return new Error(`Kimi CLI ACP process ${status} (${category}). ${hint}`);
}

function classifyKimiProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `Kimi CLI version probe timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'kimi --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Kimi CLI version probe failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update KIMI_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Kimi CLI version probe failed (missing binary or dependency: ENOENT). Verify that Kimi CLI is installed properly or update KIMI_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Kimi CLI version probe failed (invalid executable: ENOEXEC). Verify that KIMI_BINARY points to a runnable executable.";
  }
  return `Kimi CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Kimi CLI is installed and KIMI_BINARY points to a valid executable.`;
}

function probeKimiBinary(bin) {
  const probeTimeoutMs = resolveTimeoutMs("KIMI_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  let probeSpec;
  try {
    probeSpec = resolveSpawnSpec(bin, ["--version"]);
  } catch {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error:
        "Kimi CLI version probe failed (invalid executable specification). Verify KIMI_BINARY points to a valid executable.",
    };
  }
  const out = spawnSync(probeSpec.command, probeSpec.args, {
    encoding: "utf8",
    timeout: probeTimeoutMs,
    maxBuffer: 1024 * 1024,
    ...probeSpec.options,
  });
  if (out.error) {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: classifyKimiProbeSpawnError(out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyKimiExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `Kimi CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyKimiExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `Kimi CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  return {
    available: true,
    binary_path: bin,
    version: (out.stdout || "").trim().slice(0, 80) || null,
    error: null,
  };
}

function ensureKimiChild() {
  if (isChildAlive(childProc)) {
    return childProc;
  }
  const { binary: bin, error } = inspectKimiBinary();
  if (!bin) throw new Error(error);
  const spec = resolveSpawnSpec(bin, ["acp"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });
  childProc = proc;
  childInitialized = false;
  childInitPromise = null;

  const stderrCollector = createStderrCollector();
  if (proc.stderr) {
    proc.stderr.on("data", (chunk) => stderrCollector.append(chunk));
  }
  if (proc.stdin) {
    proc.stdin.on("error", () => {
      // Handled by proc error/close listeners
    });
  }

  let closed = false;
  const failPendingForChild = (err) => {
    for (const [reqId, pending] of childPending.entries()) {
      if (pending.proc !== proc) continue;
      childPending.delete(reqId);
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    if (childProc === proc) {
      hostPermissions.clear();
      suppressedLoadSessions.clear();
      childProc = null;
      childInitialized = false;
      childInitPromise = null;
    }
  };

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
        clearTimeout(pending.timer);
        if (msg.error) {
          const err = new Error(
            msg.error.message ||
              "Kimi CLI ACP returned an unspecified error. Check your Kimi CLI configuration and try again.",
          );
          err.code = msg.error.code;
          pending.reject(err);
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }
    if (msg.method === "session/update" && msg.params?.sessionId) {
      const nativeSid = String(msg.params.sessionId);
      if ((suppressedLoadSessions.get(nativeSid) || 0) > 0) {
        return;
      }
      writeOut({
        ...msg,
        params: {
          ...msg.params,
          sessionId: toHostSessionId(nativeSid),
        },
      });
      return;
    }
    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      const hostReqId = `kimiperm_${Date.now()}_${permSeq++}`;
      hostPermissions.set(hostReqId, msg.id);
      const nextParams = msg.params ? { ...msg.params } : {};
      if (nextParams.sessionId) {
        nextParams.sessionId = toHostSessionId(String(nextParams.sessionId));
      }
      writeOut({ ...msg, id: hostReqId, params: nextParams });
    }
  });

  proc.on("error", (err) => {
    if (closed) return;
    closed = true;
    failPendingForChild(formatKimiSpawnError(bin, err));
  });

  proc.on("close", (code, signal) => {
    if (closed) return;
    closed = true;
    failPendingForChild(formatKimiExitError(code, signal, stderrCollector.getText()));
  });

  return proc;
}

function childRequest(method, params) {
  const proc = ensureKimiChild();
  const id = childNextId++;
  const timeoutMs =
    method === "session/prompt"
      ? resolveTimeoutMs("KIMI_ACP_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
      : resolveTimeoutMs("KIMI_ACP_REQUEST_TIMEOUT_MS", DEFAULT_CONTROL_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = childPending.get(String(id));
      if (!pending) return;
      childPending.delete(String(id));
      if (method === "session/prompt" && params?.sessionId && !proc.killed) {
        try {
          proc.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: params.sessionId } }) +
              "\n",
          );
        } catch {
          // ignore
        }
      } else if (!childInitialized && childProc === proc && !proc.killed) {
        try {
          proc.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      reject(
        new Error(
          `Kimi CLI request '${method}' timed out after ${formatDuration(timeoutMs)}. Run 'kimi' in a terminal to complete sign-in or verify the CLI is responsive.`,
        ),
      );
    }, timeoutMs);
    childPending.set(String(id), { resolve, reject, timer, proc });
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch (err) {
      childPending.delete(String(id));
      clearTimeout(timer);
      reject(
        new Error(
          `Failed to send '${method}' request to Kimi CLI: ${err instanceof Error ? err.message : String(err)}. Retry or restart the session.`,
        ),
      );
    }
  });
}

async function ensureChildInit() {
  ensureKimiChild();
  if (childInitialized) return;
  if (!childInitPromise) {
    childInitPromise = childRequest("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "AgentHub", version: "2.8.0" },
      clientCapabilities: {},
    })
      .then(() => {
        childInitialized = true;
      })
      .catch((err) => {
        childInitPromise = null;
        throw err;
      });
  }
  await childInitPromise;
}

function beginSuppressReplay(nativeId) {
  suppressedLoadSessions.set(nativeId, (suppressedLoadSessions.get(nativeId) || 0) + 1);
}

function endSuppressReplay(nativeId) {
  const count = (suppressedLoadSessions.get(nativeId) || 0) - 1;
  if (count <= 0) {
    suppressedLoadSessions.delete(nativeId);
  } else {
    suppressedLoadSessions.set(nativeId, count);
  }
}

async function loadSessionReplayFree(nextParams, nativeId) {
  try {
    const res = await childRequest("session/resume", nextParams);
    return {
      ...(res && typeof res === "object" ? res : {}),
      sessionId: toHostSessionId(nativeId),
    };
  } catch (resumeErr) {
    if (!isChildAlive(childProc)) {
      throw resumeErr;
    }
    beginSuppressReplay(nativeId);
    try {
      const res = await childRequest("session/load", nextParams);
      return {
        ...(res && typeof res === "object" ? res : {}),
        sessionId: toHostSessionId(nativeId),
      };
    } finally {
      endSuppressReplay(nativeId);
    }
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
          capabilities: { ...CAPABILITIES },
        });
        break;
      }
      case "agenthub/probe": {
        const { binary: bin, error } = inspectKimiBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error,
          });
          break;
        }
        sendResult(id, probeKimiBinary(bin));
        break;
      }
      case "session/new": {
        await ensureChildInit();
        const res = await childRequest("session/new", params);
        const nativeId = typeof res?.sessionId === "string" ? res.sessionId.trim() : "";
        if (!isValidNativeSessionId(nativeId)) {
          throw new Error("Upstream kimi acp returned an invalid or empty sessionId");
        }
        sendResult(id, {
          ...(res && typeof res === "object" ? res : {}),
          sessionId: toHostSessionId(nativeId),
        });
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        await ensureChildInit();
        const nextParams = { ...params, sessionId: nativeId };
        const res = await loadSessionReplayFree(nextParams, nativeId);
        sendResult(id, res);
        break;
      }
      case "session/prompt": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const turn = registerPromptTurn(nativeId);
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
          const nextParams = { ...params, sessionId: nativeId };
          const res = await childRequest("session/prompt", nextParams);
          sendResult(id, res);
        } finally {
          unregisterPromptTurn(nativeId, turn);
        }
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const code = typeof err?.code === "number" ? err.code : -32000;
    sendError(id, code, err instanceof Error ? err.message : String(err));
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
      if (childReqId !== undefined && isChildAlive(childProc)) {
        hostPermissions.delete(String(msg.id));
        const reply =
          msg.error !== undefined
            ? { jsonrpc: "2.0", id: childReqId, error: msg.error }
            : { jsonrpc: "2.0", id: childReqId, result: msg.result };
        try {
          childProc.stdin.write(JSON.stringify(reply) + "\n");
        } catch {
          // ignore
        }
      }
      return;
    }
    if (msg.method === "session/cancel") {
      const nativeId = toNativeId(typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "");
      if (!isValidNativeSessionId(nativeId)) {
        if (msg.id !== undefined) {
          sendError(msg.id, -32602, "Invalid sessionId");
        }
        return;
      }
      const { shouldForward } = cancelPromptTurns(nativeId);
      if (shouldForward && isChildAlive(childProc)) {
        const nextParams = { ...(msg.params || {}), sessionId: nativeId };
        try {
          childProc.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n",
          );
        } catch {
          // ignore
        }
      }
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
        // ignore
      }
    }
    process.exit(0);
  });
}
