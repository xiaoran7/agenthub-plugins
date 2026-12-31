import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-zcode-acp";
const PLUGIN_VERSION = "1.0.2";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 500;
const STDERR_CAPTURE_LIMIT = 4096;

function resolveTimeoutMs(envName, fallbackMs) {
  const raw = (process.env[envName] || "").trim();
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallbackMs;
}

function formatDuration(ms) {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

function createStderrCollector(limit = STDERR_CAPTURE_LIMIT) {
  let text = "";
  let bytes = 0;
  return {
    append(chunk) {
      if (bytes >= limit) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      const remaining = limit - bytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      text += slice.toString("utf8");
      bytes += slice.length;
    },
    getText() {
      return text.trim();
    },
  };
}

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

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith("zcode_") ? id : `zcode_${id}`;
}

function toNativeId(id) {
  if (!id) return "";
  return id.startsWith("zcode_") ? id.slice(6) : id;
}

function discoverZcodeDatabase() {
  const override = (process.env.ZCODE_DB || "").trim();
  if (override && fs.existsSync(override) && fs.statSync(override).isFile()) {
    return override;
  }
  const candidate = path.join(homeDir(), ".zcode", "cli", "db", "db.sqlite");
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return candidate;
  }
  return null;
}

function inspectNodeExecutable(env = process.env, platform = process.platform) {
  const override = String(env?.NODE_BINARY || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error: `NODE_BINARY points to a path that does not exist: ${override}. Update or unset NODE_BINARY to use the default Node.js executable.`,
        };
      }
      if (!fs.statSync(override).isFile()) {
        return {
          binary: null,
          error: `NODE_BINARY must point to a file, not a directory: ${override}. Update or unset NODE_BINARY to use the default Node.js executable.`,
        };
      }
      if (platform !== "win32") {
        try {
          fs.accessSync(override, fs.constants.X_OK);
        } catch (err) {
          const code = err && typeof err === "object" && err.code ? err.code : "EACCES";
          return {
            binary: null,
            error: `NODE_BINARY is not executable (permission denied, ${code}): ${override}. Ensure the Node executable has execute permissions (for example, chmod +x) or update NODE_BINARY.`,
          };
        }
      }
      return { binary: override, error: null };
    } catch (err) {
      return {
        binary: null,
        error: `NODE_BINARY cannot be accessed (${override}): ${err instanceof Error ? err.message : String(err)}. Update or unset NODE_BINARY and try again.`,
      };
    }
  }
  return { binary: process.execPath || "node", error: null };
}

function resolveNodeExecutable() {
  return inspectNodeExecutable().binary;
}

function inspectZcodeAppServerScript() {
  const override = (process.env.ZCODE_APP_SERVER_PATH || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          script: null,
          error: `ZCODE_APP_SERVER_PATH points to a path that does not exist: ${override}. Update or unset ZCODE_APP_SERVER_PATH to use standard ZCode installation paths.`,
        };
      }
      if (!fs.statSync(override).isFile()) {
        return {
          script: null,
          error: `ZCODE_APP_SERVER_PATH must point to a file, not a directory: ${override}. Update or unset ZCODE_APP_SERVER_PATH to use standard ZCode installation paths.`,
        };
      }
      return { script: override, error: null };
    } catch (err) {
      return {
        script: null,
        error: `ZCODE_APP_SERVER_PATH cannot be accessed (${override}): ${err instanceof Error ? err.message : String(err)}. Update or unset ZCODE_APP_SERVER_PATH and try again.`,
      };
    }
  }
  const home = homeDir();
  const candidates = [
    "D:\\zcode\\resources\\glm\\zcode.cjs",
    "C:\\Program Files\\zcode\\resources\\glm\\zcode.cjs",
    "C:\\Program Files (x86)\\zcode\\resources\\glm\\zcode.cjs",
    path.join(home, "AppData", "Local", "Programs", "zcode", "resources", "glm", "zcode.cjs"),
    path.join(home, ".zcode", "resources", "glm", "zcode.cjs"),
    "/opt/zcode/resources/glm/zcode.cjs",
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return { script: candidate, error: null };
    }
  }
  return {
    script: null,
    error: "ZCode app-server script (zcode.cjs) was not found in standard installation paths. Install ZCode or set ZCODE_APP_SERVER_PATH to zcode.cjs.",
  };
}

