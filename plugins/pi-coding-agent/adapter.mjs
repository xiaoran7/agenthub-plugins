import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-pi-coding-agent-acp";
const PLUGIN_VERSION = "1.0.0";
const RPC_REQUEST_TIMEOUT_MS = 15_000;
const LEGACY_AGENT_END_GRACE_MS = 120;
const CHILD_SHUTDOWN_SIGTERM_MS = 400;
const CHILD_SHUTDOWN_SIGKILL_MS = 400;

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function discoverPiAgentDir() {
  const override = (process.env.PI_CODING_AGENT_DIR || "").trim();
  return override || path.join(homeDir(), ".pi", "agent");
}

function discoverPiSessionsRoot() {
  const override = (process.env.PI_CODING_AGENT_SESSION_DIR || "").trim();
  return override || path.join(discoverPiAgentDir(), "sessions");
}

const SESSION_PREFIX = "pi_agent_";

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`;
}

function toNativeId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
}

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (nativeId === "." || nativeId === ".." || nativeId.includes("\0")) return false;
  return NATIVE_SESSION_ID_RE.test(nativeId);
}

function isContainedPath(parentDir, targetPath) {
  const prefix = parentDir.endsWith(path.sep) ? parentDir : `${parentDir}${path.sep}`;
  return targetPath.startsWith(prefix);
}

function resolveContainedFile(baseDir, candidatePath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (!isContainedPath(resolvedBase, resolvedCandidate)) return null;
  try {
    const realBase = fs.realpathSync(resolvedBase);
    const realCandidate = fs.realpathSync(resolvedCandidate);
    if (!isContainedPath(realBase, realCandidate)) return null;
    if (!fs.statSync(realCandidate).isFile()) return null;
    return realCandidate;
  } catch {
    return null;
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
    options: {},
  };
}

/**
 * Strict LF-only JSONL stream splitter using StringDecoder("utf8").
 * Per earendil-works/pi v1.12.0 jsonl.ts and rpc.md, Node.js readline MUST NOT
 * be used because it splits on Unicode line separators U+2028 and U+2029 inside
 * valid JSON strings.
 */
export function attachLfLineReader(stream, onLine) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const emitLine = (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    onLine(line);
  };

  stream.on("data", (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      emitLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
    }
  });

  stream.on("end", () => {
    buffer += decoder.end();
    if (buffer.length > 0) {
      emitLine(buffer);
      buffer = "";
    }
  });
}

function splitStrictLfLines(text) {
  const rawLines = String(text || "").split("\n");
  return rawLines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function discoverPiBinary() {
  const override = (process.env.PI_BINARY || process.env.PI_CODING_AGENT_BINARY || "").trim();
  if (override) {
    return fs.existsSync(override) && fs.statSync(override).isFile() ? override : null;
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "pi"),
    path.join(home, ".local", "bin", "pi.exe"),
    path.join(home, ".local", "bin", "pi.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "pi.cmd"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `pi${ext}`);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    }
  }
  return null;
}

function parseSemver(versionStr) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(versionStr || ""));
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(versionStr, target) {
  const parsed = parseSemver(versionStr);
  if (!parsed) return true; // Default to modern v1.12.0+ agent_settled protocol
  for (let i = 0; i < 3; i += 1) {
    if (parsed[i] > target[i]) return true;
    if (parsed[i] < target[i]) return false;
  }
  return true;
}

let cachedBinaryVersion = { binary: null, version: null };

function probeBinaryVersion(binary) {
  if (!binary) return null;
  if (cachedBinaryVersion.binary === binary && cachedBinaryVersion.version !== null) {
    return cachedBinaryVersion.version;
  }
  try {
    const probeSpec = resolveSpawnSpec(binary, ["--version"]);
    const out = spawnSync(probeSpec.command, probeSpec.args, {
      encoding: "utf8",
      timeout: 2500,
      ...probeSpec.options,
    });
    const version = out.status === 0 ? (out.stdout || "").trim().slice(0, 80) || null : null;
    cachedBinaryVersion = { binary, version };
    return version;
  } catch {
    return null;
  }
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function parseTimeMs(str) {
  if (typeof str === "number" && Number.isFinite(str)) return str;
  if (!str) return 0;
  const ms = Date.parse(String(str));
  return Number.isFinite(ms) ? ms : 0;
}

function decodeEncodedCwdDirName(dirName) {
  if (!dirName.startsWith("--") || !dirName.endsWith("--") || dirName.length <= 4) {
    return null;
  }
  const inner = dirName.slice(2, -2);
  if (!inner) return null;
  return "/" + inner.replace(/-/g, "/");
}

function extractSessionIdFromFileName(fileName) {
  const base = path.basename(fileName, ".jsonl");
  const idx = base.lastIndexOf("_");
  const candidate = idx !== -1 ? base.slice(idx + 1) : base;
  return isValidNativeSessionId(candidate) ? candidate : null;
}

function collectSessionFiles() {
  const sessionsRoot = discoverPiSessionsRoot();
  if (!fs.existsSync(sessionsRoot)) return [];
  let rootStat;
  try {
    rootStat = fs.statSync(sessionsRoot);
  } catch {
    return [];
  }
  if (!rootStat.isDirectory()) return [];

  const results = [];
  let entries;
  try {
    entries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    const full = path.join(sessionsRoot, entry.name);
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      const contained = resolveContainedFile(sessionsRoot, full);
      if (contained) results.push({ filePath: contained, groupName: null });
      continue;
    }
    if (entry.isDirectory()) {
      let subEntries;
      try {
        subEntries = fs.readdirSync(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const sub of subEntries) {
        if (!sub.name.endsWith(".jsonl")) continue;
        const candidate = path.join(full, sub.name);
        const contained = resolveContainedFile(sessionsRoot, candidate);
        if (contained) {
          results.push({ filePath: contained, groupName: entry.name });
        }
      }
    }
  }
  return results;
}

function parseSessionFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  let header = null;
  const entries = [];
  const entriesById = new Map();
  let leafId = null;

  for (const line of splitStrictLfLines(raw)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    if (obj.type === "session" && !header) {
      header = obj;
      continue;
    }
    entries.push(obj);
    if (typeof obj.id === "string" && obj.id) {
      entriesById.set(obj.id, obj);
      leafId = obj.id;
    }
  }

  // Reconstruct the active branch from leafId via parentId links (JSONL v3 tree).
  let branch;
  if (leafId && entriesById.size > 0) {
    const chain = [];
    const visited = new Set();
    let currId = leafId;
    while (currId && !visited.has(currId)) {
      visited.add(currId);
      const node = entriesById.get(currId);
      if (!node) break;
      chain.push(node);
      currId = typeof node.parentId === "string" && node.parentId ? node.parentId : null;
    }
    chain.reverse();
    branch = chain;
  } else {
    branch = entries;
  }

  const nativeId =
    (typeof header?.id === "string" && isValidNativeSessionId(header.id) ? header.id : null) ||
    extractSessionIdFromFileName(path.basename(filePath));

  return { header, entries, branch, nativeId };
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
        return block.text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function formatToolCommand(toolName, args) {
  const name = String(toolName || "tool");
  if (!args || typeof args !== "object") return name;
  if (typeof args.command === "string" && args.command.trim()) {
    return `${name}: ${args.command.trim().slice(0, 140)}`;
  }
  if (typeof args.path === "string" && args.path.trim()) {
    return `${name}: ${args.path.trim()}`;
  }
  return name;
}

function formatModelKey(provider, modelId) {
  const p = String(provider || "").trim();
  const m = String(modelId || "").trim();
  if (!m) return null;
  return p ? `${p}/${m}` : m;
}

function findSessionRecord(nativeId) {
  if (!isValidNativeSessionId(nativeId)) return null;
  const files = collectSessionFiles();
  let best = null;
  for (const item of files) {
    const parsed = parseSessionFile(item.filePath);
    if (!parsed || parsed.nativeId !== nativeId) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = Math.floor(fs.statSync(item.filePath).mtimeMs || 0);
    } catch {
      // ignore
    }
    if (!best || mtimeMs >= best.mtimeMs) {
      best = { ...item, parsed, mtimeMs };
    }
  }
  return best;
}

function discoverSessions() {
  const files = collectSessionFiles();
  const seen = new Map();

  for (const item of files) {
    const parsed = parseSessionFile(item.filePath);
    if (!parsed || !parsed.nativeId) continue;

    let fileMtimeMs = 0;
    try {
      fileMtimeMs = Math.floor(fs.statSync(item.filePath).mtimeMs || 0);
    } catch {
      // ignore
    }

    const cwd =
      (typeof parsed.header?.cwd === "string" && parsed.header.cwd.trim()) ||
      (item.groupName ? decodeEncodedCwdDirName(item.groupName) : null) ||
      ".";

    let title = null;
    let firstUserText = null;
    let model = null;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let totalTokens = 0;
    let requestCount = 0;
    let lastMs = Math.max(parseTimeMs(parsed.header?.timestamp), fileMtimeMs);

    for (const entry of parsed.branch) {
      const ts = parseTimeMs(entry.timestamp);
      if (ts > lastMs) lastMs = ts;

      if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
        title = entry.name.trim().slice(0, 160);
      } else if (entry.type === "model_change") {
        const m = formatModelKey(entry.provider, entry.modelId);
        if (m) model = m;
      } else if (entry.type === "message" && entry.message && typeof entry.message === "object") {
        const msg = entry.message;
        const msgTs = parseTimeMs(msg.timestamp);
        if (msgTs > lastMs) lastMs = msgTs;

        if (msg.role === "user" && !firstUserText) {
          const text = extractTextFromContent(msg.content).trim();
          if (text) firstUserText = text.slice(0, 160);
        } else if (msg.role === "assistant") {
          const msgModel = formatModelKey(msg.provider, msg.model);
          if (msgModel) model = msgModel;
          if (msg.usage && typeof msg.usage === "object") {
            requestCount += 1;
            const inp = Number(msg.usage.input || 0);
            const out = Number(msg.usage.output || 0);
            const cacheRead = Number(msg.usage.cacheRead || 0);
            const tot = Number(msg.usage.totalTokens || inp + out + cacheRead);
            inputTokens += inp;
            outputTokens += out;
            cacheReadTokens += cacheRead;
            totalTokens += tot;
          }
        }
      }
    }

    const prefixed = toPrefixedId(parsed.nativeId);
    const activeSt = sessionState.get(parsed.nativeId);
    const isRunning = Boolean(activeSt?.activeTurn);

    const record = {
      id: prefixed,
      cwd,
      title: title || firstUserText || null,
      model,
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: totalTokens,
      cache_read_tokens: cacheReadTokens,
      request_count: requestCount,
      last_activity_at_ms: lastMs,
      resumable: true,
      status: { type: isRunning ? "running" : "idle" },
    };

    const existing = seen.get(prefixed);
    if (!existing || lastMs >= (existing.last_activity_at_ms || 0)) {
      seen.set(prefixed, record);
    }
  }

  return Array.from(seen.values())
    .sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0))
    .slice(0, 200);
}

function loadHistory(sessionId) {
  const nativeId = toNativeId(sessionId);
  if (!isValidNativeSessionId(nativeId)) return [];
  const found = findSessionRecord(nativeId);
  if (!found) return [];

  const items = [];
  const toolItemsById = new Map();
  let idx = 0;

  for (const entry of found.parsed.branch) {
    if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") {
      continue;
    }
    const msg = entry.message;
    if (msg.role === "user") {
      const text = extractTextFromContent(msg.content).trim();
      if (text) {
        idx += 1;
        items.push({ id: `pi_hist_${idx}`, type: "userMessage", text });
      }
    } else if (msg.role === "assistant") {
      if (typeof msg.content === "string") {
        const text = msg.content.trim();
        if (text) {
          idx += 1;
          items.push({ id: `pi_hist_${idx}`, type: "agentMessage", text });
        }
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "thinking") {
            const text = String(block.thinking || block.text || "").trim();
            if (text) {
              idx += 1;
              items.push({ id: `pi_hist_${idx}`, type: "thinking", text });
            }
          } else if (block.type === "toolCall") {
            idx += 1;
            const item = {
              id: `pi_hist_${idx}`,
              type: "commandExecution",
              command: formatToolCommand(block.name, block.arguments),
              output: "",
              status: "completed",
            };
            items.push(item);
            if (typeof block.id === "string" && block.id) {
              toolItemsById.set(block.id, item);
            }
          } else if (block.type === "text") {
            const text = String(block.text || "").trim();
            if (text) {
              idx += 1;
              items.push({ id: `pi_hist_${idx}`, type: "agentMessage", text });
            }
          }
        }
      }
    } else if (msg.role === "toolResult") {
      const output = extractTextFromContent(msg.content).trim();
      const status = msg.isError ? "failed" : "completed";
      const existing = typeof msg.toolCallId === "string" ? toolItemsById.get(msg.toolCallId) : null;
      if (existing) {
        existing.output = output;
        existing.status = status;
      } else {
        idx += 1;
        items.push({
          id: `pi_hist_${idx}`,
          type: "commandExecution",
          command: String(msg.toolName || "tool"),
          output,
          status,
        });
      }
    }
  }

  return items;
}

function listLocalFallbackModels() {
  const agentDir = discoverPiAgentDir();
  const seen = new Set();
  const models = [];

  const addModel = (provider, modelId, name, contextWindow) => {
    const cleanId = String(modelId || "").trim();
    if (!cleanId) return;
    const cleanProvider = String(provider || "").trim();
    const compositeId = cleanProvider && !cleanId.includes("/") ? `${cleanProvider}/${cleanId}` : cleanId;
    const key = compositeId.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const entry = {
      id: compositeId,
      name: String(name || cleanId),
      display_name: String(name || compositeId),
      upstream_provider: cleanProvider || "pi-local",
    };
    if (cleanProvider) entry.provider = cleanProvider;
    entry.model_id = cleanId.includes("/") && !cleanProvider ? cleanId.slice(cleanId.indexOf("/") + 1) : cleanId;
    if (Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0) {
      entry.context_window = Number(contextWindow);
    }
    models.push(entry);
  };

  const settings = readJsonSafe(path.join(agentDir, "settings.json"));
  if (settings && typeof settings === "object") {
    const defaultProvider = typeof settings.defaultProvider === "string" ? settings.defaultProvider.trim() : "";
    if (typeof settings.defaultModel === "string" && settings.defaultModel.trim()) {
      addModel(defaultProvider, settings.defaultModel, settings.defaultModel);
    }
    if (Array.isArray(settings.enabledModels)) {
      for (const m of settings.enabledModels) {
        if (typeof m === "string" && m.trim()) {
          const slashIdx = m.indexOf("/");
          if (slashIdx > 0) {
            addModel(m.slice(0, slashIdx), m.slice(slashIdx + 1), m);
          } else {
            addModel(defaultProvider, m, m);
          }
        }
      }
    }
  }

  const modelsJson = readJsonSafe(path.join(agentDir, "models.json"));
  if (modelsJson && typeof modelsJson === "object" && modelsJson.providers && typeof modelsJson.providers === "object") {
    for (const [providerName, providerCfg] of Object.entries(modelsJson.providers)) {
      if (!providerCfg || typeof providerCfg !== "object") continue;
      if (Array.isArray(providerCfg.models)) {
        for (const m of providerCfg.models) {
          if (typeof m === "string") {
            addModel(providerName, m, m);
          } else if (m && typeof m === "object" && m.id) {
            addModel(providerName, m.id, m.name || m.id, m.contextWindow);
          }
        }
      }
    }
  }

  return models;
}

function normalizeRpcModels(rawModels) {
  const seen = new Set();
  const out = [];
  for (const m of Array.isArray(rawModels) ? rawModels : []) {
    if (!m || typeof m !== "object") continue;
    const modelId = String(m.id || m.modelId || "").trim();
    if (!modelId) continue;
    const provider = String(m.provider || "").trim();
    const compositeId = provider ? `${provider}/${modelId}` : modelId;
    const key = compositeId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = {
      id: compositeId,
      name: String(m.name || modelId),
      display_name: String(m.name || compositeId),
      upstream_provider: provider || "pi-rpc",
      model_id: modelId,
    };
    if (provider) entry.provider = provider;
    if (Number.isFinite(Number(m.contextWindow)) && Number(m.contextWindow) > 0) {
      entry.context_window = Number(m.contextWindow);
    }
    out.push(entry);
  }
  return out;
}

let cachedAvailableModels = [];

function parseModelTarget(rawModel) {
  const clean = String(rawModel || "").trim();
  if (!clean) return null;
  const slashIdx = clean.indexOf("/");
  if (slashIdx > 0) {
    return { provider: clean.slice(0, slashIdx), modelId: clean.slice(slashIdx + 1) };
  }
  for (const m of cachedAvailableModels) {
    if (m.model_id === clean || m.id === clean) {
      return { provider: m.provider || "", modelId: m.model_id || clean };
    }
  }
  const settings = readJsonSafe(path.join(discoverPiAgentDir(), "settings.json"));
  const defaultProvider = typeof settings?.defaultProvider === "string" ? settings.defaultProvider.trim() : "";
  return { provider: defaultProvider, modelId: clean };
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

function sendUpdate(sessionId, update) {
  writeOut({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: toPrefixedId(sessionId), update },
  });
}

function inferToolKind(toolName) {
  const lower = String(toolName || "").toLowerCase();
  if (["read", "grep", "find", "ls", "glob"].includes(lower)) return "read";
  if (["edit", "write"].includes(lower)) return "edit";
  return "execute";
}

function formatToolResultOutput(result) {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  if (typeof result.content === "string") return result.content;
  if (Array.isArray(result.content)) {
    return extractTextFromContent(result.content);
  }
  if (typeof result.output === "string") return result.output;
  return "";
}

function emitUsageUpdate(nativeId, usage) {
  if (!usage || typeof usage !== "object") return;
  const inputTokens = Number(usage.input ?? usage.inputTokens ?? 0);
  const outputTokens = Number(usage.output ?? usage.outputTokens ?? 0);
  const cacheReadTokens = Number(usage.cacheRead ?? usage.cacheReadTokens ?? 0);
  const cacheWriteTokens = Number(usage.cacheWrite ?? usage.cacheWriteTokens ?? 0);
  const totalTokens = Number(
    usage.totalTokens ?? usage.total ?? inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  );
  sendUpdate(nativeId, {
    sessionUpdate: "usage_update",
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
    },
  });
}

// Map<nativeId, SessionRecord>
const sessionState = new Map();
// Set<PiRpcClient> for clean shutdown on stdin EOF/exit
const activeClients = new Set();

function terminateChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    let sigtermTimer = null;
    let sigkillTimer = null;

    const finish = () => {
      if (done) return;
      done = true;
      if (sigtermTimer) clearTimeout(sigtermTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      resolve();
    };

    child.once("exit", finish);
    child.once("close", finish);

    // 1. Close child stdin first so Pi can dispose cleanly.
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // ignore
    }

    // 2. Escalate to SIGTERM if still alive.
    sigtermTimer = setTimeout(() => {
      if (done || child.exitCode !== null) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      // 3. Escalate to SIGKILL as final fallback.
      sigkillTimer = setTimeout(() => {
        if (done || child.exitCode !== null) return;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish();
      }, CHILD_SHUTDOWN_SIGKILL_MS);
    }, CHILD_SHUTDOWN_SIGTERM_MS);
  });
}

const STDERR_CAPTURE_LIMIT = 4096;

function formatPiSpawnError(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return `Failed to launch Pi CLI (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update PI_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Failed to launch Pi CLI (missing binary or dependency: ENOENT). Verify that Pi CLI is installed properly or update PI_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Failed to launch Pi CLI (invalid executable: ENOEXEC). Verify that PI_BINARY points to a runnable executable.";
  }
  return `Failed to launch Pi CLI (spawn error${code ? `: ${code}` : ""}). Verify that Pi CLI is installed and PI_BINARY points to a valid executable.`;
}

function classifyPiExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'pi' in a terminal to check your installation.",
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
      hint: "Run 'pi' in a terminal to sign in or refresh your credentials.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'pi' in a terminal to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Pi CLI is installed properly or update PI_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'pi' in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'pi' in a terminal to inspect local diagnostics and check your installation or authentication.",
  };
}

function formatPiExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyPiExitDiagnostics(code, signal, stderrText);
  return `Pi CLI RPC process ${status} (${category}). ${hint}`;
}

function createPiRpcClient({ binary, cwd, extraArgs = [], extraEnv = {}, nativeId = null }) {
  const version = probeBinaryVersion(binary);
  const supportsAgentSettled = isVersionAtLeast(version, [1, 12, 0]);
  const args = ["--mode", "rpc", ...extraArgs];
  const sessionDirEnv = (process.env.PI_CODING_AGENT_SESSION_DIR || "").trim();
  if (sessionDirEnv && !extraArgs.includes("--no-session") && !extraArgs.includes("--session-dir")) {
    args.push("--session-dir", sessionDirEnv);
  }
  const spawnSpec = resolveSpawnSpec(binary, args);
  const child = spawn(spawnSpec.command, spawnSpec.args, {
    cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
    env: { ...process.env, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
    ...spawnSpec.options,
  });

  const client = {
    child,
    nativeId,
    supportsAgentSettled,
    nextReqId: 1,
    pending: new Map(),
    stderrBuf: "",
    activeTurn: null,
    exited: false,
    sendCommand(type, payload = {}) {
      if (client.exited || child.exitCode !== null) {
        return Promise.reject(new Error("pi RPC child process is not running"));
      }
      const reqId = `req_${client.nextReqId++}`;
      const cmd = { id: reqId, type, ...payload };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          client.pending.delete(reqId);
          reject(new Error(`pi RPC timeout waiting for ${type}`));
        }, RPC_REQUEST_TIMEOUT_MS);
        client.pending.set(reqId, { resolve, reject, timer, type });
        try {
          child.stdin.write(JSON.stringify(cmd) + "\n");
        } catch (err) {
          clearTimeout(timer);
          client.pending.delete(reqId);
          reject(err);
        }
      });
    },
    close() {
      activeClients.delete(client);
      return terminateChildProcess(child);
    },
  };

  activeClients.add(client);

  child.stdin.on("error", () => {
    // Ignore EPIPE if child exits before stdin write finishes.
  });

  child.stderr.on("data", (chunk) => {
    if (client.stderrBuf.length < STDERR_CAPTURE_LIMIT) {
      client.stderrBuf = (client.stderrBuf + chunk.toString("utf8")).slice(0, STDERR_CAPTURE_LIMIT);
    }
  });

  const settleTurn = (outcome, targetTurn = client.activeTurn) => {
    const turn = targetTurn;
    if (!turn || turn.settled) return;
    if (typeof turn.settle === "function") {
      turn.settle(outcome);
      return;
    }
    turn.settled = true;
    if (turn.fallbackTimer) {
      clearTimeout(turn.fallbackTimer);
      turn.fallbackTimer = null;
    }
    if (client.activeTurn === turn) client.activeTurn = null;
    const st = client.nativeId ? sessionState.get(client.nativeId) : null;
    if (st && st.activeTurn === turn) st.activeTurn = null;
    turn.resolve(outcome);
  };

  const failTurn = (err, targetTurn = client.activeTurn) => {
    const turn = targetTurn;
    if (!turn || turn.settled) return;
    if (typeof turn.fail === "function") {
      turn.fail(err);
      return;
    }
    turn.settled = true;
    if (turn.fallbackTimer) {
      clearTimeout(turn.fallbackTimer);
      turn.fallbackTimer = null;
    }
    if (client.activeTurn === turn) client.activeTurn = null;
    const st = client.nativeId ? sessionState.get(client.nativeId) : null;
    if (st && st.activeTurn === turn) st.activeTurn = null;
    turn.reject(err);
  };

  client.settleTurn = settleTurn;
  client.failTurn = failTurn;

  const handleRpcEvent = (event) => {
    const type = event.type;
    const sid = client.nativeId;

    if (type === "response") {
      const reqId = event.id !== undefined ? String(event.id) : null;
      if (reqId && client.pending.has(reqId)) {
        const p = client.pending.get(reqId);
        client.pending.delete(reqId);
        clearTimeout(p.timer);
        p.resolve(event);
      }
      return;
    }

    if (type === "message_update" && sid) {
      const ame = event.assistantMessageEvent && typeof event.assistantMessageEvent === "object"
        ? event.assistantMessageEvent
        : event;
      if (ame.type === "text_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
        sendUpdate(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: ame.delta },
        });
      } else if (ame.type === "thinking_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
        sendUpdate(sid, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: ame.delta },
        });
      } else if (ame.type === "done" && ame.message?.usage) {
        if (client.activeTurn) client.activeTurn.emittedUsageForTurn = true;
        emitUsageUpdate(sid, ame.message.usage);
      }
      return;
    }

    if (type === "message_end" && sid) {
      if (event.message?.role === "assistant" && event.message?.usage) {
        if (!client.activeTurn?.emittedUsageForTurn) {
          emitUsageUpdate(sid, event.message.usage);
        }
        if (client.activeTurn) client.activeTurn.emittedUsageForTurn = false;
      }
      return;
    }

    if (type === "usage" && sid) {
      emitUsageUpdate(sid, event.usage || event);
      return;
    }

    if (type === "tool_execution_start" && sid) {
      sendUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: String(event.toolCallId || "pi_tool"),
        kind: inferToolKind(event.toolName),
        title: formatToolCommand(event.toolName, event.args),
        status: "in_progress",
        ...(event.args !== undefined ? { rawInput: event.args } : {}),
      });
      return;
    }

    if (type === "tool_execution_update" && sid) {
      const output = formatToolResultOutput(event.partialResult ?? event.result ?? event.output);
      sendUpdate(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId: String(event.toolCallId || "pi_tool"),
        status: "in_progress",
        ...(output ? { rawOutput: output } : {}),
      });
      return;
    }

    if (type === "tool_execution_end" && sid) {
      const output = formatToolResultOutput(event.result ?? event.output);
      sendUpdate(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId: String(event.toolCallId || "pi_tool"),
        status: event.isError ? "failed" : "completed",
        ...(output ? { rawOutput: output } : {}),
      });
      return;
    }

    if (type === "auto_retry_start") {
      if (client.activeTurn) {
        client.activeTurn.retrying = true;
        if (client.activeTurn.fallbackTimer) {
          clearTimeout(client.activeTurn.fallbackTimer);
          client.activeTurn.fallbackTimer = null;
        }
      }
      return;
    }

    if (type === "auto_retry_end") {
      if (client.activeTurn) {
        client.activeTurn.retrying = false;
      }
      return;
    }

    if (type === "agent_end") {
      const turn = client.activeTurn;
      if (!turn || turn.settled) return;
      // Ignore intermediate agent_end when retries will run or are running.
      if (event.willRetry === true || turn.retrying) {
        return;
      }
      // Version-aware fallback: only finish on agent_end for older Pi versions (< 1.12.0)
      // that do not emit agent_settled.
      if (!client.supportsAgentSettled) {
        if (turn.fallbackTimer) clearTimeout(turn.fallbackTimer);
        turn.fallbackTimer = setTimeout(() => {
          if (!turn.settled && !turn.retrying) {
            settleTurn({ stopReason: turn.cancelled ? "cancelled" : "end_turn" }, turn);
          }
        }, LEGACY_AGENT_END_GRACE_MS);
      }
      return;
    }

    if (type === "agent_settled") {
      const turn = client.activeTurn;
      if (!turn || turn.settled) return;
      const aborted = Boolean(event.aborted) || turn.cancelled;
      settleTurn({ stopReason: aborted ? "cancelled" : "end_turn" }, turn);
    }
  };

  attachLfLineReader(child.stdout, (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (parsed && typeof parsed === "object") {
      handleRpcEvent(parsed);
    }
  });

  const handleChildTermination = (errMsg) => {
    if (client.exited) return;
    client.exited = true;
    activeClients.delete(client);
    for (const [, p] of client.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error(errMsg));
    }
    client.pending.clear();
    const turn = client.activeTurn;
    if (turn && !turn.settled) {
      if (turn.cancelled) {
        settleTurn({ stopReason: "cancelled" }, turn);
      } else {
        failTurn(new Error(errMsg), turn);
      }
    }
    if (client.nativeId) {
      const st = sessionState.get(client.nativeId);
      if (st && st.client === client) {
        st.client = null;
      }
    }
  };

  child.on("error", (err) => {
    handleChildTermination(formatPiSpawnError(err));
  });

  child.on("close", (code, signal) => {
    handleChildTermination(formatPiExitError(code, signal, client.stderrBuf));
  });

  return client;
}

