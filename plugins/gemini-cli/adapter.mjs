import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-gemini-cli-acp";
const PLUGIN_VERSION = "1.0.1";
const TRANSCRIPT_IO_CONCURRENCY = 16;

// Lightweight summary cache keyed by file path -> { mtimeMs, size, summary } (no messages retained).
const transcriptSummaryCache = new Map();
// Index from native sessionId -> candidate transcript file paths (in scan order) for O(1) unique-ID lookups
// and metadata-checked duplicate-ID resolution.
const sessionPathIndex = new Map();

function homeDir() {
  return process.env.GEMINI_CLI_HOME || process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function geminiRoot() {
  return path.join(homeDir(), ".gemini");
}

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith("gemini_") ? id : `gemini_${id}`;
}

function toNativeId(id) {
  if (!id) return "";
  return id.startsWith("gemini_") ? id.slice(7) : id;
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

function discoverGeminiBinary() {
  const override = (process.env.GEMINI_BINARY || "").trim();
  if (override) {
    return fs.existsSync(override) && fs.statSync(override).isFile() ? override : null;
  }
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", "gemini"),
    path.join(home, ".local", "bin", "gemini.exe"),
    path.join(home, "AppData", "Roaming", "npm", "gemini.cmd"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `gemini${ext}`);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    }
  }
  return null;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function readJsonSafeAsync(filePath) {
  try {
    return JSON.parse(await fsp.readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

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

function isTranscriptFileName(name) {
  return name.startsWith("session-") && (name.endsWith(".json") || name.endsWith(".jsonl"));
}

function isMissingPathError(err) {
  return Boolean(err && (err.code === "ENOENT" || err.code === "ENOTDIR"));
}

async function loadProjectsHashToPathMap() {
  const map = new Map();
  const projectsJson = await readJsonSafeAsync(path.join(geminiRoot(), "projects.json"));
  if (projectsJson?.projects && typeof projectsJson.projects === "object") {
    for (const [p, h] of Object.entries(projectsJson.projects)) {
      if (typeof h === "string" && !map.has(h)) {
        map.set(h, p);
      }
    }
  }
  return map;
}

async function parseProjectCwd(projectDir, getProjectsMap) {
  const rootFile = path.join(projectDir, ".project_root");
  try {
    const txt = (await fsp.readFile(rootFile, "utf8")).trim();
    if (txt) return txt;
  } catch {
    // fall through to projects.json lookup
  }
  const projectsMap =
    typeof getProjectsMap === "function"
      ? await getProjectsMap()
      : getProjectsMap instanceof Map
        ? getProjectsMap
        : await loadProjectsHashToPathMap();
  const hash = path.basename(projectDir);
  const mapped = projectsMap.get(hash);
  if (mapped) return mapped;
  return homeDir();
}

async function parseChatFile(filePath) {
  let raw;
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch {
    return null;
  }
  let sessionId = path.basename(filePath, path.extname(filePath));
  let messages = [];
  if (filePath.endsWith(".jsonl")) {
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      let val;
      try {
        val = JSON.parse(t);
      } catch {
        continue;
      }
      if (!val || typeof val !== "object") continue;
      if (val.sessionId) sessionId = String(val.sessionId);
      const arr = val.messages || val.$set?.messages;
      if (Array.isArray(arr)) messages.push(...arr);
      else if (val.type) messages.push(val);
    }
  } else {
    try {
      const val = JSON.parse(raw);
      if (!val || typeof val !== "object") return null;
      if (val.sessionId) sessionId = String(val.sessionId);
      if (Array.isArray(val.messages)) messages = val.messages;
    } catch {
      return null;
    }
  }
  return { sessionId, messages };
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c === "string" ? c : c?.text || ""))
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object" && typeof content.text === "string") {
    return content.text;
  }
  return "";
}