function resolveZcodeAppServerScript() {
  return inspectZcodeAppServerScript().script;
}

function readZcodeConfigJson() {
  const configPath = path.join(homeDir(), ".zcode", "v2", "config.json");
  if (!fs.existsSync(configPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return null;
  }
}

function loadContextWindowsFromConfig() {
  const cfg = readZcodeConfigJson();
  const out = [];
  if (!cfg || typeof cfg !== "object" || !cfg.provider || typeof cfg.provider !== "object") {
    return out;
  }
  for (const prov of Object.values(cfg.provider)) {
    if (!prov || typeof prov !== "object" || !prov.models || typeof prov.models !== "object") continue;
    for (const [mid, mdata] of Object.entries(prov.models)) {
      const ctx = Number(mdata?.limit?.context || 0);
      if (ctx > 0) out.push([mid, ctx]);
    }
  }
  return out;
}

function resolveModelContextWindow(modelName, windows) {
  if (!modelName) return 200_000;
  const lower = modelName.toLowerCase();
  for (const [mid, ctx] of windows) {
    if (mid.toLowerCase() === lower || modelName.includes(mid) || mid.includes(modelName)) {
      return ctx;
    }
  }
  if (lower.includes("gemini")) return 1_000_000;
  if (
    lower.includes("claude") ||
    lower.includes("gpt-5") ||
    lower.includes("gpt-4") ||
    lower.includes("o1") ||
    lower.includes("o3")
  ) {
    return 200_000;
  }
  return 128_000;
}

function loadProviderRegistry() {
  const cfg = readZcodeConfigJson();
  if (!cfg || typeof cfg !== "object" || !cfg.provider || typeof cfg.provider !== "object") {
    return [];
  }
  const providers = [];
  for (const [pid, pdata] of Object.entries(cfg.provider)) {
    if (!pdata || typeof pdata !== "object" || pdata.enabled === false) continue;
    const options = pdata.options && typeof pdata.options === "object" ? pdata.options : {};
    const baseURL = String(options.baseURL || options.base_url || pdata.baseURL || pdata.base_url || "").trim();
    if (!baseURL) continue;
    const modelsObj = pdata.models && typeof pdata.models === "object" ? pdata.models : {};
    const models = [];
    for (const [mid, mdata] of Object.entries(modelsObj)) {
      const contextWindow = Number(mdata?.limit?.context || 128_000);
      const inputMods = Array.isArray(mdata?.modalities?.input) ? mdata.modalities.input : [];
      models.push({
        modelId: mid,
        label: mid,
        contextWindow,
        supportsImages: inputMods.includes("image"),
      });
    }
    if (models.length === 0) continue;
    const rawKind = String(pdata.kind || "openai-compatible");
    const kind = ["anthropic", "openai", "openai-compatible"].includes(rawKind) ? rawKind : "openai-compatible";
    const entry = {
      providerId: pid,
      kind,
      label: typeof pdata.name === "string" && pdata.name ? pdata.name : pid,
      baseURL,
      models,
    };
    const apiKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";
    if (apiKey && apiKey !== "PROXY_MANAGED" && !apiKey.startsWith("__sealed__:")) {
      entry.apiKey = { source: "inline", value: apiKey };
    }
    providers.push(entry);
  }
  return providers;
}

function cleanMessageText(raw) {
  let text = String(raw || "");
  for (;;) {
    const start = text.indexOf("<system-reminder>");
    if (start === -1) break;
    const end = text.indexOf("</system-reminder>", start);
    if (end !== -1) {
      text = text.slice(0, start) + text.slice(end + "</system-reminder>".length);
    } else {
      text = text.slice(0, start);
      break;
    }
  }
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (
    trimmed.startsWith("The TodoWrite tool hasn't been used recently") ||
    trimmed.startsWith("The following skills are available for use with the Skill tool:") ||
    (trimmed.includes("<untrusted_objective>") && trimmed.includes("Budget:\n- Time spent pursuing goal")) ||
    trimmed.startsWith("Called the Read tool with the following input:") ||
    trimmed.startsWith("Called the Bash tool with the following input:") ||
    trimmed.startsWith("Called the Edit tool with the following input:")
  ) {
    return "";
  }
  return trimmed;
}

export const DISCOVERY_SQL = {
  parentSessions:
    "SELECT id, parent_id FROM session WHERE parent_id IS NOT NULL AND parent_id != ''",
  assistantStatsAndLatestModel: `SELECT
          session_id,
          COUNT(id) as calls,
          COALESCE(SUM(CAST(json_extract(data, '$.tokens.total') AS INTEGER)), 0) as total,
          COALESCE(SUM(CAST(json_extract(data, '$.tokens.input') AS INTEGER)), 0) as input,
          COALESCE(SUM(CAST(json_extract(data, '$.tokens.output') AS INTEGER)), 0) as output,
          COALESCE(SUM(CAST(json_extract(data, '$.tokens.cache.read') AS INTEGER)), 0) as cache_read,
          MAX(time_created) as latest_time_created,
          COALESCE(
            NULLIF(json_extract(data, '$.modelId'), ''),
            NULLIF(json_extract(data, '$.modelID'), ''),
            NULLIF(json_extract(data, '$.model.id'), '')
          ) as latest_model
        FROM message
        WHERE data LIKE '%"role":"assistant"%'
        GROUP BY session_id`,
  rootSessions: `SELECT
          s.id,
          NULLIF(TRIM(s.title), '') as title,
          s.directory,
          s.time_created,
          s.time_updated
        FROM session s
        WHERE (s.parent_id IS NULL OR s.parent_id = '')
          AND s.id NOT LIKE 'sess_subagent%'
        ORDER BY s.time_updated DESC
        LIMIT 5000`,
  fallbackTitles: `SELECT session_id, text
        FROM (
          SELECT
            m.session_id,
            json_extract(p.data, '$.text') as text,
            ROW_NUMBER() OVER (
              PARTITION BY m.session_id
              ORDER BY m.sequence ASC, p.sequence ASC
            ) as rn
          FROM part p
          JOIN message m ON p.message_id = m.id
          WHERE m.session_id IN (SELECT value FROM json_each(?))
            AND json_extract(m.data, '$.role') = 'user'
            AND json_extract(p.data, '$.type') = 'text'
        )
        WHERE rn = 1`,
};

async function discoverSessions() {
  const dbPath = discoverZcodeDatabase();
  if (!dbPath) return [];
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const windows = loadContextWindowsFromConfig();
    const parentMap = new Map();
    for (const row of db.prepare(DISCOVERY_SQL.parentSessions).all()) {
      parentMap.set(row.id, row.parent_id);
    }
    const rootStats = new Map();
    const latestModelBySession = new Map();
    const msgRows = db.prepare(DISCOVERY_SQL.assistantStatsAndLatestModel).all();
    for (const row of msgRows) {
      if (row.latest_model) {
        latestModelBySession.set(row.session_id, row.latest_model);
      }
      let rootId = row.session_id;
      const visited = new Set();
      while (parentMap.has(rootId) && !visited.has(rootId)) {
        visited.add(rootId);
        rootId = parentMap.get(rootId);
      }
      const acc = rootStats.get(rootId) || { calls: 0, total: 0, input: 0, output: 0, cache_read: 0 };
      acc.calls += Number(row.calls || 0);
      acc.total += Number(row.total || 0);
      acc.input += Number(row.input || 0);
      acc.output += Number(row.output || 0);
      acc.cache_read += Number(row.cache_read || 0);
      rootStats.set(rootId, acc);
    }

    const sessions = db
      .prepare(DISCOVERY_SQL.rootSessions)
      .all()
      .filter((r) => typeof r.id === "string" && r.id.length > 0);

    const untitledIds = sessions.filter((r) => !r.title).map((r) => r.id);
    const fallbackTitleBySession = new Map();
    if (untitledIds.length > 0) {
      const titleRows = db
        .prepare(DISCOVERY_SQL.fallbackTitles)
        .all(JSON.stringify(untitledIds));
      for (const row of titleRows) {
        fallbackTitleBySession.set(row.session_id, row.text);
      }
    }

    const hasServer = Boolean(resolveZcodeAppServerScript() && inspectNodeExecutable().binary);
    return sessions.map((r) => {
      const st = rootStats.get(r.id) || { calls: 0, total: 0, input: 0, output: 0, cache_read: 0 };
      const model = latestModelBySession.get(r.id) || null;
      const totalTokens = st.total || st.input + st.output;
      const ctxUsed = st.input > 0 ? st.input : totalTokens;
      const ctxWin = resolveModelContextWindow(model || "", windows);
      const rawTitle = r.title ?? fallbackTitleBySession.get(r.id) ?? null;
      const title = typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.trim().slice(0, 160) : null;
      return {
        id: toPrefixedId(r.id),
        cwd: String(r.directory || "."),
        title,
        model,
        prompt_tokens: st.input,
        completion_tokens: st.output,
        total_tokens: totalTokens,
        cache_read_tokens: st.cache_read,
        context_used_tokens: ctxUsed,
        context_window_tokens: ctxWin,
        request_count: Math.max(1, st.calls),
        last_activity_at_ms: Number(r.time_updated || r.time_created || 0),
        resumable: hasServer,
        status: { type: "idle" },
      };
    });
  } finally {
    db.close();
  }
}

