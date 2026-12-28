import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SESSION_PREFIX = "openhands_";
const DEFAULT_SANDBOX_ROOT = "/workspace";
const DEFAULT_KILL_GRACE_MS = 500;
const DISCOVERY_IO_CONCURRENCY = 16;
const METADATA_CANDIDATES = ["base_state.json", "metadata.json", "state.json"];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Canonical-path caches validated by (mtimeMs, size, ctimeMs) or directory/file stat signatures.
const eventRecordCache = new Map();
const metadataFileCache = new Map();
const conversationSummaryCache = new Map();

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

function isSameStat(cached, stat) {
  return Boolean(
    cached &&
      stat &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      cached.ctimeMs === stat.ctimeMs,
  );
}

function clearDiscoveryCaches() {
  eventRecordCache.clear();
  metadataFileCache.clear();
  conversationSummaryCache.clear();
}

function pruneCacheKeys(cache, seenKeys) {
  for (const key of cache.keys()) {
    if (!seenKeys.has(key)) {
      cache.delete(key);
    }
  }
}

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function getPersistenceDir() {
  const override = (process.env.OPENHANDS_PERSISTENCE_DIR || "").trim();
  return override || path.join(homeDir(), ".openhands");
}

function getSandboxRoot() {
  const raw = (process.env.OPENHANDS_SANDBOX_ROOT || DEFAULT_SANDBOX_ROOT).trim();
  const normalized = path.posix.normalize(raw || DEFAULT_SANDBOX_ROOT);
  if (!normalized.startsWith("/")) {
    return DEFAULT_SANDBOX_ROOT;
  }
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function getKillGraceMs() {
  const raw = Number(process.env.OPENHANDS_KILL_GRACE_MS);
  if (Number.isFinite(raw) && raw >= 10 && raw <= 10_000) {
    return Math.floor(raw);
  }
  return DEFAULT_KILL_GRACE_MS;
}

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`;
}

function toNativeId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
}

export function isValidSessionUuid(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (nativeId.includes("\0")) return false;
  return UUID_RE.test(nativeId);
}

function isContainedPath(parentDir, targetPath) {
  const normParent = path.resolve(parentDir);
  const normTarget = path.resolve(targetPath);
  if (normTarget === normParent) return true;
  const prefix = normParent.endsWith(path.sep) ? normParent : `${normParent}${path.sep}`;
  return normTarget.startsWith(prefix);
}

function resolveRealOrAncestor(targetPath) {
  const resolved = path.resolve(targetPath);
  const missingTail = [];
  let cursor = resolved;
  while (true) {
    let lstat = null;
    try {
      lstat = fs.lstatSync(cursor);
    } catch {
      lstat = null;
    }
    if (lstat) {
      if (lstat.isSymbolicLink()) {
        // Resolve symlink target; if dangling, realpathSync throws and we fail closed.
        const real = fs.realpathSync(cursor);
        return missingTail.length > 0 ? path.join(real, ...missingTail) : real;
      }
      const real = fs.realpathSync(cursor);
      return missingTail.length > 0 ? path.join(real, ...missingTail) : real;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    missingTail.unshift(path.basename(cursor));
    cursor = parent;
  }
}

function assertHostContainment(candidatePath, hostRoot) {
  if (typeof candidatePath !== "string" || candidatePath.includes("\0")) {
    throw new Error("Invalid path: contains null byte or non-string value");
  }
  const resolvedHostRoot = path.resolve(hostRoot);
  const resolvedCandidate = path.resolve(candidatePath);
  if (!isContainedPath(resolvedHostRoot, resolvedCandidate)) {
    throw new Error(`Path escapes host root: ${candidatePath}`);
  }
  let realHostRoot;
  try {
    realHostRoot = fs.realpathSync(resolvedHostRoot);
  } catch {
    realHostRoot = resolvedHostRoot;
  }
  let realCandidate;
  try {
    realCandidate = resolveRealOrAncestor(resolvedCandidate);
  } catch {
    throw new Error(`Path symlink cannot be safely resolved inside host root: ${candidatePath}`);
  }
  if (!isContainedPath(realHostRoot, realCandidate)) {
    throw new Error(`Symlink escapes host root: ${candidatePath}`);
  }
  return { resolvedHostRoot, realHostRoot, resolvedCandidate, realCandidate };
}

function isInsidePosixRoot(posixRoot, posixTarget) {
  const root = posixRoot.length > 1 ? posixRoot.replace(/\/+$/, "") : posixRoot;
  if (posixTarget === root) return true;
  const prefix = root === "/" ? "/" : `${root}/`;
  return posixTarget.startsWith(prefix);
}

export function mapHostPathToSandbox(rawPath, hostRoot, sandboxRoot = getSandboxRoot()) {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    throw new Error("Invalid host path");
  }
  const cleanSandbox = sandboxRoot.length > 1 ? sandboxRoot.replace(/\/+$/, "") : sandboxRoot;
  const isFileUri = /^file:\/\//i.test(rawPath);
  const hostInput = isFileUri ? fileURLToPath(rawPath) : rawPath;
  const resolvedHostRoot = path.resolve(hostRoot);
  const candidate = path.isAbsolute(hostInput)
    ? path.resolve(hostInput)
    : path.resolve(resolvedHostRoot, hostInput);

  const { realHostRoot, realCandidate } = assertHostContainment(candidate, resolvedHostRoot);
  const rel = path.relative(realHostRoot, realCandidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes host root: ${rawPath}`);
  }
  const posixRel = rel ? rel.split(path.sep).join("/") : "";
  const mapped = posixRel ? path.posix.join(cleanSandbox, posixRel) : cleanSandbox;
  return isFileUri ? `file://${mapped}` : mapped;
}