async function listModelsViaRpcOrFallback() {
  // 1. Try an existing live RPC client first if available.
  for (const client of activeClients) {
    if (!client.exited && !client.activeTurn) {
      try {
        const res = await client.sendCommand("get_available_models");
        if (res?.success && Array.isArray(res.data?.models)) {
          const normalized = normalizeRpcModels(res.data.models);
          if (normalized.length > 0) {
            cachedAvailableModels = normalized;
            return normalized;
          }
        }
      } catch {
        // Fall through to ephemeral offline RPC or local fallback
      }
      break;
    }
  }

  // 2. Try ephemeral offline `pi --mode rpc --no-session --offline` with PI_OFFLINE=1.
  const binary = discoverPiBinary();
  if (binary) {
    const client = createPiRpcClient({
      binary,
      extraArgs: ["--no-session", "--offline"],
      extraEnv: { PI_OFFLINE: "1" },
    });
    try {
      const res = await client.sendCommand("get_available_models");
      if (res?.success && Array.isArray(res.data?.models)) {
        const normalized = normalizeRpcModels(res.data.models);
        if (normalized.length > 0) {
          cachedAvailableModels = normalized;
          return normalized;
        }
      }
    } catch {
      // Fall back to local settings.json and models.json
    } finally {
      await client.close();
    }
  }

  // 3. Local fallback reading ~/.pi/agent/settings.json and models.json.
  const localModels = listLocalFallbackModels();
  if (localModels.length > 0) {
    cachedAvailableModels = localModels;
  }
  return localModels;
}

