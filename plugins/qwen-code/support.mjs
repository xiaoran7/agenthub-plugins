import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const SESSION_PREFIX = "qwen_";
const TRANSCRIPT_IO_CONCURRENCY = 16;

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// Cached transcript summaries keyed by canonical .jsonl path -> { signature, summary }.
const sessionSummaryCache = new Map();
// Index from nativeId -> Array<{ realChatsDir, fileName, filePath }> for indexed lookups.
const sessionPathIndex = new Map();
let cachedQwenRoot = null;

async function runWithConcurrency(items, concurrency, fn) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function syncQwenRootCache(qwenRoot) {
  const resolvedRoot = path.resolve(qwenRoot);
  if (cachedQwenRoot !== null && cachedQwenRoot !== resolvedRoot) {
    sessionSummaryCache.clear();
    sessionPathIndex.clear();
  }
  cachedQwenRoot = resolvedRoot;
}

function statSignature(stat) {
  if (!stat) return "missing";
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function buildSummaryCacheKey(jsonlStat, cwdSidecar, titleSidecar) {
  return [
    `j:${statSignature(jsonlStat)}`,
    `c:${cwdSidecar ? `${cwdSidecar.filePath}\0${statSignature(cwdSidecar.stat)}` : "missing"}`,
    `t:${titleSidecar ? `${titleSidecar.filePath}\0${statSignature(titleSidecar.stat)}` : "missing"}`,
  ].join("|");
}

function indexSessionPath(nativeId, entry) {
  if (!isValidNativeSessionId(nativeId) || !entry?.filePath) return;
  let candidates = sessionPathIndex.get(nativeId);
  if (!candidates) {
    candidates = [];
    sessionPathIndex.set(nativeId, candidates);
  }
  const existing = candidates.find((c) => c.filePath === entry.filePath);
  if (existing) {
    existing.realChatsDir = entry.realChatsDir;
    existing.fileName = entry.fileName;
  } else {
    candidates.push({
      realChatsDir: entry.realChatsDir,
      fileName: entry.fileName,
      filePath: entry.filePath,
    });
  }
}

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function resolveQwenRoot() {
  const runtimeDir = (process.env.QWEN_RUNTIME_DIR || "").trim();
  if (runtimeDir) {
    return path.resolve(runtimeDir);
  }
  const qwenHome = (process.env.QWEN_HOME || "").trim();
  if (qwenHome) {
    const resolved = path.resolve(qwenHome);
    if (
      fs.existsSync(path.join(resolved, "projects")) ||
      fs.existsSync(path.join(resolved, "settings.json"))
    ) {
      return resolved;
    }
    const nested = path.join(resolved, ".qwen");
    if (fs.existsSync(nested)) {
      return nested;
    }
    return resolved;
  }
  return path.join(homeDir(), ".qwen");
}

function toPrefixedId(id) {
  if (!id) return "";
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

function isContainedPath(parentDir, targetPath) {
  const prefix = parentDir.endsWith(path.sep) ? parentDir : `${parentDir}${path.sep}`;
  return targetPath.startsWith(prefix);
}

async function resolveContainedFile(rootRealDir, parentDir, fileName) {
  const candidate = path.resolve(parentDir, fileName);
  if (!isContainedPath(parentDir, candidate)) return null;
  try {
    const lstat = await fsp.lstat(candidate);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return null;
    const realCandidate = await fsp.realpath(candidate);
    if (!isContainedPath(rootRealDir, realCandidate)) return null;
    return { filePath: realCandidate, stat: lstat };
  } catch {
    return null;
  }
}

export function attachUtf8LineReader(stream, onLine, onClose) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  stream.on("data", (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let nlIdx = buffer.indexOf("\n");
    while (nlIdx !== -1) {
      let line = buffer.slice(0, nlIdx);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      buffer = buffer.slice(nlIdx + 1);
      onLine(line);
      nlIdx = buffer.indexOf("\n");
    }
  });

  stream.on("end", () => {
    buffer += decoder.end();
    if (buffer.length > 0) {
      const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      buffer = "";
      onLine(line);
    }
    if (onClose) onClose();
  });
}

function splitStrictLines(raw) {
  const lines = raw.split("\n");
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function parseNpmCmdTarget(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, "utf8").slice(0, 8192);
    const patterns = [
      /"(?:%dp0%|%~dp0%?)[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%_basedir%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /(?:%dp0%|%~dp0%?)[\\/]?([^\s"\r\n]+\.(?:mjs|cjs|js))/i,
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

function isRegularFile(filePath, platform = process.platform) {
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

function inspectQwenBinary(env = process.env, platform = process.platform) {
  const override = String(env?.QWEN_BINARY || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error: `QWEN_BINARY points to a path that does not exist: ${override}. Update or unset QWEN_BINARY to use default Qwen Code CLI discovery.`,
        };
      }
      if (!fs.statSync(override).isFile()) {
        return {
          binary: null,
          error: `QWEN_BINARY must point to a file, not a directory: ${override}. Update or unset QWEN_BINARY to use default Qwen Code CLI discovery.`,
        };
      }
      if (platform !== "win32") {
        try {
          fs.accessSync(override, fs.constants.X_OK);
        } catch (err) {
          const code = err && typeof err === "object" && err.code ? err.code : "EACCES";
          return {
            binary: null,
            error: `QWEN_BINARY is not executable (permission error: ${code}, permission denied): ${override}. Ensure the binary is executable (for example, chmod +x) or update QWEN_BINARY.`,
          };
        }
      }
      return { binary: override, error: null };
    } catch (err) {
      return {
        binary: null,
        error: `QWEN_BINARY cannot be accessed (${override}): ${err instanceof Error ? err.message : String(err)}. Update or unset QWEN_BINARY and try again.`,
      };
    }
  }
  const home = env?.USERPROFILE || env?.HOME || os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", "qwen"),
    path.join(home, ".local", "bin", "qwen.exe"),
    path.join(home, ".local", "bin", "qwen.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "qwen.cmd"),
  ];
  for (const c of candidates) {
    if (isRegularFile(c, platform)) return { binary: c, error: null };
  }
  const pathEnv = String(env?.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `qwen${ext}`);
      if (isRegularFile(full, platform)) return { binary: full, error: null };
    }
  }
  return {
    binary: null,
    error: "Qwen Code CLI was not found in PATH or ~/.local/bin. Install @qwen-code/qwen-code or set QWEN_BINARY to its executable path.",
  };
}