export function mapSandboxPathToHost(rawPath, hostRoot, sandboxRoot = getSandboxRoot()) {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    throw new Error("Invalid sandbox path");
  }
  const cleanSandbox = sandboxRoot.length > 1 ? sandboxRoot.replace(/\/+$/, "") : sandboxRoot;
  const resolvedHostRoot = path.resolve(hostRoot);
  const isFileUri = /^file:\/\//i.test(rawPath);
  const rawInput = isFileUri ? rawPath.replace(/^file:\/\//i, "") : rawPath;

  let hostCandidate;
  if (rawInput.startsWith("/")) {
    const posixNorm = path.posix.normalize(rawInput);
    if (isInsidePosixRoot(cleanSandbox, posixNorm)) {
      const rel = path.posix.relative(cleanSandbox, posixNorm);
      if (rel.startsWith("..") || path.posix.isAbsolute(rel)) {
        throw new Error(`Sandbox path escapes sandbox root: ${rawPath}`);
      }
      hostCandidate = rel
        ? path.resolve(resolvedHostRoot, ...rel.split("/"))
        : resolvedHostRoot;
    } else if (isContainedPath(resolvedHostRoot, path.resolve(rawInput))) {
      hostCandidate = path.resolve(rawInput);
    } else {
      throw new Error(`Sandbox path outside mapped workspace: ${rawPath}`);
    }
  } else {
    const posixNorm = path.posix.normalize(rawInput.replace(/\\/g, "/"));
    if (posixNorm === ".." || posixNorm.startsWith("../") || posixNorm.startsWith("/")) {
      throw new Error(`Relative path escapes host root: ${rawPath}`);
    }
    hostCandidate = path.resolve(resolvedHostRoot, ...posixNorm.split("/"));
  }

  assertHostContainment(hostCandidate, resolvedHostRoot);
  return isFileUri ? pathToFileURL(hostCandidate).href : hostCandidate;
}

