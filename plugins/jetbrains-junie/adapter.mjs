import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-jetbrains-junie-acp";
const PLUGIN_VERSION = "1.0.0";
const SESSION_PREFIX = "junie_";
const STDERR_CAPTURE_LIMIT = 4096;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const MODELS_TIMEOUT_MS = 5000;
const SHELL_METACHAR_RE = /[\r\n&|<>^%!"']/;

function resolveTimeoutMs(envName, fallbackMs) {
  const raw = (process.env[envName] || "").trim();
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

const CAPABILITIES = Object.freeze({
  discover: false,
  launch: true,
  resume: false,
  models: true,
  history: false,
  approvals: true,
});

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isWithinDir(baseDir, targetPath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`;
}

function toNativeId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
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
    // fall through to managed cmd/bat shell wrapper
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
    if (SHELL_METACHAR_RE.test(String(bin))) {
      throw new Error("Unsafe shell metacharacter in Windows command path");
    }
    for (const arg of args) {
      if (SHELL_METACHAR_RE.test(String(arg))) {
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

function resolveManagedCurrentBinary(shareDir, platform) {
  const currentPath = path.join(shareDir, "current");
  if (!fs.existsSync(currentPath)) return null;

  const exeNames = platform === "win32" ? ["junie.exe", "junie"] : ["junie", "junie.exe"];

  try {
    const stat = fs.statSync(currentPath);
    if (stat.isDirectory()) {
      for (const exe of exeNames) {
        const nested = path.join(currentPath, "junie", exe);
        if (isRegularFile(nested)) return nested;
        const direct = path.join(currentPath, exe);
        if (isRegularFile(direct)) return direct;
      }
      return null;
    }

    if (stat.isFile()) {
      const raw = fs.readFileSync(currentPath, "utf8").slice(0, 512).trim();
      if (!raw || /[\0\r\n]/.test(raw)) return null;
      const normalized = raw.replace(/\\/g, path.sep);
      const candidatePaths = [];
      for (const exe of exeNames) {
        candidatePaths.push(path.resolve(shareDir, "versions", normalized, "junie", exe));
        candidatePaths.push(path.resolve(shareDir, "versions", normalized, exe));
        candidatePaths.push(path.resolve(shareDir, normalized, "junie", exe));
        candidatePaths.push(path.resolve(shareDir, normalized, exe));
      }
      candidatePaths.push(path.resolve(shareDir, normalized));

      for (const candidate of candidatePaths) {
        if (isWithinDir(shareDir, candidate) && isRegularFile(candidate)) {
          return candidate;
        }
      }
    }
  } catch {
    return null;
  }

  return null;
}

export function inspectJunieBinary(env = process.env, platform = process.platform) {
  const override = (env.JUNIE_BINARY || "").trim();
  if (override) {
    try {
      const stat = fs.statSync(override);
      if (!stat.isFile()) {
        return {
          binary: null,
          error: `JUNIE_BINARY must point to a file, not a directory: ${override}. Update or unset JUNIE_BINARY to use default JetBrains Junie CLI discovery.`,
        };
      }
      return { binary: override, error: null };
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : undefined;
      if (code === "ENOENT") {
        return {
          binary: null,
          error: `JUNIE_BINARY points to a path that does not exist: ${override}. Update or unset JUNIE_BINARY to use default JetBrains Junie CLI discovery.`,
        };
      }
      return {
        binary: null,
        error: `JUNIE_BINARY cannot be accessed (${override}): ${err instanceof Error ? err.message : String(err)}. Update or unset JUNIE_BINARY and try again.`,
      };
    }
  }

  const home = env.USERPROFILE || env.HOME || os.homedir();
  const localBinCandidates =
    platform === "win32"
      ? [
          path.join(home, ".local", "bin", "junie.exe"),
          path.join(home, ".local", "bin", "junie.bat"),
          path.join(home, ".local", "bin", "junie"),
        ]
      : [
          path.join(home, ".local", "bin", "junie"),
          path.join(home, ".local", "bin", "junie.bat"),
          path.join(home, ".local", "bin", "junie.exe"),
        ];

  for (const candidate of localBinCandidates) {
    if (isRegularFile(candidate)) return { binary: candidate, error: null };
  }

  const managed = resolveManagedCurrentBinary(path.join(home, ".local", "share", "junie"), platform);
  if (managed) return { binary: managed, error: null };

  const npmCmd = path.join(home, "AppData", "Roaming", "npm", "junie.cmd");
  if (isRegularFile(npmCmd)) return { binary: npmCmd, error: null };

  const delimiter = platform === "win32" ? ";" : path.delimiter;
  const pathEnv = (env.PATH || "").split(delimiter).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `junie${ext}`);
      if (isRegularFile(full)) return { binary: full, error: null };
    }
  }

  return {
    binary: null,
    error:
      "junie CLI not found in JUNIE_BINARY, ~/.local/bin, ~/.local/share/junie/current, npm global bin, or PATH. Install JetBrains Junie CLI (https://junie.jetbrains.com/docs/junie-cli.html) or set JUNIE_BINARY.",
  };
}

export function discoverJunieBinary(env = process.env, platform = process.platform) {
  return inspectJunieBinary(env, platform).binary;
}

export function parseModelsOutput(rawOutput) {
  const text = String(rawOutput || "").trim();
  if (!text) return [];

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }

  let rawList = null;
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.models)) rawList = parsed.models;
    else if (Array.isArray(parsed.data)) rawList = parsed.data;
  }
  if (!rawList) return [];

  const seen = new Set();
  const models = [];
  for (const item of rawList) {
    let id = "";
    let name = "";
    let displayName = "";
    let provider = "jetbrains-junie";
    let contextWindow = null;

    if (typeof item === "string") {
      id = item.trim();
      name = id;
      displayName = id;
    } else if (item && typeof item === "object") {
      id = String(item.id || item.model || item.name || "").trim();
      name = String(item.name || id).trim();
      displayName = String(item.display_name || item.displayName || item.label || name).trim();
      if (item.upstream_provider || item.provider) {
        provider = String(item.upstream_provider || item.provider).trim() || "jetbrains-junie";
      }
      const rawCtx = item.context_window_tokens ?? item.contextWindow ?? item.context_window;
      if (Number.isFinite(Number(rawCtx)) && Number(rawCtx) > 0) {
        contextWindow = Number(rawCtx);
      }
    }

    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const entry = {
      id,
      name: name || id,
      display_name: displayName || name || id,
      upstream_provider: provider,
    };
    if (contextWindow !== null) {
      entry.context_window_tokens = contextWindow;
    }
    models.push(entry);
  }

  return models;
}

function listModels() {
  const bin = discoverJunieBinary();
  if (!bin) return [];
  try {
    const spec = resolveSpawnSpec(bin, ["list-models"]);
    const out = spawnSync(spec.command, spec.args, {
      encoding: "utf8",
      timeout: MODELS_TIMEOUT_MS,
      killSignal: "SIGKILL",
      ...spec.options,
    });
    if (out.error || out.status !== 0) return [];
    return parseModelsOutput(out.stdout);
  } catch {
    return [];
  }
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
let childNextId = 1;
let permSeq = 0;
const childPending = new Map();
const hostPermissions = new Map();
const childInitPromises = new WeakMap();
const activePromptTurns = new Map();

function registerPromptTurn(nativeSessionId) {
  const turn = { cancelled: false, dispatched: false };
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

function formatJunieSpawnError(bin, err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES") {
    return new Error(
      `Failed to launch JetBrains Junie CLI (${bin}): permission denied (EACCES). Ensure the binary is executable (for example, chmod +x) or update JUNIE_BINARY.`,
    );
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Failed to launch JetBrains Junie CLI (${bin}): ${detail}. Verify that JetBrains Junie CLI is installed and JUNIE_BINARY points to a valid executable.`,
  );
}

function classifyJunieExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'junie' in a terminal to check your installation.",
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
      hint: "Run 'junie' in a terminal to sign in or refresh your JetBrains credentials.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'junie' in a terminal to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that JetBrains Junie CLI is installed properly or update JUNIE_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'junie' in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'junie' in a terminal to inspect local diagnostics and check your installation or authentication.",
  };
}

function formatJunieExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyJunieExitDiagnostics(code, signal, stderrText);
  return new Error(`JetBrains Junie CLI ACP process ${status} (${category}). ${hint}`);
}

function classifyJunieProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `JetBrains Junie CLI version probe timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'junie --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `JetBrains Junie CLI version probe failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update JUNIE_BINARY.`;
  }
  if (code === "ENOENT") {
    return "JetBrains Junie CLI version probe failed (missing binary or dependency: ENOENT). Verify that JetBrains Junie CLI is installed properly or update JUNIE_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "JetBrains Junie CLI version probe failed (invalid executable: ENOEXEC). Verify that JUNIE_BINARY points to a runnable executable.";
  }
  return `JetBrains Junie CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that JetBrains Junie CLI is installed and JUNIE_BINARY points to a valid executable.`;
}

function probeJunieBinary(bin) {
  const probeTimeoutMs = resolveTimeoutMs("JUNIE_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  let probeSpec;
  try {
    probeSpec = resolveSpawnSpec(bin, ["--version"]);
  } catch {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error:
        "JetBrains Junie CLI version probe failed (invalid executable specification). Verify JUNIE_BINARY points to a valid executable.",
    };
  }
  const out = spawnSync(probeSpec.command, probeSpec.args, {
    encoding: "utf8",
    timeout: probeTimeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
    ...probeSpec.options,
  });
  if (out.error) {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: classifyJunieProbeSpawnError(out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyJunieExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `JetBrains Junie CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyJunieExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `JetBrains Junie CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  return {
    available: true,
    binary_path: bin,
    version: (out.stdout || "").trim().slice(0, 80) || null,
    error: null,
  };
}

function resetChildState(proc, err) {
  if (proc) {
    childInitPromises.delete(proc);
  }
  const errorObj = err instanceof Error ? err : new Error(String(err));
  for (const [reqId, p] of childPending.entries()) {
    if (proc && p.proc !== proc) continue;
    childPending.delete(reqId);
    clearTimeout(p.timer);
    p.reject(errorObj);
  }
  if (!proc || childProc === proc) {
    hostPermissions.clear();
    childProc = null;
  }
}

function ensureJunieChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null && childProc.signalCode === null) {
    return childProc;
  }
  const { binary: bin, error } = inspectJunieBinary();
  if (!bin) {
    throw new Error(error);
  }
  const spec = resolveSpawnSpec(bin, ["--acp", "true"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });
  childProc = proc;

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
      const p = childPending.get(String(msg.id));
      if (p) {
        childPending.delete(String(msg.id));
        clearTimeout(p.timer);
        if (msg.error) {
          p.reject(
            new Error(
              msg.error.message ||
                "JetBrains Junie CLI ACP returned an unspecified error. Check your Junie CLI configuration and try again.",
            ),
          );
        } else {
          p.resolve(msg.result ?? null);
        }
      }
      return;
    }
    if (msg.method === "session/update") {
      if (msg.params?.sessionId) {
        msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      }
      writeOut(msg);
      return;
    }
    if (msg.method === "session/request_permission") {
      permSeq += 1;
      const hostReqId = `junieperm_${permSeq}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      hostPermissions.set(hostReqId, msg.id);
      if (msg.params?.sessionId) {
        msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      }
      writeOut({ ...msg, id: hostReqId });
    }
  });

  proc.on("error", (err) => {
    if (closed) return;
    closed = true;
    resetChildState(proc, formatJunieSpawnError(bin, err));
  });

  proc.on("close", (code, signal) => {
    if (closed) return;
    closed = true;
    resetChildState(proc, formatJunieExitError(code, signal, stderrCollector.getText()));
  });

  return proc;
}

