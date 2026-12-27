import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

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

// Map<nativeId, SessionRecord>
const sessionState = new Map();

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

export { discoverPiAgentDir, toPrefixedId, toNativeId, discoverPiBinary, isVersionAtLeast, probeBinaryVersion, readJsonSafe, decodeEncodedCwdDirName, formatToolCommand, findSessionRecord, discoverSessions, loadHistory, listLocalFallbackModels, normalizeRpcModels, inferToolKind, formatToolResultOutput, sessionState, terminateChildProcess };