function mapPromptItemsToSandbox(prompt, hostRoot, sandboxRoot) {
  if (!Array.isArray(prompt) || !hostRoot) return prompt;
  return prompt.map((item) => {
    if (!item || typeof item !== "object") return item;
    const next = { ...item };
    if (typeof next.path === "string" && next.path.trim()) {
      next.path = mapHostPathToSandbox(next.path, hostRoot, sandboxRoot);
    }
    if (typeof next.uri === "string" && /^file:\/\//i.test(next.uri)) {
      next.uri = mapHostPathToSandbox(next.uri, hostRoot, sandboxRoot);
    }
    if (next.resource && typeof next.resource === "object") {
      const res = { ...next.resource };
      if (typeof res.path === "string" && res.path.trim()) {
        res.path = mapHostPathToSandbox(res.path, hostRoot, sandboxRoot);
      }
      if (typeof res.uri === "string" && /^file:\/\//i.test(res.uri)) {
        res.uri = mapHostPathToSandbox(res.uri, hostRoot, sandboxRoot);
      }
      next.resource = res;
    }
    return next;
  });
}

function mapLocationsToHost(locations, hostRoot, sandboxRoot) {
  if (!Array.isArray(locations) || !hostRoot) return locations;
  const mapped = [];
  for (const loc of locations) {
    if (!loc || typeof loc !== "object") continue;
    if (typeof loc.path === "string" && loc.path.trim()) {
      try {
        const hostPath = mapSandboxPathToHost(loc.path, hostRoot, sandboxRoot);
        mapped.push({ ...loc, path: hostPath });
      } catch {
        // Drop locations that attempt traversal or symlink escape outside host root.
      }
    } else {
      mapped.push(loc);
    }
  }
  return mapped;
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

function isRegularFilePath(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

const MISSING_CLI_HINT =
  "openhands CLI not found in OPENHANDS_BINARY, ~/.local/bin, or PATH. Install OpenHands CLI or set OPENHANDS_BINARY.";

function inspectOpenHandsBinary() {
  const override = (process.env.OPENHANDS_BINARY || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error: `OPENHANDS_BINARY points to a path that does not exist: ${override}. Update or unset OPENHANDS_BINARY to use default OpenHands CLI discovery.`,
        };
      }
      if (!fs.statSync(override).isFile()) {
        return {
          binary: null,
          error: `OPENHANDS_BINARY must point to a file, not a directory: ${override}. Update or unset OPENHANDS_BINARY to use default OpenHands CLI discovery.`,
        };
      }
      return { binary: override, error: null };
    } catch (err) {
      return {
        binary: null,
        error: `OPENHANDS_BINARY cannot be accessed (${override}): ${err instanceof Error ? err.message : String(err)}. Update or unset OPENHANDS_BINARY and try again.`,
      };
    }
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "openhands"),
    path.join(home, ".local", "bin", "openhands.exe"),
    path.join(home, ".local", "bin", "openhands.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "openhands.cmd"),
  ];
  for (const c of candidates) {
    if (isRegularFilePath(c)) return { binary: c, error: null };
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `openhands${ext}`);
      if (isRegularFilePath(full)) return { binary: full, error: null };
    }
  }
  return {
    binary: null,
    error: MISSING_CLI_HINT,
  };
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
  let raw;
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch (err) {
    return { ok: false, transient: !isMissingPathError(err), data: null };
  }
  try {
    return { ok: true, transient: false, data: JSON.parse(raw) };
  } catch {
    return { ok: true, transient: false, data: null };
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
        if (part && typeof part === "object") {
          return part.text || part.content || "";
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (typeof content.content === "string") return content.content;
    if (Array.isArray(content.content)) return extractText(content.content);
  }
  return "";
}