function childRequest(method, params, targetProc = null) {
  const proc = targetProc || ensureJunieChild();
  if (!proc || proc.killed || proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.reject(
      new Error("JetBrains Junie CLI ACP process is not running. Retry the request to start a new session."),
    );
  }
  const id = childNextId++;
  const timeoutMs =
    method === "session/prompt"
      ? resolveTimeoutMs("JUNIE_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
      : resolveTimeoutMs("JUNIE_REQUEST_TIMEOUT_MS", DEFAULT_CONTROL_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = childPending.get(String(id));
      if (!pending) return;
      childPending.delete(String(id));
      const timeoutErr = new Error(
        `JetBrains Junie CLI request '${method}' timed out after ${formatDuration(timeoutMs)}. Run 'junie' in a terminal to complete sign-in or verify the CLI is responsive.`,
      );
      if (
        method === "session/prompt" &&
        params?.sessionId &&
        !proc.killed &&
        proc.exitCode === null &&
        proc.signalCode === null
      ) {
        try {
          proc.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/cancel",
              params: { sessionId: params.sessionId },
            }) + "\n",
          );
        } catch {
          // ignore
        }
      } else if (method === "initialize") {
        resetChildState(proc, timeoutErr);
        if (!proc.killed && proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
      }
      reject(timeoutErr);
    }, timeoutMs);
    childPending.set(String(id), { resolve, reject, timer, proc });
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch (err) {
      childPending.delete(String(id));
      clearTimeout(timer);
      reject(
        new Error(
          `Failed to send '${method}' request to JetBrains Junie CLI: ${err instanceof Error ? err.message : String(err)}. Retry or restart the session.`,
        ),
      );
    }
  });
}