function discoverQwenBinary() {
  return inspectQwenBinary().binary;
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function readJsonSafeAsync(filePath) {
  if (!filePath) return { ok: true, value: null };
  try {
    return { ok: true, value: JSON.parse(await fsp.readFile(filePath, "utf8")) };
  } catch (err) {
    if (err instanceof SyntaxError) {
      return { ok: true, value: null };
    }
    return { ok: false, value: null };
  }
}

async function resolveRealProjectsDir(qwenRoot) {
  const projectsDir = path.join(qwenRoot, "projects");
  try {
    const lstat = await fsp.lstat(projectsDir);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return null;
    return await fsp.realpath(projectsDir);
  } catch {
    return null;
  }
}

async function resolveContainedChatsDir(realProjectsDir, chatsDir) {
  try {
    const chatStat = await fsp.lstat(chatsDir);
    if (chatStat.isSymbolicLink() || !chatStat.isDirectory()) return null;
    const realChatsDir = await fsp.realpath(chatsDir);
    if (!isContainedPath(realProjectsDir, realChatsDir)) return null;
    return realChatsDir;
  } catch {
    return null;
  }
}

async function listProjectChatDirs(qwenRoot = resolveQwenRoot()) {
  const realProjectsDir = await resolveRealProjectsDir(qwenRoot);
  if (!realProjectsDir) return [];

  let entries;
  try {
    entries = await fsp.readdir(realProjectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidateDirs = entries.filter((entry) => !entry.isSymbolicLink() && entry.isDirectory());
  const resolved = await runWithConcurrency(candidateDirs, TRANSCRIPT_IO_CONCURRENCY, async (entry) => {
    const chatsDir = path.join(realProjectsDir, entry.name, "chats");
    const realChatsDir = await resolveContainedChatsDir(realProjectsDir, chatsDir);
    if (!realChatsDir) return null;
    return { realProjectsDir, realChatsDir };
  });
  return resolved.filter(Boolean);
}

async function readSidecarCwd(realProjectsDir, realChatsDir, nativeId, resolvedSidecar = undefined) {
  const resolved =
    resolvedSidecar === undefined
      ? await resolveContainedFile(realProjectsDir, realChatsDir, `${nativeId}.cwd.json`)
      : resolvedSidecar;
  if (!resolved) return { ok: true, value: null };
  const res = await readJsonSafeAsync(resolved.filePath);
  if (!res.ok) return { ok: false, value: null };
  const val = res.value;
  if (typeof val === "string" && val.trim()) return { ok: true, value: val.trim() };
  if (val && typeof val === "object") {
    const candidate = val.cwd || val.projectPath || val.path || val.workingDirectory;
    if (typeof candidate === "string" && candidate.trim()) return { ok: true, value: candidate.trim() };
  }
  return { ok: true, value: null };
}

async function readSidecarTitle(realProjectsDir, realChatsDir, nativeId, resolvedSidecar = undefined) {
  const resolved =
    resolvedSidecar === undefined
      ? await resolveContainedFile(realProjectsDir, realChatsDir, `${nativeId}.title.json`)
      : resolvedSidecar;
  if (!resolved) return { ok: true, value: null };
  const res = await readJsonSafeAsync(resolved.filePath);
  if (!res.ok) return { ok: false, value: null };
  const val = res.value;
  if (typeof val === "string" && val.trim()) return { ok: true, value: val.trim().slice(0, 160) };
  if (val && typeof val === "object") {
    const candidate = val.title || val.generatedTitle || val.summary;
    if (typeof candidate === "string" && candidate.trim()) return { ok: true, value: candidate.trim().slice(0, 160) };
  }
  return { ok: true, value: null };
}

function extractTextFromValue(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      if (typeof item === "string") {
        if (item) parts.push(item);
      } else if (item && typeof item === "object") {
        if (item.thought === true) continue;
        if (typeof item.text === "string" && item.text) {
          parts.push(item.text);
        } else if (item.content !== undefined) {
          const nested = extractTextFromValue(item.content);
          if (nested) parts.push(nested);
        }
      }
    }
    return parts.join("\n");
  }
  if (value && typeof value === "object") {
    if (typeof value.text === "string") return value.text;
    if (Array.isArray(value.parts)) return extractTextFromValue(value.parts);
    if (value.content !== undefined) return extractTextFromValue(value.content);
    if (typeof value.output === "string") return value.output;
  }
  return "";
}

async function parseJsonlRecords(filePath) {
  const raw = await fsp.readFile(filePath, "utf8");
  const records = [];
  for (const line of splitStrictLines(raw)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        records.push(parsed);
      }
    } catch {
      // ignore malformed JSONL line
    }
  }
  return records;
}