async function loadHistory(sessionId) {
  const dbPath = discoverZcodeDatabase();
  if (!dbPath) return [];
  const nativeId = toNativeId(sessionId);
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT sub.role, sub.part_type, sub.data FROM (
          SELECT
            json_extract(m.data, '$.role') as role,
            json_extract(p.data, '$.type') as part_type,
            p.data,
            m.sequence as m_seq,
            p.sequence as p_seq
          FROM message m
          JOIN part p ON m.id = p.message_id
          WHERE m.session_id = ?
          ORDER BY m.sequence DESC, p.sequence DESC
          LIMIT 600
        ) sub
        ORDER BY sub.m_seq ASC, sub.p_seq ASC`,
      )
      .all(nativeId);

    const items = [];
    let idx = 0;
    for (const row of rows) {
      let data;
      try {
        data = JSON.parse(row.data);
      } catch {
        continue;
      }
      if (data?.synthetic === true) continue;
      const vis = data?.metadata?.visibility;
      if (vis === "model-only" || vis === "hidden") continue;
      const src = data?.metadata?.source;
      if (src === "todo_reminder" || src === "system") continue;

      const role = row.role || "assistant";
      const partType = row.part_type || "";
      idx += 1;
      if (partType === "text") {
        const clean = cleanMessageText(data?.text || "");
        if (!clean) continue;
        items.push({
          id: `hist_${idx}`,
          type: role === "user" ? "userMessage" : "agentMessage",
          text: clean,
        });
      } else if (partType === "tool") {
        const toolName = String(data?.tool || "tool");
        const state = data?.state || {};
        const status = String(state.status || "completed");
        const input = state.input || {};
        const cmd =
          input.command || input.cmd || input.file_path || input.path || toolName;
        const output =
          typeof state.output === "string"
            ? state.output
            : state.output != null
              ? JSON.stringify(state.output)
              : "";
        items.push({
          id: `hist_${idx}`,
          type: "commandExecution",
          command: String(cmd),
          output,
          status,
        });
      } else if (partType === "reasoning") {
        const text = cleanMessageText(data?.text || "");
        if (!text) continue;
        items.push({
          id: `hist_${idx}`,
          type: "thinking",
          text,
        });
      }
    }
    return items;
  } finally {
    db.close();
  }
}

function listModels() {
  const providers = loadProviderRegistry();
  const seen = new Set();
  const models = [];
  for (const prov of providers) {
    for (const m of prov.models) {
      const key = String(m.modelId || "").toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      models.push({
        id: m.modelId,
        name: m.modelId,
        display_name: m.label || m.modelId,
        context_length: m.contextWindow || 0,
        upstream_provider: prov.label || prov.providerId,
      });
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

function sendUpdate(sessionId, update) {
  writeOut({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: toPrefixedId(sessionId),
      update,
    },
  });
}

let zcodeChild = null;
let zcodeNextId = 1;
let shuttingDown = false;
const zcodePending = new Map();
const promptWaiters = new Map();
const hostPendingPermissions = new Map();
const sessionCwds = new Map();

function isChildAlive(child) {
  return Boolean(child && !child.killed && child.exitCode === null && child.signalCode === null);
}

function isChildWritable(child) {
  return Boolean(isChildAlive(child) && child.stdin && !child.stdin.destroyed && child.stdin.writable);
}

function forceKillChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === "win32" && child.pid) {
      const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 2000,
      });
      if (result.status === 0) return;
    }
    child.kill("SIGKILL");
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ESRCH") return;
    // ignore other kill errors on already-exited processes
  }
}

async function terminateZcodeChild(
  child,
  graceMs = resolveTimeoutMs("ZCODE_SHUTDOWN_GRACE_MS", DEFAULT_SHUTDOWN_GRACE_MS),
) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const waitForExit = (timeoutMs) =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const onDone = () => {
        clearTimeout(timer);
        child.removeListener("exit", onDone);
        child.removeListener("close", onDone);
        resolve();
      };
      const timer = setTimeout(() => {
        child.removeListener("exit", onDone);
        child.removeListener("close", onDone);
        resolve();
      }, timeoutMs);
      child.once("exit", onDone);
      child.once("close", onDone);
    });

  try {
    child.kill("SIGTERM");
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ESRCH") return;
    // ignore
  }
  await waitForExit(graceMs);
  if (child.exitCode === null && child.signalCode === null) {
    forceKillChild(child);
    await waitForExit(200);
  }
}

async function shutdownAdapter(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const child = zcodeChild;
  zcodeChild = null;
  hostPendingPermissions.clear();
  await terminateZcodeChild(child);
  process.exit(exitCode);
}

function clearPermissionsForChild(child) {
  for (const [hostReqId, entry] of hostPendingPermissions.entries()) {
    if (entry.child === child) {
      hostPendingPermissions.delete(hostReqId);
    }
  }
}

function declineSessionPermissions(nativeSid) {
  for (const [hostReqId, entry] of hostPendingPermissions.entries()) {
    if (entry.sessionId !== nativeSid) continue;
    hostPendingPermissions.delete(hostReqId);
    zcodeRespond(entry.childReqId, { decision: "decline" }, entry.child);
  }
}

function sendZcodeStopIfRunning(nativeId, targetChild = zcodeChild) {
  if (!nativeId || !isChildWritable(targetChild)) return;
  const id = String(zcodeNextId++);
  try {
    targetChild.stdin.write(
      JSON.stringify({ method: "session/stop", id, params: { sessionId: nativeId } }) + "\n",
    );
  } catch {
    // ignore write errors if child stdin already closed
  }
}

function formatZcodeSpawnError(nodeBin, script, err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES") {
    return new Error(
      `Failed to launch ZCode app-server (${nodeBin} ${script}): permission denied (EACCES). Ensure the Node executable is runnable or check NODE_BINARY and ZCODE_APP_SERVER_PATH.`,
    );
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Failed to launch ZCode app-server (${nodeBin} ${script}): ${detail}. Verify NODE_BINARY and ZCODE_APP_SERVER_PATH point to valid files.`,
  );
}

function classifyZcodeExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or verify your ZCode installation locally.",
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
      hint: "Open ZCode locally to sign in or verify your credentials.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check Node and ZCode file permissions, or verify NODE_BINARY and ZCODE_APP_SERVER_PATH.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that ZCode is installed properly or update ZCODE_APP_SERVER_PATH.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run ZCode locally to inspect diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run ZCode locally to inspect diagnostics and verify your installation or configuration.",
  };
}

function formatZcodeExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyZcodeExitDiagnostics(code, signal, stderrText);
  return new Error(`ZCode app-server process ${status} (${category}). ${hint}`);
}

function ensureZcodeChild() {
  if (isChildAlive(zcodeChild)) {
    return zcodeChild;
  }
  const { script, error } = inspectZcodeAppServerScript();
  if (!script) {
    throw new Error(error);
  }
  const { binary: nodeBin, error: nodeError } = inspectNodeExecutable();
  if (!nodeBin) {
    throw new Error(nodeError);
  }
  const child = spawn(nodeBin, [script, "app-server"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  zcodeChild = child;

  const stderrCollector = createStderrCollector();
  if (child.stderr) {
    child.stderr.on("data", (chunk) => stderrCollector.append(chunk));
  }
  if (child.stdin) {
    child.stdin.on("error", () => {
      // Handled by child error/close listeners
    });
  }

  let closed = false;
  const failAllForChild = (err) => {
    for (const [reqId, p] of zcodePending.entries()) {
      if (p.child !== child) continue;
      zcodePending.delete(reqId);
      clearTimeout(p.timer);
      p.reject(err);
    }
    for (const [sid, w] of promptWaiters.entries()) {
      if (w.child !== child) continue;
      promptWaiters.delete(sid);
      clearTimeout(w.timer);
      w.reject(err);
    }
    clearPermissionsForChild(child);
    if (zcodeChild === child) {
      zcodeChild = null;
    }
  };

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (zcodeChild !== child) return;
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const pending = zcodePending.get(String(msg.id));
      if (pending) {
        zcodePending.delete(String(msg.id));
        clearTimeout(pending.timer);
        if (msg.error) {
          pending.reject(
            new Error(
              msg.error.message ||
                "ZCode app-server returned an unspecified protocol error. Check ZCode logs or restart the session.",
            ),
          );
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }
    handleZcodeInbound(msg, child);
  });
  child.on("error", (err) => {
    if (closed) return;
    closed = true;
    failAllForChild(formatZcodeSpawnError(nodeBin, script, err));
  });
  child.on("close", (code, signal) => {
    if (closed) return;
    closed = true;
    failAllForChild(formatZcodeExitError(code, signal, stderrCollector.getText()));
  });
  return child;
}

function zcodeRequest(method, params) {
  const child = ensureZcodeChild();
  const id = String(zcodeNextId++);
  const timeoutMs = resolveTimeoutMs("ZCODE_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!zcodePending.has(id)) return;
      zcodePending.delete(id);
      clearPermissionsForChild(child);
      if (zcodeChild === child) {
        zcodeChild = null;
      }
      void terminateZcodeChild(child);
      reject(
        new Error(
          `ZCode app-server request '${method}' timed out after ${formatDuration(timeoutMs)}. Verify ZCode is installed and responsive, then try again.`,
        ),
      );
    }, timeoutMs);
    zcodePending.set(id, { resolve, reject, timer, child });
    try {
      child.stdin.write(JSON.stringify({ method, id, params }) + "\n");
    } catch (err) {
      zcodePending.delete(id);
      clearTimeout(timer);
      reject(
        new Error(
          `Failed to send '${method}' request to ZCode app-server: ${err instanceof Error ? err.message : String(err)}. Retry or restart the session.`,
        ),
      );
    }
  });
}

