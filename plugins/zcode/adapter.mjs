import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-zcode-acp";
const PLUGIN_VERSION = "1.0.0";
const REQUEST_TIMEOUT_MS = 30_000;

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

function resolveNodeExecutable() {
  const override = (process.env.NODE_BINARY || "").trim();
  if (override && fs.existsSync(override)) return override;
  return process.execPath || "node";
}

function resolveZcodeAppServerScript() {
  const override = (process.env.ZCODE_APP_SERVER_PATH || "").trim();
  if (override) {
    return fs.existsSync(override) && fs.statSync(override).isFile() ? override : null;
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
      return candidate;
    }
  }
  return null;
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

    const hasServer = Boolean(resolveZcodeAppServerScript());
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
const zcodePending = new Map();
const promptWaiters = new Map();
const hostPendingPermissions = new Map();
const sessionCwds = new Map();

function ensureZcodeChild() {
  if (zcodeChild && !zcodeChild.killed && zcodeChild.exitCode === null) {
    return zcodeChild;
  }
  const script = resolveZcodeAppServerScript();
  if (!script) {
    throw new Error("zcode_not_available");
  }
  const child = spawn(resolveNodeExecutable(), [script, "app-server"], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  zcodeChild = child;
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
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
      const pending = zcodePending.get(String(msg.id));
      if (pending) {
        zcodePending.delete(String(msg.id));
        clearTimeout(pending.timer);
        if (msg.error) {
          pending.reject(new Error(msg.error.message || "zcode_protocol_error"));
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }
    handleZcodeInbound(msg);
  });
  child.on("exit", () => {
    for (const [, p] of zcodePending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error("zcode_process_exited"));
    }
    zcodePending.clear();
    for (const [, w] of promptWaiters.entries()) {
      clearTimeout(w.timer);
      w.reject(new Error("zcode_process_exited"));
    }
    promptWaiters.clear();
    if (zcodeChild === child) zcodeChild = null;
  });
  return child;
}

function zcodeRequest(method, params) {
  const child = ensureZcodeChild();
  const id = String(zcodeNextId++);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      zcodePending.delete(id);
      reject(new Error(`zcode_timeout: ${method}`));
    }, REQUEST_TIMEOUT_MS);
    zcodePending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ method, id, params }) + "\n");
  });
}

function zcodeRespond(id, result) {
  if (!zcodeChild || zcodeChild.killed) return;
  zcodeChild.stdin.write(JSON.stringify({ id, result }) + "\n");
}

function handleZcodeInbound(msg) {
  const method = msg.method;
  if (method === "session/requestRuntimePreferences") {
    zcodeRespond(msg.id, {
      nativeSearchEnhancementsEnabled: false,
      memoryEnabled: false,
      askUserQuestionAutoResolutionEnabled: true,
      modelContextBudgetStrategy: "legacy",
    });
    return;
  }
  if (method === "interaction/requestOfficialMcpAuthHeaders") {
    zcodeRespond(msg.id, { ok: false, reason: "official_auth_unavailable" });
    return;
  }
  if (method === "interaction/requestPermission") {
    const params = msg.params || {};
    const nativeSid = String(params.sessionId || "");
    const hostReqId = `zperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    hostPendingPermissions.set(hostReqId, msg.id);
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
      const delta = String(payload.delta || "");
      if (delta) {
        sendUpdate(nativeSid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta },
        });
      }
    } else if (eventType === "reasoning.streaming") {
      const delta = String(payload.delta || "");
      if (delta) {
        sendUpdate(nativeSid, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: delta },
        });
      }
    } else if (eventType === "tool.started" || eventType === "tool.call") {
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
      if (waiter) {
        promptWaiters.delete(nativeSid);
        clearTimeout(waiter.timer);
        waiter.resolve({ stopReason: "end_turn" });
      }
    } else if (eventType === "turn.failed") {
      const errMsg = String(payload.message || payload.error || "ZCode session failed");
      const waiter = promptWaiters.get(nativeSid);
      if (waiter) {
        promptWaiters.delete(nativeSid);
        clearTimeout(waiter.timer);
        waiter.reject(new Error(errMsg));
      }
    }
  } else if (method === "state.updated") {
    const nativeSid = String(msg.params?.sessionId || "");
    const status = msg.params?.patch?.status;
    if (status === "idle") {
      const waiter = promptWaiters.get(nativeSid);
      if (waiter) {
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
        const script = resolveZcodeAppServerScript();
        const dbPath = discoverZcodeDatabase();
        sendResult(id, {
          available: Boolean(script),
          binary_path: script || dbPath || null,
          version: script ? "app-server" : null,
          error: script ? null : "zcode.cjs 未在本机常见安装路径找到",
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
        if (!nativeId) throw new Error("zcode_missing_session_id");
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
        const turnPromise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            promptWaiters.delete(nativeId);
            reject(new Error("zcode_prompt_timeout"));
          }, 600_000);
          promptWaiters.set(nativeId, { resolve, reject, timer });
        });
        await zcodeRequest("session/send", { sessionId: nativeId, content: text });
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
      const childReqId = hostPendingPermissions.get(String(msg.id));
      if (childReqId !== undefined) {
        hostPendingPermissions.delete(String(msg.id));
        const outcome = msg.result?.outcome || {};
        const optId = String(outcome.optionId || "");
        const allow =
          outcome.outcome === "selected" && !optId.startsWith("reject");
        zcodeRespond(childReqId, { decision: allow ? "accept" : "decline" });
      }
      return;
    }
    if (msg.method === "session/cancel") {
      const nativeId = toNativeId(String(msg.params?.sessionId || ""));
      const waiter = promptWaiters.get(nativeId);
      if (waiter) {
        promptWaiters.delete(nativeId);
        clearTimeout(waiter.timer);
        waiter.resolve({ stopReason: "cancelled" });
      }
      zcodeRequest("session/stop", { sessionId: nativeId }).catch(() => {});
      return;
    }
    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  hostRl.on("close", () => {
    if (zcodeChild && !zcodeChild.killed) {
      try {
        zcodeChild.kill();
      } catch {
        // ignore
      }
    }
    process.exit(0);
  });
}
