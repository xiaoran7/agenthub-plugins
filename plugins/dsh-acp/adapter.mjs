import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-dsh-acp";
const PLUGIN_VERSION = "1.0.1";
const SESSION_PREFIX = "dshacp_";
const DEFAULT_PROFILE = "agenthub-acp";
const MAX_TOOL_CALL_CACHE = 500;
const MAX_DISCOVER_PAGES = 50;
const STDERR_CAPTURE_LIMIT = 4096;
const REAP_TIMEOUT_MS = 1500;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function resolveTimeoutMs(envName, fallbackMs) {
  const raw = (process.env[envName] || "").trim();
  if (!/^\d+$/.test(raw)) return fallbackMs;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : fallbackMs;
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

function classifyDshExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'dsh --version' locally to check your installation.",
    };
  }
  const text = String(stderrText || "");
  if (
    /\b(unauthenticated|unauthorized|auth(?:entication|orization)?\s*(?:required|failed|error|expired)|invalid\s+api[\s_-]?key|api[\s_-]?key\s+(?:missing|invalid|required)|deepseek_api_key|please\s+(?:sign\s*in|log\s*in|login|authenticate)|not\s+(?:logged|signed)\s+in|401)\b/i.test(
      text,
    )
  ) {
    return {
      category: "authentication error",
      hint: "Check your DeepSeek Harness credentials or run 'dsh' in a terminal to refresh your configuration.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'dsh --version' locally to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found|modulenotfounderror)\b/i.test(
      text,
    )
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that @deepseek-ai/dsh is installed properly or update DSH_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'dsh' locally to inspect diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'dsh --version' locally to inspect diagnostics and check your installation or authentication.",
  };
}

function formatDshExitReason(code, signal, stderrText) {
  if (signal) {
    const { category, hint } = classifyDshExitDiagnostics(code, signal, stderrText);
    return `dsh ACP terminated unexpectedly (category=process_signal, signal=${signal}, ${category}). ${hint}`;
  }
  if (code !== null && code !== 0) {
    const { category, hint } = classifyDshExitDiagnostics(code, null, stderrText);
    return `dsh ACP exited unexpectedly (category=process_exit, code=${code}, ${category}). ${hint}`;
  }
  return `dsh ACP closed unexpectedly (category=process_closed, code=${code ?? "null"}). Retry or check local dsh configuration.`;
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

function forceKillChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    if (process.platform === "win32" && proc.pid) {
      spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 2000,
      });
    } else {
      proc.kill("SIGKILL");
    }
  } catch {
    // ignore
  }
}

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function dshHomeDir() {
  const override = (process.env.DSH_HOME || "").trim();
  return override || path.join(homeDir(), ".dsh");
}

function dshProfileName() {
  return (process.env.DSH_PROFILE || "").trim() || DEFAULT_PROFILE;
}