function lastActivityMs(records, mtimeMs) {
  let latest = Math.floor(mtimeMs || 0);
  for (const { timestamp } of records) {
    if (!timestamp) continue;
    const time = typeof timestamp === "number" ? timestamp : Date.parse(timestamp);
    if (Number.isFinite(time) && time > latest) latest = time;
  }
  return latest;
}

async function discoverSessions() {
  const qwenRoot = resolveQwenRoot();
  syncQwenRootCache(qwenRoot);

  const chatDirs = await listProjectChatDirs(qwenRoot);
  if (chatDirs.length === 0) {
    sessionSummaryCache.clear();
    sessionPathIndex.clear();
    return [];
  }

  const binAvailable = Boolean(discoverQwenBinary());

  const candidateGroups = await runWithConcurrency(
    chatDirs,
    TRANSCRIPT_IO_CONCURRENCY,
    async ({ realProjectsDir, realChatsDir }) => {
      let entries;
      try {
        entries = await fsp.readdir(realChatsDir, { withFileTypes: true });
      } catch {
        return [];
      }
      const regularFileNames = new Set();
      const list = [];
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        regularFileNames.add(entry.name);
        if (!entry.name.endsWith(".jsonl")) continue;
        const nativeId = entry.name.slice(0, -".jsonl".length);
        if (!isValidNativeSessionId(nativeId)) continue;
        list.push({ realProjectsDir, realChatsDir, fileName: entry.name, nativeId, regularFileNames });
      }
      return list;
    },
  );
  const candidates = candidateGroups.flat();

  const scanned = await runWithConcurrency(
    candidates,
    TRANSCRIPT_IO_CONCURRENCY,
    async ({ realProjectsDir, realChatsDir, fileName, nativeId, regularFileNames }) => {
      const jsonl = await resolveContainedFile(realProjectsDir, realChatsDir, fileName);
      if (!jsonl) return null;

      const cwdFileName = `${nativeId}.cwd.json`;
      const titleFileName = `${nativeId}.title.json`;
      const [cwdSidecar, titleSidecar] = await Promise.all([
        regularFileNames.has(cwdFileName)
          ? resolveContainedFile(realProjectsDir, realChatsDir, cwdFileName)
          : null,
        regularFileNames.has(titleFileName)
          ? resolveContainedFile(realProjectsDir, realChatsDir, titleFileName)
          : null,
      ]);

      const signature = buildSummaryCacheKey(jsonl.stat, cwdSidecar, titleSidecar);
      const cached = sessionSummaryCache.get(jsonl.filePath);
      if (cached && cached.signature === signature) {
        return {
          nativeId,
          realChatsDir,
          fileName,
          filePath: jsonl.filePath,
          summary: cached.summary,
        };
      }

      let records;
      let cwdRes;
      let titleRes;
      try {
        [records, cwdRes, titleRes] = await Promise.all([
          parseJsonlRecords(jsonl.filePath),
          readSidecarCwd(realProjectsDir, realChatsDir, nativeId, cwdSidecar),
          readSidecarTitle(realProjectsDir, realChatsDir, nativeId, titleSidecar),
        ]);
      } catch {
        sessionSummaryCache.delete(jsonl.filePath);
        return null;
      }

      let cwd = cwdRes.value;
      let title = titleRes.value;
      let model = null;
      let inputTokens = 0;
      let outputTokens = 0;
      let cachedTokens = 0;
      let requests = 0;

      for (const rec of records) {
        if (!cwd && typeof rec.cwd === "string" && rec.cwd.trim()) {
          cwd = rec.cwd.trim();
        }
        const recType = String(rec.type || rec.role || rec.message?.role || "");
        if (!title && recType === "user") {
          const text = extractTextFromValue(rec.message ?? rec.content ?? rec.text).trim();
          if (text) title = text.slice(0, 160);
        }
        if (typeof rec.model === "string" && rec.model.trim()) {
          model = rec.model.trim();
        } else if (typeof rec.message?.model === "string" && rec.message.model.trim()) {
          model = rec.message.model.trim();
        }

        const usage = rec.usageMetadata || rec.usage || rec.tokens;
        if (usage && typeof usage === "object") {
          requests += 1;
          const rawIn = Number(usage.promptTokenCount ?? usage.input ?? usage.input_tokens ?? 0);
          const cachedTok = Number(usage.cachedContentTokenCount ?? usage.cached ?? usage.cache_read_tokens ?? 0);
          const out =
            Number(usage.candidatesTokenCount ?? usage.output ?? usage.output_tokens ?? 0) +
            Number(usage.thoughtsTokenCount ?? usage.thoughts ?? 0);
          inputTokens += Math.max(0, rawIn - cachedTok);
          cachedTokens += cachedTok;
          outputTokens += out;
        }
      }

      const summary = {
        id: toPrefixedId(nativeId),
        cwd,
        title,
        model,
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
        cache_read_tokens: cachedTokens,
        context_used_tokens: inputTokens + cachedTokens,
        context_window_tokens: 1_000_000,
        request_count: Math.max(1, requests),
        last_activity_at_ms: lastActivityMs(records, jsonl.stat.mtimeMs),
        status: { type: "idle" },
      };

      if (cwdRes.ok && titleRes.ok) {
        sessionSummaryCache.set(jsonl.filePath, { signature, summary });
      } else {
        sessionSummaryCache.delete(jsonl.filePath);
      }

      return {
        nativeId,
        realChatsDir,
        fileName,
        filePath: jsonl.filePath,
        summary,
      };
    },
  );

  const seenPaths = new Set();
  const seen = new Map();
  sessionPathIndex.clear();
  const fallbackCwd = homeDir();

  for (const item of scanned) {
    if (!item) continue;
    seenPaths.add(item.filePath);
    indexSessionPath(item.nativeId, item);

    const existing = seen.get(item.summary.id);
    if (!existing || item.summary.last_activity_at_ms >= (existing.last_activity_at_ms || 0)) {
      seen.set(item.summary.id, {
        ...item.summary,
        cwd: item.summary.cwd || fallbackCwd,
        resumable: binAvailable,
      });
    }
  }

  for (const cachedPath of sessionSummaryCache.keys()) {
    if (!seenPaths.has(cachedPath)) {
      sessionSummaryCache.delete(cachedPath);
    }
  }

  return Array.from(seen.values()).sort(
    (a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0),
  );
}