async function resolveContainedConversationDir(
  conversationsDir,
  nativeId,
  realConversationsDir = null,
) {
  if (!isValidSessionUuid(nativeId)) {
    return { status: "invalid", dir: null, stat: null };
  }
  const resolvedRoot = path.resolve(conversationsDir);
  let realRoot = realConversationsDir;
  if (!realRoot) {
    try {
      const rootStat = await fsp.stat(resolvedRoot);
      if (!rootStat.isDirectory()) {
        return { status: "missing", dir: null, stat: null };
      }
      realRoot = await fsp.realpath(resolvedRoot);
    } catch {
      return { status: "missing", dir: null, stat: null };
    }
  }
  const candidate = path.resolve(resolvedRoot, nativeId);
  if (!isContainedPath(resolvedRoot, candidate)) {
    return { status: "escaped", dir: null, stat: null };
  }
  let lstat;
  try {
    lstat = await fsp.lstat(candidate);
  } catch {
    return { status: "missing", dir: null, stat: null };
  }
  if (lstat.isSymbolicLink()) {
    // Reject symlinked conversation directories even if they exist to fail closed.
    return { status: "escaped", dir: null, stat: null };
  }
  try {
    const realCandidate = await fsp.realpath(candidate);
    if (!isContainedPath(realRoot, realCandidate)) {
      return { status: "escaped", dir: null, stat: null };
    }
    const stat = realCandidate === candidate ? lstat : await fsp.stat(realCandidate);
    if (!stat.isDirectory()) {
      return { status: "missing", dir: null, stat: null };
    }
    return { status: "ok", dir: realCandidate, stat };
  } catch {
    return { status: "escaped", dir: null, stat: null };
  }
}

function eventSortKey(fileName) {
  const m = /^event-(\d+)/i.exec(fileName);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

async function listContainedEventFiles(convDir, concurrency = DISCOVERY_IO_CONCURRENCY) {
  const eventsDir = path.join(convDir, "events");
  let lstat;
  try {
    lstat = await fsp.lstat(eventsDir);
  } catch {
    return [];
  }
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) return [];
  let realConvDir;
  let realEventsDir;
  try {
    realConvDir = await fsp.realpath(convDir);
    realEventsDir = await fsp.realpath(eventsDir);
  } catch {
    return [];
  }
  if (!isContainedPath(realConvDir, realEventsDir)) return [];

  let rawEntries;
  try {
    rawEntries = await fsp.readdir(realEventsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const entries = rawEntries
    .filter(
      (entry) =>
        !entry.isSymbolicLink() &&
        entry.isFile() &&
        entry.name.startsWith("event-") &&
        entry.name.endsWith(".json"),
    )
    .sort((a, b) => {
      const diff = eventSortKey(a.name) - eventSortKey(b.name);
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    });

  const resolved = await runWithConcurrency(entries, concurrency, async (entry) => {
    const full = path.join(realEventsDir, entry.name);
    if (!isContainedPath(realEventsDir, full)) return null;
    try {
      const entryLstat = await fsp.lstat(full);
      if (entryLstat.isSymbolicLink() || !entryLstat.isFile()) return null;
      return { realPath: full, stat: entryLstat };
    } catch {
      // ignore unreadable or escaping file
      return null;
    }
  });
  return resolved.filter(Boolean);
}

async function listContainedMetadataFiles(convDir) {
  const out = [];
  for (const name of METADATA_CANDIDATES) {
    const full = path.join(convDir, name);
    try {
      const lstat = await fsp.lstat(full);
      if (lstat.isSymbolicLink() || !lstat.isFile()) continue;
      const realFile = await fsp.realpath(full);
      if (!isContainedPath(convDir, realFile)) continue;
      const stat = realFile === full ? lstat : await fsp.stat(realFile);
      if (!stat.isFile()) continue;
      out.push({ name, realPath: realFile, stat });
    } catch {
      continue;
    }
  }
  return out;
}

function extractMetadataFields(data) {
  if (!data || typeof data !== "object") {
    return { cwd: null, title: null, model: null };
  }
  const cwd =
    data.workspace?.working_dir ||
    data.workspace_dir ||
    data.working_dir ||
    data.cwd ||
    null;
  const title =
    typeof data.title === "string" && data.title.trim() ? data.title.trim().slice(0, 160) : null;
  const model = data.agent?.llm?.model || data.llm?.model || data.model || null;
  return { cwd, title, model };
}

async function readMetadataFileCached(realPath, stat) {
  const cached = metadataFileCache.get(realPath);
  if (isSameStat(cached, stat)) {
    return { fields: cached.fields, hadTransientError: false };
  }
  metadataFileCache.delete(realPath);
  const res = await readJsonSafeAsync(realPath);
  if (!res.ok) {
    return { fields: null, hadTransientError: res.transient };
  }
  const fields = extractMetadataFields(res.data);
  metadataFileCache.set(realPath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    ctimeMs: stat.ctimeMs,
    fields,
  });
  return { fields, hadTransientError: false };
}

async function readConversationMetadata(convDir, prefetchedFiles = null) {
  const metaFiles = prefetchedFiles || (await listContainedMetadataFiles(convDir));
  let cwd = null;
  let title = null;
  let model = null;
  let hadTransientError = false;
  for (const { realPath, stat } of metaFiles) {
    const { fields, hadTransientError: fileTransient } = await readMetadataFileCached(
      realPath,
      stat,
    );
    if (fileTransient) {
      hadTransientError = true;
      continue;
    }
    if (!fields) continue;
    if (!cwd && fields.cwd) cwd = fields.cwd;
    if (!title && fields.title) title = fields.title;
    if (!model && fields.model) model = fields.model;
  }
  return { cwd, title, model, hadTransientError };
}

async function readParsedEventCached(realPath, stat) {
  const cached = eventRecordCache.get(realPath);
  if (isSameStat(cached, stat)) {
    return { parsed: cached.parsed, hadTransientError: false };
  }
  eventRecordCache.delete(realPath);
  const res = await readJsonSafeAsync(realPath);
  if (!res.ok) {
    return { parsed: null, hadTransientError: res.transient };
  }
  const parsed = parseEventRecord(res.data);
  eventRecordCache.set(realPath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    ctimeMs: stat.ctimeMs,
    parsed,
  });
  return { parsed, hadTransientError: false };
}