async function ensureSessionClient(nativeId) {
  if (!isValidNativeSessionId(nativeId)) {
    throw new Error("Invalid sessionId");
  }
  const st = sessionState.get(nativeId);
  if (st?.client && !st.client.exited && st.client.child.exitCode === null) {
    return st.client;
  }

  const binary = discoverPiBinary();
  if (!binary) {
    throw new Error("pi CLI 未找到，请先安装 earendil-works/pi 并配置在 PATH 或 ~/.local/bin");
  }

  const cwd = st?.cwd || ".";
  let sessionFile = st?.sessionFile || null;
  if (!sessionFile) {
    const found = findSessionRecord(nativeId);
    if (found) sessionFile = found.filePath;
  }

  const extraArgs = [];
  if (sessionFile) {
    extraArgs.push("--session", sessionFile);
  }

  const client = createPiRpcClient({
    binary,
    cwd,
    extraArgs,
    nativeId,
  });

  if (st) {
    st.client = client;
    if (sessionFile) st.sessionFile = sessionFile;
  } else {
    sessionState.set(nativeId, {
      cwd,
      model: null,
      appliedModel: null,
      sessionFile,
      client,
      activeTurn: null,
    });
  }
  return client;
}

function runPiPrompt(nativeId, text, meta) {
  if (!isValidNativeSessionId(nativeId)) {
    return Promise.reject(new Error("Invalid sessionId"));
  }
  let st = sessionState.get(nativeId);
  if (!st) {
    st = {
      cwd: ".",
      model: null,
      appliedModel: null,
      sessionFile: null,
      client: null,
      activeTurn: null,
    };
    sessionState.set(nativeId, st);
  }
  if (st.activeTurn && !st.activeTurn.settled) {
    return Promise.reject(new Error("Session already has an active prompt"));
  }

  return new Promise((resolve, reject) => {
    const turn = {
      resolve,
      reject,
      settled: false,
      cancelled: false,
      promptSent: false,
      retrying: false,
      emittedUsageForTurn: false,
      fallbackTimer: null,
      client: null,
    };

    const finishTurn = (outcome) => {
      if (turn.settled) return;
      turn.settled = true;
      if (turn.fallbackTimer) {
        clearTimeout(turn.fallbackTimer);
        turn.fallbackTimer = null;
      }
      if (turn.client && turn.client.activeTurn === turn) {
        turn.client.activeTurn = null;
      }
      if (st.activeTurn === turn) {
        st.activeTurn = null;
      }
      resolve(outcome);
    };

    const rejectTurn = (err) => {
      if (turn.settled) return;
      turn.settled = true;
      if (turn.fallbackTimer) {
        clearTimeout(turn.fallbackTimer);
        turn.fallbackTimer = null;
      }
      if (turn.client && turn.client.activeTurn === turn) {
        turn.client.activeTurn = null;
      }
      if (st.activeTurn === turn) {
        st.activeTurn = null;
      }
      reject(err);
    };

    turn.settle = finishTurn;
    turn.fail = rejectTurn;

    // Occupy the session synchronously before any async client spawn or model switch.
    st.activeTurn = turn;

    (async () => {
      const client = await ensureSessionClient(nativeId);
      if (turn.settled) return;
      if (turn.cancelled) {
        finishTurn({ stopReason: "cancelled" });
        return;
      }

      turn.client = client;
      client.activeTurn = turn;

      const requestedModel = meta?.model || st.model || null;
      if (requestedModel && requestedModel !== st.appliedModel) {
        const target = parseModelTarget(requestedModel);
        if (target && target.modelId) {
          const setRes = await client.sendCommand("set_model", {
            provider: target.provider,
            modelId: target.modelId,
          });
          if (turn.settled) return;
          if (turn.cancelled) {
            finishTurn({ stopReason: "cancelled" });
            return;
          }
          if (setRes && setRes.success === false) {
            throw new Error(setRes.error || `Failed to set model ${requestedModel}`);
          }
          st.appliedModel = requestedModel;
        }
      }

      if (turn.settled) return;
      if (turn.cancelled) {
        finishTurn({ stopReason: "cancelled" });
        return;
      }

      turn.promptSent = true;
      const res = await client.sendCommand("prompt", { message: text });
      if (turn.settled) return;
      if (!res || res.success === false) {
        rejectTurn(new Error(res?.error || "pi prompt failed"));
        return;
      }
      // Per earendil-works/pi v1.12.0 rpc.md:
      // prompt response is only a command ack (started, queued, handled).
      const disposition = res.data?.disposition;
      if (disposition === "handled") {
        finishTurn({ stopReason: turn.cancelled ? "cancelled" : "end_turn" });
      }
    })().catch((err) => {
      if (turn.settled) return;
      if (turn.cancelled) {
        finishTurn({ stopReason: "cancelled" });
        return;
      }
      rejectTurn(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

async function handleCancel(nativeId) {
  if (!isValidNativeSessionId(nativeId)) return;
  const st = sessionState.get(nativeId);
  const turn = st?.activeTurn;
  if (!turn || turn.settled) return;
  turn.cancelled = true;
  const client = turn.client || st?.client;
  if (!client || client.exited || !turn.promptSent) return;
  try {
    await client.sendCommand("abort");
  } catch {
    // If abort RPC fails because child already exited, close handler settles the turn.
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
          capabilities: {
            discover: true,
            launch: true,
            resume: true,
            models: true,
            history: true,
            approvals: false,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const binary = discoverPiBinary();
        const version = binary ? probeBinaryVersion(binary) : null;
        sendResult(id, {
          available: Boolean(binary),
          binary_path: binary,
          version,
          error: binary ? null : "pi CLI 未在 PATH 或 ~/.local/bin 中找到",
        });
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: discoverSessions() });
        break;
      }
      case "agenthub/models": {
        const models = await listModelsViaRpcOrFallback();
        sendResult(id, { models });
        break;
      }
      case "agenthub/history": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendResult(id, { items: [] });
          break;
        }
        sendResult(id, { items: loadHistory(nativeId) });
        break;
      }
      case "session/new": {
        const binary = discoverPiBinary();
        if (!binary) {
          sendError(id, -32000, "pi CLI 未找到，请先安装 earendil-works/pi 并配置在 PATH 或 ~/.local/bin");
          break;
        }
        const cwd = String(params?.cwd || ".");
        const requestedModel = params?._meta?.model || null;
        const client = createPiRpcClient({ binary, cwd });
        let nativeId = crypto.randomUUID();
        let sessionFile = null;
        try {
          const stateRes = await client.sendCommand("get_state");
          if (stateRes?.success && stateRes.data) {
            if (typeof stateRes.data.sessionId === "string" && isValidNativeSessionId(stateRes.data.sessionId)) {
              nativeId = stateRes.data.sessionId;
            }
            if (typeof stateRes.data.sessionFile === "string" && stateRes.data.sessionFile) {
              sessionFile = stateRes.data.sessionFile;
            }
          }
        } catch {
          // Proceed with generated nativeId if get_state is unavailable
        }
        client.nativeId = nativeId;
        sessionState.set(nativeId, {
          cwd,
          model: requestedModel,
          appliedModel: null,
          sessionFile,
          client,
          activeTurn: null,
        });
        sendResult(id, { sessionId: toPrefixedId(nativeId) });
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const found = findSessionRecord(nativeId);
        const foundCwd =
          (typeof found?.parsed?.header?.cwd === "string" && found.parsed.header.cwd.trim()) ||
          (found?.groupName ? decodeEncodedCwdDirName(found.groupName) : null) ||
          null;
        const cwd = String(params?.cwd || foundCwd || ".");
        const existing = sessionState.get(nativeId);
        if (existing?.activeTurn && !existing.activeTurn.settled) {
          sendError(id, -32000, "Session already has an active prompt");
          break;
        }
        const sessionFile = found?.filePath || existing?.sessionFile || null;

        if (existing?.client && !existing.client.exited && sessionFile) {
          try {
            await existing.client.sendCommand("switch_session", { sessionPath: sessionFile });
          } catch {
            // Will reconnect with --session on next prompt if needed
          }
        }

        sessionState.set(nativeId, {
          cwd,
          model: existing?.model || null,
          appliedModel: existing?.appliedModel || null,
          sessionFile,
          client: existing?.client && !existing.client.exited ? existing.client : null,
          activeTurn: null,
        });
        sendResult(id, { sessionId: toPrefixedId(nativeId), cwd });
        break;
      }
      case "session/prompt": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const text = (Array.isArray(params?.prompt) ? params.prompt : [])
          .map((p) => (typeof p?.text === "string" ? p.text : ""))
          .filter(Boolean)
          .join("\n");
        const outcome = await runPiPrompt(nativeId, text, params?._meta || {});
        sendResult(id, outcome);
        break;
      }
      case "session/cancel": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        await handleCancel(nativeId);
        sendResult(id, { cancelled: true });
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

let shuttingDown = false;

async function shutdownAllChildren() {
  if (shuttingDown) return;
  shuttingDown = true;
  const clients = Array.from(activeClients);
  await Promise.all(clients.map((c) => c.close()));
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  attachLfLineReader(process.stdin, (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.method === "session/cancel" && msg.id === undefined) {
      const nativeId = toNativeId(typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "");
      void handleCancel(nativeId);
      return;
    }
    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  const handleExitSignal = () => {
    void shutdownAllChildren().finally(() => {
      process.exit(0);
    });
  };

  process.stdin.on("end", handleExitSignal);
  process.on("SIGTERM", handleExitSignal);
  process.on("SIGINT", handleExitSignal);
  process.on("exit", () => {
    for (const client of activeClients) {
      if (client.child && client.child.exitCode === null) {
        try {
          client.child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  });
}