async function findContainedSessionFiles(nativeId) {
  if (!isValidNativeSessionId(nativeId)) return [];
  const qwenRoot = resolveQwenRoot();
  syncQwenRootCache(qwenRoot);

  const indexed = sessionPathIndex.get(nativeId);
  if (indexed && indexed.length > 0) {
    const realProjectsDir = await resolveRealProjectsDir(qwenRoot);
    if (realProjectsDir) {
      const checks = await runWithConcurrency(indexed, TRANSCRIPT_IO_CONCURRENCY, async (entry) => {
        const verifiedChatsDir = await resolveContainedChatsDir(realProjectsDir, entry.realChatsDir);
        if (!verifiedChatsDir) {
          sessionSummaryCache.delete(entry.filePath);
          return null;
        }
        const contained = await resolveContainedFile(realProjectsDir, verifiedChatsDir, entry.fileName);
        if (!contained) {
          sessionSummaryCache.delete(entry.filePath);
          return null;
        }
        return {
          realChatsDir: verifiedChatsDir,
          fileName: entry.fileName,
          filePath: contained.filePath,
          mtimeMs: Math.floor(contained.stat.mtimeMs || 0),
        };
      });

      const retained = checks.filter(Boolean);
      if (retained.length > 0) {
        sessionPathIndex.set(nativeId, retained);
        return retained;
      }
    }
    sessionPathIndex.delete(nativeId);
  }

  const chatDirs = await listProjectChatDirs(qwenRoot);
  if (chatDirs.length === 0) return [];

  const fileName = `${nativeId}.jsonl`;
  const probes = await runWithConcurrency(
    chatDirs,
    TRANSCRIPT_IO_CONCURRENCY,
    async ({ realProjectsDir, realChatsDir }) => {
      const contained = await resolveContainedFile(realProjectsDir, realChatsDir, fileName);
      if (!contained) return null;
      return {
        realChatsDir,
        fileName,
        filePath: contained.filePath,
        mtimeMs: Math.floor(contained.stat.mtimeMs || 0),
      };
    },
  );

  const matches = probes.filter(Boolean);
  if (matches.length) sessionPathIndex.set(nativeId, matches);
  return matches;
}

