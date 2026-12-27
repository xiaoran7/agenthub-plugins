import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-qoder-cli-acp";
const PLUGIN_VERSION = "1.0.0";
const SESSION_PREFIX = "qoder_";
const DEFAULT_CONFIG_DIR_NAME = ".qoder";
const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TRANSCRIPT_IO_CONCURRENCY = 16;
const MISSING_BINARY_ERROR =
  "Qoder CLI not found. Install it with: npm install -g @qoder-ai/qodercli (or set QODER_BINARY)";

// Lightweight metadata cache keyed by canonical file path -> { mtimeMs, size, meta }.
const transcriptSummaryCache = new Map();
// Index from native sessionId -> canonical transcript file path for O(1) lookups.
const sessionPathIndex = new Map();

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

function isMissingPathError(err) {
  return Boolean(err && (err.code === "ENOENT" || err.code === "ENOTDIR"));
}

function homeDir(env = process.env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

export function resolveQoderConfigDir(env = process.env) {
  const configDir = (env.QODER_CONFIG_DIR || "").trim();
  if (configDir) {
    return path.resolve(configDir);
  }
  const cliHome = (env.QODER_CLI_HOME || "").trim();
  if (cliHome) {
    return path.join(path.resolve(cliHome), DEFAULT_CONFIG_DIR_NAME);
  }
  return path.join(homeDir(env), DEFAULT_CONFIG_DIR_NAME);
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

function isContainedPath(parentDir, targetPath) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const prefix = resolvedParent.endsWith(path.sep) ? resolvedParent : `${resolvedParent}${path.sep}`;
  return resolvedTarget.startsWith(prefix);
}

async function resolveContainedTranscriptFile(projectsDir, projectDirName, nativeId, realProjectsDir = null) {
  if (!isValidNativeSessionId(nativeId)) return null;
  if (!projectDirName || projectDirName === "." || projectDirName === "..") return null;
  try {
    const effectiveRealProjectsDir = realProjectsDir || (await fsp.realpath(projectsDir));
    const candidate = path.resolve(projectsDir, projectDirName, `${nativeId}.jsonl`);
    if (!isContainedPath(projectsDir, candidate)) return null;
    const realCandidate = await fsp.realpath(candidate);
    if (!isContainedPath(effectiveRealProjectsDir, realCandidate)) return null;
    const stat = await fsp.stat(realCandidate);
    if (!stat.isFile()) return null;
    return { realPath: realCandidate, stat };
  } catch {
    return null;
  }
}

function parseNpmCmdTarget(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, "utf8").slice(0, 8192);
    const patterns = [
      /"%dp0%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%~dp0%?[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%_basedir%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /%(?:dp0%|~dp0%?)[\\/]?([^\s"\r\n]+\.(?:mjs|cjs|js))/i,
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
    // Handled by caller without falling back to shell: true
  }
  return null;
}

