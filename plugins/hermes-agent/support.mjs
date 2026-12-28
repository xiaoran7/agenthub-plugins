import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SESSION_PREFIX = "hermes_";

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

let sqliteMod = null;
async function loadSqlite() {
  if (!sqliteMod) {
    sqliteMod = await import("node:sqlite");
  }
  return sqliteMod;
}

function homeDir(env = process.env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

export function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`;
}

export function toNativeId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
}

export function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (nativeId === "." || nativeId === ".." || nativeId.includes("\0")) return false;
  if (nativeId.includes("/") || nativeId.includes("\\") || nativeId.includes("..")) return false;
  return NATIVE_SESSION_ID_RE.test(nativeId);
}

export function isValidProfileName(profileName) {
  if (typeof profileName !== "string" || !profileName) return false;
  if (profileName === "." || profileName === ".." || profileName.includes("\0")) return false;
  return PROFILE_NAME_RE.test(profileName);
}

export function resolveProfileContext(env = process.env, params = {}) {
  const meta = params && typeof params._meta === "object" && params._meta ? params._meta : {};
  const metaHome = String(meta.hermesHome || meta.hermes_home || "").trim();
  const metaProfile = String(meta.profile || meta.hermesProfile || "").trim();
  const hasExplicitMeta = Boolean(metaHome || metaProfile);
  const envHome = String(env.HERMES_HOME || "").trim();
  const envProfile = String(env.HERMES_PROFILE || "").trim();
  const rawProfile = metaProfile || (metaHome ? "" : envProfile);

  let profileName = null;
  if (rawProfile) {
    if (!isValidProfileName(rawProfile)) {
      const err = new Error(`Invalid Hermes profile name: ${rawProfile}`);
      err.code = -32602;
      throw err;
    }
    profileName = rawProfile;
  }

  const hermesRoot = path.resolve(String(env.HERMES_ROOT || "").trim() || path.join(homeDir(env), ".hermes"));
  let hermesHome;
  let explicitHome = false;
  if (metaHome) {
    hermesHome = path.resolve(metaHome);
    explicitHome = true;
  } else if (metaProfile) {
    hermesHome = path.resolve(hermesRoot, "profiles", profileName);
  } else if (envHome) {
    hermesHome = path.resolve(envHome);
    explicitHome = true;
  } else if (profileName) {
    hermesHome = path.resolve(hermesRoot, "profiles", profileName);
  } else {
    hermesHome = hermesRoot;
  }

  return {
    key: `${hermesHome}::${profileName || ""}`,
    hermesRoot,
    hermesHome,
    profileName,
    explicitHome,
    hasExplicitMeta,
  };
}

function profileHomeHash(profileKey) {
  return crypto.createHash("sha256").update(String(profileKey || "")).digest("hex").slice(0, 8);
}

export function makeExternalSessionId(profileCtx, nativeId, env = process.env) {
  const cleanNative = toNativeId(String(nativeId || ""));
  if (!cleanNative) return "";
  const defaultCtx = resolveProfileContext(env, {});
  const needsScope =
    Boolean(profileCtx?.hasExplicitMeta) || (profileCtx && profileCtx.key !== defaultCtx.key);
  if (!needsScope) {
    return toPrefixedId(cleanNative);
  }
  if (profileCtx.profileName && !profileCtx.explicitHome) {
    return `${SESSION_PREFIX}p~${profileCtx.profileName}~${cleanNative}`;
  }
  return `${SESSION_PREFIX}h~${profileHomeHash(profileCtx.key)}~${cleanNative}`;
}

export function parseExternalSessionId(rawSessionId) {
  const str = String(rawSessionId || "");
  if (!str) return null;
  const body = toNativeId(str);
  if (!body) return null;
  if (body.includes("~")) {
    const parts = body.split("~");
    if (parts.length !== 3) return null;
    const [kind, scopeValue, nativeId] = parts;
    if (!isValidNativeSessionId(nativeId)) return null;
    if (kind === "p" && isValidProfileName(scopeValue)) {
      return {
        scoped: true,
        scopeType: "profile",
        profileName: scopeValue,
        homeHash: null,
        nativeId,
        externalId: `${SESSION_PREFIX}p~${scopeValue}~${nativeId}`,
      };
    }
    if (kind === "h" && /^[0-9a-f]{8}$/.test(scopeValue)) {
      return {
        scoped: true,
        scopeType: "home",
        profileName: null,
        homeHash: scopeValue,
        nativeId,
        externalId: `${SESSION_PREFIX}h~${scopeValue}~${nativeId}`,
      };
    }
    return null;
  }
  if (!isValidNativeSessionId(body)) return null;
  return {
    scoped: false,
    scopeType: null,
    profileName: null,
    homeHash: null,
    nativeId: body,
    externalId: toPrefixedId(body),
  };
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

function isStandaloneAcpBinary(binPath) {
  const base = path.basename(binPath).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "");
  return base === "hermes-acp";
}

export function buildHermesCliArgs(binPath, subArgs = [], profileCtx = null) {
  const standalone = isStandaloneAcpBinary(binPath);
  if (standalone) {
    return [...subArgs];
  }
  const prefix = [];
  if (profileCtx?.profileName) {
    prefix.push("-p", profileCtx.profileName);
  }
  return [...prefix, "acp", ...subArgs];
}

function buildChildEnv(profileCtx, extraMeta = {}) {
  const env = { ...process.env, HERMES_HOME: profileCtx.hermesHome };
  if (profileCtx.profileName) {
    env.HERMES_PROFILE = profileCtx.profileName;
  } else {
    delete env.HERMES_PROFILE;
  }
  if (typeof extraMeta?.model === "string" && extraMeta.model.trim()) {
    env.HERMES_MODEL = extraMeta.model.trim();
  }
  if (typeof extraMeta?.provider === "string" && extraMeta.provider.trim()) {
    env.HERMES_INFERENCE_PROVIDER = extraMeta.provider.trim();
  }
  return env;
}

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function inspectHermesBinary(env = process.env, platform = process.platform) {
  const hasHermesBinary = Boolean(String(env.HERMES_BINARY || "").trim());
  const overrideVar = hasHermesBinary ? "HERMES_BINARY" : "HERMES_ACP_BINARY";
  const override = String(env.HERMES_BINARY || env.HERMES_ACP_BINARY || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error: `${overrideVar} points to a path that does not exist: ${override}. Update or unset ${overrideVar} to use default Hermes CLI discovery.`,
        };
      }
      if (!fs.statSync(override).isFile()) {
        return {
          binary: null,
          error: `${overrideVar} must point to a file, not a directory: ${override}. Update or unset ${overrideVar} to use default Hermes CLI discovery.`,
        };
      }
      return { binary: override, error: null };
    } catch (err) {
      return {
        binary: null,
        error: `${overrideVar} cannot be accessed (${override}): ${err instanceof Error ? err.message : String(err)}. Update or unset ${overrideVar} and try again.`,
      };
    }
  }
  const home = homeDir(env);
  const candidates = [
    path.join(home, ".local", "bin", "hermes"),
    path.join(home, ".local", "bin", "hermes.exe"),
    path.join(home, ".local", "bin", "hermes.cmd"),
    path.join(home, ".local", "bin", "hermes-acp"),
    path.join(home, ".local", "bin", "hermes-acp.exe"),
    path.join(home, ".local", "bin", "hermes-acp.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "hermes.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "hermes-acp.cmd"),
  ];
  for (const c of candidates) {
    if (isRegularFile(c)) return { binary: c, error: null };
  }
  const pathEnv = String(env.PATH || "").split(path.delimiter).filter(Boolean);
  const names = ["hermes", "hermes-acp"];
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const name of names) {
      for (const ext of exts) {
        const full = path.join(dir, `${name}${ext}`);
        if (isRegularFile(full)) return { binary: full, error: null };
      }
    }
  }
  return {
    binary: null,
    error:
      "Hermes CLI was not found in HERMES_BINARY, HERMES_ACP_BINARY, PATH, or ~/.local/bin. Install Hermes Agent or set HERMES_BINARY to its executable path.",
  };
}

export function discoverHermesBinary(env = process.env, platform = process.platform) {
  return inspectHermesBinary(env, platform).binary;
}

function normalizeTimestampMs(value) {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return 0;
    return value < 1e12 ? Math.floor(value * 1000) : Math.floor(value);
  }
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) {
    return num < 1e12 ? Math.floor(num * 1000) : Math.floor(num);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function stripYamlScalar(raw) {
  let val = String(raw || "").trim();
  if (!val) return "";
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  } else {
    const hashIdx = val.indexOf(" #");
    if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
  }
  if (val === "null" || val === "~" || val === "None") return "";
  return val;
}

export function parseConfigYamlModels(yamlText) {
  const models = [];
  const seen = new Set();
  const add = (id, provider = "hermes-config") => {
    const clean = stripYamlScalar(id);
    if (!clean || seen.has(clean.toLowerCase())) return;
    seen.add(clean.toLowerCase());
    models.push({
      id: clean,
      name: clean,
      display_name: clean,
      upstream_provider: provider,
    });
  };

  let inModelBlock = false;
  let modelBlockIndent = 0;
  let inListField = false;
  let listFieldIndent = 0;
  let detectedProvider = "hermes-config";

  const lines = String(yamlText || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      inModelBlock = false;
      inListField = false;
      const topMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (!topMatch) continue;
      const [, key, rest] = topMatch;
      if (key === "inference_provider" || key === "provider") {
        const prov = stripYamlScalar(rest);
        if (prov) detectedProvider = prov;
      } else if (key === "model") {
        const scalar = stripYamlScalar(rest);
        if (scalar) {
          add(scalar, detectedProvider);
        } else {
          inModelBlock = true;
          modelBlockIndent = indent;
        }
      } else if (key === "default_model") {
        add(rest, detectedProvider);
      } else if (key === "models" || key === "fallback_models") {
        inListField = true;
        listFieldIndent = indent;
      }
      continue;
    }

    if (inModelBlock) {
      if (indent <= modelBlockIndent) {
        inModelBlock = false;
        inListField = false;
      } else if (inListField && indent > listFieldIndent && trimmed.startsWith("- ")) {
        const item = trimmed.slice(2).trim();
        const nestedModel = /^(?:model|id|name)\s*:\s*(.+)$/.exec(item);
        add(nestedModel ? nestedModel[1] : item, detectedProvider);
        continue;
      } else {
        inListField = false;
        const subMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
        if (subMatch) {
          const [, subKey, subRest] = subMatch;
          if (subKey === "provider") {
            const prov = stripYamlScalar(subRest);
            if (prov) detectedProvider = prov;
          } else if (subKey === "default" || subKey === "name" || subKey === "id") {
            add(subRest, detectedProvider);
          } else if (subKey === "fallback_models" || subKey === "models") {
            inListField = true;
            listFieldIndent = indent;
          }
        }
        continue;
      }
    }

    if (inListField) {
      if (indent > listFieldIndent && trimmed.startsWith("- ")) {
        const item = trimmed.slice(2).trim();
        const nestedModel = /^(?:model|id|name)\s*:\s*(.+)$/.exec(item);
        add(nestedModel ? nestedModel[1] : item, detectedProvider);
      } else if (indent <= listFieldIndent) {
        inListField = false;
      }
    }
  }

  return models;
}

function listModels(profileCtx) {
  const seen = new Set();
  const models = [];
  const add = (id, provider) => {
    const clean = stripYamlScalar(id);
    if (!clean || seen.has(clean.toLowerCase())) return;
    seen.add(clean.toLowerCase());
    models.push({
      id: clean,
      name: clean,
      display_name: clean,
      upstream_provider: provider || "hermes-config",
    });
  };

  const configPath = path.join(profileCtx.hermesHome, "config.yaml");
  try {
    if (fs.existsSync(configPath) && fs.statSync(configPath).isFile()) {
      const yaml = fs.readFileSync(configPath, "utf8");
      for (const m of parseConfigYamlModels(yaml)) {
        add(m.id, m.upstream_provider);
      }
    }
  } catch {
    // Graceful degradation when config.yaml is absent or unreadable
  }

  const envPath = path.join(profileCtx.hermesHome, ".env");
  try {
    if (fs.existsSync(envPath) && fs.statSync(envPath).isFile()) {
      let provider = "hermes-env";
      let envModel = "";
      for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const provMatch = /^HERMES_INFERENCE_PROVIDER\s*=\s*(.+)$/.exec(trimmed);
        if (provMatch) {
          provider = stripYamlScalar(provMatch[1]) || provider;
        }
        const modelMatch = /^HERMES_MODEL\s*=\s*(.+)$/.exec(trimmed);
        if (modelMatch) {
          envModel = stripYamlScalar(modelMatch[1]);
        }
      }
      if (envModel) add(envModel, provider);
    }
  } catch {
    // Graceful degradation
  }

  if (process.env.HERMES_MODEL) {
    add(process.env.HERMES_MODEL, process.env.HERMES_INFERENCE_PROVIDER || "hermes-env");
  }

  return models;
}

function openStateDbReadOnly(profileCtx, DatabaseSync) {
  const dbPath = path.join(profileCtx.hermesHome, "state.db");
  try {
    if (!fs.existsSync(dbPath)) return null;
    const stat = fs.statSync(dbPath);
    if (!stat.isFile() || stat.size === 0) return null;
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

function getTableColumns(db, tableName) {
  try {
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName);
    if (!exists) return null;
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
    return new Set(rows.map((r) => String(r.name)));
  } catch {
    return null;
  }
}

function extractTextFromContent(content) {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        return extractTextFromContent(parsed);
      } catch {
        return content;
      }
    }
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text || part?.content || ""))
      .filter(Boolean)
      .join("\n");
  }
  if (typeof content === "object") {
    return String(content.text || content.content || "");
  }
  return String(content);
}

async function discoverSessions(profileCtx) {
  const { DatabaseSync } = await loadSqlite();
  const db = openStateDbReadOnly(profileCtx, DatabaseSync);
  if (!db) return [];

  try {
    const sessionCols = getTableColumns(db, "sessions");
    if (!sessionCols || !sessionCols.has("id")) return [];

    const selectCols = ["id"];
    const optionalCols = [
      "title",
      "model",
      "cwd",
      "working_dir",
      "started_at",
      "ended_at",
      "updated_at",
      "created_at",
      "input_tokens",
      "output_tokens",
      "total_tokens",
      "cache_read_tokens",
      "message_count",
      "parent_session_id",
    ];
    for (const col of optionalCols) {
      if (sessionCols.has(col)) selectCols.push(col);
    }

    const orderCol = sessionCols.has("updated_at")
      ? "updated_at"
      : sessionCols.has("ended_at")
        ? "ended_at"
        : sessionCols.has("started_at")
          ? "started_at"
          : sessionCols.has("created_at")
            ? "created_at"
            : "rowid";

    const whereClause = sessionCols.has("parent_session_id")
      ? "WHERE parent_session_id IS NULL OR parent_session_id = ''"
      : "";

    const rows = db
      .prepare(`SELECT ${selectCols.join(", ")} FROM sessions ${whereClause} ORDER BY ${orderCol} DESC LIMIT 500`)
      .all();

    const msgCols = getTableColumns(db, "messages");
    const fallbackTitles = new Map();
    if (msgCols && msgCols.has("session_id") && msgCols.has("role") && msgCols.has("content")) {
      const untitledIds = rows
        .filter((r) => !String(r.title || "").trim())
        .map((r) => String(r.id));
      if (untitledIds.length > 0) {
        try {
          const msgOrder = msgCols.has("id")
            ? "id ASC"
            : msgCols.has("timestamp")
              ? "timestamp ASC"
              : "rowid ASC";
          const titleRows = db
            .prepare(
              `SELECT session_id, content FROM (
                SELECT session_id, content,
                  ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY ${msgOrder}) AS rn
                FROM messages
                WHERE session_id IN (SELECT value FROM json_each(?))
                  AND role = 'user'
                  AND content IS NOT NULL
                  AND TRIM(content) != ''
              ) WHERE rn = 1`,
            )
            .all(JSON.stringify(untitledIds));
          for (const tr of titleRows) {
            const text = extractTextFromContent(tr.content).trim();
            if (text) fallbackTitles.set(String(tr.session_id), text.slice(0, 160));
          }
        } catch {
          // Graceful fallback if query fails on modified schema
        }
      }
    }

    const hasBinary = Boolean(discoverHermesBinary());
    const sessions = [];
    for (const row of rows) {
      const nativeId = String(row.id || "").trim();
      if (!nativeId) continue;
      const inputTokens = Number(row.input_tokens || 0) || 0;
      const outputTokens = Number(row.output_tokens || 0) || 0;
      const cacheReadTokens = Number(row.cache_read_tokens || 0) || 0;
      const totalTokens = Number(row.total_tokens || 0) || inputTokens + outputTokens;
      const lastMs =
        normalizeTimestampMs(row.updated_at) ||
        normalizeTimestampMs(row.ended_at) ||
        normalizeTimestampMs(row.started_at) ||
        normalizeTimestampMs(row.created_at);
      const rawTitle = String(row.title || "").trim();
      const title = rawTitle || fallbackTitles.get(nativeId) || null;
      const cwd = String(row.cwd || row.working_dir || "").trim() || profileCtx.hermesHome;

      sessions.push({
        id: makeExternalSessionId(profileCtx, nativeId),
        cwd,
        title,
        model: row.model ? String(row.model) : null,
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: totalTokens,
        cache_read_tokens: cacheReadTokens,
        context_used_tokens: inputTokens + cacheReadTokens,
        context_window_tokens: 200_000,
        request_count: Math.max(1, Number(row.message_count || 1) || 1),
        last_activity_at_ms: lastMs,
        resumable: hasBinary,
        status: { type: "idle" },
      });
    }

    return sessions.sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0));
  } catch {
    return [];
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

async function loadHistory(profileCtx, sessionId) {
  const parsed = parseExternalSessionId(String(sessionId || ""));
  if (!parsed) return [];
  let effectiveProfileCtx = profileCtx;
  if (parsed.scoped) {
    const registered = externalToRoute.get(parsed.externalId);
    const scopedCtx = registered
      ? registered.profileCtx
      : parsed.scopeType === "profile"
        ? resolveProfileContext(process.env, { _meta: { profile: parsed.profileName } })
        : parsed.scopeType === "home" &&
            profileCtx.hasExplicitMeta &&
            profileHomeHash(profileCtx.key) === parsed.homeHash
          ? profileCtx
          : null;
    if (!scopedCtx) return [];
    if (profileCtx.hasExplicitMeta && profileCtx.key !== scopedCtx.key) return [];
    effectiveProfileCtx = scopedCtx;
  }
  const nativeId = parsed.nativeId;

  const { DatabaseSync } = await loadSqlite();
  const db = openStateDbReadOnly(effectiveProfileCtx, DatabaseSync);
  if (!db) return [];

  try {
    const msgCols = getTableColumns(db, "messages");
    if (!msgCols || !msgCols.has("session_id") || !msgCols.has("role")) return [];

    const selectCols = ["role"];
    for (const col of ["id", "content", "tool_calls", "tool_name", "reasoning", "thinking", "timestamp"]) {
      if (msgCols.has(col)) selectCols.push(col);
    }
    const orderCol = msgCols.has("id")
      ? "id ASC"
      : msgCols.has("timestamp")
        ? "timestamp ASC"
        : "rowid ASC";

    const rows = db
      .prepare(`SELECT ${selectCols.join(", ")} FROM messages WHERE session_id = ? ORDER BY ${orderCol}`)
      .all(nativeId);

    const items = [];
    let idx = 0;
    for (const row of rows) {
      const role = String(row.role || "").toLowerCase();
      const text = extractTextFromContent(row.content).trim();
      if (role === "user") {
        if (text) {
          idx += 1;
          items.push({ id: `hermes_hist_${idx}`, type: "userMessage", text });
        }
      } else if (role === "assistant") {
        const thought = extractTextFromContent(row.reasoning ?? row.thinking).trim();
        if (thought) {
          idx += 1;
          items.push({ id: `hermes_hist_${idx}`, type: "thinking", text: thought });
        }
        if (row.tool_calls) {
          let calls = [];
          try {
            calls = typeof row.tool_calls === "string" ? JSON.parse(row.tool_calls) : row.tool_calls;
          } catch {
            calls = [];
          }
          if (Array.isArray(calls)) {
            for (const tc of calls) {
              idx += 1;
              const name = String(tc?.function?.name || tc?.name || "tool");
              items.push({
                id: `hermes_hist_${idx}`,
                type: "commandExecution",
                command: name,
                output: typeof tc?.output === "string" ? tc.output : "",
                status: String(tc?.status || "completed"),
              });
            }
          }
        }
        if (text) {
          idx += 1;
          items.push({ id: `hermes_hist_${idx}`, type: "agentMessage", text });
        }
      } else if (role === "tool") {
        idx += 1;
        items.push({
          id: `hermes_hist_${idx}`,
          type: "commandExecution",
          command: String(row.tool_name || "tool"),
          output: text,
          status: "completed",
        });
      }
    }
    return items;
  } catch {
    return [];
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}
const externalToRoute = new Map();

function makeInvalidParamsError(message) {
  const err = new Error(message);
  err.code = -32602;
  return err;
}

export { profileHomeHash, buildChildEnv, listModels, discoverSessions, loadHistory, externalToRoute, makeInvalidParamsError };