function summarizeChat(parsed, mtimeMs) {
  if (!parsed || !parsed.sessionId) return null;
  let title = null;
  let model = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let requests = 0;
  let lastMs = Math.floor(mtimeMs || 0);

  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const ts = m.timestamp ? Date.parse(m.timestamp) : 0;
    if (Number.isFinite(ts) && ts > lastMs) lastMs = ts;
    if (m.type === "user" && !title) {
      const t = extractText(m.content).trim();
      if (t) title = t.slice(0, 120);
    }
    if (m.type === "gemini") {
      if (m.model) model = String(m.model);
      if (m.tokens && typeof m.tokens === "object") {
        requests += 1;
        const rawIn = Number(m.tokens.input || 0);
        const cached = Number(m.tokens.cached || 0);
        const out = Number(m.tokens.output || 0) + Number(m.tokens.thoughts || 0);
        inputTokens += Math.max(0, rawIn - cached);
        cachedTokens += cached;
        outputTokens += out;
      }
    }
  }

  return {
    sessionId: parsed.sessionId,
    title,
    model,
    prompt_tokens: inputTokens,
    completion_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
    cache_read_tokens: cachedTokens,
    context_used_tokens: inputTokens + cachedTokens,
    request_count: Math.max(1, requests),
    last_activity_at_ms: lastMs,
  };
}

export async function discoverSessions() {
  const resumable = Boolean(discoverGeminiBinary());
  const tmpRoot = path.join(geminiRoot(), "tmp");
  let projEntries;
  try {
    projEntries = await fsp.readdir(tmpRoot, { withFileTypes: true });
  } catch {
    transcriptSummaryCache.clear();
    sessionPathIndex.clear();
    return [];
  }

  let projectsMapPromise = null;
  const getProjectsMap = () => {
    if (!projectsMapPromise) {
      projectsMapPromise = loadProjectsHashToPathMap();
    }
    return projectsMapPromise;
  };

  const projDirs = projEntries.filter((proj) => proj.isDirectory()).map((proj) => path.join(tmpRoot, proj.name));
  const perProjectTasks = await runWithConcurrency(projDirs, TRANSCRIPT_IO_CONCURRENCY, async (projDir) => {
    const chatsDir = path.join(projDir, "chats");
    let chatEntries;
    try {
      chatEntries = await fsp.readdir(chatsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const transcriptFiles = chatEntries
      .filter((file) => file.isFile() && isTranscriptFileName(file.name))
      .map((file) => path.join(chatsDir, file.name));
    if (transcriptFiles.length === 0) return [];
    const cwd = await parseProjectCwd(projDir, getProjectsMap);
    return transcriptFiles.map((fullPath) => ({ fullPath, cwd }));
  });

  const fileTasks = perProjectTasks.flat();
  const seenPaths = new Set();

  const scanned = await runWithConcurrency(fileTasks, TRANSCRIPT_IO_CONCURRENCY, async ({ fullPath, cwd }) => {
    let stat;
    try {
      stat = await fsp.stat(fullPath);
    } catch (err) {
      if (!isMissingPathError(err)) {
        seenPaths.add(fullPath);
        transcriptSummaryCache.delete(fullPath);
      }
      return null;
    }
    seenPaths.add(fullPath);
    const cached = transcriptSummaryCache.get(fullPath);
    let summary;
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      summary = cached.summary;
    } else {
      try {
        const parsed = await parseChatFile(fullPath);
        summary = summarizeChat(parsed, stat.mtimeMs);
      } catch {
        summary = null;
      }
      if (summary) {
        transcriptSummaryCache.set(fullPath, { mtimeMs: stat.mtimeMs, size: stat.size, summary });
      } else {
        transcriptSummaryCache.delete(fullPath);
      }
    }
    if (!summary) return null;
    return { fullPath, cwd, summary };
  });

  const seen = new Map();
  const discoveredCandidates = new Map();
  const pathToSessionId = new Map();
  const pathOrder = new Map();
  for (let i = 0; i < fileTasks.length; i += 1) {
    pathOrder.set(fileTasks[i].fullPath, i);
  }
  for (const entry of scanned) {
    if (!entry) continue;
    const { fullPath, cwd, summary } = entry;
    pathToSessionId.set(fullPath, summary.sessionId);
    let candidates = discoveredCandidates.get(summary.sessionId);
    if (!candidates) {
      candidates = [];
      discoveredCandidates.set(summary.sessionId, candidates);
    }
    if (!candidates.includes(fullPath)) {
      candidates.push(fullPath);
    }
    const prefixed = toPrefixedId(summary.sessionId);
    const existing = seen.get(prefixed);
    if (!existing || summary.last_activity_at_ms >= (existing.last_activity_at_ms || 0)) {
      seen.set(prefixed, {
        id: prefixed,
        cwd,
        title: summary.title,
        model: summary.model,
        prompt_tokens: summary.prompt_tokens,
        completion_tokens: summary.completion_tokens,
        total_tokens: summary.total_tokens,
        cache_read_tokens: summary.cache_read_tokens,
        context_used_tokens: summary.context_used_tokens,
        context_window_tokens: 1_000_000,
        request_count: summary.request_count,
        last_activity_at_ms: summary.last_activity_at_ms,
        resumable,
        status: { type: "idle" },
      });
    }
  }

  for (const cachedPath of transcriptSummaryCache.keys()) {
    if (!seenPaths.has(cachedPath)) {
      transcriptSummaryCache.delete(cachedPath);
    }
  }
  for (const [sid, existingPaths] of sessionPathIndex.entries()) {
    const discovered = discoveredCandidates.get(sid) || [];
    const merged = [...discovered];
    for (const p of existingPaths) {
      if (!seenPaths.has(p)) continue;
      const currentSid = pathToSessionId.get(p);
      if (currentSid && currentSid !== sid) continue;
      if (!merged.includes(p)) merged.push(p);
    }
    if (merged.length === 0) {
      sessionPathIndex.delete(sid);
    } else {
      merged.sort((a, b) => (pathOrder.get(a) ?? 0) - (pathOrder.get(b) ?? 0));
      sessionPathIndex.set(sid, merged);
    }
  }
  for (const [sid, candidates] of discoveredCandidates.entries()) {
    if (!sessionPathIndex.has(sid)) {
      sessionPathIndex.set(sid, candidates);
    }
  }

  return Array.from(seen.values()).sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0));
}