export function resolveSpawnSpec(bin, args = [], platform = process.platform) {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const jsTarget = parseNpmCmdTarget(bin);
    if (!jsTarget) {
      throw new Error(
        `Unable to resolve JavaScript entrypoint from Windows shim: ${bin}`,
      );
    }
    return {
      command: process.execPath,
      args: [jsTarget, ...args],
      options: { windowsHide: true },
    };
  }
  return {
    command: bin,
    args,
    options: platform === "win32" ? { windowsHide: true } : {},
  };
}

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function discoverQoderBinary(env = process.env, platform = process.platform) {
  const override = (env.QODER_BINARY || "").trim();
  if (override) {
    return isRegularFile(override) ? override : null;
  }

  const home = homeDir(env);
  const searchDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, "AppData", "Roaming", "npm"),
  ];
  if (env.APPDATA) {
    searchDirs.push(path.join(env.APPDATA, "npm"));
  }
  const pathEnv = (env.PATH || "").split(path.delimiter).filter(Boolean);
  searchDirs.push(...pathEnv);

  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  // Prefer qodercli over qoder across all search paths.
  for (const name of ["qodercli", "qoder"]) {
    for (const dir of searchDirs) {
      for (const ext of exts) {
        const full = path.join(dir, `${name}${ext}`);
        if (isRegularFile(full)) return full;
      }
    }
  }
  return null;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readOfflinePackageVersion(bin) {
  try {
    const resolvedBin = /\.(cmd|bat)$/i.test(bin)
      ? parseNpmCmdTarget(bin)
      : fs.realpathSync(bin);
    if (!resolvedBin) return null;
    let dir = path.dirname(resolvedBin);
    for (let depth = 0; depth < 3; depth += 1) {
      const pkg = readJsonSafe(path.join(dir, "package.json"));
      if (pkg && typeof pkg.version === "string" && pkg.version.trim()) {
        return pkg.version.trim().slice(0, 80);
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Ignore and fall back
  }
  return null;
}

function probeVersionFast(bin) {
  const offline = readOfflinePackageVersion(bin);
  if (offline) return offline;
  try {
    const spec = resolveSpawnSpec(bin, ["--version"]);
    const out = spawnSync(spec.command, spec.args, {
      encoding: "utf8",
      timeout: 1500,
      ...spec.options,
    });
    if (out.status === 0) {
      const line = (out.stdout || "").trim().split(/\r?\n/)[0] || "";
      return line.trim().slice(0, 80) || null;
    }
  } catch {
    // Ignore probe version timeout or failure
  }
  return null;
}

function parseTimestampMs(val) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val < 1e12 ? Math.floor(val * 1000) : Math.floor(val);
  }
  if (typeof val === "string" && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return 0;
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (!part || typeof part !== "object") return "";
        if (part.type === "text" && typeof part.text === "string") return part.text;
        if (!part.type && typeof part.text === "string") return part.text;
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

function nonEmptyTrimmed(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

async function parseTranscriptMetadata(filePath, fallbackNativeId, stat = null) {
  let raw;
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch (err) {
    if (isMissingPathError(err)) {
      transcriptSummaryCache.delete(filePath);
    }
    return null;
  }

  let nativeId = fallbackNativeId;
  let cwd = "";
  let customTitle = "";
  let aiTitle = "";
  let lastPrompt = "";
  let summary = "";
  let firstUserMessage = "";
  let model = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let requests = 0;
  let lastMs = 0;
  if (stat && typeof stat.mtimeMs === "number") {
    lastMs = Math.floor(stat.mtimeMs || 0);
  } else {
    try {
      lastMs = Math.floor((await fsp.stat(filePath)).mtimeMs || 0);
    } catch {
      lastMs = 0;
    }
  }

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;

    const recSid = nonEmptyTrimmed(rec.sessionId || rec.session_id);
    if (recSid && isValidNativeSessionId(recSid)) {
      nativeId = recSid;
    }

    const recCwd = nonEmptyTrimmed(rec.cwd || rec.metadata?.cwd);
    if (recCwd) cwd = recCwd;

    const ts = parseTimestampMs(rec.timestamp || rec.updatedAt || rec.createdAt);
    if (ts > lastMs) lastMs = ts;

    const ct = nonEmptyTrimmed(rec.customTitle);
    if (ct) customTitle = ct;
    const at = nonEmptyTrimmed(rec.aiTitle);
    if (at) aiTitle = at;
    const lp = nonEmptyTrimmed(rec.lastPrompt);
    if (lp) lastPrompt = lp;
    const sm = nonEmptyTrimmed(rec.summary);
    if (sm) summary = sm;

    const role = rec.message?.role || rec.role || rec.type || "";
    if (role === "user") {
      if (!firstUserMessage) {
        const text = extractText(rec.message?.content ?? rec.content ?? rec.text).trim();
        if (text) firstUserMessage = text;
      }
    } else if (role === "assistant") {
      const m = nonEmptyTrimmed(rec.message?.model || rec.model);
      if (m) model = m;
      const usage = rec.message?.usage || rec.usage;
      if (usage && typeof usage === "object") {
        requests += 1;
        inputTokens += Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
        outputTokens += Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0;
        cacheReadTokens += Number(usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? 0) || 0;
      }
    }
  }

  if (!isValidNativeSessionId(nativeId)) return null;

  const title =
    (customTitle || aiTitle || lastPrompt || summary || firstUserMessage || "").slice(0, 160) || null;
  const totalTokens = inputTokens + outputTokens;

  return {
    nativeId,
    cwd: cwd || ".",
    title,
    model,
    inputTokens,
    outputTokens,
    totalTokens,
    cacheReadTokens,
    requests,
    lastMs,
  };
}

export async function discoverSessions() {
  const projectsDir = path.join(resolveQoderConfigDir(), "projects");
  let realProjectsDir;
  let projEntries;
  try {
    const projectsStat = await fsp.stat(projectsDir);
    if (!projectsStat.isDirectory()) {
      transcriptSummaryCache.clear();
      sessionPathIndex.clear();
      return [];
    }
    realProjectsDir = await fsp.realpath(projectsDir);
    projEntries = await fsp.readdir(projectsDir, { withFileTypes: true });
  } catch {
    transcriptSummaryCache.clear();
    sessionPathIndex.clear();
    return [];
  }

  const binaryAvailable = Boolean(discoverQoderBinary());
  const candidateProjEntries = projEntries.filter(
    (projEntry) => projEntry.isDirectory() || projEntry.isSymbolicLink(),
  );

  const perProjectTasks = await runWithConcurrency(
    candidateProjEntries,
    TRANSCRIPT_IO_CONCURRENCY,
    async (projEntry) => {
      const projPath = path.join(projectsDir, projEntry.name);
      let realProjPath;
      let fileEntries;
      try {
        realProjPath = await fsp.realpath(projPath);
        if (!isContainedPath(realProjectsDir, realProjPath)) return [];
        if (!(await fsp.stat(realProjPath)).isDirectory()) return [];
        fileEntries = await fsp.readdir(realProjPath, { withFileTypes: true });
      } catch {
        return [];
      }

      const tasks = [];
      for (const fileEntry of fileEntries) {
        if (!fileEntry.name.endsWith(".jsonl")) continue;
        const fallbackId = fileEntry.name.slice(0, -".jsonl".length);
        tasks.push({ projDirName: projEntry.name, fallbackId });
      }
      return tasks;
    },
  );

  const fileTasks = perProjectTasks.flat();
  const seenPaths = new Set();

  const scanned = await runWithConcurrency(
    fileTasks,
    TRANSCRIPT_IO_CONCURRENCY,
    async ({ projDirName, fallbackId }) => {
      const resolved = await resolveContainedTranscriptFile(
        projectsDir,
        projDirName,
        fallbackId,
        realProjectsDir,
      );
      if (!resolved) return null;

      const { realPath, stat } = resolved;
      seenPaths.add(realPath);

      const cached = transcriptSummaryCache.get(realPath);
      let meta;
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        meta = cached.meta;
      } else {
        meta = await parseTranscriptMetadata(realPath, fallbackId, stat);
        if (meta) {
          transcriptSummaryCache.set(realPath, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
        } else {
          transcriptSummaryCache.delete(realPath);
        }
      }
      if (!meta) return null;
      return { realPath, meta };
    },
  );

  const seen = new Map();
  const nextIndex = new Map();
  for (const entry of scanned) {
    if (!entry) continue;
    const { realPath, meta } = entry;
    const prefixed = toPrefixedId(meta.nativeId);
    const existing = seen.get(prefixed);
    if (!existing || meta.lastMs >= (existing.last_activity_at_ms || 0)) {
      seen.set(prefixed, {
        id: prefixed,
        cwd: meta.cwd,
        title: meta.title,
        model: meta.model,
        ...(meta.totalTokens > 0
          ? {
              prompt_tokens: meta.inputTokens,
              completion_tokens: meta.outputTokens,
              total_tokens: meta.totalTokens,
              cache_read_tokens: meta.cacheReadTokens,
            }
          : {}),
        request_count: Math.max(1, meta.requests),
        last_activity_at_ms: meta.lastMs,
        resumable: binaryAvailable,
        status: { type: "idle" },
      });
      nextIndex.set(meta.nativeId, realPath);
    }
  }

  for (const cachedPath of transcriptSummaryCache.keys()) {
    if (!seenPaths.has(cachedPath)) {
      transcriptSummaryCache.delete(cachedPath);
    }
  }
  for (const sid of sessionPathIndex.keys()) {
    if (!nextIndex.has(sid)) {
      sessionPathIndex.delete(sid);
    }
  }
  for (const [sid, realPath] of nextIndex.entries()) {
    sessionPathIndex.set(sid, realPath);
  }

  return Array.from(seen.values())
    .sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0))
    .slice(0, 200);
}