function formatToolOutput(raw) {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "string") return raw;
  const text = extractTextFromValue(raw);
  if (text) return text;
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

async function loadHistory(sessionId) {
  const nativeId = toNativeId(sessionId);
  const files = await findContainedSessionFiles(nativeId);
  let records = [];
  let latest = -Infinity;
  for (const { filePath, mtimeMs } of files) {
    try {
      const candidate = await parseJsonlRecords(filePath);
      const time = files.length === 1 ? mtimeMs : lastActivityMs(candidate, mtimeMs);
      if (time >= latest) {
        latest = time;
        records = candidate;
      }
    } catch {
      sessionSummaryCache.delete(filePath);
      sessionPathIndex.delete(nativeId);
    }
  }
  const items = [];
  const toolItemsByCallId = new Map();
  let idx = 0;

  const upsertToolResult = ({ callId, name, output, status, rawOutput }) => {
    const key = callId ? String(callId) : "";
    if (key && toolItemsByCallId.has(key)) {
      const existing = toolItemsByCallId.get(key);
      if (name && existing.command === "tool") existing.command = String(name);
      existing.output = output;
      existing.status = status;
      if (rawOutput !== undefined) existing.rawOutput = rawOutput;
      return;
    }
    idx += 1;
    const item = {
      id: `qwen_hist_${idx}`,
      type: "commandExecution",
      ...(key ? { toolCallId: key } : {}),
      command: String(name || "tool"),
      output,
      status,
      ...(rawOutput !== undefined ? { rawOutput } : {}),
    };
    items.push(item);
    if (key) toolItemsByCallId.set(key, item);
  };

  for (const rec of records) {
    const recType = String(rec.type || rec.role || rec.message?.role || "");
    const parts = Array.isArray(rec.message?.parts) ? rec.message.parts : null;

    if (recType === "tool_result" || rec.toolCallResult) {
      const tr = rec.toolCallResult && typeof rec.toolCallResult === "object" ? rec.toolCallResult : rec;
      const callId = tr.callId || tr.toolCallId || rec.toolCallId || rec.callId || "";
      const name = tr.name || tr.toolName || tr.title || rec.name || rec.toolName || "tool";
      const isErr = Boolean(tr.error || rec.error || tr.isError || rec.isError);
      const status = String(tr.status || rec.status || (isErr ? "failed" : "completed"));
      const rawOutput = tr.rawOutput ?? rec.rawOutput ?? tr.response ?? tr.output;
      const output = formatToolOutput(
        tr.resultDisplay ?? tr.output ?? tr.content ?? tr.responseParts ?? rawOutput ?? tr.error ?? "",
      );
      upsertToolResult({ callId, name, output, status, rawOutput });
      continue;
    }

    if (recType === "tool_call") {
      const callId = String(rec.toolCallId || rec.callId || rec.id || "");
      const name = String(rec.title || rec.name || rec.toolName || "tool");
      idx += 1;
      const item = {
        id: `qwen_hist_${idx}`,
        type: "commandExecution",
        ...(callId ? { toolCallId: callId } : {}),
        command: name,
        output: formatToolOutput(rec.content ?? rec.rawOutput ?? ""),
        status: String(rec.status || "running"),
        ...(rec.rawInput !== undefined ? { rawInput: rec.rawInput } : {}),
      };
      items.push(item);
      if (callId) toolItemsByCallId.set(callId, item);
      continue;
    }

    if (recType === "user") {
      if (parts) {
        const userTextParts = [];
        for (const part of parts) {
          if (part?.functionResponse && typeof part.functionResponse === "object") {
            const fr = part.functionResponse;
            const rawOutput = fr.response;
            upsertToolResult({
              callId: fr.id || "",
              name: fr.name || "tool",
              output: formatToolOutput(fr.response?.output ?? fr.response),
              status: fr.response?.error ? "failed" : "completed",
              rawOutput,
            });
          } else if (typeof part?.text === "string" && part.text.trim()) {
            userTextParts.push(part.text);
          }
        }
        const text = userTextParts.join("\n").trim();
        if (text) {
          idx += 1;
          items.push({ id: `qwen_hist_${idx}`, type: "userMessage", text });
        }
      } else {
        const text = extractTextFromValue(rec.message ?? rec.content ?? rec.text).trim();
        if (text) {
          idx += 1;
          items.push({ id: `qwen_hist_${idx}`, type: "userMessage", text });
        }
      }
      continue;
    }

    if (recType === "assistant" || recType === "model") {
      if (Array.isArray(rec.thoughts)) {
        for (const th of rec.thoughts) {
          const text = String(th?.description || th?.subject || th?.text || th || "").trim();
          if (text) {
            idx += 1;
            items.push({ id: `qwen_hist_${idx}`, type: "thinking", text });
          }
        }
      }

      if (parts) {
        const agentTextParts = [];
        for (const part of parts) {
          if (part?.thought === true && typeof part.text === "string" && part.text.trim()) {
            idx += 1;
            items.push({ id: `qwen_hist_${idx}`, type: "thinking", text: part.text.trim() });
          } else if (part?.functionCall && typeof part.functionCall === "object") {
            const fc = part.functionCall;
            const callId = String(fc.id || "");
            idx += 1;
            const item = {
              id: `qwen_hist_${idx}`,
              type: "commandExecution",
              ...(callId ? { toolCallId: callId } : {}),
              command: String(fc.name || "tool"),
              output: "",
              status: "running",
              ...(fc.args !== undefined ? { rawInput: fc.args } : {}),
            };
            items.push(item);
            if (callId) toolItemsByCallId.set(callId, item);
          } else if (typeof part?.text === "string" && part.text) {
            agentTextParts.push(part.text);
          }
        }
        const text = agentTextParts.join("\n").trim();
        if (text) {
          idx += 1;
          items.push({ id: `qwen_hist_${idx}`, type: "agentMessage", text });
        }
      } else {
        const text = extractTextFromValue(rec.message ?? rec.content ?? rec.text).trim();
        if (text) {
          idx += 1;
          items.push({ id: `qwen_hist_${idx}`, type: "agentMessage", text });
        }
      }
    }
  }

  return items;
}