export async function loadHistory(sessionId) {
  const nativeId = toNativeId(sessionId);
  if (!nativeId) return [];

  let target = null;
  const attemptedPaths = new Set();
  const retainedTransientPaths = [];
  const indexedPaths = sessionPathIndex.get(nativeId);

  if (indexedPaths && indexedPaths.length === 1) {
    // O(1) fast path for unique sessionId
    const indexedPath = indexedPaths[0];
    attemptedPaths.add(indexedPath);
    let stat = null;
    try {
      stat = await fsp.stat(indexedPath);
    } catch (err) {
      transcriptSummaryCache.delete(indexedPath);
      if (!isMissingPathError(err)) {
        retainedTransientPaths.push(indexedPath);
      }
    }
    if (stat) {
      let parsed = null;
      let summary = null;
      try {
        parsed = await parseChatFile(indexedPath);
      } catch {
        parsed = null;
      }
      try {
        summary = summarizeChat(parsed, stat.mtimeMs);
      } catch {
        summary = null;
      }
      if (summary) {
        transcriptSummaryCache.set(indexedPath, { mtimeMs: stat.mtimeMs, size: stat.size, summary });
      } else {
        transcriptSummaryCache.delete(indexedPath);
      }
      if (parsed && parsed.sessionId === nativeId) {
        target = parsed;
      } else if (!parsed) {
        retainedTransientPaths.push(indexedPath);
      }
    }
    if (!target && sessionPathIndex.get(nativeId) === indexedPaths) {
      if (retainedTransientPaths.length > 0) {
        sessionPathIndex.set(nativeId, [...retainedTransientPaths]);
      } else {
        sessionPathIndex.delete(nativeId);
      }
    }
  } else if (indexedPaths && indexedPaths.length > 1) {
    // Known duplicate sessionId: re-verify latest metadata across all known candidate paths
    const evaluations = await runWithConcurrency(indexedPaths, TRANSCRIPT_IO_CONCURRENCY, async (fullPath, order) => {
      attemptedPaths.add(fullPath);
      let stat;
      try {
        stat = await fsp.stat(fullPath);
      } catch (err) {
        transcriptSummaryCache.delete(fullPath);
        if (isMissingPathError(err)) {
          return { fullPath, order, exists: false, matchesId: false };
        }
        return { fullPath, order, exists: true, matchesId: null };
      }
      const cached = transcriptSummaryCache.get(fullPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        if (cached.summary?.sessionId === nativeId) {
          return {
            fullPath,
            order,
            exists: true,
            matchesId: true,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            summary: cached.summary,
            parsed: null,
          };
        }
        return { fullPath, order, exists: true, matchesId: false };
      }
      let parsed = null;
      let summary = null;
      try {
        parsed = await parseChatFile(fullPath);
      } catch {
        parsed = null;
      }
      try {
        summary = summarizeChat(parsed, stat.mtimeMs);
      } catch {
        summary = null;
      }
      if (summary) {
        transcriptSummaryCache.set(fullPath, { mtimeMs: stat.mtimeMs, size: stat.size, summary });
      } else {
        transcriptSummaryCache.delete(fullPath);
      }
      if (parsed && summary && summary.sessionId === nativeId) {
        return {
          fullPath,
          order,
          exists: true,
          matchesId: true,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          summary,
          parsed,
        };
      }
      if (parsed && parsed.sessionId !== nativeId) {
        return { fullPath, order, exists: true, matchesId: false };
      }
      // File exists on disk but had a transient read/parse failure: keep as candidate for retry
      return { fullPath, order, exists: true, matchesId: null };
    });

    const retainedPaths = [];
    const matchingCandidates = [];
    for (const ev of evaluations) {
      if (!ev || !ev.exists) continue;
      if (ev.matchesId === false) continue;
      retainedPaths.push(ev.fullPath);
      if (ev.matchesId === true) {
        matchingCandidates.push(ev);
      } else {
        retainedTransientPaths.push(ev.fullPath);
      }
    }

    if (retainedPaths.length > 0) {
      sessionPathIndex.set(nativeId, retainedPaths);
    } else {
      sessionPathIndex.delete(nativeId);
    }

    matchingCandidates.sort((a, b) => {
      const diff = (b.summary.last_activity_at_ms || 0) - (a.summary.last_activity_at_ms || 0);
      return diff !== 0 ? diff : b.order - a.order;
    });

    for (const candidate of matchingCandidates) {
      let parsed = candidate.parsed;
      if (!parsed) {
        try {
          parsed = await parseChatFile(candidate.fullPath);
        } catch {
          parsed = null;
        }
        if (!parsed) {
          // Transient read failure on cached winner: drop summary cache so next call retries,
          // but keep candidate.fullPath in sessionPathIndex so fallback does not solidify an older copy.
          transcriptSummaryCache.delete(candidate.fullPath);
          if (!retainedTransientPaths.includes(candidate.fullPath)) {
            retainedTransientPaths.push(candidate.fullPath);
          }
          continue;
        }
      }
      if (parsed.sessionId === nativeId) {
        target = parsed;
        break;
      }
      // File changed to a different sessionId under us: prune from retainedPaths and refresh cache
      const idx = retainedPaths.indexOf(candidate.fullPath);
      if (idx !== -1) retainedPaths.splice(idx, 1);
      if (retainedPaths.length > 0) {
        sessionPathIndex.set(nativeId, retainedPaths);
      } else {
        sessionPathIndex.delete(nativeId);
      }
      let freshSummary = null;
      try {
        freshSummary = summarizeChat(parsed, candidate.mtimeMs);
      } catch {
        freshSummary = null;
      }
      if (freshSummary) {
        transcriptSummaryCache.set(candidate.fullPath, {
          mtimeMs: candidate.mtimeMs,
          size: candidate.size,
          summary: freshSummary,
        });
      } else {
        transcriptSummaryCache.delete(candidate.fullPath);
      }
    }
  }

  if (!target) {
    const tmpRoot = path.join(geminiRoot(), "tmp");
    let projEntries = [];
    try {
      projEntries = await fsp.readdir(tmpRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const projDirs = projEntries.filter((proj) => proj.isDirectory()).map((proj) => path.join(tmpRoot, proj.name));
    const perProjectFiles = await runWithConcurrency(projDirs, TRANSCRIPT_IO_CONCURRENCY, async (projDir) => {
      const chatsDir = path.join(projDir, "chats");
      let chatEntries;
      try {
        chatEntries = await fsp.readdir(chatsDir, { withFileTypes: true });
      } catch {
        return [];
      }
      return chatEntries
        .filter((file) => file.isFile() && isTranscriptFileName(file.name))
        .map((file) => path.join(chatsDir, file.name));
    });

    const candidatePaths = perProjectFiles.flat();
    const matches = await runWithConcurrency(candidatePaths, TRANSCRIPT_IO_CONCURRENCY, async (fullPath) => {
      if (attemptedPaths.has(fullPath)) return null;
      let stat;
      try {
        stat = await fsp.stat(fullPath);
      } catch {
        transcriptSummaryCache.delete(fullPath);
        return null;
      }
      const cached = transcriptSummaryCache.get(fullPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        if (cached.summary?.sessionId !== nativeId) {
          return null;
        }
        return { fullPath, summary: cached.summary, parsed: null };
      }
      let parsed = null;
      let summary = null;
      try {
        parsed = await parseChatFile(fullPath);
      } catch {
        parsed = null;
      }
      try {
        summary = summarizeChat(parsed, stat.mtimeMs);
      } catch {
        summary = null;
      }
      if (summary) {
        transcriptSummaryCache.set(fullPath, { mtimeMs: stat.mtimeMs, size: stat.size, summary });
      } else {
        transcriptSummaryCache.delete(fullPath);
      }
      if (parsed && summary && summary.sessionId === nativeId) {
        return { fullPath, summary, parsed };
      }
      return null;
    });

    const matchedEntries = matches
      .map((entry, order) => (entry ? { ...entry, order } : null))
      .filter(Boolean);
    const matchedPaths = [...retainedTransientPaths];
    for (const entry of matchedEntries) {
      if (!matchedPaths.includes(entry.fullPath)) {
        matchedPaths.push(entry.fullPath);
      }
    }

    const rankedMatches = [...matchedEntries].sort((a, b) => {
      const diff = (b.summary.last_activity_at_ms || 0) - (a.summary.last_activity_at_ms || 0);
      return diff !== 0 ? diff : b.order - a.order;
    });

    for (const candidate of rankedMatches) {
      let parsed = candidate.parsed;
      if (!parsed) {
        try {
          parsed = await parseChatFile(candidate.fullPath);
        } catch {
          parsed = null;
        }
        if (!parsed) {
          transcriptSummaryCache.delete(candidate.fullPath);
          continue;
        }
      }
      if (parsed.sessionId === nativeId) {
        target = parsed;
        break;
      }
      const idx = matchedPaths.indexOf(candidate.fullPath);
      if (idx !== -1) matchedPaths.splice(idx, 1);
    }

    if (matchedPaths.length > 0) {
      sessionPathIndex.set(nativeId, matchedPaths);
    }
  }
  if (!target) return [];

  const items = [];
  let idx = 0;
  const targetMessages = Array.isArray(target.messages) ? target.messages : [];
  for (const m of targetMessages) {
    if (!m || typeof m !== "object") continue;
    if (m.type === "user") {
      const text = extractText(m.content).trim();
      if (text) {
        idx += 1;
        items.push({ id: `gem_hist_${idx}`, type: "userMessage", text });
      }
    } else if (m.type === "gemini") {
      if (Array.isArray(m.thoughts)) {
        for (const th of m.thoughts) {
          const text = String(th?.description || th?.subject || th || "").trim();
          if (text) {
            idx += 1;
            items.push({ id: `gem_hist_${idx}`, type: "thinking", text });
          }
        }
      }
      if (Array.isArray(m.toolCalls)) {
        for (const tc of m.toolCalls) {
          idx += 1;
          items.push({
            id: `gem_hist_${idx}`,
            type: "commandExecution",
            command: String(tc?.name || tc?.displayName || "tool"),
            output: typeof tc?.resultDisplay === "string" ? tc.resultDisplay : "",
            status: String(tc?.status || "completed"),
          });
        }
      }
      const text = extractText(m.content).trim();
      if (text) {
        idx += 1;
        items.push({ id: `gem_hist_${idx}`, type: "agentMessage", text });
      }
    }
  }
  return items;
}

function listModels() {
  const root = geminiRoot();
  const seen = new Set();
  const models = [];
  const add = (id, source) => {
    const clean = String(id || "").trim();
    if (!clean || seen.has(clean.toLowerCase())) return;
    seen.add(clean.toLowerCase());
    models.push({
      id: clean,
      name: clean,
      display_name: clean,
      supports_1m: true,
      upstream_provider: source,
    });
  };
  const settings = readJsonSafe(path.join(root, "settings.json"));
  if (settings) {
    const m = typeof settings.model === "string" ? settings.model : settings.model?.name;
    add(m, "gemini-settings");
  }
  const envFile = path.join(root, ".env");
  if (fs.existsSync(envFile)) {
    try {
      for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
        const match = /^GEMINI_MODEL\s*=\s*(.+)$/.exec(line.trim());
        if (match) add(match[1].replace(/^['"]|['"]$/g, ""), "gemini-env");
      }
    } catch {
      // ignore
    }
  }
  return models;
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
let childNextId = 1;
const childPending = new Map();
const hostPermissions = new Map();

function ensureGeminiChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverGeminiBinary();
  if (!bin) throw new Error("gemini CLI 未在 PATH 或 ~/.local/bin 中找到");
  const spec = resolveSpawnSpec(bin, ["--experimental-acp"]);
  childProc = spawn(spec.command, spec.args, { stdio: ["pipe", "pipe", "ignore"], ...spec.options });
  childInitialized = false;

  const rl = readline.createInterface({ input: childProc.stdout, crlfDelay: Infinity });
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
        if (msg.error) p.reject(new Error(msg.error.message || "gemini_acp_error"));
        else p.resolve(msg.result ?? null);
      }
      return;
    }
    if (msg.method === "session/update" && msg.params?.sessionId) {
      msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      writeOut(msg);
      return;
    }
    if (msg.method === "session/request_permission") {
      const hostReqId = `gemperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      hostPermissions.set(hostReqId, msg.id);
      if (msg.params?.sessionId) msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      writeOut({ ...msg, id: hostReqId });
    }
  });
  childProc.on("exit", () => {
    for (const [, p] of childPending.entries()) p.reject(new Error("gemini_acp_exited"));
    childPending.clear();
    childProc = null;
    childInitialized = false;
  });
  return childProc;
}

function childRequest(method, params) {
  const proc = ensureGeminiChild();
  const id = childNextId++;
  return new Promise((resolve, reject) => {
    childPending.set(String(id), { resolve, reject });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function ensureChildInit() {
  ensureGeminiChild();
  if (childInitialized) return;
  await childRequest("initialize", {
    protocolVersion: "1.0",
    clientInfo: { name: "AgentHub", version: "2.8.0" },
    clientCapabilities: {},
  });
  childInitialized = true;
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
        const bin = discoverGeminiBinary();
        let version = null;
        if (bin) {
          const probeSpec = resolveSpawnSpec(bin, ["--version"]);
          const out = spawnSync(probeSpec.command, probeSpec.args, { encoding: "utf8", timeout: 2500, ...probeSpec.options });
          if (out.status === 0) version = (out.stdout || "").trim().slice(0, 80) || null;
        }
        sendResult(id, {
          available: Boolean(bin),
          binary_path: bin,
          version,
          error: bin ? null : "gemini CLI 未在 PATH 或 ~/.local/bin 中找到",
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
        sendResult(id, { items: await loadHistory(String(params.sessionId || "")) });
        break;
      }
      case "session/new": {
        await ensureChildInit();
        const res = await childRequest("session/new", params);
        const sid = res?.sessionId ? toPrefixedId(String(res.sessionId)) : "";
        sendResult(id, { ...res, sessionId: sid });
        break;
      }
      case "session/load": {
        await ensureChildInit();
        const nextParams = { ...params, sessionId: toNativeId(String(params.sessionId || "")) };
        const res = await childRequest("session/load", nextParams);
        sendResult(id, { ...res, sessionId: toPrefixedId(nextParams.sessionId) });
        break;
      }
      case "session/prompt": {
        await ensureChildInit();
        const nextParams = { ...params, sessionId: toNativeId(String(params.sessionId || "")) };
        const res = await childRequest("session/prompt", nextParams);
        sendResult(id, res);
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
      if (childReqId !== undefined && childProc && !childProc.killed) {
        hostPermissions.delete(String(msg.id));
        childProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: childReqId, result: msg.result }) + "\n");
      }
      return;
    }
    if (msg.method === "session/cancel") {
      if (childProc && !childProc.killed) {
        const nextParams = { ...(msg.params || {}), sessionId: toNativeId(String(msg.params?.sessionId || "")) };
        childProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n");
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