function toPrefixedId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`;
}

function toNativeId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
}

export function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (nativeId === "." || nativeId === ".." || nativeId.includes("\0")) return false;
  return NATIVE_SESSION_ID_RE.test(nativeId);
}

function isAbsolutePath(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed);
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

export function inspectDshBinary(env = process.env, platform = process.platform) {
  const override = String(env?.DSH_BINARY || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error: `DSH_BINARY points to a path that does not exist: ${override}. Update or unset DSH_BINARY to use default dsh discovery.`,
        };
      }
      const stat = fs.statSync(override);
      if (!stat.isFile()) {
        return {
          binary: null,
          error: `DSH_BINARY must point to a file, not a directory: ${override}. Update or unset DSH_BINARY to use default dsh discovery.`,
        };
      }
      if (platform !== "win32") {
        try {
          fs.accessSync(override, fs.constants.X_OK);
        } catch (accessErr) {
          const code =
            accessErr && typeof accessErr === "object" && "code" in accessErr && accessErr.code
              ? String(accessErr.code)
              : "EACCES";
          return {
            binary: null,
            error: `DSH_BINARY points to a non-executable file (${code}): ${override}. Ensure the binary is executable (for example, chmod +x) or update or unset DSH_BINARY.`,
          };
        }
      }
      return { binary: override, error: null };
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err && err.code
          ? String(err.code)
          : "unknown";
      return {
        binary: null,
        error: `DSH_BINARY cannot be accessed (${code}): ${override}. Update or unset DSH_BINARY and try again.`,
      };
    }
  }

  const home = env?.USERPROFILE || env?.HOME || os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", "dsh"),
    path.join(home, ".local", "bin", "dsh.exe"),
    path.join(home, "AppData", "Roaming", "npm", "dsh.cmd"),
    "/usr/local/bin/dsh",
    "/opt/homebrew/bin/dsh",
  ];
  for (const c of candidates) {
    if (isExecutableFile(c, platform)) return { binary: c, error: null };
  }

  const pathEnv = String(env?.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `dsh${ext}`);
      if (isExecutableFile(full, platform)) return { binary: full, error: null };
    }
  }
  return {
    binary: null,
    error:
      "dsh CLI not found in DSH_BINARY, standard install paths, or PATH. Install with 'npm install -g @deepseek-ai/dsh' or set DSH_BINARY to its executable path.",
  };
}

function discoverDshBinary(env = process.env, platform = process.platform) {
  return inspectDshBinary(env, platform).binary;
}

function buildDshAcpArgs() {
  const args = ["--profile", dshProfileName(), "--from-default-profile", "acp"];
  const patch = (process.env.DSH_PATCH || "").trim();
  if (patch) {
    args.push("--patch", patch);
  }
  return args;
}

function buildDshChildEnv() {
  const env = { ...process.env };
  const dshHome = (process.env.DSH_HOME || "").trim();
  if (dshHome) {
    env.DSH_HOME = dshHome;
  }
  return env;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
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
let childInitialized = false;
let childInitPromise = null;
let childNextId = 1;
let shuttingDown = false;
const childPending = new Map();
const hostPermissions = new Map();
const activeSessions = new Map();
const inFlightPrompts = new Map();
const toolCallCache = new Map();
const cachedUpstreamModels = new Map();

function ingestConfigOptions(configOptions) {
  if (!Array.isArray(configOptions)) return;
  for (const opt of configOptions) {
    if (!opt || typeof opt !== "object") continue;
    if (opt.category !== "model" && opt.id !== "model") continue;
    const choices = Array.isArray(opt.options) ? opt.options : [];
    for (const choice of choices) {
      const id = String(choice?.value || choice?.id || "").trim();
      if (!id) continue;
      cachedUpstreamModels.set(id.toLowerCase(), {
        id,
        name: String(choice?.name || id),
        display_name: String(choice?.name || id),
        description: typeof choice?.description === "string" ? choice.description : undefined,
        upstream_provider: "dsh-acp",
      });
    }
    if (typeof opt.currentValue === "string" && opt.currentValue.trim()) {
      const cur = opt.currentValue.trim();
      if (!cachedUpstreamModels.has(cur.toLowerCase())) {
        cachedUpstreamModels.set(cur.toLowerCase(), {
          id: cur,
          name: cur,
          display_name: cur,
          upstream_provider: "dsh-acp",
        });
      }
    }
  }
}

function listModels() {
  const seen = new Set();
  const models = [];
  const add = (id, displayName, source) => {
    const clean = String(id || "").trim();
    if (!clean || seen.has(clean.toLowerCase())) return;
    seen.add(clean.toLowerCase());
    models.push({
      id: clean,
      name: clean,
      display_name: String(displayName || clean),
      upstream_provider: source,
    });
  };

  for (const m of cachedUpstreamModels.values()) {
    add(m.id, m.display_name, m.upstream_provider);
  }

  const root = dshHomeDir();
  const profile = dshProfileName();
  const configCandidates = [
    path.join(root, "profiles", profile, "config.json"),
    path.join(root, "config.json"),
    path.join(root, "models.json"),
  ];
  for (const cfgPath of configCandidates) {
    const cfg = readJsonSafe(cfgPath);
    if (!cfg || typeof cfg !== "object") continue;
    if (typeof cfg.model === "string") add(cfg.model, cfg.model, "dsh-config");
    if (typeof cfg.default_model === "string") add(cfg.default_model, cfg.default_model, "dsh-config");
    if (typeof cfg.defaultModel === "string") add(cfg.defaultModel, cfg.defaultModel, "dsh-config");
    if (Array.isArray(cfg.models)) {
      for (const item of cfg.models) {
        if (typeof item === "string") add(item, item, "dsh-config");
        else if (item && typeof item === "object") {
          add(item.id || item.name || item.value, item.display_name || item.name || item.id, "dsh-config");
        }
      }
    } else if (cfg.models && typeof cfg.models === "object") {
      for (const [k, v] of Object.entries(cfg.models)) {
        add(k, (v && typeof v === "object" && (v.display_name || v.name)) || k, "dsh-config");
      }
    }
    const providers = cfg.providers || cfg.provider;
    if (providers && typeof providers === "object") {
      for (const [provName, provCfg] of Object.entries(providers)) {
        if (!provCfg || typeof provCfg !== "object") continue;
        if (Array.isArray(provCfg.models)) {
          for (const item of provCfg.models) {
            if (typeof item === "string") add(item, item, provName);
            else if (item && typeof item === "object") {
              add(item.id || item.name, item.display_name || item.name || item.id, provName);
            }
          }
        } else if (provCfg.models && typeof provCfg.models === "object") {
          for (const [k, v] of Object.entries(provCfg.models)) {
            add(k, (v && typeof v === "object" && (v.display_name || v.name)) || k, provName);
          }
        }
      }
    }
  }

  const envModel = (process.env.DSH_MODEL || "").trim();
  if (envModel) {
    add(envModel, envModel, "dsh-env");
  }

  if (models.length === 0 && discoverDshBinary()) {
    add("deepseek-chat", "DeepSeek Chat", "dsh-default");
    add("deepseek-reasoner", "DeepSeek Reasoner", "dsh-default");
  }

  return models;
}

function cacheToolCallMetadata(nativeSessionId, update) {
  if (!update || typeof update !== "object") return;
  const kind = update.sessionUpdate;
  if (kind !== "tool_call" && kind !== "tool_call_update") return;
  const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId.trim() : "";
  if (!toolCallId) return;

  const cacheKey = JSON.stringify([nativeSessionId, toolCallId]);
  const existing = toolCallCache.get(cacheKey) || {};
  const merged = {
    sessionId: nativeSessionId || existing.sessionId || "",
    title:
      typeof update.title === "string" && update.title.trim()
        ? update.title
        : existing.title,
    kind:
      typeof update.kind === "string" && update.kind.trim()
        ? update.kind
        : existing.kind,
    rawInput:
      update.rawInput !== undefined
        ? update.rawInput
        : existing.rawInput,
  };
  toolCallCache.delete(cacheKey);
  toolCallCache.set(cacheKey, merged);
  while (toolCallCache.size > MAX_TOOL_CALL_CACHE) {
    const oldestKey = toolCallCache.keys().next().value;
    if (oldestKey === undefined) break;
    toolCallCache.delete(oldestKey);
  }
}

function enrichPermissionParams(params) {
  const nextParams = params && typeof params === "object" ? { ...params } : {};
  const nativeSessionId = typeof nextParams.sessionId === "string" ? nextParams.sessionId : "";
  if (nativeSessionId) {
    nextParams.sessionId = toPrefixedId(nativeSessionId);
  }
  const rawToolCall =
    nextParams.toolCall && typeof nextParams.toolCall === "object"
      ? { ...nextParams.toolCall }
      : {};
  const toolCallId =
    typeof rawToolCall.toolCallId === "string" ? rawToolCall.toolCallId.trim() : "";
  const cached = toolCallId ? toolCallCache.get(JSON.stringify([nativeSessionId, toolCallId])) : null;
  if (cached) {
    if ((!rawToolCall.title || typeof rawToolCall.title !== "string") && cached.title) {
      rawToolCall.title = cached.title;
    }
    if ((!rawToolCall.kind || typeof rawToolCall.kind !== "string") && cached.kind) {
      rawToolCall.kind = cached.kind;
    }
    if (rawToolCall.rawInput === undefined && cached.rawInput !== undefined) {
      rawToolCall.rawInput = cached.rawInput;
    }
  }
  nextParams.toolCall = rawToolCall;
  return nextParams;
}

function resolvePermissionResponse(msg, perm) {
  const options = Array.isArray(perm?.options) ? perm.options : [];
  const rejectOnceOpt = options.find(
    (opt) => opt && (opt.kind === "reject_once" || opt.optionId === "reject-once"),
  );
  const failClosed = () =>
    rejectOnceOpt
      ? { outcome: { outcome: "selected", optionId: String(rejectOnceOpt.optionId) } }
      : { outcome: { outcome: "cancelled" } };

  if (!msg || typeof msg !== "object" || msg.error) {
    return { outcome: { outcome: "cancelled" } };
  }

  const outcome = msg.result?.outcome;
  if (!outcome || typeof outcome !== "object") {
    return failClosed();
  }

  if (outcome.outcome === "cancelled") {
    return { outcome: { outcome: "cancelled" } };
  }

  if (outcome.outcome === "selected" && typeof outcome.optionId === "string") {
    const chosenId = outcome.optionId.trim();
    if (options.length > 0) {
      const matched = options.find((opt) => opt && String(opt.optionId) === chosenId);
      if (
        matched &&
        (matched.kind === "allow_once" ||
          matched.kind === "reject_once" ||
          matched.optionId === "allow-once" ||
          matched.optionId === "reject-once")
      ) {
        return { outcome: { outcome: "selected", optionId: String(matched.optionId) } };
      }
      return failClosed();
    }
    if (chosenId === "allow-once" || chosenId === "reject-once") {
      return { outcome: { outcome: "selected", optionId: chosenId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }

  return failClosed();
}

function isChildWritable(proc) {
  return Boolean(
    proc &&
      !proc.killed &&
      proc.exitCode === null &&
      proc.signalCode === null &&
      proc.stdin &&
      !proc.stdin.destroyed,
  );
}

function clearPendingPermissionsForSession(nativeSessionId) {
  for (const [hostReqId, perm] of hostPermissions.entries()) {
    if (perm.sessionId === nativeSessionId) {
      hostPermissions.delete(hostReqId);
    }
  }
}

function cancelSession(nativeId) {
  clearPendingPermissionsForSession(nativeId);
  const turns = inFlightPrompts.get(nativeId);
  if (turns) {
    for (const turn of turns) {
      turn.cancelled = true;
    }
  }
  if (isChildWritable(childProc)) {
    try {
      childProc.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: nativeId },
        }) + "\n",
      );
    } catch {
      // ignore EPIPE during teardown
    }
  }
}

function resetChildState(proc, reason) {
  for (const [reqId, p] of childPending.entries()) {
    if (p.proc !== proc) continue;
    childPending.delete(reqId);
    clearTimeout(p.timer);
    p.reject(new Error(reason));
  }
  if (childProc !== proc) return;
  hostPermissions.clear();
  activeSessions.clear();
  toolCallCache.clear();
  childProc = null;
  childInitialized = false;
  childInitPromise = null;
}

function ensureDshChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null && childProc.signalCode === null) {
    return childProc;
  }
  const { binary: bin, error: inspectError } = inspectDshBinary();
  if (!bin) {
    throw new Error(inspectError);
  }
  const spec = resolveSpawnSpec(bin, buildDshAcpArgs());
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: buildDshChildEnv(),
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
      // ignore EPIPE during teardown
    });
  }

  let closed = false;

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (childProc !== proc) return;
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
        if (msg.error) p.reject(new Error(msg.error.message || "dsh_acp_error"));
        else p.resolve(msg.result ?? null);
      }
      return;
    }
    if (msg.method === "session/update" && msg.params?.sessionId) {
      const nativeSessionId = String(msg.params.sessionId);
      cacheToolCallMetadata(nativeSessionId, msg.params.update);
      msg.params.sessionId = toPrefixedId(nativeSessionId);
      writeOut(msg);
      return;
    }
    if (msg.method === "session/request_permission") {
      const hostReqId = `dshperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const nativeSessionId =
        typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "";
      const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
      hostPermissions.set(hostReqId, {
        childReqId: msg.id,
        options,
        sessionId: nativeSessionId,
      });
      const enrichedParams = enrichPermissionParams(msg.params);
      writeOut({ ...msg, id: hostReqId, params: enrichedParams });
    }
  });

  proc.on("error", (err) => {
    if (closed) return;
    closed = true;
    const errCode =
      err && typeof err === "object" && "code" in err && err.code
        ? String(err.code)
        : "unknown";
    resetChildState(
      proc,
      `dsh ACP failed to start (category=spawn_error, code=${errCode}). Verify DSH_BINARY or PATH configuration.`,
    );
  });

  proc.on("close", (code, signal) => {
    if (closed) return;
    closed = true;
    resetChildState(proc, formatDshExitReason(code, signal, stderrCollector.getText()));
  });

  return proc;
}