async function findTranscriptFile(nativeId) {
  if (!isValidNativeSessionId(nativeId)) return null;
  const projectsDir = path.join(resolveQoderConfigDir(), "projects");
  let realProjectsDir;
  try {
    const projectsStat = await fsp.stat(projectsDir);
    if (!projectsStat.isDirectory()) return null;
    realProjectsDir = await fsp.realpath(projectsDir);
  } catch {
    return null;
  }

  const indexedPath = sessionPathIndex.get(nativeId);
  if (indexedPath) {
    try {
      const realCandidate = await fsp.realpath(indexedPath);
      if (isContainedPath(realProjectsDir, realCandidate)) {
        const stat = await fsp.stat(realCandidate);
        if (stat.isFile()) {
          if (realCandidate !== indexedPath) {
            sessionPathIndex.set(nativeId, realCandidate);
          }
          return { realPath: realCandidate, stat };
        }
      }
      if (sessionPathIndex.get(nativeId) === indexedPath) {
        sessionPathIndex.delete(nativeId);
      }
    } catch (err) {
      if (isMissingPathError(err)) {
        transcriptSummaryCache.delete(indexedPath);
        if (sessionPathIndex.get(nativeId) === indexedPath) {
          sessionPathIndex.delete(nativeId);
        }
      }
    }
  }

  let projEntries;
  try {
    projEntries = await fsp.readdir(projectsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const dirNames = projEntries
    .filter((projEntry) => projEntry.isDirectory() || projEntry.isSymbolicLink())
    .map((projEntry) => projEntry.name);
  const matches = await runWithConcurrency(dirNames, TRANSCRIPT_IO_CONCURRENCY, (projDirName) =>
    resolveContainedTranscriptFile(projectsDir, projDirName, nativeId, realProjectsDir),
  );
  const found = matches.find(Boolean) || null;
  if (found) {
    sessionPathIndex.set(nativeId, found.realPath);
  }
  return found;
}

export async function findSessionCwd(nativeId) {
  const found = await findTranscriptFile(nativeId);
  if (!found) return null;
  const { realPath, stat } = found;
  const cached = transcriptSummaryCache.get(realPath);
  let meta;
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    meta = cached.meta;
  } else {
    meta = await parseTranscriptMetadata(realPath, nativeId, stat);
    if (meta) {
      transcriptSummaryCache.set(realPath, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
    } else {
      transcriptSummaryCache.delete(realPath);
    }
  }
  return meta?.cwd && meta.cwd !== "." ? meta.cwd : null;
}

function formatToolOutput(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return extractText(content);
  if (content && typeof content === "object") {
    try {
      return JSON.stringify(content);
    } catch {
      return "";
    }
  }
  return "";
}

export async function loadHistory(sessionId) {
  const nativeId = toNativeId(sessionId);
  if (!isValidNativeSessionId(nativeId)) return [];
  const found = await findTranscriptFile(nativeId);
  if (!found) return [];

  let raw;
  try {
    raw = await fsp.readFile(found.realPath, "utf8");
  } catch (err) {
    if (isMissingPathError(err)) {
      transcriptSummaryCache.delete(found.realPath);
      if (sessionPathIndex.get(nativeId) === found.realPath) {
        sessionPathIndex.delete(nativeId);
      }
    }
    return [];
  }

  const items = [];
  const toolItemsById = new Map();
  let idx = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;

    const role = rec.message?.role || rec.role || rec.type || "";
    const content = rec.message?.content ?? rec.content ?? rec.text;

    if (role === "user") {
      if (Array.isArray(content)) {
        const textParts = [];
        for (const block of content) {
          if (block && typeof block === "object" && block.type === "tool_result") {
            const existing = block.tool_use_id ? toolItemsById.get(String(block.tool_use_id)) : null;
            if (existing) {
              existing.output = formatToolOutput(block.content);
              existing.status = block.is_error ? "failed" : "completed";
            }
          } else {
            const t = extractText(block).trim();
            if (t) textParts.push(t);
          }
        }
        const joined = textParts.join("\n").trim();
        if (joined) {
          idx += 1;
          items.push({ id: `qoder_hist_${idx}`, type: "userMessage", text: joined });
        }
      } else {
        const text = extractText(content).trim();
        if (text) {
          idx += 1;
          items.push({ id: `qoder_hist_${idx}`, type: "userMessage", text });
        }
      }
    } else if (role === "assistant") {
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") {
            const t = extractText(block).trim();
            if (t) {
              idx += 1;
              items.push({ id: `qoder_hist_${idx}`, type: "agentMessage", text: t });
            }
            continue;
          }
          if (block.type === "thinking") {
            const text = String(block.thinking || block.text || "").trim();
            if (text) {
              idx += 1;
              items.push({ id: `qoder_hist_${idx}`, type: "thinking", text });
            }
          } else if (block.type === "tool_use") {
            idx += 1;
            const item = {
              id: `qoder_hist_${idx}`,
              type: "commandExecution",
              command: String(block.name || "tool"),
              output: "",
              status: "completed",
            };
            items.push(item);
            if (block.id) toolItemsById.set(String(block.id), item);
          } else if (block.type === "text") {
            const text = String(block.text || "").trim();
            if (text) {
              idx += 1;
              items.push({ id: `qoder_hist_${idx}`, type: "agentMessage", text });
            }
          }
        }
      } else {
        const text = extractText(content).trim();
        if (text) {
          idx += 1;
          items.push({ id: `qoder_hist_${idx}`, type: "agentMessage", text });
        }
      }
    } else if (rec.type === "thinking") {
      const text = String(rec.thinking || rec.text || "").trim();
      if (text) {
        idx += 1;
        items.push({ id: `qoder_hist_${idx}`, type: "thinking", text });
      }
    } else if (rec.type === "tool_call" || rec.type === "tool_call_update") {
      idx += 1;
      items.push({
        id: `qoder_hist_${idx}`,
        type: "commandExecution",
        command: String(rec.toolName || rec.name || "tool"),
        output: formatToolOutput(rec.output),
        status: String(rec.status || "completed"),
      });
    }
  }

  return items;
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
const childPending = new Map();
const hostPermissions = new Map();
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
    return { hadActiveTurns: false, hasDispatchedTurn: false };
  }
  let hasDispatchedTurn = false;
  for (const turn of turns) {
    turn.cancelled = true;
    if (turn.dispatched) {
      hasDispatchedTurn = true;
    }
  }
  return { hadActiveTurns: true, hasDispatchedTurn };
}

