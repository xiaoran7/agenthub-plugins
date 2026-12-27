import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-openhands-acp";
const PLUGIN_VERSION = "1.0.0";
const PROTOCOL_VERSION = 1;
const SESSION_PREFIX = "openhands_";
const DEFAULT_SANDBOX_ROOT = "/workspace";
const DEFAULT_KILL_GRACE_MS = 500;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function isRegularFilePath(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function discoverOpenHandsBinary() {
  const override = (process.env.OPENHANDS_BINARY || "").trim();
  if (override) {
    return isRegularFilePath(override) ? override : null;
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "openhands"),
    path.join(home, ".local", "bin", "openhands.exe"),
    path.join(home, ".local", "bin", "openhands.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "openhands.cmd"),
  ];
  for (const c of candidates) {
    if (isRegularFilePath(c)) return c;
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `openhands${ext}`);
      if (isRegularFilePath(full)) return full;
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

function resolveContainedConversationDir(conversationsDir, nativeId) {
  if (!isValidSessionUuid(nativeId)) {
    return { status: "invalid", dir: null };
  }
  if (!fs.existsSync(conversationsDir)) {
    return { status: "missing", dir: null };
  }
  const resolvedRoot = path.resolve(conversationsDir);
  const candidate = path.resolve(resolvedRoot, nativeId);
  if (!isContainedPath(resolvedRoot, candidate)) {
    return { status: "escaped", dir: null };
  }
  let lstat;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    return { status: "missing", dir: null };
  }
  try {
    const realRoot = fs.realpathSync(resolvedRoot);
    const realCandidate = fs.realpathSync(candidate);
    if (!isContainedPath(realRoot, realCandidate)) {
      return { status: "escaped", dir: null };
    }
    if (lstat.isSymbolicLink()) {
      // Reject symlinked conversation directories even if they exist to fail closed.
      return { status: "escaped", dir: null };
    }
    if (!fs.statSync(realCandidate).isDirectory()) {
      return { status: "missing", dir: null };
    }
    return { status: "ok", dir: realCandidate };
  } catch {
    return { status: "escaped", dir: null };
  }
}

function eventSortKey(fileName) {
  const m = /^event-(\d+)/i.exec(fileName);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

function listContainedEventFiles(convDir) {
  const eventsDir = path.join(convDir, "events");
  let lstat;
  try {
    lstat = fs.lstatSync(eventsDir);
  } catch {
    return [];
  }
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) return [];
  let realConvDir;
  let realEventsDir;
  try {
    realConvDir = fs.realpathSync(convDir);
    realEventsDir = fs.realpathSync(eventsDir);
  } catch {
    return [];
  }
  if (!isContainedPath(realConvDir, realEventsDir)) return [];

  const entries = fs
    .readdirSync(realEventsDir, { withFileTypes: true })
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

  const out = [];
  for (const entry of entries) {
    const full = path.join(realEventsDir, entry.name);
    try {
      const realFile = fs.realpathSync(full);
      if (isContainedPath(realEventsDir, realFile) && fs.statSync(realFile).isFile()) {
        out.push(realFile);
      }
    } catch {
      // ignore unreadable or escaping file
    }
  }
  return out;
}

function readConversationMetadata(convDir) {
  const candidates = ["base_state.json", "metadata.json", "state.json"];
  let cwd = null;
  let title = null;
  let model = null;
  for (const name of candidates) {
    const full = path.join(convDir, name);
    try {
      if (!fs.existsSync(full) || fs.lstatSync(full).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    const data = readJsonSafe(full);
    if (!data || typeof data !== "object") continue;
    if (!cwd) {
      cwd =
        data.workspace?.working_dir ||
        data.workspace_dir ||
        data.working_dir ||
        data.cwd ||
        null;
    }
    if (!title && typeof data.title === "string" && data.title.trim()) {
      title = data.title.trim().slice(0, 160);
    }
    if (!model) {
      model = data.agent?.llm?.model || data.llm?.model || data.model || null;
    }
  }
  return { cwd, title, model };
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

function discoverSessions() {
  const conversationsDir = path.join(getPersistenceDir(), "conversations");
  if (!fs.existsSync(conversationsDir) || !fs.statSync(conversationsDir).isDirectory()) {
    return [];
  }

  const defaultModels = listModels();
  const fallbackModel = defaultModels[0]?.id || null;
  const resumable = Boolean(discoverOpenHandsBinary());
  const sessions = [];

  for (const entry of fs.readdirSync(conversationsDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const nativeId = entry.name;
    const resolved = resolveContainedConversationDir(conversationsDir, nativeId);
    if (resolved.status !== "ok" || !resolved.dir) continue;

    const meta = readConversationMetadata(resolved.dir);
    const eventFiles = listContainedEventFiles(resolved.dir);
    let title = meta.title;
    let model = meta.model;
    let cwd = meta.cwd;
    let lastMs = Math.floor(fs.statSync(resolved.dir).mtimeMs || 0);
    let requests = 0;

    for (const filePath of eventFiles) {
      const statMs = Math.floor(fs.statSync(filePath).mtimeMs || 0);
      if (statMs > lastMs) lastMs = statMs;
      const ev = readJsonSafe(filePath);
      const parsed = parseEventRecord(ev);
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

    sessions.push({
      id: toPrefixedId(nativeId),
      cwd: String(cwd || homeDir()),
      title: title || null,
      model: model || fallbackModel,
      request_count: Math.max(1, requests),
      last_activity_at_ms: lastMs,
      resumable,
      status: { type: "idle" },
    });
  }

  sessions.sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0));
  return sessions.slice(0, 200);
}

function loadHistory(sessionId) {
  const nativeId = toNativeId(sessionId);
  const conversationsDir = path.join(getPersistenceDir(), "conversations");
  const resolved = resolveContainedConversationDir(conversationsDir, nativeId);
  if (resolved.status === "invalid" || resolved.status === "escaped") {
    const err = new Error(`Invalid or escaping OpenHands sessionId: ${sessionId}`);
    err.code = -32602;
    throw err;
  }
  if (resolved.status !== "ok" || !resolved.dir) {
    return [];
  }

  const eventFiles = listContainedEventFiles(resolved.dir);
  const items = [];
  let idx = 0;

  for (const filePath of eventFiles) {
    const ev = readJsonSafe(filePath);
    const parsed = parseEventRecord(ev);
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
let childRl = null;
let childInitialized = false;
let childInitPromise = null;
let childInitProc = null;
let childNextId = 1;
let permSeq = 0;
let shutdownPromise = null;

const childPending = new Map();
const hostPermissions = new Map();
const sessionHostRoots = new Map();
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

function cancelSessionTurns(nativeId, cancelParams = {}) {
  const turns = activeTurns.get(nativeId);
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
  if (hasDispatched || !hasUndispatched) {
    childNotify("session/cancel", { ...(cancelParams || {}), sessionId: nativeId });
  }
}

function rejectAllPending(reason) {
  const err = new Error(reason);
  for (const [, pending] of childPending.entries()) {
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

async function shutdownChild(reason = "openhands_shutdown", { exitCode = null } = {}) {
  if (shutdownPromise) {
    await shutdownPromise;
    if (exitCode !== null) process.exit(exitCode);
    return;
  }

  shutdownPromise = (async () => {
    rejectAllPending(reason);
    clearAllTimers();

    const proc = childProc;
    const rl = childRl;
    childProc = null;
    childRl = null;
    childInitialized = false;
    childInitPromise = null;
    childInitProc = null;

    if (rl) {
      try {
        rl.close();
      } catch {
        // ignore
      }
    }

    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.end();
        }
      } catch {
        // ignore
      }

      const waitExit = new Promise((resolve) => {
        proc.once("exit", () => resolve(true));
        proc.once("error", () => resolve(true));
      });

      try {
        proc.kill("SIGTERM");
      } catch {
        // process may have already exited
      }

      const graceMs = getKillGraceMs();
      let graceTimer;
      const exitedInGrace = await Promise.race([
        waitExit,
        new Promise((resolve) => {
          graceTimer = setTimeout(() => resolve(false), graceMs);
          cleanupTimers.add(graceTimer);
        }),
      ]);
      if (graceTimer) {
        clearTimeout(graceTimer);
        cleanupTimers.delete(graceTimer);
      }

      if (!exitedInGrace && proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        let killTimer;
        await Promise.race([
          waitExit,
          new Promise((resolve) => {
            killTimer = setTimeout(() => resolve(true), 200);
            cleanupTimers.add(killTimer);
          }),
        ]);
        if (killTimer) {
          clearTimeout(killTimer);
          cleanupTimers.delete(killTimer);
        }
      }
    }
    clearAllTimers();
  })();

  try {
    await shutdownPromise;
  } finally {
    shutdownPromise = null;
  }

  if (exitCode !== null) {
    process.exit(exitCode);
  }
}

function sanitizeOutgoingUpdate(msg) {
  const nativeId = toNativeId(String(msg.params?.sessionId || ""));
  const hostRoot = sessionHostRoots.get(nativeId) || null;
  const sandboxRoot = getSandboxRoot();

  const nextParams = { ...msg.params };
  if (nextParams.sessionId) {
    nextParams.sessionId = toPrefixedId(nativeId);
  }
  if (Array.isArray(nextParams.locations) && hostRoot) {
    nextParams.locations = mapLocationsToHost(nextParams.locations, hostRoot, sandboxRoot);
  }
  if (nextParams.update && typeof nextParams.update === "object") {
    const nextUpdate = { ...nextParams.update };
    if (Array.isArray(nextUpdate.locations) && hostRoot) {
      nextUpdate.locations = mapLocationsToHost(nextUpdate.locations, hostRoot, sandboxRoot);
    }
    if (nextUpdate.toolCall && typeof nextUpdate.toolCall === "object") {
      const nextTc = { ...nextUpdate.toolCall };
      if (Array.isArray(nextTc.locations) && hostRoot) {
        nextTc.locations = mapLocationsToHost(nextTc.locations, hostRoot, sandboxRoot);
      }
      nextUpdate.toolCall = nextTc;
    }
    nextParams.update = nextUpdate;
  }
  return { ...msg, params: nextParams };
}

function ensureOpenHandsChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverOpenHandsBinary();
  if (!bin) {
    throw new Error("openhands CLI not found in OPENHANDS_BINARY, ~/.local/bin, or PATH");
  }
  const spec = resolveSpawnSpec(bin, ["acp"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "ignore"],
    ...spec.options,
  });
  childProc = proc;
  proc.stdin.on("error", () => {});
  childInitialized = false;
  childInitPromise = null;
  childInitProc = null;

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  childRl = rl;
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
          const err = new Error(msg.error.message || "openhands_acp_error");
          if (typeof msg.error.code === "number") err.code = msg.error.code;
          pending.reject(err);
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }
    if (msg.method === "session/update" && msg.params) {
      writeOut(sanitizeOutgoingUpdate(msg));
      return;
    }
    if (msg.method === "session/request_permission") {
      const nativeId = toNativeId(String(msg.params?.sessionId || ""));
      const hostRoot = sessionHostRoots.get(nativeId) || null;
      const sandboxRoot = getSandboxRoot();
      const hostReqId = `ohperm_${Date.now()}_${++permSeq}`;
      hostPermissions.set(hostReqId, { childReqId: msg.id, sessionId: nativeId });

      const nextParams = { ...(msg.params || {}) };
      if (nextParams.sessionId) {
        nextParams.sessionId = toPrefixedId(nativeId);
      }
      if (nextParams.toolCall && typeof nextParams.toolCall === "object") {
        const nextTc = { ...nextParams.toolCall };
        if (Array.isArray(nextTc.locations) && hostRoot) {
          nextTc.locations = mapLocationsToHost(nextTc.locations, hostRoot, sandboxRoot);
        }
        nextParams.toolCall = nextTc;
      }
      writeOut({ ...msg, id: hostReqId, params: nextParams });
    }
  });

  proc.on("exit", () => {
    if (childProc === proc) {
      rejectAllPending("openhands_acp_exited");
      if (childRl === rl) {
        try {
          childRl.close();
        } catch {
          // ignore
        }
        childRl = null;
      }
      childProc = null;
      childInitialized = false;
    }
    if (childInitProc === proc) {
      childInitPromise = null;
      childInitProc = null;
    }
  });

  return proc;
}