function ensureChildInit() {
  const proc = ensureJunieChild();
  const existing = childInitPromises.get(proc);
  if (existing) {
    return existing.then(() => proc);
  }
  const initPromise = childRequest(
    "initialize",
    {
      protocolVersion: "1.0",
      clientInfo: { name: "AgentHub", version: "2.8.0" },
      clientCapabilities: {},
    },
    proc,
  ).catch((err) => {
    if (childInitPromises.get(proc) === initPromise) {
      childInitPromises.delete(proc);
    }
    throw err;
  });
  childInitPromises.set(proc, initPromise);
  return initPromise.then(() => proc);
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: "1.0",
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: false },
          capabilities: { ...CAPABILITIES },
        });
        break;
      }
      case "agenthub/probe": {
        const { binary: bin, error } = inspectJunieBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error,
          });
          break;
        }
        sendResult(id, probeJunieBinary(bin));
        break;
      }
      case "agenthub/models": {
        sendResult(id, { models: listModels() });
        break;
      }
      case "session/new": {
        const proc = await ensureChildInit();
        const cwd =
          typeof params.cwd === "string" && params.cwd.trim() ? params.cwd : process.cwd();
        const mcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
        const res = await childRequest(
          "session/new",
          {
            ...params,
            cwd,
            mcpServers,
          },
          proc,
        );
        const sid = res?.sessionId ? toPrefixedId(String(res.sessionId)) : "";
        sendResult(id, { ...res, sessionId: sid });
        break;
      }
      case "session/prompt": {
        const nativeSessionId = toNativeId(String(params.sessionId || ""));
        const turn = registerPromptTurn(nativeSessionId);
        try {
          const proc = await ensureChildInit();
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          const nextParams = {
            ...params,
            sessionId: nativeSessionId,
          };
          turn.dispatched = true;
          const res = await childRequest("session/prompt", nextParams, proc);
          sendResult(id, res);
        } catch (err) {
          if (turn.cancelled && !turn.dispatched) {
            sendResult(id, { stopReason: "cancelled" });
          } else {
            throw err;
          }
        } finally {
          unregisterPromptTurn(nativeSessionId, turn);
        }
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
      if (
        childReqId !== undefined &&
        childProc &&
        !childProc.killed &&
        childProc.exitCode === null &&
        childProc.signalCode === null
      ) {
        hostPermissions.delete(String(msg.id));
        const payload = msg.error
          ? { jsonrpc: "2.0", id: childReqId, error: msg.error }
          : { jsonrpc: "2.0", id: childReqId, result: msg.result };
        try {
          childProc.stdin.write(JSON.stringify(payload) + "\n");
        } catch {
          // ignore write failure if child is closing
        }
      }
      return;
    }
    if (msg.method === "session/cancel") {
      const nativeSessionId = toNativeId(String(msg.params?.sessionId || ""));
      const turns = activePromptTurns.get(nativeSessionId);
      let hasDispatched = false;
      let hasUndispatched = false;
      if (turns && turns.size > 0) {
        for (const turn of turns) {
          turn.cancelled = true;
          if (turn.dispatched) {
            hasDispatched = true;
          } else {
            hasUndispatched = true;
          }
        }
      }
      if (
        (!hasUndispatched || hasDispatched) &&
        childProc &&
        !childProc.killed &&
        childProc.exitCode === null &&
        childProc.signalCode === null
      ) {
        const nextParams = {
          ...(msg.params || {}),
          sessionId: nativeSessionId,
        };
        try {
          childProc.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n",
          );
        } catch {
          // ignore write failure if child is closing
        }
      }
      if (msg.id !== undefined) {
        sendResult(msg.id, { cancelled: true });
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
