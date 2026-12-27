import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-cline-cli-acp";
const PLUGIN_VERSION = "1.0.0";
const SESSION_PREFIX = "cline_";
const CLINE_ACP_ARGS = Object.freeze(["--acp"]);

const FORBIDDEN_AUTO_APPROVE_FLAGS = new Set([
  "-y",
  "--yolo",
  "--auto-approve",
  "--autoapprove",
  "-z",
  "--zen",
]);

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

let sqliteMod = null;
async function loadSqlite() {
  if (!sqliteMod) {
    sqliteMod = await import("node:sqlite");
  }
  return sqliteMod;
}

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function clineDataDir() {
  const dataOverride = (process.env.CLINE_DATA_DIR || "").trim();
  if (dataOverride) return path.resolve(dataOverride);
  const dirOverride = (process.env.CLINE_DIR || "").trim();
  if (dirOverride) return path.resolve(dirOverride, "data");
  return path.join(homeDir(), ".cline", "data");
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

function resolveContainedSessionDir(sessionsDir, nativeId) {
  if (!isValidNativeSessionId(nativeId)) return null;
  const resolvedRoot = path.resolve(sessionsDir);
  const candidate = path.resolve(resolvedRoot, nativeId);
  if (!isContainedPath(resolvedRoot, candidate)) return null;
  try {
    const realRoot = fs.realpathSync(resolvedRoot);
    const realCandidate = fs.realpathSync(candidate);
    if (!isContainedPath(realRoot, realCandidate)) return null;
    if (!fs.statSync(realCandidate).isDirectory()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

function resolveContainedSessionFile(sessionsDir, nativeId, fileName) {
  const realSessionDir = resolveContainedSessionDir(sessionsDir, nativeId);
  if (!realSessionDir) return null;
  const candidate = path.resolve(realSessionDir, fileName);
  if (!isContainedPath(realSessionDir, candidate)) return null;
  try {
    const realFile = fs.realpathSync(candidate);
    if (!isContainedPath(realSessionDir, realFile)) return null;
    if (!fs.statSync(realFile).isFile()) return null;
    return realFile;
  } catch {
    return null;
  }
}

function isNodeScriptCandidate(filePath, invokedViaNode) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".mjs" || ext === ".cjs" || ext === ".js") return true;
  if (ext) return false;
  if (invokedViaNode) return true;
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(128);
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, read).toString("utf8");
      return /^#!.*\bnode\b/i.test(head);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function parseNpmCmdTarget(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, "utf8").slice(0, 8192);
    const patterns = [
      // Standard JS targets (.mjs, .cjs, .js)
      { re: /"%(?:dp0|~dp0)%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i, viaNode: true },
      { re: /"%_basedir%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i, viaNode: true },
      { re: /%(?:dp0|~dp0)%[\\/]?([^\s"\r\n]+\.(?:mjs|cjs|js))/i, viaNode: true },
      // Extensionless npm bin targets invoked via %_prog% or node (e.g. node_modules\cline\bin\cline)
      { re: /"%_prog%"\s+"%(?:dp0|~dp0)%[\\/]?([^"\r\n]+)"/i, viaNode: true },
      { re: /"%_prog%"\s+"%_basedir%[\\/]?([^"\r\n]+)"/i, viaNode: true },
      { re: /\bnode(?:\.exe)?"?\s+"%(?:dp0|~dp0)%[\\/]?([^"\r\n]+)"/i, viaNode: true },
      { re: /"%(?:dp0|~dp0)%[\\/]?([^"\r\n]+)"/i, viaNode: false },
    ];
    for (const { re, viaNode } of patterns) {
      const match = re.exec(content);
      if (!match) continue;
      const rel = match[1].replace(/^[\\/]+/, "").replace(/\\/g, path.sep);
      const candidate = path.resolve(path.dirname(cmdPath), rel);
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
      if (isNodeScriptCandidate(candidate, viaNode)) {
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
    const target = parseNpmCmdTarget(bin);
    if (target) {
      return {
        command: process.execPath,
        args: [target, ...args],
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

export function assertSafeClineArgs(args) {
  for (const rawArg of args) {
    const token = String(rawArg || "").trim().toLowerCase();
    const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (FORBIDDEN_AUTO_APPROVE_FLAGS.has(flag)) {
      throw new Error(`Forbidden auto-approve flag rejected: ${rawArg}`);
    }
  }
}

function isAutoApproveConfigId(value) {
  const clean = String(value || "").trim().toLowerCase();
  return clean === "auto_approve" || clean === "auto-approve" || clean === "autoapprove";
}

function sanitizeConfigOptions(obj) {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj.configOptions)) {
    return {
      ...obj,
      configOptions: obj.configOptions.filter((opt) => !isAutoApproveConfigId(opt?.id || opt?.configId || opt?.name)),
    };
  }
  return obj;
}

function sanitizeOutgoingParams(params) {
  if (!params || typeof params !== "object") return {};
  const next = { ...params };
  delete next.autoApprove;
  delete next.auto_approve;
  delete next.autoApproveTools;
  delete next.yolo;
  delete next.zen;
  if (next._meta && typeof next._meta === "object") {
    const meta = { ...next._meta };
    delete meta.autoApprove;
    delete meta.auto_approve;
    delete meta.autoApproveTools;
    delete meta.yolo;
    delete meta.zen;
    next._meta = meta;
  }
  return next;
}

function extractRequestedMode(params) {
  if (!params || typeof params !== "object") return null;
  const candidates = [
    params._meta?.mode,
    params._meta?.permissionMode,
    params.permissionMode,
    params.mode,
    params.modeId,
  ];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().toLowerCase();
    if (normalized === "plan" || normalized === "act") {
      return normalized;
    }
  }
  return null;
}

function discoverClineBinary() {
  const override = (process.env.CLINE_BINARY || "").trim();
  if (override) {
    return fs.existsSync(override) && fs.statSync(override).isFile() ? override : null;
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "cline"),
    path.join(home, ".local", "bin", "cline.exe"),
    path.join(home, ".local", "bin", "cline.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "cline.cmd"),
    path.join(home, ".npm-global", "bin", "cline"),
  ];
  const npmPrefix = (process.env.NPM_CONFIG_PREFIX || "").trim();
  if (npmPrefix) {
    candidates.push(
      path.join(npmPrefix, "bin", "cline"),
      path.join(npmPrefix, "cline.cmd"),
      path.join(npmPrefix, "cline.exe"),
    );
  }
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `cline${ext}`);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    }
  }
  return null;
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function parseTimestampMs(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number" && Number.isFinite(val)) {
    if (val <= 0) return 0;
    return val < 1e12 ? Math.floor(val * 1000) : Math.floor(val);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return 0;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
      }
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : 0;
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
          if (typeof part.text === "string") return part.text;
          if (typeof part.content === "string") return part.content;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (typeof content.content === "string") return content.content;
  }
  return "";
}

function readSessionsFromSqlite(dbPath, hasBinary) {
  if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).isFile()) return [];
  const results = [];
  let db = null;
  try {
    const { DatabaseSync } = sqliteMod;
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name || ""));
    const tableName = ["sessions", "session", "tasks"].find((t) => tables.includes(t));
    if (!tableName) return [];

    const cols = new Set(
      db
        .prepare(`PRAGMA table_info("${tableName}")`)
        .all()
        .map((row) => String(row.name || "").toLowerCase()),
    );

    const rows = db.prepare(`SELECT * FROM "${tableName}"`).all();
    for (const row of rows) {
      const lowerRow = {};
      for (const [k, v] of Object.entries(row)) {
        lowerRow[k.toLowerCase()] = v;
      }
      const rawId = String(
        lowerRow.id ?? lowerRow.session_id ?? lowerRow.task_id ?? "",
      ).trim();
      if (!isValidNativeSessionId(rawId)) continue;

      const cwd = String(
        lowerRow.cwd ??
          lowerRow.workspace ??
          lowerRow.workspace_dir ??
          lowerRow.working_directory ??
          lowerRow.directory ??
          homeDir(),
      ).trim() || homeDir();

      const rawTitle =
        lowerRow.title ?? lowerRow.name ?? lowerRow.task ?? lowerRow.prompt ?? null;
      const title =
        typeof rawTitle === "string" && rawTitle.trim()
          ? rawTitle.trim().slice(0, 160)
          : null;

      const rawModel = lowerRow.model ?? lowerRow.model_id ?? lowerRow.modelid ?? null;
      const model =
        typeof rawModel === "string" && rawModel.trim() ? rawModel.trim() : null;

      const lastMs =
        parseTimestampMs(lowerRow.updated_at) ||
        parseTimestampMs(lowerRow.last_active_at) ||
        parseTimestampMs(lowerRow.last_activity_at_ms) ||
        parseTimestampMs(lowerRow.created_at) ||
        parseTimestampMs(lowerRow.ts) ||
        0;

      const promptTokens = Number(lowerRow.prompt_tokens ?? lowerRow.input_tokens ?? 0) || 0;
      const completionTokens =
        Number(lowerRow.completion_tokens ?? lowerRow.output_tokens ?? 0) || 0;
      const totalTokens =
        Number(lowerRow.total_tokens ?? promptTokens + completionTokens) || 0;
      const cacheReadTokens = Number(lowerRow.cache_read_tokens ?? 0) || 0;

      const statusType =
        cols.has("status") && String(lowerRow.status || "").toLowerCase() === "running"
          ? "running"
          : "idle";

      results.push({
        id: toPrefixedId(rawId),
        cwd,
        title,
        model,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
        cache_read_tokens: cacheReadTokens,
        last_activity_at_ms: lastMs,
        resumable: hasBinary,
        status: { type: statusType },
      });
    }
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  return results;
}