function childRequest(method, params) {
  const proc = ensureOpenHandsChild();
  const id = childNextId++;
  return new Promise((resolve, reject) => {
    childPending.set(String(id), { resolve, reject });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

function childNotify(method, params) {
  if (!childProc || childProc.killed || childProc.exitCode !== null) return false;
  childProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  return true;
}

async function ensureChildInit() {
  const proc = ensureOpenHandsChild();
  if (childInitialized && childInitProc === proc) return;
  if (childInitPromise && childInitProc === proc) {
    return childInitPromise;
  }
  childInitProc = proc;
  const initPromise = (async () => {
    try {
      await childRequest("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "AgentHub", version: "2.8.0" },
        clientCapabilities: {},
      });
      if (childProc === proc) {
        childInitialized = true;
      }
    } catch (err) {
      if (childProc === proc) {
        childInitialized = false;
      }
      if (childInitProc === proc) {
        childInitProc = null;
      }
      throw err;
    } finally {
      if (childInitPromise === initPromise) {
        childInitPromise = null;
      }
    }
  })();
  childInitPromise = initPromise;
  return initPromise;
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

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: PROTOCOL_VERSION,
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
        const bin = discoverOpenHandsBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error: "openhands CLI not found in OPENHANDS_BINARY, ~/.local/bin, or PATH",
          });
          break;
        }
        const probeSpec = resolveSpawnSpec(bin, ["--version"]);
        const out = spawnSync(probeSpec.command, probeSpec.args, {
          encoding: "utf8",
          timeout: 5000,
          ...probeSpec.options,
        });
        if (out.status === 0) {
          const text = (out.stdout || out.stderr || "").trim();
          const firstLine = text.split(/\r?\n/)[0]?.trim().slice(0, 120) || null;
          sendResult(id, {
            available: true,
            binary_path: bin,
            version: firstLine,
            error: null,
          });
        } else {
          const detail =
            (out.stderr || out.stdout || out.error?.message || "").trim() ||
            `openhands --version exited with status ${out.status}`;
          sendResult(id, {
            available: false,
            binary_path: bin,
            version: null,
            error: detail.slice(0, 240),
          });
        }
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
        sendResult(id, { items: loadHistory(String(params.sessionId || "")) });
        break;
      }
      case "session/new": {
        await ensureChildInit();
        const sandboxRoot = getSandboxRoot();
        const hostCwd = params.cwd ? path.resolve(String(params.cwd)) : process.cwd();
        const childParams = {
          ...params,
          cwd: sandboxRoot,
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/new", childParams);
        const rawSid = String(res?.sessionId || "");
        const nativeSid = toNativeId(rawSid);
        if (nativeSid) {
          sessionHostRoots.set(nativeSid, hostCwd);
        }
        sendResult(id, {
          ...(res || {}),
          sessionId: nativeSid ? toPrefixedId(nativeSid) : "",
          cwd: hostCwd,
        });
        break;
      }
      case "session/load": {
        const nativeId = requireValidUuid(params.sessionId);
        await ensureChildInit();
        const sandboxRoot = getSandboxRoot();
        const hostCwd = params.cwd ? path.resolve(String(params.cwd)) : null;
        if (hostCwd) {
          sessionHostRoots.set(nativeId, hostCwd);
        }
        const childParams = {
          ...params,
          sessionId: nativeId,
          ...(hostCwd ? { cwd: sandboxRoot } : {}),
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/load", childParams);
        sendResult(id, {
          ...(res || {}),
          sessionId: toPrefixedId(nativeId),
          ...(hostCwd ? { cwd: hostCwd } : {}),
        });
        break;
      }
      case "session/prompt": {
        const nativeId = requireValidUuid(params.sessionId);
        const hostRoot = sessionHostRoots.get(nativeId) || null;
        const sandboxRoot = getSandboxRoot();
        let mappedPrompt = params.prompt;
        if (Array.isArray(params.prompt) && hostRoot) {
          try {
            mappedPrompt = mapPromptItemsToSandbox(params.prompt, hostRoot, sandboxRoot);
          } catch (mapErr) {
            const err = new Error(
              mapErr instanceof Error ? mapErr.message : String(mapErr),
            );
            err.code = -32602;
            throw err;
          }
        }
        const turn = registerTurn(nativeId);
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
          const res = await childRequest("session/prompt", {
            ...params,
            sessionId: nativeId,
            prompt: mappedPrompt,
          });
          sendResult(id, res);
        } finally {
          unregisterTurn(nativeId, turn);
        }
        break;
      }
      case "session/set_mode": {
        const nativeId = requireValidUuid(params.sessionId);
        await ensureChildInit();
        const res = await childRequest("session/set_mode", {
          ...params,
          sessionId: nativeId,
        });
        sendResult(id, res);
        break;
      }
      case "session/cancel": {
        const nativeId = requireValidUuid(params.sessionId);
        cancelSessionTurns(nativeId, params);
        sendResult(id, { cancelled: true });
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
      const entry = hostPermissions.get(String(msg.id));
      if (entry && childProc && !childProc.killed && childProc.exitCode === null) {
        hostPermissions.delete(String(msg.id));
        const response = msg.error
          ? { jsonrpc: "2.0", id: entry.childReqId, error: msg.error }
          : { jsonrpc: "2.0", id: entry.childReqId, result: msg.result };
        childProc.stdin.write(JSON.stringify(response) + "\n");
      }
      return;
    }
    if (msg.method === "session/cancel" && msg.id === undefined) {
      const nativeId = toNativeId(String(msg.params?.sessionId || ""));
      if (isValidSessionUuid(nativeId)) {
        cancelSessionTurns(nativeId, msg.params);
      }
      return;
    }
    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  rl.on("close", () => {
    void shutdownChild("stdin_eof", { exitCode: 0 });
  });

  process.on("SIGINT", () => {
    void shutdownChild("sigint", { exitCode: 0 });
  });

  process.on("SIGTERM", () => {
    void shutdownChild("sigterm", { exitCode: 0 });
  });
}
