import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-dsh-acp";
const PLUGIN_VERSION = "1.0.0";
const SESSION_PREFIX = "dshacp_";
const DEFAULT_PROFILE = "agenthub-acp";
const MAX_TOOL_CALL_CACHE = 500;
const MAX_DISCOVER_PAGES = 50;

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function dshHomeDir() {
  const override = (process.env.DSH_HOME || "").trim();
  return override || path.join(homeDir(), ".dsh");
}

function dshProfileName() {
  return (process.env.DSH_PROFILE || "").trim() || DEFAULT_PROFILE;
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

function isAbsolutePath(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed);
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

function discoverDshBinary() {
  const override = (process.env.DSH_BINARY || "").trim();
  if (override) {
    try {
      return fs.existsSync(override) && fs.statSync(override).isFile() ? override : null;
    } catch {
      return null;
    }
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "dsh"),
    path.join(home, ".local", "bin", "dsh.exe"),
    path.join(home, "AppData", "Roaming", "npm", "dsh.cmd"),
    "/usr/local/bin/dsh",
    "/opt/homebrew/bin/dsh",
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // ignore
    }
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `dsh${ext}`);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

function buildDshAcpArgs() {
  const args = ["--profile", dshProfileName(), "--from-default-profile", "acp"];
  const patch = (process.env.DSH_PATCH || "").trim();
  if (patch) {
    args.push("--patch", patch);
  }
  return args;
}