function buildConversationSignature(dirStat, metaFiles, eventFiles) {
  const parts = [`d:${Math.floor(dirStat?.mtimeMs || 0)}`];
  for (const m of metaFiles) {
    parts.push(`m:${m.name}\0${m.realPath}\0${m.stat.mtimeMs}\0${m.stat.size}\0${m.stat.ctimeMs}`);
  }
  for (const e of eventFiles) {
    parts.push(`e:${e.realPath}\0${e.stat.mtimeMs}\0${e.stat.size}\0${e.stat.ctimeMs}`);
  }
  return parts.join("\n");
}

function parseEventRecord(ev) {
  if (!ev || typeof ev !== "object") return null;
  const source = String(ev.source || ev.role || "").toLowerCase();
  const kind = String(ev.kind || ev.type || "");
  const action = String(ev.action || "");
  const llmMsg = ev.llm_message && typeof ev.llm_message === "object" ? ev.llm_message : null;
  const llmRole = String(llmMsg?.role || "").toLowerCase();
  const timestampMs = parseTimeMs(ev.timestamp || ev.created_at || ev.time);
  const model = ev.llm_model || ev.model || ev.metadata?.model || null;
  const cwd = ev.working_dir || ev.cwd || ev.args?.working_dir || null;
  const thought = extractText(ev.thought || ev.reasoning_content).trim();

  if (source === "user" || llmRole === "user") {
    const text = extractText(
      llmMsg?.content ?? ev.message ?? ev.content ?? ev.args?.content ?? ev.text,
    ).trim();
    return { role: "user", text, thought: "", timestampMs, model, cwd };
  }

  if (
    kind === "ActionEvent" ||
    (action && action !== "message" && action !== "finish" && source === "agent")
  ) {
    const command = String(
      ev.tool_name || ev.action?.kind || ev.args?.command || action || "tool",
    );
    const output = extractText(ev.message || ev.args?.content || "").trim();
    return { role: "action", command, output, thought, timestampMs, model, cwd };
  }

  if (kind === "ObservationEvent" || ev.observation) {
    const command = String(ev.tool_name || ev.observation || "observation");
    const output = extractText(ev.content ?? ev.message ?? ev.observation_content ?? "").trim();
    return { role: "observation", command, output, thought: "", timestampMs, model, cwd };
  }

  if (source === "agent" || source === "assistant" || llmRole === "assistant") {
    const text = extractText(
      llmMsg?.content ?? ev.message ?? ev.content ?? ev.args?.content ?? ev.text,
    ).trim();
    return { role: "assistant", text, thought, timestampMs, model, cwd };
  }

  return { role: "other", text: "", thought: "", timestampMs, model, cwd };
}