function zcodeRespond(id, result, targetChild = zcodeChild) {
  if (!isChildWritable(targetChild)) return;
  try {
    targetChild.stdin.write(JSON.stringify({ id, result }) + "\n");
  } catch {
    // ignore write failures if child stdin already closed
  }
}

function handleZcodeInbound(msg, sourceChild = zcodeChild) {
  const method = msg.method;
  if (method === "session/requestRuntimePreferences") {
    zcodeRespond(
      msg.id,
      {
        nativeSearchEnhancementsEnabled: false,
        memoryEnabled: false,
        askUserQuestionAutoResolutionEnabled: true,
        modelContextBudgetStrategy: "legacy",
      },
      sourceChild,
    );
    return;
  }
  if (method === "interaction/requestOfficialMcpAuthHeaders") {
    zcodeRespond(msg.id, { ok: false, reason: "official_auth_unavailable" }, sourceChild);
    return;
  }
  if (method === "interaction/requestPermission") {
    const params = msg.params || {};
    const nativeSid = String(params.sessionId || "");
    const hostReqId = `zperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    hostPendingPermissions.set(hostReqId, {
      childReqId: msg.id,
      sessionId: nativeSid,
      child: sourceChild,
    });
    const input = params.input || {};
    writeOut({
      jsonrpc: "2.0",
      id: hostReqId,
      method: "session/request_permission",
      params: {
        sessionId: toPrefixedId(nativeSid),
        toolCall: {
          toolCallId: hostReqId,
          kind: input.file_path || input.path ? "edit" : "execute",
          title: String(params.reason || params.toolName || "Execute tool"),
          rawInput: input,
        },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow" },
          { optionId: "reject_once", kind: "reject_once", name: "Decline" },
        ],
      },
    });
    return;
  }
  if (method === "session/event") {
    const params = msg.params || {};
    const nativeSid = String(params.sessionId || "");
    const eventType = String(params.type || "");
    const payload = params.payload || {};
    if (eventType === "model.streaming") {
      if (!promptWaiters.has(nativeSid)) return;
      const delta = String(payload.delta || "");
      if (delta) {
        sendUpdate(nativeSid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta },
        });
      }
    } else if (eventType === "reasoning.streaming") {
      if (!promptWaiters.has(nativeSid)) return;
      const delta = String(payload.delta || "");
      if (delta) {
        sendUpdate(nativeSid, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: delta },
        });
      }
    } else if (eventType === "tool.started" || eventType === "tool.call") {
      if (!promptWaiters.has(nativeSid)) return;
      const kind = String(payload.kind || "");
      const toolCallId = String(payload.toolCallId || "tool-1");
      if (kind === "started" || eventType === "tool.started") {
        sendUpdate(nativeSid, {
          sessionUpdate: "tool_call",
          toolCallId,
          kind: "execute",
          title: String(payload.toolName || "Tool"),
        });
      } else if (["result", "batch", "completed"].includes(kind)) {
        sendUpdate(nativeSid, {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
        });
      }
    } else if (eventType === "turn.completed") {
      const waiter = promptWaiters.get(nativeSid);
      if (waiter && waiter.child === sourceChild) {
        promptWaiters.delete(nativeSid);
        clearTimeout(waiter.timer);
        waiter.resolve({ stopReason: "end_turn" });
      }
    } else if (eventType === "turn.failed") {
      const errMsg = String(payload.message || payload.error || "ZCode session failed");
      const waiter = promptWaiters.get(nativeSid);
      if (waiter && waiter.child === sourceChild) {
        promptWaiters.delete(nativeSid);
        clearTimeout(waiter.timer);
        declineSessionPermissions(nativeSid);
        waiter.reject(new Error(errMsg));
      }
    }
  } else if (method === "state.updated") {
    const nativeSid = String(msg.params?.sessionId || "");
    const status = msg.params?.patch?.status;
    if (status === "idle") {
      const waiter = promptWaiters.get(nativeSid);
      if (waiter && waiter.child === sourceChild) {
        promptWaiters.delete(nativeSid);
        clearTimeout(waiter.timer);
        waiter.resolve({ stopReason: "end_turn" });
      }
    }
  }
}

async function syncWorkspaceRegistry(cwd) {
  const providers = loadProviderRegistry();
  if (!providers.length) return;
  const clean = String(cwd || ".").replace(/^\\\\\?\\/, "");
  const nowMs = Date.now();
  try {
    await zcodeRequest("workspace/updateProviderRegistry", {
      workspace: { workspaceKey: clean, workspacePath: clean },
      registry: { revision: `rev-v2-${nowMs}`, generatedAt: nowMs, providers },
    });
  } catch {
    // Non-fatal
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
            approvals: true,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const { script, error: scriptError } = inspectZcodeAppServerScript();
        if (!script) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error: scriptError,
          });
          break;
        }
        const { binary: nodeBin, error: nodeError } = inspectNodeExecutable();
        if (!nodeBin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error: nodeError,
          });
          break;
        }
        sendResult(id, {
          available: true,
          binary_path: script,
          version: "app-server",
          error: null,
        });
        break;
      }
      case "agenthub/discover": {
        const sessions = await discoverSessions();
        sendResult(id, { sessions });
        break;
      }
      case "agenthub/models": {
        sendResult(id, { models: listModels() });
        break;
      }
      case "agenthub/history": {
        const items = await loadHistory(String(params.sessionId || ""));
        sendResult(id, { items });
        break;
      }
      case "session/new": {
        const cwd = String(params.cwd || ".").replace(/^\\\\\?\\/, "");
        const res = await zcodeRequest("session/create", {
          workspace: { workspacePath: cwd, workspaceKey: cwd },
        });
        const nativeId = res?.session?.sessionId;
        if (!nativeId) {
          throw new Error(
            "ZCode app-server created a session without returning a sessionId. Update ZCode or restart the app-server and try again.",
          );
        }
        sessionCwds.set(nativeId, cwd);
        await zcodeRequest("session/subscribe", {
          sessionId: nativeId,
          deliveryKind: "desktop-continuous",
        }).catch(() => {});
        await syncWorkspaceRegistry(cwd);
        sendResult(id, { sessionId: toPrefixedId(nativeId) });
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        const res = await zcodeRequest("session/resume", { sessionId: nativeId });
        await zcodeRequest("session/subscribe", {
          sessionId: nativeId,
          deliveryKind: "desktop-continuous",
        }).catch(() => {});
        const cwd =
          res?.session?.workspace?.workspacePath ||
          params.cwd ||
          sessionCwds.get(nativeId) ||
          ".";
        sessionCwds.set(nativeId, cwd);
        await syncWorkspaceRegistry(cwd);
        sendResult(id, { sessionId: toPrefixedId(nativeId), cwd });
        break;
      }
      case "session/prompt": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        const text = (Array.isArray(params.prompt) ? params.prompt : [])
          .map((p) => (typeof p?.text === "string" ? p.text : ""))
          .filter(Boolean)
          .join("\n");
        const cwd = sessionCwds.get(nativeId) || ".";
        await zcodeRequest("session/resume", { sessionId: nativeId }).catch(() => {});
        await zcodeRequest("session/subscribe", {
          sessionId: nativeId,
          deliveryKind: "desktop-continuous",
        }).catch(() => {});
        await syncWorkspaceRegistry(cwd);
        const child = ensureZcodeChild();
        const promptTimeoutMs = resolveTimeoutMs("ZCODE_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS);
        const turnPromise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (!promptWaiters.has(nativeId)) return;
            promptWaiters.delete(nativeId);
            declineSessionPermissions(nativeId);
            if (zcodeChild === child) {
              sendZcodeStopIfRunning(nativeId, child);
            }
            reject(
              new Error(
                `ZCode prompt timed out after ${formatDuration(promptTimeoutMs)}. Check whether ZCode is waiting for input or sign-in, then try again.`,
              ),
            );
          }, promptTimeoutMs);
          promptWaiters.set(nativeId, { resolve, reject, timer, child });
        });
        turnPromise.catch(() => {});
        try {
          await zcodeRequest("session/send", { sessionId: nativeId, content: text });
        } catch (err) {
          const waiter = promptWaiters.get(nativeId);
          if (waiter) {
            promptWaiters.delete(nativeId);
            clearTimeout(waiter.timer);
          }
          throw err;
        }
        const outcome = await turnPromise;
        sendResult(id, outcome);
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
  const hostRl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  hostRl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const pendingPerm = hostPendingPermissions.get(String(msg.id));
      if (pendingPerm !== undefined) {
        hostPendingPermissions.delete(String(msg.id));
        const outcome = msg.result?.outcome || {};
        const optId = String(outcome.optionId || "");
        const allow =
          !msg.error && outcome.outcome === "selected" && !optId.startsWith("reject");
        zcodeRespond(pendingPerm.childReqId, { decision: allow ? "accept" : "decline" }, pendingPerm.child);
      }
      return;
    }
    if (msg.method === "session/cancel") {
      const hasId = msg.id !== undefined;
      const rawSessionId = msg.params?.sessionId;
      if (typeof rawSessionId !== "string" || !rawSessionId.trim()) {
        if (hasId) {
          sendError(msg.id, -32602, "Invalid params: sessionId must be a non-empty string.");
        }
        return;
      }
      const nativeId = toNativeId(rawSessionId.trim());
      if (!nativeId) {
        if (hasId) {
          sendError(msg.id, -32602, "Invalid params: sessionId must be a non-empty string.");
        }
        return;
      }
      const waiter = promptWaiters.get(nativeId);
      const hadActiveTurn = Boolean(waiter);
      if (waiter) {
        promptWaiters.delete(nativeId);
        clearTimeout(waiter.timer);
        waiter.resolve({ stopReason: "cancelled" });
      }
      declineSessionPermissions(nativeId);
      sendZcodeStopIfRunning(nativeId);
      if (hasId) {
        sendResult(msg.id, { cancelled: hadActiveTurn });
      }
      return;
    }
    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  hostRl.on("close", () => {
    void shutdownAdapter(0);
  });

  process.on("SIGTERM", () => {
    void shutdownAdapter(0);
  });

  process.on("SIGINT", () => {
    void shutdownAdapter(0);
  });
}