function listModels() {
  const root = resolveQwenRoot();
  const seen = new Set();
  const models = [];

  const add = (id, source, displayName) => {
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

  if (process.env.QWEN_MODEL) {
    add(process.env.QWEN_MODEL, "qwen-env");
  }

  const settings = readJsonSafe(path.join(root, "settings.json"));
  if (settings && typeof settings === "object") {
    const defaultModel = typeof settings.model === "string" ? settings.model : settings.model?.name;
    add(defaultModel, "qwen-settings");

    if (Array.isArray(settings.models)) {
      for (const m of settings.models) {
        if (typeof m === "string") add(m, "qwen-settings");
        else if (m && typeof m === "object") add(m.id || m.name, "qwen-settings", m.display_name || m.name);
      }
    }

    if (settings.modelProviders && typeof settings.modelProviders === "object") {
      for (const [providerKey, list] of Object.entries(settings.modelProviders)) {
        if (!Array.isArray(list)) continue;
        for (const m of list) {
          if (typeof m === "string") add(m, `qwen-${providerKey}`);
          else if (m && typeof m === "object") add(m.id || m.name, `qwen-${providerKey}`, m.name || m.id);
        }
      }
    }
  }

  return models;
}
const activePrompts = new Map();

function registerPromptTurn(nativeId) {
  const turn = { cancelled: false };
  let turns = activePrompts.get(nativeId);
  if (!turns) {
    turns = new Set();
    activePrompts.set(nativeId, turns);
  }
  turns.add(turn);
  return turn;
}

function unregisterPromptTurn(nativeId, turn) {
  const turns = activePrompts.get(nativeId);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    activePrompts.delete(nativeId);
  }
}

function requireValidNativeId(rawSessionId) {
  const nativeId = toNativeId(String(rawSessionId || ""));
  if (!isValidNativeSessionId(nativeId)) {
    const err = new Error("Invalid sessionId");
    err.rpcCode = -32602;
    throw err;
  }
  return nativeId;
}

export { toPrefixedId, toNativeId, inspectQwenBinary, discoverQwenBinary, discoverSessions, loadHistory, listModels, activePrompts, registerPromptTurn, unregisterPromptTurn, requireValidNativeId };