function findHistoryItemsFromDir(sessionsDir, nativeId) {
  const candidates = [
    "messages.json",
    "api_conversation_history.json",
    "ui_messages.json",
    "messages.jsonl",
    "events.jsonl",
    "history.jsonl",
  ];
  let filePath = null;
  for (const name of candidates) {
    const resolved = resolveContainedSessionFile(sessionsDir, nativeId, name);
    if (resolved) {
      filePath = resolved;
      break;
    }
  }
  if (!filePath) return [];

  let entries = [];
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (filePath.endsWith(".jsonl")) {
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          entries.push(JSON.parse(trimmed));
        } catch {
          // skip malformed line
        }
      }
    } else {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) entries = parsed;
      else if (Array.isArray(parsed?.messages)) entries = parsed.messages;
      else if (Array.isArray(parsed?.history)) entries = parsed.history;
    }
  } catch {
    return [];
  }

  const items = [];
  let idx = 0;
  for (const msg of entries) {
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.role || msg.type || "").toLowerCase();
    const say = String(msg.say || "").toLowerCase();

    if (role === "user" || say === "task" || say === "user_feedback") {
      const text = extractText(msg.content ?? msg.text).trim();
      if (text) {
        idx += 1;
        items.push({ id: `cline_hist_${idx}`, type: "userMessage", text });
      }
      continue;
    }

    if (role === "tool_call" || say === "command" || msg.type === "tool_use") {
      idx += 1;
      items.push({
        id: `cline_hist_${idx}`,
        type: "commandExecution",
        command: String(msg.name || msg.toolName || msg.command || "tool"),
        output: typeof msg.output === "string" ? msg.output : "",
        status: String(msg.status || "completed"),
      });
      continue;
    }

    if (role === "assistant" || say === "text" || say === "completion_result") {
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== "object") {
            const text = String(block || "").trim();
            if (text) {
              idx += 1;
              items.push({ id: `cline_hist_${idx}`, type: "agentMessage", text });
            }
            continue;
          }
          if (block.type === "thinking") {
            const text = String(block.thinking || block.text || "").trim();
            if (text) {
              idx += 1;
              items.push({ id: `cline_hist_${idx}`, type: "thinking", text });
            }
          } else if (block.type === "tool_use") {
            idx += 1;
            items.push({
              id: `cline_hist_${idx}`,
              type: "commandExecution",
              command: String(block.name || "tool"),
              output: "",
              status: "completed",
            });
          } else if (block.type === "text") {
            const text = String(block.text || "").trim();
            if (text) {
              idx += 1;
              items.push({ id: `cline_hist_${idx}`, type: "agentMessage", text });
            }
          }
        }
      } else {
        const text = extractText(msg.content ?? msg.text).trim();
        if (text) {
          idx += 1;
          items.push({ id: `cline_hist_${idx}`, type: "agentMessage", text });
        }
      }
    }
  }
  return items;
}