function buildDshChildEnv() {
  const env = { ...process.env };
  const dshHome = (process.env.DSH_HOME || "").trim();
  if (dshHome) {
    env.DSH_HOME = dshHome;
  }
  return env;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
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
const activeSessions = new Map();
const inFlightPrompts = new Map();
const toolCallCache = new Map();
const cachedUpstreamModels = new Map();

function ingestConfigOptions(configOptions) {
  if (!Array.isArray(configOptions)) return;
  for (const opt of configOptions) {
    if (!opt || typeof opt !== "object") continue;
    if (opt.category !== "model" && opt.id !== "model") continue;
    const choices = Array.isArray(opt.options) ? opt.options : [];
    for (const choice of choices) {
      const id = String(choice?.value || choice?.id || "").trim();
      if (!id) continue;
      cachedUpstreamModels.set(id.toLowerCase(), {
        id,
        name: String(choice?.name || id),
        display_name: String(choice?.name || id),
        description: typeof choice?.description === "string" ? choice.description : undefined,
        upstream_provider: "dsh-acp",
      });
    }
    if (typeof opt.currentValue === "string" && opt.currentValue.trim()) {
      const cur = opt.currentValue.trim();
      if (!cachedUpstreamModels.has(cur.toLowerCase())) {
        cachedUpstreamModels.set(cur.toLowerCase(), {
          id: cur,
          name: cur,
          display_name: cur,
          upstream_provider: "dsh-acp",
        });
      }
    }
  }
}

function listModels() {
  const seen = new Set();
  const models = [];
  const add = (id, displayName, source) => {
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

  for (const m of cachedUpstreamModels.values()) {
    add(m.id, m.display_name, m.upstream_provider);
  }

  const root = dshHomeDir();
  const profile = dshProfileName();
  const configCandidates = [
    path.join(root, "profiles", profile, "config.json"),
    path.join(root, "config.json"),
    path.join(root, "models.json"),
  ];
  for (const cfgPath of configCandidates) {
    const cfg = readJsonSafe(cfgPath);
    if (!cfg || typeof cfg !== "object") continue;
    if (typeof cfg.model === "string") add(cfg.model, cfg.model, "dsh-config");
    if (typeof cfg.default_model === "string") add(cfg.default_model, cfg.default_model, "dsh-config");
    if (typeof cfg.defaultModel === "string") add(cfg.defaultModel, cfg.defaultModel, "dsh-config");
    if (Array.isArray(cfg.models)) {
      for (const item of cfg.models) {
        if (typeof item === "string") add(item, item, "dsh-config");
        else if (item && typeof item === "object") {
          add(item.id || item.name || item.value, item.display_name || item.name || item.id, "dsh-config");
        }
      }
    } else if (cfg.models && typeof cfg.models === "object") {
      for (const [k, v] of Object.entries(cfg.models)) {
        add(k, (v && typeof v === "object" && (v.display_name || v.name)) || k, "dsh-config");
      }
    }
    const providers = cfg.providers || cfg.provider;
    if (providers && typeof providers === "object") {
      for (const [provName, provCfg] of Object.entries(providers)) {
        if (!provCfg || typeof provCfg !== "object") continue;
        if (Array.isArray(provCfg.models)) {
          for (const item of provCfg.models) {
            if (typeof item === "string") add(item, item, provName);
            else if (item && typeof item === "object") {
              add(item.id || item.name, item.display_name || item.name || item.id, provName);
            }
          }
        } else if (provCfg.models && typeof provCfg.models === "object") {
          for (const [k, v] of Object.entries(provCfg.models)) {
            add(k, (v && typeof v === "object" && (v.display_name || v.name)) || k, provName);
          }
        }
      }
    }
  }

  const envModel = (process.env.DSH_MODEL || "").trim();
  if (envModel) {
    add(envModel, envModel, "dsh-env");
  }

  if (models.length === 0 && discoverDshBinary()) {
    add("deepseek-chat", "DeepSeek Chat", "dsh-default");
    add("deepseek-reasoner", "DeepSeek Reasoner", "dsh-default");
  }

  return models;
}

function cacheToolCallMetadata(nativeSessionId, update) {
  if (!update || typeof update !== "object") return;
  const kind = update.sessionUpdate;
  if (kind !== "tool_call" && kind !== "tool_call_update") return;
  const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId.trim() : "";
  if (!toolCallId) return;

  const existing = toolCallCache.get(toolCallId) || {};
  const merged = {
    sessionId: nativeSessionId || existing.sessionId || "",
    title:
      typeof update.title === "string" && update.title.trim()
        ? update.title
        : existing.title,
    kind:
      typeof update.kind === "string" && update.kind.trim()
        ? update.kind
        : existing.kind,
    rawInput:
      update.rawInput !== undefined
        ? update.rawInput
        : existing.rawInput,
  };
  toolCallCache.delete(toolCallId);
  toolCallCache.set(toolCallId, merged);
  while (toolCallCache.size > MAX_TOOL_CALL_CACHE) {
    const oldestKey = toolCallCache.keys().next().value;
    if (oldestKey === undefined) break;
    toolCallCache.delete(oldestKey);
  }
}

function enrichPermissionParams(params) {
  const nextParams = params && typeof params === "object" ? { ...params } : {};
  const nativeSessionId = typeof nextParams.sessionId === "string" ? nextParams.sessionId : "";
  if (nativeSessionId) {
    nextParams.sessionId = toPrefixedId(nativeSessionId);
  }
  const rawToolCall =
    nextParams.toolCall && typeof nextParams.toolCall === "object"
      ? { ...nextParams.toolCall }
      : {};
  const toolCallId =
    typeof rawToolCall.toolCallId === "string" ? rawToolCall.toolCallId.trim() : "";
  const cached = toolCallId ? toolCallCache.get(toolCallId) : null;
  if (cached) {
    if ((!rawToolCall.title || typeof rawToolCall.title !== "string") && cached.title) {
      rawToolCall.title = cached.title;
    }
    if ((!rawToolCall.kind || typeof rawToolCall.kind !== "string") && cached.kind) {
      rawToolCall.kind = cached.kind;
    }
    if (rawToolCall.rawInput === undefined && cached.rawInput !== undefined) {
      rawToolCall.rawInput = cached.rawInput;
    }
  }
  nextParams.toolCall = rawToolCall;
  return nextParams;
}

function resolvePermissionResponse(msg, perm) {
  const options = Array.isArray(perm?.options) ? perm.options : [];
  const rejectOnceOpt = options.find(
    (opt) => opt && (opt.kind === "reject_once" || opt.optionId === "reject-once"),
  );
  const failClosed = () =>
    rejectOnceOpt
      ? { outcome: { outcome: "selected", optionId: String(rejectOnceOpt.optionId) } }
      : { outcome: { outcome: "cancelled" } };

  if (!msg || typeof msg !== "object" || msg.error) {
    return { outcome: { outcome: "cancelled" } };
  }

  const outcome = msg.result?.outcome;
  if (!outcome || typeof outcome !== "object") {
    return failClosed();
  }

  if (outcome.outcome === "cancelled") {
    return { outcome: { outcome: "cancelled" } };
  }

  if (outcome.outcome === "selected" && typeof outcome.optionId === "string") {
    const chosenId = outcome.optionId.trim();
    if (options.length > 0) {
      const matched = options.find((opt) => opt && String(opt.optionId) === chosenId);
      if (
        matched &&
        (matched.kind === "allow_once" ||
          matched.kind === "reject_once" ||
          matched.optionId === "allow-once" ||
          matched.optionId === "reject-once")
      ) {
        return { outcome: { outcome: "selected", optionId: String(matched.optionId) } };
      }
      return failClosed();
    }
    if (chosenId === "allow-once" || chosenId === "reject-once") {
      return { outcome: { outcome: "selected", optionId: chosenId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }

  return failClosed();
}

function ensureDshChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverDshBinary();
  if (!bin) {
    throw new Error("dsh CLI 未找到，请安装 @deepseek-ai/dsh 或设置 DSH_BINARY");
  }
  const spec = resolveSpawnSpec(bin, buildDshAcpArgs());
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "ignore"],
    env: buildDshChildEnv(),
    ...spec.options,
  });
  childProc = proc;
  childInitialized = false;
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
      const p = childPending.get(String(msg.id));
      if (p) {
        childPending.delete(String(msg.id));
        if (msg.error) p.reject(new Error(msg.error.message || "dsh_acp_error"));
        else p.resolve(msg.result ?? null);
      }
      return;
    }
    if (msg.method === "session/update" && msg.params?.sessionId) {
      const nativeSessionId = String(msg.params.sessionId);
      cacheToolCallMetadata(nativeSessionId, msg.params.update);
      msg.params.sessionId = toPrefixedId(nativeSessionId);
      writeOut(msg);
      return;
    }
    if (msg.method === "session/request_permission") {
      const hostReqId = `dshperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const nativeSessionId =
        typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "";
      const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
      hostPermissions.set(hostReqId, {
        childReqId: msg.id,
        options,
        sessionId: nativeSessionId,
      });
      const enrichedParams = enrichPermissionParams(msg.params);
      writeOut({ ...msg, id: hostReqId, params: enrichedParams });
    }
  });

  proc.on("exit", () => {
    for (const [, p] of childPending.entries()) {
      p.reject(new Error("dsh_acp_exited"));
    }
    childPending.clear();
    hostPermissions.clear();
    activeSessions.clear();
    if (childProc === proc) {
      childProc = null;
      childInitialized = false;
      childInitPromise = null;
    }
  });

  return proc;
}

function childRequest(method, params) {
  const proc = ensureDshChild();
  const id = childNextId++;
  return new Promise((resolve, reject) => {
    childPending.set(String(id), { resolve, reject });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function ensureChildInit() {
  const proc = ensureDshChild();
  if (childInitialized) return;
  if (childInitPromise) {
    return childInitPromise;
  }
  const initPromise = childRequest("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "AgentHub", version: "2.8.0" },
    clientCapabilities: {},
  })
    .then((initRes) => {
      if (childProc !== proc) {
        throw new Error("dsh_acp_exited");
      }
      ingestConfigOptions(initRes?.configOptions);
      childInitialized = true;
    })
    .catch((err) => {
      if (childProc === proc) {
        childInitialized = false;
      }
      throw err;
    })
    .finally(() => {
      if (childInitPromise === initPromise) {
        childInitPromise = null;
      }
    });
  childInitPromise = initPromise;
  return initPromise;
}

function findConfigOptionId(configOptions, category, fallbackIds) {
  if (Array.isArray(configOptions)) {
    const byCategory = configOptions.find((o) => o && o.category === category && typeof o.id === "string");
    if (byCategory) return byCategory.id;
    for (const fid of fallbackIds) {
      const byId = configOptions.find((o) => o && o.id === fid);
      if (byId) return byId.id;
    }
  }
  return fallbackIds[0];
}

async function applyMetaConfigOptions(nativeSessionId, meta, shouldAbort = null) {
  if (!meta || typeof meta !== "object") return;
  const state = activeSessions.get(nativeSessionId) || {
    cwd: "",
    configOptions: null,
    model: null,
    effort: null,
  };

  if (typeof meta.model === "string" && meta.model.trim()) {
    const modelVal = meta.model.trim();
    if (modelVal !== state.model) {
      const configId = findConfigOptionId(state.configOptions, "model", ["model"]);
      const res = await childRequest("session/set_config_option", {
        sessionId: nativeSessionId,
        configId,
        value: modelVal,
      });
      state.model = modelVal;
      if (Array.isArray(res?.configOptions)) {
        state.configOptions = res.configOptions;
        ingestConfigOptions(res.configOptions);
      }
      activeSessions.set(nativeSessionId, state);
    }
  }

  if (shouldAbort && shouldAbort()) {
    return;
  }

  if (typeof meta.effort === "string" && meta.effort.trim()) {
    const effortVal = meta.effort.trim();
    if (effortVal !== state.effort) {
      const configId = findConfigOptionId(state.configOptions, "thought_level", [
        "reasoning_effort",
        "effort",
      ]);
      const res = await childRequest("session/set_config_option", {
        sessionId: nativeSessionId,
        configId,
        value: effortVal,
      });
      state.effort = effortVal;
      if (Array.isArray(res?.configOptions)) {
        state.configOptions = res.configOptions;
        ingestConfigOptions(res.configOptions);
      }
    }
  }

  activeSessions.set(nativeSessionId, state);
}

function parseTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.floor(raw) : Math.floor(raw * 1000);
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

async function discoverSessions() {
  if (!discoverDshBinary()) return [];
  await ensureChildInit();

  const sessions = [];
  const seenIds = new Set();
  const seenCursors = new Set();
  let cursor = null;

  for (let page = 0; page < MAX_DISCOVER_PAGES; page += 1) {
    const reqParams = cursor ? { cursor } : {};
    const res = await childRequest("session/list", reqParams);
    const items = Array.isArray(res?.sessions) ? res.sessions : [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const nativeId = String(item.sessionId || item.id || "").trim();
      if (!isValidNativeSessionId(nativeId) || seenIds.has(nativeId)) continue;
      seenIds.add(nativeId);
      const lastMs =
        parseTimestampMs(item.updatedAt) ||
        parseTimestampMs(item.updated_at) ||
        parseTimestampMs(item.lastActivityAt) ||
        parseTimestampMs(item.last_activity_at_ms);
      sessions.push({
        id: toPrefixedId(nativeId),
        cwd: typeof item.cwd === "string" ? item.cwd : "",
        title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : null,
        model: typeof item.model === "string" && item.model.trim() ? item.model.trim() : null,
        last_activity_at_ms: lastMs,
        resumable: true,
        status: { type: "idle" },
      });
    }
    const nextCursor =
      typeof res?.nextCursor === "string" && res.nextCursor.trim()
        ? res.nextCursor.trim()
        : typeof res?.next_cursor === "string" && res.next_cursor.trim()
          ? res.next_cursor.trim()
          : null;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return sessions.sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0));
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
            models: true,
            history: false,
            approvals: true,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const bin = discoverDshBinary();
        let version = null;
        if (bin) {
          const probeSpec = resolveSpawnSpec(bin, ["--version"]);
          const out = spawnSync(probeSpec.command, probeSpec.args, {
            encoding: "utf8",
            timeout: 2500,
            env: buildDshChildEnv(),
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
          error: bin ? null : "dsh CLI 未找到，请安装 @deepseek-ai/dsh 或设置 DSH_BINARY",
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
        sendResult(id, { items: [] });
        break;
      }
      case "session/new": {
        await ensureChildInit();
        const cwd = typeof params.cwd === "string" ? params.cwd.trim() : "";
        const upstreamParams = {
          cwd,
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/new", upstreamParams);
        const nativeId = String(res?.sessionId || "").trim();
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32000, "Upstream session/new returned invalid sessionId");
          break;
        }
        ingestConfigOptions(res?.configOptions);
        activeSessions.set(nativeId, {
          cwd,
          configOptions: Array.isArray(res?.configOptions) ? res.configOptions : null,
          model: null,
          effort: null,
        });
        if (params._meta) {
          await applyMetaConfigOptions(nativeId, params._meta);
        }
        const updatedState = activeSessions.get(nativeId);
        sendResult(id, {
          ...(res || {}),
          ...(updatedState?.configOptions ? { configOptions: updatedState.configOptions } : {}),
          sessionId: toPrefixedId(nativeId),
        });
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const cwd = typeof params.cwd === "string" ? params.cwd.trim() : "";
        if (cwd && !isAbsolutePath(cwd)) {
          sendError(id, -32602, "session/load requires an absolute cwd");
          break;
        }
        if (activeSessions.has(nativeId)) {
          const existing = activeSessions.get(nativeId);
          sendResult(id, {
            sessionId: toPrefixedId(nativeId),
            ...(existing?.configOptions ? { configOptions: existing.configOptions } : {}),
          });
          break;
        }
        if (!isAbsolutePath(cwd)) {
          sendError(id, -32602, "session/load requires an absolute cwd");
          break;
        }
        await ensureChildInit();
        const res = await childRequest("session/resume", {
          sessionId: nativeId,
          cwd,
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        });
        ingestConfigOptions(res?.configOptions);
        activeSessions.set(nativeId, {
          cwd,
          configOptions: Array.isArray(res?.configOptions) ? res.configOptions : null,
          model: null,
          effort: null,
        });
        sendResult(id, {
          ...(res || {}),
          sessionId: toPrefixedId(nativeId),
        });
        break;
      }
      case "session/prompt": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        let turns = inFlightPrompts.get(nativeId);
        if (!turns) {
          turns = new Set();
          inFlightPrompts.set(nativeId, turns);
        }
        const turn = { cancelled: false, dispatched: false };
        turns.add(turn);
        try {
          await ensureChildInit();
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          if (params._meta) {
            await applyMetaConfigOptions(nativeId, params._meta, () => turn.cancelled);
          }
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          turn.dispatched = true;
          const upstreamParams = {
            sessionId: nativeId,
            prompt: params.prompt,
          };
          const res = await childRequest("session/prompt", upstreamParams);
          sendResult(id, res);
        } finally {
          const currentTurns = inFlightPrompts.get(nativeId);
          if (currentTurns) {
            currentTurns.delete(turn);
            if (currentTurns.size === 0) {
              inFlightPrompts.delete(nativeId);
            }
          }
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
      const key = String(msg.id);
      const perm = hostPermissions.get(key);
      if (perm !== undefined) {
        hostPermissions.delete(key);
        if (childProc && !childProc.killed && childProc.exitCode === null) {
          const safeResult = resolvePermissionResponse(msg, perm);
          childProc.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", id: perm.childReqId, result: safeResult }) + "\n",
          );
        }
      }
      return;
    }
    if (msg.method === "session/cancel") {
      const nativeId = toNativeId(String(msg.params?.sessionId || ""));
      if (isValidNativeSessionId(nativeId)) {
        const turns = inFlightPrompts.get(nativeId);
        if (turns) {
          for (const turn of turns) {
            turn.cancelled = true;
          }
        }
        if (childProc && !childProc.killed && childProc.exitCode === null) {
          childProc.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/cancel",
              params: { sessionId: nativeId },
            }) + "\n",
          );
        }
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