export function formatChildExitError(code, signal) {
  if (signal) {
    return `qoder_acp_terminated (signal=${signal}). Qoder CLI terminated by signal; retry the request or run 'qodercli --acp' locally to inspect diagnostics.`;
  }
  if (typeof code === "number" && code !== 0) {
    return `qoder_acp_exited (code=${code}). Check Qoder CLI installation and authentication, or run 'qodercli --acp' locally to inspect diagnostics.`;
  }
  if (code === 0) {
    return "qoder_acp_closed (code=0). Qoder CLI exited before completing the request; retry or inspect local Qoder CLI logs.";
  }
  return "qoder_acp_exited (code=unknown). Check Qoder CLI installation or run 'qodercli --acp' locally to inspect diagnostics.";
}

export function formatChildSpawnError(err) {
  const errCode = err && typeof err === "object" && typeof err.code === "string" ? err.code : "";
  if (errCode === "ENOENT") {
    return `qoder_acp_spawn_error (code=ENOENT). ${MISSING_BINARY_ERROR}`;
  }
  if (errCode === "EACCES" || errCode === "EPERM") {
    return `qoder_acp_spawn_error (code=${errCode}). Ensure the Qoder CLI binary has execute permissions or set QODER_BINARY.`;
  }
  return `qoder_acp_spawn_error (code=${errCode || "unknown"}). Failed to start Qoder CLI; verify QODER_BINARY or reinstall '@qoder-ai/qodercli'.`;
}