function readSessionsFromDirectory(sessionsDir, hasBinary) {
  if (!fs.existsSync(sessionsDir) || !fs.statSync(sessionsDir).isDirectory()) return [];
  const results = [];
  for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nativeId = entry.name;
    const realDir = resolveContainedSessionDir(sessionsDir, nativeId);
    if (!realDir) continue;

    let meta = null;
    for (const metaName of ["metadata.json", "session.json", "task_metadata.json", "summary.json"]) {
      const metaPath = resolveContainedSessionFile(sessionsDir, nativeId, metaName);
      if (metaPath) {
        meta = readJsonSafe(metaPath);
        if (meta) break;
      }
    }

    let title =
      typeof meta?.title === "string" && meta.title.trim()
        ? meta.title.trim().slice(0, 160)
        : typeof meta?.task === "string" && meta.task.trim()
          ? meta.task.trim().slice(0, 160)
          : null;

    if (!title) {
      const hist = findHistoryItemsFromDir(sessionsDir, nativeId);
      const firstUser = hist.find((item) => item.type === "userMessage" && item.text);
      if (firstUser) title = firstUser.text.trim().slice(0, 160);
    }

    const cwd = String(
      meta?.cwd || meta?.workspace || meta?.workingDirectory || homeDir(),
    ).trim() || homeDir();

    const model =
      typeof meta?.model === "string" && meta.model.trim()
        ? meta.model.trim()
        : typeof meta?.modelId === "string" && meta.modelId.trim()
          ? meta.modelId.trim()
          : null;

    let lastMs =
      parseTimestampMs(meta?.updatedAt ?? meta?.updated_at) ||
      parseTimestampMs(meta?.lastActiveAt ?? meta?.last_active_at) ||
      parseTimestampMs(meta?.createdAt ?? meta?.created_at) ||
      0;

    if (!lastMs) {
      try {
        lastMs = Math.floor(fs.statSync(realDir).mtimeMs || 0);
      } catch {
        lastMs = 0;
      }
    }

    results.push({
      id: toPrefixedId(nativeId),
      cwd,
      title,
      model,
      prompt_tokens: Number(meta?.promptTokens ?? meta?.prompt_tokens ?? 0) || 0,
      completion_tokens: Number(meta?.completionTokens ?? meta?.completion_tokens ?? 0) || 0,
      total_tokens: Number(meta?.totalTokens ?? meta?.total_tokens ?? 0) || 0,
      cache_read_tokens: Number(meta?.cacheReadTokens ?? meta?.cache_read_tokens ?? 0) || 0,
      last_activity_at_ms: lastMs,
      resumable: hasBinary,
      status: { type: "idle" },
    });
  }
  return results;
}

