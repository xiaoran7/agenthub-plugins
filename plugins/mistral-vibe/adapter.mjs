import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-mistral-vibe-acp";
const PLUGIN_VERSION = "1.0.0";
const DEFAULT_MODEL = "mistral-large-4-0";
const REAP_TIMEOUT_MS = 1500;
const PROBE_TIMEOUT_MS = 2500;

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function vibeHome() {
  const override = (process.env.VIBE_HOME || "").trim();
  return override || path.join(homeDir(), ".vibe");
}

function toPrefixedId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith("vibe_") ? id : `vibe_${id}`;
}

function toNativeId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith("vibe_") ? id.slice(5) : id;
}

export function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (nativeId === "." || nativeId === ".." || nativeId.includes("\0")) return false;
  return NATIVE_SESSION_ID_RE.test(nativeId);
}

function isContainedPath(parentDir, targetPath) {
  const prefix = parentDir.endsWith(path.sep) ? parentDir : `${parentDir}${path.sep}`;
  return targetPath.startsWith(prefix);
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
    options: platform === "win32" ? { windowsHide: true } : {},
  };
}

function discoverVibeBinary() {
  const override = (process.env.VIBE_ACP_BIN || "").trim();
  if (override) {
    return isExecutableFile(override) ? override : null;
  }

  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `vibe-acp${ext}`);
      if (isExecutableFile(full)) return full;
    }
  }

  const home = homeDir();
  const fallbackDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".vibe", "bin"),
  ];
  for (const dir of fallbackDirs) {
    for (const ext of exts) {
      const full = path.join(dir, `vibe-acp${ext}`);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
}

function stripTomlComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlString(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseVibeConfigToml(content) {
  let activeModel = null;
  const models = [];
  let section = null;
  let currentModel = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    if (line.startsWith("[[") && line.endsWith("]]")) {
      const name = line.slice(2, -2).trim();
      if (name === "models") {
        section = "models";
        currentModel = {};
        models.push(currentModel);
      } else {
        section = "other";
        currentModel = null;
      }
      continue;
    }

    if (line.startsWith("[") && line.endsWith("]")) {
      section = "other";
      currentModel = null;
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = parseTomlString(line.slice(eqIdx + 1));

    if (section === null && key === "active_model" && val) {
      activeModel = val;
    } else if (section === "models" && currentModel) {
      if (key === "name" || key === "alias" || key === "provider" || key === "id") {
        currentModel[key] = val;
      }
    }
  }

  return { activeModel, models };
}

function listModels() {
  const configPath = path.join(vibeHome(), "config.toml");
  const models = [];
  const seen = new Set();

  const addModel = (id, name, provider) => {
    const cleanId = String(id || "").trim();
    if (!cleanId || seen.has(cleanId.toLowerCase())) return;
    seen.add(cleanId.toLowerCase());
    const cleanName = String(name || cleanId).trim() || cleanId;
    models.push({
      id: cleanId,
      name: cleanName,
      display_name: cleanName !== cleanId ? `${cleanId} (${cleanName})` : cleanId,
      upstream_provider: String(provider || "mistral").trim() || "mistral",
    });
  };

  if (fs.existsSync(configPath)) {
    try {
      const parsed = parseVibeConfigToml(fs.readFileSync(configPath, "utf8"));
      const entries = parsed.models.filter((m) => m.alias || m.name || m.id);
      if (parsed.activeModel) {
        const matched = entries.find(
          (m) =>
            m.alias === parsed.activeModel ||
            m.name === parsed.activeModel ||
            m.id === parsed.activeModel,
        );
        if (matched) {
          addModel(
            matched.alias || matched.id || matched.name,
            matched.name || matched.alias || matched.id,
            matched.provider,
          );
        } else {
          addModel(parsed.activeModel, parsed.activeModel, "mistral");
        }
      }
      for (const m of entries) {
        addModel(m.alias || m.id || m.name, m.name || m.alias || m.id, m.provider);
      }
    } catch {
      // fall through to default model
    }
  }

  if (models.length === 0) {
    addModel(DEFAULT_MODEL, DEFAULT_MODEL, "mistral");
  }
  return models;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function parseTimeMs(val) {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val > 1e12 ? Math.floor(val) : Math.floor(val * 1000);
  }
  if (typeof val === "string" && val.trim()) {
    const ms = Date.parse(val);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof part.text === "string") return part.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object" && typeof content.text === "string") {
    return content.text;
  }
  return "";
}

function getRealSessionsRoot() {
  const sessionsRoot = path.join(vibeHome(), "logs", "session");
  try {
    if (!fs.existsSync(sessionsRoot) || !fs.statSync(sessionsRoot).isDirectory()) {
      return null;
    }
    return fs.realpathSync(sessionsRoot);
  } catch {
    return null;
  }
}

function resolveContainedSessionDir(realSessionsRoot, dirName) {
  if (!dirName || dirName === "." || dirName === ".." || dirName.includes("\0")) return null;
  const candidate = path.resolve(realSessionsRoot, dirName);
  if (!isContainedPath(realSessionsRoot, candidate)) return null;
  try {
    const realCandidate = fs.realpathSync(candidate);
    if (!isContainedPath(realSessionsRoot, realCandidate)) return null;
    if (!fs.statSync(realCandidate).isDirectory()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

function resolveContainedFile(realSessionsRoot, realSessionDir, fileName) {
  const candidate = path.resolve(realSessionDir, fileName);
  if (!isContainedPath(realSessionDir, candidate)) return null;
  try {
    const realFile = fs.realpathSync(candidate);
    if (!isContainedPath(realSessionsRoot, realFile)) return null;
    if (!isContainedPath(realSessionDir, realFile)) return null;
    if (!fs.statSync(realFile).isFile()) return null;
    return realFile;
  } catch {
    return null;
  }
}

function readFirstUserTitle(messagesPath) {
  if (!messagesPath) return null;
  try {
    const raw = fs.readFileSync(messagesPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (msg?.role === "user") {
        const text = extractText(msg.content).trim();
        if (text) return text.slice(0, 160);
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function discoverSessions() {
  const realSessionsRoot = getRealSessionsRoot();
  if (!realSessionsRoot) return [];

  const hasBin = Boolean(discoverVibeBinary());
  const seen = new Map();

  let entries = [];
  try {
    entries = fs.readdirSync(realSessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    const realSessionDir = resolveContainedSessionDir(realSessionsRoot, entry.name);
    if (!realSessionDir) continue;

    const metaPath = resolveContainedFile(realSessionsRoot, realSessionDir, "meta.json");
    const messagesPath = resolveContainedFile(realSessionsRoot, realSessionDir, "messages.jsonl");
    const meta = metaPath ? readJsonSafe(metaPath) : null;
    if (!meta && !messagesPath) continue;

    const rawId = String(meta?.session_id || meta?.sessionId || entry.name).trim();
    if (!isValidNativeSessionId(rawId)) continue;

    const cwd =
      String(
        meta?.environment?.working_directory ||
          meta?.working_directory ||
          meta?.cwd ||
          homeDir(),
      ).trim() || homeDir();

    const model =
      String(meta?.config?.active_model || meta?.model || "").trim() || null;

    let title =
      typeof meta?.title === "string" && meta.title.trim()
        ? meta.title.trim().slice(0, 160)
        : null;
    if (!title) {
      title = readFirstUserTitle(messagesPath);
    }

    const statSource = messagesPath || metaPath;
    let mtimeMs = 0;
    try {
      mtimeMs = Math.floor(fs.statSync(statSource).mtimeMs || 0);
    } catch {
      mtimeMs = 0;
    }

    const lastMs =
      parseTimeMs(meta?.end_time) ||
      parseTimeMs(meta?.updated_at) ||
      parseTimeMs(meta?.start_time) ||
      mtimeMs;

    const stats = meta?.stats && typeof meta.stats === "object" ? meta.stats : null;
    const promptTokens = Number(stats?.session_prompt_tokens || 0);
    const completionTokens = Number(stats?.session_completion_tokens || 0);
    const totalTokens =
      Number(stats?.session_total_llm_tokens || 0) || promptTokens + completionTokens;
    const requestCount = Number(stats?.steps || 0);

    const prefixed = toPrefixedId(rawId);
    const existing = seen.get(prefixed);
    if (!existing || lastMs >= (existing.last_activity_at_ms || 0)) {
      const record = {
        id: prefixed,
        cwd,
        title,
        model,
        last_activity_at_ms: lastMs,
        resumable: hasBin,
        status: { type: "idle" },
      };
      if (totalTokens > 0 || promptTokens > 0 || completionTokens > 0) {
        record.prompt_tokens = promptTokens;
        record.completion_tokens = completionTokens;
        record.total_tokens = totalTokens;
      }
      if (requestCount > 0) {
        record.request_count = requestCount;
      }
      seen.set(prefixed, record);
    }
  }

  return Array.from(seen.values())
    .sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0))
    .slice(0, 200);
}

function findSessionMessagesPath(nativeId) {
  if (!isValidNativeSessionId(nativeId)) return null;
  const realSessionsRoot = getRealSessionsRoot();
  if (!realSessionsRoot) return null;

  const directDir = resolveContainedSessionDir(realSessionsRoot, nativeId);
  if (directDir) {
    const directMessages = resolveContainedFile(realSessionsRoot, directDir, "messages.jsonl");
    if (directMessages) return directMessages;
  }

  let entries = [];
  try {
    entries = fs.readdirSync(realSessionsRoot, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const entry of entries) {
    const realSessionDir = resolveContainedSessionDir(realSessionsRoot, entry.name);
    if (!realSessionDir) continue;
    const metaPath = resolveContainedFile(realSessionsRoot, realSessionDir, "meta.json");
    const meta = metaPath ? readJsonSafe(metaPath) : null;
    const metaId = String(meta?.session_id || meta?.sessionId || "").trim();
    if (metaId === nativeId) {
      const messagesPath = resolveContainedFile(realSessionsRoot, realSessionDir, "messages.jsonl");
      if (messagesPath) return messagesPath;
    }
  }
  return null;
}

function loadHistory(nativeId) {
  const messagesPath = findSessionMessagesPath(nativeId);
  if (!messagesPath) return [];

  let raw;
  try {
    raw = fs.readFileSync(messagesPath, "utf8");
  } catch {
    return [];
  }

  const lines = raw.split(/\r?\n/).filter(Boolean).slice(-600);
  const items = [];
  const toolItemById = new Map();
  let idx = 0;

  for (const line of lines) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (!msg || typeof msg !== "object") continue;

    if (msg.role === "user") {
      const text = extractText(msg.content).trim();
      if (text) {
        idx += 1;
        items.push({ id: `vibe_hist_${idx}`, type: "userMessage", text });
      }
    } else if (msg.role === "assistant") {
      if (typeof msg.reasoning_content === "string" && msg.reasoning_content.trim()) {
        idx += 1;
        items.push({
          id: `vibe_hist_${idx}`,
          type: "thinking",
          text: msg.reasoning_content.trim(),
        });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          idx += 1;
          const item = {
            id: `vibe_hist_${idx}`,
            type: "commandExecution",
            command: String(tc?.function?.name || tc?.name || "tool"),
            output: "",
            status: "completed",
          };
          items.push(item);
          if (tc?.id) {
            toolItemById.set(String(tc.id), item);
          }
        }
      }
      const text = extractText(msg.content).trim();
      if (text) {
        idx += 1;
        items.push({ id: `vibe_hist_${idx}`, type: "agentMessage", text });
      }
    } else if (msg.role === "tool") {
      const output = extractText(msg.content);
      const callId = msg.tool_call_id ? String(msg.tool_call_id) : "";
      const existingTool = callId ? toolItemById.get(callId) : null;
      if (existingTool) {
        existingTool.output = output;
      } else {
        idx += 1;
        items.push({
          id: `vibe_hist_${idx}`,
          type: "commandExecution",
          command: String(msg.name || "tool"),
          output,
          status: "completed",
        });
      }
    }
  }

  return items;
}

function resolveChildCwd(requestedCwd) {
  const candidates = [
    typeof requestedCwd === "string" ? requestedCwd.trim() : "",
    process.cwd(),
    homeDir(),
    os.tmpdir(),
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        return dir;
      }
    } catch {
      // try next candidate
    }
  }
  return os.tmpdir();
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
let permSeq = 0;
let shuttingDown = false;
const childPending = new Map();
const hostPermissions = new Map();
const sessionModels = new Map();
const activePromptTurns = new Map();

function registerPromptTurn(nativeId) {
  const turn = { cancelled: false };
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

function cancelSession(nativeId, params) {
  const turns = activePromptTurns.get(nativeId);
  if (turns) {
    for (const turn of turns) {
      turn.cancelled = true;
    }
  }
  if (childProc && !childProc.killed && childProc.stdin && !childProc.stdin.destroyed) {
    const nextParams = { ...(params && typeof params === "object" ? params : {}), sessionId: nativeId };
    childProc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n",
    );
  }
}

function resetChildState(proc, reason) {
  if (childProc !== proc) return;
  for (const [, p] of childPending.entries()) {
    p.reject(new Error(reason));
  }
  childPending.clear();
  hostPermissions.clear();
  sessionModels.clear();
  childProc = null;
  childInitialized = false;
  childInitPromise = null;
}

function ensureVibeChild(cwd) {
  if (childProc && !childProc.killed && childProc.exitCode === null && childProc.signalCode === null) {
    return childProc;
  }
  const bin = discoverVibeBinary();
  if (!bin) {
    throw new Error("vibe-acp 未在 VIBE_ACP_BIN、PATH、~/.local/bin 或 ~/.vibe/bin 中找到");
  }
  const spec = resolveSpawnSpec(bin, []);
  const proc = spawn(spec.command, spec.args, {
    cwd: resolveChildCwd(cwd),
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });
  childProc = proc;
  childInitialized = false;
  childInitPromise = null;

  if (proc.stderr) {
    proc.stderr.resume();
  }
  if (proc.stdin) {
    proc.stdin.on("error", () => {
      // ignore EPIPE during teardown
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

    if (msg.id !== undefined && msg.method === undefined) {
      const pending = childPending.get(String(msg.id));
      if (pending) {
        childPending.delete(String(msg.id));
        if (msg.error) {
          const err = new Error(msg.error.message || "vibe_acp_error");
          if (typeof msg.error.code === "number") err.rpcCode = msg.error.code;
          pending.reject(err);
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }

    if (msg.method === "session/update") {
      const nextParams = msg.params && typeof msg.params === "object" ? { ...msg.params } : {};
      if (nextParams.sessionId) {
        nextParams.sessionId = toPrefixedId(String(nextParams.sessionId));
      }
      writeOut({ jsonrpc: "2.0", method: "session/update", params: nextParams });
      return;
    }

    if (msg.method === "session/request_permission") {
      permSeq += 1;
      const hostReqId = `vibeperm_${Date.now()}_${permSeq}`;
      hostPermissions.set(hostReqId, msg.id);
      const nextParams = msg.params && typeof msg.params === "object" ? { ...msg.params } : {};
      if (nextParams.sessionId) {
        nextParams.sessionId = toPrefixedId(String(nextParams.sessionId));
      }
      writeOut({ jsonrpc: "2.0", id: hostReqId, method: msg.method, params: nextParams });
    }
  });

  proc.on("error", (err) => {
    const errCode =
      err && typeof err === "object" && "code" in err && err.code
        ? String(err.code)
        : "unknown";
    resetChildState(
      proc,
      `vibe-acp failed to start (category=spawn_error, code=${errCode}). Verify VIBE_ACP_BIN or PATH configuration.`,
    );
  });

  proc.on("exit", (code, signal) => {
    const reason = signal
      ? `vibe-acp terminated unexpectedly (category=process_signal, signal=${signal}). Check local vibe-acp health and retry.`
      : code !== null && code !== 0
        ? `vibe-acp exited unexpectedly (category=process_exit, code=${code}). Run 'vibe-acp --version' locally to inspect diagnostics.`
        : `vibe-acp closed unexpectedly (category=process_closed, code=${code ?? "null"}). Retry or check local vibe-acp configuration.`;
    resetChildState(proc, reason);
  });

  return proc;
}

function childRequest(method, params, cwd) {
  const proc = ensureVibeChild(cwd);
  const id = childNextId++;
  return new Promise((resolve, reject) => {
    childPending.set(String(id), { resolve, reject });
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch (err) {
      childPending.delete(String(id));
      reject(err);
    }
  });
}

async function ensureChildInit(cwd) {
  ensureVibeChild(cwd);
  if (childInitialized) return;
  if (!childInitPromise) {
    childInitPromise = childRequest(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: { name: "AgentHub", version: "2.8.0" },
        clientCapabilities: {},
      },
      cwd,
    ).then(() => {
      childInitialized = true;
    }).catch((err) => {
      childInitPromise = null;
      throw err;
    });
  }
  await childInitPromise;
}

async function applySessionModelIfNeeded(nativeSid, requestedModel, cwd) {
  const model = typeof requestedModel === "string" ? requestedModel.trim() : "";
  if (!model || !nativeSid) return;
  if (sessionModels.get(nativeSid) === model) return;
  await childRequest(
    "session/set_config_option",
    {
      sessionId: nativeSid,
      configId: "model",
      value: model,
    },
    cwd,
  );
  sessionModels.set(nativeSid, model);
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
            approvals: true,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const bin = discoverVibeBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error: "vibe-acp 未在 VIBE_ACP_BIN、PATH、~/.local/bin 或 ~/.vibe/bin 中找到",
          });
          break;
        }
        let version = null;
        let error = null;
        let available = false;
        try {
          const probeSpec = resolveSpawnSpec(bin, ["--version"]);
          const out = spawnSync(probeSpec.command, probeSpec.args, {
            encoding: "utf8",
            timeout: PROBE_TIMEOUT_MS,
            ...probeSpec.options,
          });
          if (out.error) {
            const errCode =
              typeof out.error === "object" && "code" in out.error && out.error.code
                ? String(out.error.code)
                : "unknown";
            error =
              errCode === "ETIMEDOUT"
                ? "vibe-acp --version timed out (category=probe_timeout). Verify vibe-acp responsiveness locally."
                : `vibe-acp --version failed to execute (category=probe_spawn_error, code=${errCode}). Verify VIBE_ACP_BIN or PATH configuration.`;
          } else if (out.status === 0) {
            available = true;
            const rawVer = (out.stdout || "").trim();
            version = rawVer ? rawVer.split(/\r?\n/)[0].trim().slice(0, 80) : null;
          } else if (out.signal) {
            error = `vibe-acp --version terminated by signal (category=probe_signal, signal=${out.signal}). Run 'vibe-acp --version' locally to inspect diagnostics.`;
          } else {
            error = `vibe-acp --version failed (category=probe_exit, code=${out.status ?? "unknown"}). Run 'vibe-acp --version' locally to inspect diagnostics.`;
          }
        } catch (err) {
          const errCode =
            err && typeof err === "object" && "code" in err && err.code
              ? String(err.code)
              : "unknown";
          error = `vibe-acp probe failed (category=probe_error, code=${errCode}). Verify VIBE_ACP_BIN or PATH configuration.`;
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
        sendResult(id, { sessions: discoverSessions() });
        break;
      }
      case "agenthub/models": {
        sendResult(id, { models: listModels() });
        break;
      }
      case "agenthub/history": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        sendResult(id, { items: loadHistory(nativeId) });
        break;
      }
      case "session/new": {
        const cwd = resolveChildCwd(params?.cwd);
        await ensureChildInit(cwd);
        const childParams = {
          ...params,
          cwd,
          mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/new", childParams, cwd);
        const nativeSid = res?.sessionId ? String(res.sessionId) : "";
        if (nativeSid && params?._meta?.model) {
          await applySessionModelIfNeeded(nativeSid, params._meta.model, cwd);
        }
        sendResult(id, { ...res, sessionId: nativeSid ? toPrefixedId(nativeSid) : "" });
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const cwd = resolveChildCwd(params?.cwd);
        await ensureChildInit(cwd);
        const childParams = {
          ...params,
          sessionId: nativeId,
          cwd,
          mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/load", childParams, cwd);
        sendResult(id, { ...res, sessionId: toPrefixedId(nativeId) });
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
          const cwd = resolveChildCwd(params?.cwd);
          await ensureChildInit(cwd);
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          if (params?._meta?.model) {
            await applySessionModelIfNeeded(nativeId, params._meta.model, cwd);
          }
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          const childParams = { ...params, sessionId: nativeId };
          const res = await childRequest("session/prompt", childParams, cwd);
          sendResult(id, res);
        } finally {
          unregisterPromptTurn(nativeId, turn);
        }
        break;
      }
      case "session/cancel": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        cancelSession(nativeId, params);
        sendResult(id, {});
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const code = typeof err?.rpcCode === "number" ? err.rpcCode : -32000;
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
      const key = String(msg.id);
      const childReqId = hostPermissions.get(key);
      if (childReqId !== undefined) {
        hostPermissions.delete(key);
        if (childProc && !childProc.killed && childProc.stdin && !childProc.stdin.destroyed) {
          if (msg.error !== undefined) {
            childProc.stdin.write(
              JSON.stringify({ jsonrpc: "2.0", id: childReqId, error: msg.error }) + "\n",
            );
          } else {
            const result = msg.result ?? { outcome: { outcome: "cancelled" } };
            childProc.stdin.write(
              JSON.stringify({ jsonrpc: "2.0", id: childReqId, result }) + "\n",
            );
          }
        }
      }
      return;
    }

    if (msg.method === "session/cancel" && msg.id === undefined) {
      const nativeId = toNativeId(
        typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "",
      );
      if (!isValidNativeSessionId(nativeId)) return;
      cancelSession(nativeId, msg.params);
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