function resetChildState(reason) {
  const err = new Error(reason);
  for (const [, p] of childPending.entries()) {
    p.reject(err);
  }
  childPending.clear();
  hostPermissions.clear();
  childProc = null;
  childInitialized = false;
  childInitPromise = null;
}

function ensureQoderChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverQoderBinary();
  if (!bin) {
    throw new Error(MISSING_BINARY_ERROR);
  }
  const spec = resolveSpawnSpec(bin, ["--acp"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });
  childProc = proc;
  childInitialized = false;
  childInitPromise = null;

  // Drain stderr without echoing raw diagnostics into host JSON-RPC errors.
  proc.stderr?.resume();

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
        if (msg.error) {
          p.reject(new Error(msg.error.message || "qoder_acp_error"));
        } else {
          p.resolve(msg.result ?? null);
        }
      }
      return;
    }
    if (msg.method === "session/update" && msg.params?.sessionId) {
      msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      writeOut(msg);
      return;
    }
    if (msg.method === "session/request_permission") {
      const hostReqId = `qoderperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      hostPermissions.set(hostReqId, msg.id);
      if (msg.params?.sessionId) {
        msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      }
      writeOut({ ...msg, id: hostReqId });
    }
  });

  proc.on("error", (err) => {
    if (childProc === proc) {
      resetChildState(formatChildSpawnError(err));
    }
  });

  proc.on("exit", (code, signal) => {
    if (childProc === proc) {
      resetChildState(formatChildExitError(code, signal));
    }
  });

  return proc;
}

function childRequest(method, params) {
  const proc = ensureQoderChild();
  const id = childNextId++;
  return new Promise((resolve, reject) => {
    childPending.set(String(id), { resolve, reject });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function ensureChildInit() {
  ensureQoderChild();
  if (childInitialized) return;
  if (!childInitPromise) {
    childInitPromise = childRequest("initialize", {
      // Upstream @qoder-ai/qodercli@1.2.6 validates protocolVersion as integer (0..65535).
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
            models: false,
            history: true,
            approvals: true,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const bin = discoverQoderBinary();
        const version = bin ? probeVersionFast(bin) : null;
        sendResult(id, {
          available: Boolean(bin),
          binary_path: bin,
          version,
          error: bin ? null : MISSING_BINARY_ERROR,
        });
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: await discoverSessions() });
        break;
      }
      case "agenthub/models": {
        sendResult(id, { models: [] });
        break;
      }
      case "agenthub/history": {
        const sid = typeof params?.sessionId === "string" ? params.sessionId : "";
        sendResult(id, { items: await loadHistory(sid) });
        break;
      }
      case "session/new": {
        await ensureChildInit();
        const nextParams = {
          ...params,
          mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/new", nextParams);
        const sid = res?.sessionId ? toPrefixedId(String(res.sessionId)) : "";
        sendResult(id, { ...res, sessionId: sid });
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        await ensureChildInit();
        const cwd =
          (typeof params?.cwd === "string" && params.cwd.trim()) ||
          (await findSessionCwd(nativeId)) ||
          ".";
        const nextParams = {
          ...params,
          sessionId: nativeId,
          cwd,
          mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/load", nextParams);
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
          await ensureChildInit();
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          const nextParams = { ...params, sessionId: nativeId };
          turn.dispatched = true;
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
      if (childReqId !== undefined && childProc && !childProc.killed && childProc.exitCode === null) {
        hostPermissions.delete(String(msg.id));
        const reply = msg.error
          ? { jsonrpc: "2.0", id: childReqId, error: msg.error }
          : { jsonrpc: "2.0", id: childReqId, result: msg.result };
        childProc.stdin.write(JSON.stringify(reply) + "\n");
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
      const { hadActiveTurns, hasDispatchedTurn } = cancelPromptTurns(nativeId);
      if (
        (!hadActiveTurns || hasDispatchedTurn) &&
        childProc &&
        !childProc.killed &&
        childProc.exitCode === null
      ) {
        const nextParams = { ...(msg.params || {}), sessionId: nativeId };
        childProc.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n",
        );
      }
      if (msg.id !== undefined) {
        sendResult(msg.id, {});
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