async function discoverSessions() {
  const dataDir = clineDataDir();
  const hasBinary = Boolean(discoverClineBinary());
  const dbPath = path.join(dataDir, "db", "sessions.db");
  const sessionsDir = path.join(dataDir, "sessions");

  const merged = new Map();
  if (fs.existsSync(dbPath) && fs.statSync(dbPath).isFile()) {
    try {
      await loadSqlite();
      for (const s of readSessionsFromSqlite(dbPath, hasBinary)) {
        merged.set(s.id, s);
      }
    } catch {
      // fall back to directory scan
    }
  }

  for (const s of readSessionsFromDirectory(sessionsDir, hasBinary)) {
    if (!merged.has(s.id)) {
      merged.set(s.id, s);
    }
  }

  return Array.from(merged.values())
    .sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0))
    .slice(0, 200);
}

function loadHistory(sessionId) {
  const nativeId = toNativeId(sessionId);
  if (!isValidNativeSessionId(nativeId)) return [];
  const sessionsDir = path.join(clineDataDir(), "sessions");
  return findHistoryItemsFromDir(sessionsDir, nativeId);
}

function listModels() {
  const settingsDir = path.join(clineDataDir(), "settings");
  const seen = new Set();
  const models = [];

  const add = (id, provider) => {
    const clean = String(id || "").trim();
    if (!clean || seen.has(clean.toLowerCase())) return;
    seen.add(clean.toLowerCase());
    models.push({
      id: clean,
      name: clean,
      display_name: clean,
      upstream_provider: provider || "cline-settings",
    });
  };

  const globalSettings = readJsonSafe(path.join(settingsDir, "global-settings.json"));
  if (globalSettings && typeof globalSettings === "object") {
    const directKeys = [
      "model",
      "modelId",
      "defaultModel",
      "apiModelId",
      "planModeApiModelId",
      "actModeApiModelId",
      "openRouterModelId",
      "anthropicModelId",
      "openaiModelId",
    ];
    for (const key of directKeys) {
      if (typeof globalSettings[key] === "string") {
        add(globalSettings[key], "cline-global-settings");
      }
    }
    for (const modeKey of ["planMode", "actMode", "default"]) {
      const sub = globalSettings[modeKey];
      if (sub && typeof sub === "object") {
        add(sub.model || sub.modelId, "cline-global-settings");
      }
    }
    if (Array.isArray(globalSettings.models)) {
      for (const item of globalSettings.models) {
        add(typeof item === "string" ? item : item?.id || item?.modelId, "cline-global-settings");
      }
    }
  }

  const providersCfg = readJsonSafe(path.join(settingsDir, "providers.json"));
  if (providersCfg && typeof providersCfg === "object") {
    const providerMap =
      providersCfg.providers && typeof providersCfg.providers === "object"
        ? providersCfg.providers
        : providersCfg;

    const entries = Array.isArray(providerMap)
      ? providerMap.map((p, idx) => [String(p?.id || p?.name || `provider_${idx}`), p])
      : Object.entries(providerMap);

    for (const [provName, prov] of entries) {
      if (!prov || typeof prov !== "object") continue;
      for (const k of ["model", "modelId", "defaultModel", "planModeModelId", "actModeModelId"]) {
        if (typeof prov[k] === "string") add(prov[k], provName);
      }
      if (Array.isArray(prov.models)) {
        for (const item of prov.models) {
          add(typeof item === "string" ? item : item?.id || item?.modelId, provName);
        }
      } else if (prov.models && typeof prov.models === "object") {
        for (const mid of Object.keys(prov.models)) {
          add(mid, provName);
        }
      }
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
let childInitProc = null;
let childInitPromise = null;
let childNextId = 1;
const childPending = new Map();
const hostPermissions = new Map();
const sessionRuntimeState = new Map();
const pendingPromptTurns = new Map();

function registerPromptTurn(nativeId) {
  const turn = { cancelled: false, dispatched: false };
  let turns = pendingPromptTurns.get(nativeId);
  if (!turns) {
    turns = new Set();
    pendingPromptTurns.set(nativeId, turns);
  }
  turns.add(turn);
  return turn;
}

function unregisterPromptTurn(nativeId, turn) {
  const turns = pendingPromptTurns.get(nativeId);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    pendingPromptTurns.delete(nativeId);
  }
}

function cancelSession(nativeId, params) {
  const turns = pendingPromptTurns.get(nativeId);
  if (turns) {
    for (const turn of turns) {
      turn.cancelled = true;
    }
  }
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    const nextParams = { ...(params || {}), sessionId: nativeId };
    childProc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n",
    );
  }
}

function ensureClineChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverClineBinary();
  if (!bin) {
    throw new Error(
      "cline CLI not found in CLINE_BINARY, ~/.local/bin, npm global dir, or PATH",
    );
  }
  assertSafeClineArgs(CLINE_ACP_ARGS);
  const spec = resolveSpawnSpec(bin, [...CLINE_ACP_ARGS]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "ignore"],
    ...spec.options,
  });
  childProc = proc;
  childInitProc = null;
  childInitPromise = null;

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
          pending.reject(new Error(msg.error.message || "cline_acp_error"));
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }
    if (msg.method === "session/update" && msg.params?.sessionId) {
      const nextParams = {
        ...msg.params,
        sessionId: toPrefixedId(String(msg.params.sessionId)),
      };
      if (nextParams.update && typeof nextParams.update === "object") {
        nextParams.update = sanitizeConfigOptions(nextParams.update);
      }
      writeOut({ ...msg, params: nextParams });
      return;
    }
    if (msg.method === "session/request_permission") {
      const hostReqId = `clineperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      hostPermissions.set(hostReqId, msg.id);
      const nextParams = { ...(msg.params || {}) };
      if (nextParams.sessionId) {
        nextParams.sessionId = toPrefixedId(String(nextParams.sessionId));
      }
      writeOut({ ...msg, id: hostReqId, params: nextParams });
    }
  });

  proc.on("exit", () => {
    if (childInitProc === proc) {
      childInitProc = null;
      childInitPromise = null;
    }
    if (childProc === proc) {
      for (const [, p] of childPending.entries()) {
        p.reject(new Error("cline_acp_exited"));
      }
      childPending.clear();
      hostPermissions.clear();
      sessionRuntimeState.clear();
      pendingPromptTurns.clear();
      childProc = null;
    }
  });

  return proc;
}

function childRequestOnProc(proc, method, params) {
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

function childRequest(method, params) {
  const proc = ensureClineChild();
  return childRequestOnProc(proc, method, params);
}

async function ensureChildInit() {
  const proc = ensureClineChild();
  if (childInitProc === proc && childInitPromise) {
    return childInitPromise;
  }
  const initPromise = childRequestOnProc(proc, "initialize", {
    protocolVersion: "1.0",
    clientInfo: { name: "AgentHub", version: "2.8.0" },
    clientCapabilities: {},
  }).catch((err) => {
    if (childInitProc === proc && childInitPromise === initPromise) {
      childInitProc = null;
      childInitPromise = null;
    }
    throw err;
  });
  childInitProc = proc;
  childInitPromise = initPromise;
  return initPromise;
}

async function applyModeBeforeTurnOne(nativeId, requestedMode) {
  let state = sessionRuntimeState.get(nativeId);
  if (!state) {
    state = { turnStarted: false, pendingMode: null, activeMode: null };
    sessionRuntimeState.set(nativeId, state);
  }
  const modeToApply = requestedMode || state.pendingMode;
  if (!modeToApply) return;
  if (state.turnStarted) {
    return;
  }
  if (state.activeMode === modeToApply) {
    state.pendingMode = null;
    return;
  }
  await childRequest("session/set_mode", {
    sessionId: nativeId,
    modeId: modeToApply,
  });
  state.activeMode = modeToApply;
  state.pendingMode = null;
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
        const bin = discoverClineBinary();
        let version = null;
        if (bin) {
          const probeSpec = resolveSpawnSpec(bin, ["--version"]);
          const out = spawnSync(probeSpec.command, probeSpec.args, {
            encoding: "utf8",
            timeout: 2500,
            ...probeSpec.options,
          });
          if (out.status === 0) {
            version = (out.stdout || "").trim().slice(0, 80) || null;
          }
        }
        sendResult(id, {
          available: Boolean(bin),
          binary_path: bin,
          version,
          error: bin
            ? null
            : "cline CLI not found in CLINE_BINARY, ~/.local/bin, npm global dir, or PATH. Install standalone Cline CLI (npm install -g cline).",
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
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendResult(id, { items: [] });
          break;
        }
        sendResult(id, { items: loadHistory(nativeId) });
        break;
      }
      case "session/new": {
        await ensureChildInit();
        const requestedMode = extractRequestedMode(params);
        const sanitized = sanitizeOutgoingParams(params);
        const res = await childRequest("session/new", sanitized);
        const nativeId = res?.sessionId ? toNativeId(String(res.sessionId)) : "";
        if (nativeId && isValidNativeSessionId(nativeId)) {
          sessionRuntimeState.set(nativeId, {
            turnStarted: false,
            pendingMode: requestedMode,
            activeMode: null,
          });
          if (requestedMode) {
            await applyModeBeforeTurnOne(nativeId, requestedMode);
          }
        }
        const safeRes = sanitizeConfigOptions(res || {});
        sendResult(id, {
          ...safeRes,
          sessionId: nativeId ? toPrefixedId(nativeId) : "",
        });
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        await ensureChildInit();
        const requestedMode = extractRequestedMode(params);
        const nextParams = { ...sanitizeOutgoingParams(params), sessionId: nativeId };
        const res = await childRequest("session/load", nextParams);
        sessionRuntimeState.set(nativeId, {
          turnStarted: false,
          pendingMode: requestedMode,
          activeMode: null,
        });
        if (requestedMode) {
          await applyModeBeforeTurnOne(nativeId, requestedMode);
        }
        const safeRes = sanitizeConfigOptions(res || {});
        sendResult(id, { ...safeRes, sessionId: toPrefixedId(nativeId) });
        break;
      }
      case "session/set_mode": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const mode = extractRequestedMode(params);
        if (!mode) {
          sendError(id, -32602, "Invalid mode: expected 'plan' or 'act'");
          break;
        }
        const state = sessionRuntimeState.get(nativeId) || {
          turnStarted: false,
          pendingMode: null,
          activeMode: null,
        };
        if (state.turnStarted) {
          if (state.activeMode === mode) {
            sendResult(id, { modeId: mode });
            break;
          }
          sendError(
            id,
            -32002,
            "Cline CLI v3.0.77 does not support switching Plan/Act mode after turn 1 has started; start or reload a session to change mode.",
          );
          break;
        }
        await ensureChildInit();
        const res = await childRequest("session/set_mode", {
          sessionId: nativeId,
          modeId: mode,
        });
        state.activeMode = mode;
        state.pendingMode = null;
        sessionRuntimeState.set(nativeId, state);
        sendResult(id, res ?? { modeId: mode });
        break;
      }
      case "session/set_config_option": {
        const configId = params?.configId ?? params?.id ?? params?.optionId ?? params?.name;
        if (isAutoApproveConfigId(configId)) {
          sendError(
            id,
            -32602,
            "auto_approve config option is blocked by AgentHub no-auto-approve safety policy",
          );
          break;
        }
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        await ensureChildInit();
        const nextParams = { ...sanitizeOutgoingParams(params), sessionId: nativeId };
        const res = await childRequest("session/set_config_option", nextParams);
        sendResult(id, sanitizeConfigOptions(res ?? {}));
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
          const requestedMode = extractRequestedMode(params);
          let state = sessionRuntimeState.get(nativeId);
          if (!state) {
            state = { turnStarted: false, pendingMode: null, activeMode: null };
            sessionRuntimeState.set(nativeId, state);
          }
          if (!state.turnStarted) {
            await applyModeBeforeTurnOne(nativeId, requestedMode);
          }
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          state.turnStarted = true;
          turn.dispatched = true;
          const nextParams = { ...sanitizeOutgoingParams(params), sessionId: nativeId };
          const res = await childRequest("session/prompt", nextParams);
          sendResult(id, res);
        } catch (err) {
          if (turn.cancelled && !turn.dispatched && childProc && !childProc.killed && childProc.exitCode === null) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          throw err;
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
        const reply =
          msg.error !== undefined
            ? { jsonrpc: "2.0", id: childReqId, error: msg.error }
            : { jsonrpc: "2.0", id: childReqId, result: msg.result };
        childProc.stdin.write(JSON.stringify(reply) + "\n");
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