function listModels() {
  const persistenceDir = getPersistenceDir();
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
      upstream_provider: source,
    });
  };

  const settingsPath = path.join(persistenceDir, "agent_settings.json");
  const settings = readJsonSafe(settingsPath);
  if (settings && typeof settings === "object") {
    add(settings.llm?.model, "openhands-agent-settings");
    add(settings.llm_model, "openhands-agent-settings");
    add(settings.model, "openhands-agent-settings");
    if (Array.isArray(settings.models)) {
      for (const m of settings.models) {
        add(typeof m === "string" ? m : m?.id || m?.model || m?.name, "openhands-agent-settings");
      }
    }
  }

  const envModel = (process.env.LLM_MODEL || "").trim();
  if (envModel) {
    add(envModel, "env-LLM_MODEL");
  }

  return models;
}

async function discoverSessions() {
  const conversationsDir = path.join(getPersistenceDir(), "conversations");
  let realConversationsDir;
  let dirEntries;
  try {
    const convStat = await fsp.stat(conversationsDir);
    if (!convStat.isDirectory()) {
      clearDiscoveryCaches();
      return [];
    }
    realConversationsDir = await fsp.realpath(conversationsDir);
    dirEntries = await fsp.readdir(conversationsDir, { withFileTypes: true });
  } catch {
    clearDiscoveryCaches();
    return [];
  }

  const defaultModels = listModels();
  const fallbackModel = defaultModels[0]?.id || null;
  const resumable = Boolean(inspectOpenHandsBinary().binary);
  const candidateEntries = dirEntries.filter(
    (entry) => !entry.isSymbolicLink() && entry.isDirectory(),
  );

  const seenConvDirs = new Set();
  const seenMetaPaths = new Set();
  const seenEventPaths = new Set();

  const perConvFileConcurrency =
    candidateEntries.length > 0
      ? Math.max(
          1,
          Math.floor(
            DISCOVERY_IO_CONCURRENCY / Math.min(DISCOVERY_IO_CONCURRENCY, candidateEntries.length),
          ),
        )
      : DISCOVERY_IO_CONCURRENCY;

  const inspected = await runWithConcurrency(
    candidateEntries,
    DISCOVERY_IO_CONCURRENCY,
    async (entry) => {
      const nativeId = entry.name;
      const resolved = await resolveContainedConversationDir(
        conversationsDir,
        nativeId,
        realConversationsDir,
      );
      if (resolved.status !== "ok" || !resolved.dir) return null;

      seenConvDirs.add(resolved.dir);
      const metaFiles = await listContainedMetadataFiles(resolved.dir);
      for (const m of metaFiles) {
        seenMetaPaths.add(m.realPath);
      }
      const eventFiles = await listContainedEventFiles(resolved.dir, perConvFileConcurrency);
      for (const e of eventFiles) {
        seenEventPaths.add(e.realPath);
      }

      const signature = buildConversationSignature(resolved.stat, metaFiles, eventFiles);
      const cachedSummary = conversationSummaryCache.get(resolved.dir);
      if (cachedSummary && cachedSummary.signature === signature) {
        return { nativeId, dir: resolved.dir, summary: cachedSummary.summary };
      }
      conversationSummaryCache.delete(resolved.dir);
      return {
        nativeId,
        dir: resolved.dir,
        dirStat: resolved.stat,
        metaFiles,
        eventFiles,
        signature,
        summary: null,
      };
    },
  );

  const uncachedConvs = inspected.filter((item) => item && !item.summary);
  if (uncachedConvs.length > 0) {
    const fileTasks = [];
    for (const conv of uncachedConvs) {
      conv.metaResults = new Array(conv.metaFiles.length);
      conv.eventResults = new Array(conv.eventFiles.length);
      conv.metaFiles.forEach((file, idx) => {
        fileTasks.push({ kind: "meta", conv, idx, file });
      });
      conv.eventFiles.forEach((file, idx) => {
        fileTasks.push({ kind: "event", conv, idx, file });
      });
    }

    await runWithConcurrency(fileTasks, DISCOVERY_IO_CONCURRENCY, async (task) => {
      if (task.kind === "meta") {
        task.conv.metaResults[task.idx] = await readMetadataFileCached(
          task.file.realPath,
          task.file.stat,
        );
      } else {
        task.conv.eventResults[task.idx] = await readParsedEventCached(
          task.file.realPath,
          task.file.stat,
        );
      }
    });

    for (const conv of uncachedConvs) {
      let cwd = null;
      let title = null;
      let model = null;
      let hadTransientError = false;

      for (const metaRes of conv.metaResults) {
        if (!metaRes) continue;
        if (metaRes.hadTransientError) {
          hadTransientError = true;
          continue;
        }
        const fields = metaRes.fields;
        if (!fields) continue;
        if (!cwd && fields.cwd) cwd = fields.cwd;
        if (!title && fields.title) title = fields.title;
        if (!model && fields.model) model = fields.model;
      }

      let lastMs = Math.floor(conv.dirStat?.mtimeMs || 0);
      let requests = 0;

      for (let i = 0; i < conv.eventFiles.length; i += 1) {
        const statMs = Math.floor(conv.eventFiles[i].stat.mtimeMs || 0);
        if (statMs > lastMs) lastMs = statMs;
        const evRes = conv.eventResults[i];
        if (!evRes) continue;
        if (evRes.hadTransientError) {
          hadTransientError = true;
          continue;
        }
        const parsed = evRes.parsed;
        if (!parsed) continue;
        if (parsed.timestampMs > lastMs) lastMs = parsed.timestampMs;
        if (!cwd && parsed.cwd) cwd = String(parsed.cwd);
        if (parsed.model) model = String(parsed.model);
        if (parsed.role === "user" && !title && parsed.text) {
          title = parsed.text.slice(0, 160);
        }
        if (parsed.role === "assistant") {
          requests += 1;
        }
      }

      const summary = { cwd, title, model, requests, lastMs };
      conv.summary = summary;
      if (!hadTransientError) {
        conversationSummaryCache.set(conv.dir, { signature: conv.signature, summary });
      }
    }
  }

  pruneCacheKeys(conversationSummaryCache, seenConvDirs);
  pruneCacheKeys(metadataFileCache, seenMetaPaths);
  pruneCacheKeys(eventRecordCache, seenEventPaths);

  const sessions = [];
  for (const item of inspected) {
    if (!item || !item.summary) continue;
    const { nativeId, summary } = item;
    sessions.push({
      id: toPrefixedId(nativeId),
      cwd: String(summary.cwd || homeDir()),
      title: summary.title || null,
      model: summary.model || fallbackModel,
      request_count: Math.max(1, summary.requests),
      last_activity_at_ms: summary.lastMs,
      resumable,
      status: { type: "idle" },
    });
  }

  sessions.sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0));
  return sessions.slice(0, 200);
}