function childRequestOnProc(proc, method, params) {
  const id = childNextId++;
  const timeoutMs =
    method === "session/prompt"
      ? resolveTimeoutMs("DSH_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
      : resolveTimeoutMs("DSH_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = childPending.get(String(id));
      if (!pending) return;
      childPending.delete(String(id));
      const timeoutMsg = `dsh ACP request '${method}' timed out after ${formatDuration(timeoutMs)} (category=rpc_timeout). Run 'dsh --version' locally to verify responsiveness.`;
      if (method === "session/prompt") {
        if (childProc === proc && params?.sessionId) cancelSession(params.sessionId);
      } else {
        forceKillChild(proc);
        resetChildState(proc, timeoutMsg);
      }
      reject(new Error(timeoutMsg));
    }, timeoutMs);
    childPending.set(String(id), { resolve, reject, timer, proc });
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch (err) {
      childPending.delete(String(id));
      clearTimeout(timer);
      reject(
        new Error(
          `Failed to send '${method}' request to dsh ACP: ${err instanceof Error ? err.message : String(err)}. Retry or restart the session.`,
        ),
      );
    }
  });
}

function childRequest(method, params) {
  const proc = ensureDshChild();
  return childRequestOnProc(proc, method, params);
}

async function ensureChildInit() {
  const proc = ensureDshChild();
  if (childInitialized) return;
  if (childInitPromise) {
    return childInitPromise;
  }
  const initPromise = childRequestOnProc(proc, "initialize", {
    protocolVersion: 1,
    clientInfo: { name: "AgentHub", version: "2.8.0" },
    clientCapabilities: {},
  })
    .then((initRes) => {
      if (childProc !== proc) {
        throw new Error(
          "dsh ACP exited during initialization (category=process_closed). Retry or check local dsh configuration.",
        );
      }
      ingestConfigOptions(initRes?.configOptions);
      childInitialized = true;
    })
    .catch((err) => {
      if (childProc === proc) {
        childInitialized = false;
      }
      throw err;
    })
    .finally(() => {
      if (childInitPromise === initPromise) {
        childInitPromise = null;
      }
    });
  childInitPromise = initPromise;
  return initPromise;
}