async function loadHistory(sessionId) {
  const nativeId = toNativeId(sessionId);
  const conversationsDir = path.join(getPersistenceDir(), "conversations");
  const resolved = await resolveContainedConversationDir(conversationsDir, nativeId);
  if (resolved.status === "invalid" || resolved.status === "escaped") {
    const err = new Error(`Invalid or escaping OpenHands sessionId: ${sessionId}`);
    err.code = -32602;
    throw err;
  }
  if (resolved.status !== "ok" || !resolved.dir) {
    return [];
  }

  const eventFiles = await listContainedEventFiles(resolved.dir);
  const parsedResults = await runWithConcurrency(
    eventFiles,
    DISCOVERY_IO_CONCURRENCY,
    ({ realPath, stat }) => readParsedEventCached(realPath, stat),
  );
  const items = [];
  let idx = 0;

  for (const res of parsedResults) {
    const parsed = res?.parsed;
    if (!parsed) continue;
    if (parsed.thought) {
      idx += 1;
      items.push({ id: `oh_hist_${idx}`, type: "thinking", text: parsed.thought });
    }
    if (parsed.role === "user" && parsed.text) {
      idx += 1;
      items.push({ id: `oh_hist_${idx}`, type: "userMessage", text: parsed.text });
    } else if (parsed.role === "assistant" && parsed.text) {
      idx += 1;
      items.push({ id: `oh_hist_${idx}`, type: "agentMessage", text: parsed.text });
    } else if (parsed.role === "action") {
      idx += 1;
      items.push({
        id: `oh_hist_${idx}`,
        type: "commandExecution",
        command: parsed.command,
        output: parsed.output,
        status: "completed",
      });
    } else if (parsed.role === "observation" && parsed.output) {
      const prev = items[items.length - 1];
      if (prev && prev.type === "commandExecution" && !prev.output) {
        prev.output = parsed.output;
      } else {
        idx += 1;
        items.push({
          id: `oh_hist_${idx}`,
          type: "commandExecution",
          command: parsed.command,
          output: parsed.output,
          status: "completed",
        });
      }
    }
  }

  return items;
}

const childPending = new Map();
const hostPermissions = new Map();
const activeTurns = new Map();
const cleanupTimers = new Set();

function registerTurn(nativeId) {
  const turn = { startedAt: Date.now(), cancelled: false, dispatched: false };
  let turns = activeTurns.get(nativeId);
  if (!turns) {
    turns = new Set();
    activeTurns.set(nativeId, turns);
  }
  turns.add(turn);
  return turn;
}

function unregisterTurn(nativeId, turn) {
  const turns = activeTurns.get(nativeId);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    activeTurns.delete(nativeId);
  }
}

function rejectAllPending(reason) {
  const err = new Error(reason);
  for (const [, pending] of childPending.entries()) {
    if (pending.timer) clearTimeout(pending.timer);
    pending.reject(err);
  }
  childPending.clear();
  hostPermissions.clear();
  activeTurns.clear();
}

function clearAllTimers() {
  for (const timer of cleanupTimers) {
    clearTimeout(timer);
  }
  cleanupTimers.clear();
}

function requireValidUuid(sessionId) {
  const nativeId = toNativeId(String(sessionId || ""));
  if (!isValidSessionUuid(nativeId)) {
    const err = new Error(`Invalid OpenHands sessionId (expected UUID): ${sessionId}`);
    err.code = -32602;
    throw err;
  }
  return nativeId;
}

export { getSandboxRoot, getKillGraceMs, toPrefixedId, toNativeId, mapPromptItemsToSandbox, mapLocationsToHost, inspectOpenHandsBinary, listModels, discoverSessions, loadHistory, childPending, hostPermissions, activeTurns, cleanupTimers, registerTurn, unregisterTurn, rejectAllPending, clearAllTimers, requireValidUuid };