function reapChildProcess(timeoutMs = REAP_TIMEOUT_MS) {
  const proc = childProc;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    let graceTimer = null;
    let killTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve();
    };

    proc.once("exit", finish);

    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.end();
      }
    } catch {
      // ignore
    }

    try {
      proc.kill("SIGTERM");
    } catch {
      finish();
      return;
    }

    graceTimer = setTimeout(() => {
      forceKillChild(proc);
      killTimer = setTimeout(finish, 300);
      killTimer.unref?.();
    }, timeoutMs);
    graceTimer.unref?.();
  });
}

async function shutdownAndExit(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  await reapChildProcess(REAP_TIMEOUT_MS);
  process.exit(code);
}

function findConfigOptionId(configOptions, category, fallbackIds) {
  if (Array.isArray(configOptions)) {
    const byCategory = configOptions.find((o) => o && o.category === category && typeof o.id === "string");
    if (byCategory) return byCategory.id;
    for (const fid of fallbackIds) {
      const byId = configOptions.find((o) => o && o.id === fid);
      if (byId) return byId.id;
    }
  }
  return fallbackIds[0];
}

async function applyMetaConfigOptions(nativeSessionId, meta, shouldAbort = null) {
  if (!meta || typeof meta !== "object") return;
  const state = activeSessions.get(nativeSessionId) || {
    cwd: "",
    configOptions: null,
    model: null,
    effort: null,
  };

  if (typeof meta.model === "string" && meta.model.trim()) {
    const modelVal = meta.model.trim();
    if (modelVal !== state.model) {
      const configId = findConfigOptionId(state.configOptions, "model", ["model"]);
      const res = await childRequest("session/set_config_option", {
        sessionId: nativeSessionId,
        configId,
        value: modelVal,
      });
      state.model = modelVal;
      if (Array.isArray(res?.configOptions)) {
        state.configOptions = res.configOptions;
        ingestConfigOptions(res.configOptions);
      }
      activeSessions.set(nativeSessionId, state);
    }
  }

  if (shouldAbort && shouldAbort()) {
    return;
  }

  if (typeof meta.effort === "string" && meta.effort.trim()) {
    const effortVal = meta.effort.trim();
    if (effortVal !== state.effort) {
      const configId = findConfigOptionId(state.configOptions, "thought_level", [
        "reasoning_effort",
        "effort",
      ]);
      const res = await childRequest("session/set_config_option", {
        sessionId: nativeSessionId,
        configId,
        value: effortVal,
      });
      state.effort = effortVal;
      if (Array.isArray(res?.configOptions)) {
        state.configOptions = res.configOptions;
        ingestConfigOptions(res.configOptions);
      }
    }
  }

  activeSessions.set(nativeSessionId, state);
}

function parseTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.floor(raw) : Math.floor(raw * 1000);
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

async function discoverSessions() {
  if (!discoverDshBinary()) return [];
  await ensureChildInit();

  const sessions = [];
  const seenIds = new Set();
  const seenCursors = new Set();
  let cursor = null;

  for (let page = 0; page < MAX_DISCOVER_PAGES; page += 1) {
    const reqParams = cursor ? { cursor } : {};
    const res = await childRequest("session/list", reqParams);
    const items = Array.isArray(res?.sessions) ? res.sessions : [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const nativeId = String(item.sessionId || item.id || "").trim();
      if (!isValidNativeSessionId(nativeId) || seenIds.has(nativeId)) continue;
      seenIds.add(nativeId);
      const lastMs =
        parseTimestampMs(item.updatedAt) ||
        parseTimestampMs(item.updated_at) ||
        parseTimestampMs(item.lastActivityAt) ||
        parseTimestampMs(item.last_activity_at_ms);
      sessions.push({
        id: toPrefixedId(nativeId),
        cwd: typeof item.cwd === "string" ? item.cwd : "",
        title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : null,
        model: typeof item.model === "string" && item.model.trim() ? item.model.trim() : null,
        last_activity_at_ms: lastMs,
        resumable: true,
        status: { type: "idle" },
      });
    }
    const nextCursor =
      typeof res?.nextCursor === "string" && res.nextCursor.trim()
        ? res.nextCursor.trim()
        : typeof res?.next_cursor === "string" && res.next_cursor.trim()
          ? res.next_cursor.trim()
          : null;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return sessions.sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0));
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: 1,
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: true },
          capabilities: {
            discover: true,
            launch: true,
            resume: true,
            models: true,
            history: false,
            approvals: true,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const { binary: bin, error: inspectError } = inspectDshBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error: inspectError,
          });
          break;
        }
        const probeTimeoutMs = resolveTimeoutMs("DSH_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
        let version = null;
        let error = null;
        let available = false;
        try {
          const probeSpec = resolveSpawnSpec(bin, ["--version"]);
          const out = spawnSync(probeSpec.command, probeSpec.args, {
            encoding: "utf8",
            timeout: probeTimeoutMs,
            killSignal: "SIGKILL",
            maxBuffer: 1024 * 1024,
            env: buildDshChildEnv(),
            ...probeSpec.options,
          });
          if (out.error) {
            const errCode =
              typeof out.error === "object" && "code" in out.error && out.error.code
                ? String(out.error.code)
                : "unknown";
            if (errCode === "ETIMEDOUT") {
              error = `dsh --version timed out after ${formatDuration(probeTimeoutMs)} (category=probe_timeout). Verify dsh responsiveness locally.`;
            } else if (errCode === "EACCES" || errCode === "EPERM") {
              error = `dsh --version failed to execute (category=probe_spawn_error, code=${errCode}, permission error). Ensure the binary is executable (chmod +x) or update DSH_BINARY.`;
            } else if (errCode === "ENOENT") {
              error =
                "dsh --version failed to execute (category=probe_spawn_error, code=ENOENT, missing binary or dependency). Verify DSH_BINARY or PATH configuration.";
            } else if (errCode === "ENOEXEC") {
              error =
                "dsh --version failed to execute (category=probe_spawn_error, code=ENOEXEC, invalid executable). Verify DSH_BINARY points to a runnable executable.";
            } else {
              error = `dsh --version failed to execute (category=probe_spawn_error, code=${errCode}). Verify DSH_BINARY or PATH configuration.`;
            }
          } else if (out.status === 0) {
            available = true;
            const firstLine = (out.stdout || "").trim().split(/\r?\n/, 1)[0].trim();
            version = /^(?:dsh\s+)?v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?$/i.test(firstLine)
              ? firstLine.slice(0, 80)
              : null;
          } else if (out.signal) {
            const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
            const { category, hint } = classifyDshExitDiagnostics(out.status, out.signal, stderrText);
            error = `dsh --version terminated by signal (category=probe_signal, signal=${out.signal}, ${category}). ${hint}`;
          } else {
            const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
            const { category, hint } = classifyDshExitDiagnostics(out.status, null, stderrText);
            error = `dsh --version failed (category=probe_exit, code=${out.status ?? "unknown"}, ${category}). ${hint}`;
          }
        } catch (err) {
          const errCode =
            err && typeof err === "object" && "code" in err && err.code
              ? String(err.code)
              : "unknown";
          error = `dsh probe failed (category=probe_error, code=${errCode}). Verify DSH_BINARY or PATH configuration.`;
        }
        sendResult(id, {
          available,
          binary_path: bin,
          version,
          error,
        });
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: await discoverSessions() });
        break;
      }
      case "agenthub/models": {
        sendResult(id, { models: listModels() });
        break;
      }
      case "agenthub/history": {
        sendResult(id, { items: [] });
        break;
      }
      case "session/new": {
        await ensureChildInit();
        const cwd = typeof params.cwd === "string" ? params.cwd.trim() : "";
        const upstreamParams = {
          cwd,
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/new", upstreamParams);
        const nativeId = String(res?.sessionId || "").trim();
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32000, "Upstream session/new returned invalid sessionId");
          break;
        }
        ingestConfigOptions(res?.configOptions);
        activeSessions.set(nativeId, {
          cwd,
          configOptions: Array.isArray(res?.configOptions) ? res.configOptions : null,
          model: null,
          effort: null,
        });
        if (params._meta) {
          await applyMetaConfigOptions(nativeId, params._meta);
        }
        const updatedState = activeSessions.get(nativeId);
        sendResult(id, {
          ...(res || {}),
          ...(updatedState?.configOptions ? { configOptions: updatedState.configOptions } : {}),
          sessionId: toPrefixedId(nativeId),
        });
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const cwd = typeof params.cwd === "string" ? params.cwd.trim() : "";
        if (cwd && !isAbsolutePath(cwd)) {
          sendError(id, -32602, "session/load requires an absolute cwd");
          break;
        }
        if (activeSessions.has(nativeId)) {
          const existing = activeSessions.get(nativeId);
          sendResult(id, {
            sessionId: toPrefixedId(nativeId),
            ...(existing?.configOptions ? { configOptions: existing.configOptions } : {}),
          });
          break;
        }
        if (!isAbsolutePath(cwd)) {
          sendError(id, -32602, "session/load requires an absolute cwd");
          break;
        }
        await ensureChildInit();
        const res = await childRequest("session/resume", {
          sessionId: nativeId,
          cwd,
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        });
        ingestConfigOptions(res?.configOptions);
        activeSessions.set(nativeId, {
          cwd,
          configOptions: Array.isArray(res?.configOptions) ? res.configOptions : null,
          model: null,
          effort: null,
        });
        sendResult(id, {
          ...(res || {}),
          sessionId: toPrefixedId(nativeId),
        });
        break;
      }
      case "session/prompt": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        let turns = inFlightPrompts.get(nativeId);
        if (!turns) {
          turns = new Set();
          inFlightPrompts.set(nativeId, turns);
        }
        const turn = { cancelled: false, dispatched: false };
        turns.add(turn);
        try {
          await ensureChildInit();
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          if (params._meta) {
            await applyMetaConfigOptions(nativeId, params._meta, () => turn.cancelled);
          }
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          turn.dispatched = true;
          const upstreamParams = {
            sessionId: nativeId,
            prompt: params.prompt,
          };
          const res = await childRequest("session/prompt", upstreamParams);
          sendResult(id, res);
        } finally {
          const currentTurns = inFlightPrompts.get(nativeId);
          if (currentTurns) {
            currentTurns.delete(turn);
            if (currentTurns.size === 0) {
              inFlightPrompts.delete(nativeId);
              clearPendingPermissionsForSession(nativeId);
              for (const [key, metadata] of toolCallCache) {
                if (metadata.sessionId === nativeId) toolCallCache.delete(key);
              }
            }
          }
        }
        break;
      }
      case "session/cancel": {
        const nativeId = toNativeId(String(params?.sessionId || ""));
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        cancelSession(nativeId);
        sendResult(id, {});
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
      const key = String(msg.id);
      const perm = hostPermissions.get(key);
      if (perm !== undefined) {
        hostPermissions.delete(key);
        if (isChildWritable(childProc)) {
          const safeResult = resolvePermissionResponse(msg, perm);
          try {
            childProc.stdin.write(
              JSON.stringify({ jsonrpc: "2.0", id: perm.childReqId, result: safeResult }) + "\n",
            );
          } catch {
            // ignore EPIPE during teardown
          }
        }
      }
      return;
    }
    if (msg.method === "session/cancel" && msg.id === undefined) {
      const nativeId = toNativeId(String(msg.params?.sessionId || ""));
      if (isValidNativeSessionId(nativeId)) {
        cancelSession(nativeId);
      }
      return;
    }
    if (msg.id !== undefined && msg.method) {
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
