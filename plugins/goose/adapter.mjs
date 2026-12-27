import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-goose-acp";
const PLUGIN_VERSION = "1.0.0";
const SESSION_PREFIX = "goose_";
const META_RPC_TIMEOUT_MS = 4500;
const DEFAULT_CANCEL_CONVERGE_MS = 500;

function homeDir(env = process.env) {
  return env.USERPROFILE || env.HOME || os.homedir();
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
  if (typeof nativeId !== "string") return false;
  const trimmed = nativeId.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (trimmed === "." || trimmed === "..") return false;
  return !/[\r\n\0]/.test(trimmed);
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

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function discoverGooseBinary(env = process.env, platform = process.platform) {
  const override = (env.GOOSE_BINARY || "").trim();
  if (override) {
    return isRegularFile(override) ? override : null;
  }

  const home = homeDir(env);
  const candidates = [
    path.join(home, ".local", "bin", "goose"),
    path.join(home, ".local", "bin", "goose.exe"),
    path.join(home, ".local", "bin", "goose-acp"),
    path.join(home, ".local", "bin", "goose-acp.exe"),
    path.join(home, ".cargo", "bin", "goose"),
    path.join(home, ".cargo", "bin", "goose.exe"),
    path.join(home, ".cargo", "bin", "goose-acp"),
    path.join(home, ".cargo", "bin", "goose-acp.exe"),
    path.join(home, "AppData", "Roaming", "npm", "goose.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "goose-acp.cmd"),
  ];
  for (const c of candidates) {
    if (isRegularFile(c)) return c;
  }

  const pathEnv = (env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const names = ["goose", "goose-acp"];
  for (const name of names) {
    for (const dir of pathEnv) {
      for (const ext of exts) {
        const full = path.join(dir, `${name}${ext}`);
        if (isRegularFile(full)) return full;
      }
    }
  }
  return null;
}

function getAcpSpawnArgs(bin) {
  const base = path.basename(bin || "");
  if (/^goose-acp(?:\.(?:exe|cmd|bat))?$/i.test(base)) {
    return [];
  }
  return ["acp"];
}

export function resolveEnabledExtensions(env = process.env) {
  const raw = String(env.GOOSE_ACP_ENABLED_EXTENSIONS || "").trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function getCancelConvergeMs(env = process.env) {
  const parsed = Number(env.GOOSE_ACP_CANCEL_TIMEOUT_MS);
  if (Number.isFinite(parsed) && parsed >= 20 && parsed <= 5000) {
    return parsed;
  }
  return DEFAULT_CANCEL_CONVERGE_MS;
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value) : Math.floor(value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          if (typeof item.text === "string") return item.text;
          if (item.content && typeof item.content.text === "string") return item.content.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (content.content) return extractTextFromContent(content.content);
  }
  return "";
}

function extractModelsFromSessionResult(res) {
  const seen = new Set();
  const models = [];
  const add = (id, name, provider = "goose-acp") => {
    const cleanId = String(id || "").trim();
    if (!cleanId || seen.has(cleanId.toLowerCase())) return;
    seen.add(cleanId.toLowerCase());
    const cleanName = String(name || cleanId).trim() || cleanId;
    models.push({
      id: cleanId,
      name: cleanName,
      display_name: cleanName,
      upstream_provider: provider,
    });
  };

  if (Array.isArray(res?.configOptions)) {
    for (const opt of res.configOptions) {
      if (!opt || typeof opt !== "object") continue;
      const isModelOpt =
        opt.id === "model" ||
        opt.category === "model" ||
        String(opt.name || "").toLowerCase() === "model";
      if (!isModelOpt) continue;
      if (Array.isArray(opt.options)) {
        for (const choice of opt.options) {
          if (typeof choice === "string") {
            add(choice, choice);
          } else if (choice && typeof choice === "object") {
            if (Array.isArray(choice.options)) {
              for (const sub of choice.options) {
                add(sub?.value ?? sub?.id, sub?.name ?? sub?.label ?? sub?.value ?? sub?.id);
              }
            } else {
              add(choice.value ?? choice.id, choice.name ?? choice.label ?? choice.value ?? choice.id);
            }
          }
        }
      }
      if (opt.currentValue) {
        add(opt.currentValue, opt.currentValue);
      }
    }
  }

  if (Array.isArray(res?.models?.availableModels)) {
    for (const m of res.models.availableModels) {
      if (typeof m === "string") add(m, m);
      else if (m && typeof m === "object") {
        add(m.modelId ?? m.id, m.name ?? m.displayName ?? m.modelId ?? m.id);
      }
    }
  }
  if (res?.models?.currentModelId) {
    add(res.models.currentModelId, res.models.currentModelId);
  }

  const envModel = String(process.env.GOOSE_MODEL || "").trim();
  if (envModel) {
    add(envModel, envModel, "goose-env");
  }

  return models;
}

function updatesToHistoryItems(updates) {
  const items = [];
  let idx = 0;
  const toolIndexById = new Map();

  const appendTextItem = (type, text) => {
    if (!text) return;
    const prev = items[items.length - 1];
    if (prev && prev.type === type) {
      prev.text += text;
      return;
    }
    idx += 1;
    items.push({ id: `goose_hist_${idx}`, type, text });
  };

  for (const update of updates) {
    if (!update || typeof update !== "object") continue;
    const kind = update.sessionUpdate || update.type || "";
    if (kind === "user_message_chunk") {
      appendTextItem("userMessage", extractTextFromContent(update.content));
    } else if (kind === "agent_message_chunk") {
      appendTextItem("agentMessage", extractTextFromContent(update.content));
    } else if (kind === "agent_thought_chunk") {
      appendTextItem("thinking", extractTextFromContent(update.content));
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = String(update.toolCallId || update.id || "");
      const command = String(update.title || update.name || "tool");
      const output = extractTextFromContent(update.content ?? update.rawOutput ?? "");
      const status = String(update.status || (kind === "tool_call_update" ? "completed" : "running"));
      if (callId && toolIndexById.has(callId)) {
        const existing = items[toolIndexById.get(callId)];
        if (update.title || update.name) existing.command = command;
        if (output) existing.output = existing.output ? `${existing.output}\n${output}` : output;
        if (update.status) existing.status = status;
      } else {
        idx += 1;
        const item = {
          id: `goose_hist_${idx}`,
          type: "commandExecution",
          command,
          output,
          status,
        };
        if (callId) toolIndexById.set(callId, items.length);
        items.push(item);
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
let childInitialized = false;
let childInitPromise = null;
let childNextId = 1;
let permSeq = 0;
let cachedModels = null;

function mergeCachedModels(models) {
  if (!Array.isArray(models) || models.length === 0) return;
  if (!Array.isArray(cachedModels) || cachedModels.length === 0) {
    cachedModels = models.slice();
    return;
  }
  const seen = new Set(cachedModels.map((m) => String(m.id || "").toLowerCase()));
  for (const m of models) {
    const key = String(m?.id || "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    cachedModels.push(m);
  }
}

const childPending = new Map();
const pendingPermissions = new Map();
const activePrompts = new Map();
const historyCollectors = new Map();
const historyInFlight = new Map();
const sessionChains = new Map();

function writeToChild(msg) {
  if (!childProc || childProc.killed || childProc.exitCode !== null || !childProc.stdin.writable) {
    return false;
  }
  try {
    childProc.stdin.write(JSON.stringify(msg) + "\n");
    return true;
  } catch {
    return false;
  }
}

function cancelPendingPermissionsForSession(nativeSessionId) {
  for (const [hostReqId, entry] of Array.from(pendingPermissions.entries())) {
    if (nativeSessionId !== null && entry.nativeSessionId !== nativeSessionId) {
      continue;
    }
    pendingPermissions.delete(hostReqId);
    writeToChild({
      jsonrpc: "2.0",
      id: entry.childReqId,
      result: { outcome: { outcome: "cancelled" } },
    });
  }
}

function handleChildExit(reason) {
  const err = new Error(reason || "goose acp process exited unexpectedly");

  for (const [, p] of childPending.entries()) {
    if (p.timer) clearTimeout(p.timer);
    p.reject(err);
  }
  childPending.clear();

  pendingPermissions.clear();

  for (const [nativeSessionId, promptState] of Array.from(activePrompts.entries())) {
    if (promptState.cancelTimer) clearTimeout(promptState.cancelTimer);
    activePrompts.delete(nativeSessionId);
    if (!promptState.settled) {
      promptState.settled = true;
      if (promptState.cancelling) {
        sendResult(promptState.hostReqId, { stopReason: "cancelled" });
      } else {
        sendError(promptState.hostReqId, -32000, err.message);
      }
    }
    promptState.finish?.();
  }

  childProc = null;
  childInitialized = false;
  childInitPromise = null;
}

function ensureGooseChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverGooseBinary();
  if (!bin) {
    throw new Error("goose CLI not found in GOOSE_BINARY, PATH, ~/.local/bin, or ~/.cargo/bin");
  }
  const spawnArgs = getAcpSpawnArgs(bin);
  const spec = resolveSpawnSpec(bin, spawnArgs);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "ignore"],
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
      const key = String(msg.id);
      const pending = childPending.get(key);
      if (pending) {
        childPending.delete(key);
        if (pending.timer) clearTimeout(pending.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || "goose_acp_error");
          err.code = typeof msg.error.code === "number" ? msg.error.code : -32000;
          pending.reject(err);
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }

    if (msg.method === "session/update" && msg.params?.sessionId) {
      const nativeId = toNativeId(String(msg.params.sessionId));
      const collector = historyCollectors.get(nativeId);
      if (collector) {
        if (msg.params.update && typeof msg.params.update === "object") {
          collector.push(msg.params.update);
        }
        return;
      }
      writeOut({
        ...msg,
        params: {
          ...msg.params,
          sessionId: toPrefixedId(nativeId),
        },
      });
      return;
    }

    if (msg.method === "session/request_permission") {
      const nativeId = toNativeId(String(msg.params?.sessionId || ""));
      const promptState = activePrompts.get(nativeId);
      if (promptState?.cancelling) {
        writeToChild({
          jsonrpc: "2.0",
          id: msg.id,
          result: { outcome: { outcome: "cancelled" } },
        });
        return;
      }
      permSeq += 1;
      const hostReqId = `gooseperm_${Date.now()}_${permSeq}`;
      pendingPermissions.set(hostReqId, {
        childReqId: msg.id,
        nativeSessionId: nativeId,
      });
      const forwardedParams = msg.params ? { ...msg.params } : {};
      if (forwardedParams.sessionId) {
        forwardedParams.sessionId = toPrefixedId(nativeId);
      }
      writeOut({
        jsonrpc: "2.0",
        id: hostReqId,
        method: "session/request_permission",
        params: forwardedParams,
      });
    }
  });

  proc.on("error", (err) => {
    if (childProc === proc) {
      handleChildExit(`goose acp spawn error: ${err.message}`);
    }
  });

  proc.on("exit", (code, signal) => {
    if (childProc === proc) {
      const detail = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      handleChildExit(`goose acp exited (${detail})`);
    }
  });

  return proc;
}

function childRequest(method, params, timeoutMs = 0) {
  const proc = ensureGooseChild();
  const id = childNextId++;
  const key = String(id);
  return new Promise((resolve, reject) => {
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (childPending.has(key)) {
          childPending.delete(key);
          reject(new Error(`goose acp request timed out: ${method}`));
        }
      }, timeoutMs);
    }
    childPending.set(key, { resolve, reject, timer });
    const ok = writeToChild({ jsonrpc: "2.0", id, method, params });
    if (!ok) {
      childPending.delete(key);
      if (timer) clearTimeout(timer);
      reject(new Error("goose acp stdin is not writable"));
    }
  });
}

async function ensureChildInit(timeoutMs = META_RPC_TIMEOUT_MS) {
  ensureGooseChild();
  if (childInitialized) return;
  if (childInitPromise) return childInitPromise;
  childInitPromise = (async () => {
    await childRequest(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: { name: "AgentHub", version: "2.8.0" },
        clientCapabilities: {},
      },
      timeoutMs,
    );
    childInitialized = true;
  })();
  try {
    await childInitPromise;
  } finally {
    childInitPromise = null;
  }
}

function handleSessionCancel(params = {}, requestId = undefined) {
  const nativeId = toNativeId(String(params.sessionId || ""));
  cancelPendingPermissionsForSession(nativeId || null);

  const promptState = nativeId ? activePrompts.get(nativeId) : null;
  const shouldForwardCancel =
    Boolean(nativeId) &&
    childProc &&
    !childProc.killed &&
    childProc.exitCode === null &&
    !historyCollectors.has(nativeId);
  if (shouldForwardCancel) {
    writeToChild({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { ...params, sessionId: nativeId },
    });
  }

  if (promptState && !promptState.settled) {
    promptState.cancelling = true;
    promptState.onCancel?.();
    if (!promptState.cancelTimer) {
      promptState.cancelTimer = setTimeout(() => {
        if (promptState.settled) return;
        promptState.settled = true;
        if (promptState.childReqKey) {
          const pending = childPending.get(promptState.childReqKey);
          if (pending?.timer) clearTimeout(pending.timer);
          childPending.delete(promptState.childReqKey);
        }
        if (activePrompts.get(nativeId) === promptState) {
          activePrompts.delete(nativeId);
        }
        cancelPendingPermissionsForSession(nativeId);
        sendResult(promptState.hostReqId, { stopReason: "cancelled" });
        promptState.finish?.();
      }, getCancelConvergeMs());
    }
  }

  if (requestId !== undefined) {
    sendResult(requestId, {});
  }
}

async function discoverSessions(params = {}) {
  if (!discoverGooseBinary()) return [];
  try {
    await ensureChildInit(META_RPC_TIMEOUT_MS);
    const listParams = params.cwd ? { cwd: String(params.cwd) } : {};
    const res = await childRequest("session/list", listParams, META_RPC_TIMEOUT_MS);
    const rawSessions = Array.isArray(res?.sessions) ? res.sessions : [];
    const sessions = [];
    for (const s of rawSessions) {
      if (!s || typeof s !== "object") continue;
      const rawId = String(s.sessionId || s.id || "").trim();
      if (!rawId) continue;
      const nativeId = toNativeId(rawId);
      const title =
        typeof s.title === "string" && s.title.trim() ? s.title.trim().slice(0, 160) : null;
      const lastMs =
        parseTimestampMs(s.updatedAt) ||
        parseTimestampMs(s.updated_at) ||
        parseTimestampMs(s.last_activity_at_ms);
      sessions.push({
        id: toPrefixedId(nativeId),
        cwd: String(s.cwd || "."),
        title,
        model: s.model || s._meta?.model || null,
        last_activity_at_ms: lastMs,
        resumable: true,
        status: { type: activePrompts.has(nativeId) ? "running" : "idle" },
      });
    }
    sessions.sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0));
    return sessions;
  } catch {
    return [];
  }
}

async function loadHistory(params = {}) {
  const nativeId = toNativeId(String(params.sessionId || ""));
  if (!isValidNativeSessionId(nativeId) || !discoverGooseBinary()) {
    return [];
  }
  const cwd = String(params.cwd || process.cwd());
  const existing = historyInFlight.get(nativeId);
  if (existing && existing.cwd === cwd) {
    return existing.promise;
  }

  const deadline = Date.now() + META_RPC_TIMEOUT_MS;
  const prev = sessionChains.get(nativeId) || Promise.resolve();
  let aborted = false;
  let waitTimer = null;

  let resolveResult;
  const resultPromise = new Promise((resolve) => {
    resolveResult = resolve;
  });

  const entry = { cwd, promise: resultPromise };
  historyInFlight.set(nativeId, entry);

  const chainPromise = prev
    .catch(() => {})
    .then(async () => {
      if (waitTimer) {
        clearTimeout(waitTimer);
        waitTimer = null;
      }
      if (aborted) return;
      const remainingForInit = deadline - Date.now();
      if (remainingForInit <= 0) {
        resolveResult([]);
        return;
      }
      const updates = [];
      historyCollectors.set(nativeId, updates);
      try {
        await ensureChildInit(remainingForInit);
        const remainingForLoad = deadline - Date.now();
        if (remainingForLoad <= 0) {
          resolveResult([]);
          return;
        }
        const res = await childRequest(
          "session/load",
          {
            sessionId: nativeId,
            cwd,
            mcpServers: [],
          },
          remainingForLoad,
        );
        mergeCachedModels(extractModelsFromSessionResult(res));
        resolveResult(updatesToHistoryItems(updates));
      } catch {
        resolveResult([]);
      } finally {
        if (historyCollectors.get(nativeId) === updates) {
          historyCollectors.delete(nativeId);
        }
      }
    })
    .finally(() => {
      if (historyInFlight.get(nativeId) === entry) {
        historyInFlight.delete(nativeId);
      }
      if (sessionChains.get(nativeId) === chainPromise) {
        sessionChains.delete(nativeId);
      }
    });

  waitTimer = setTimeout(() => {
    aborted = true;
    waitTimer = null;
    if (historyInFlight.get(nativeId) === entry) {
      historyInFlight.delete(nativeId);
    }
    resolveResult([]);
  }, META_RPC_TIMEOUT_MS);

  sessionChains.set(nativeId, chainPromise);
  return resultPromise;
}

async function listModels(params = {}) {
  if (!discoverGooseBinary()) {
    return [];
  }
  if (Array.isArray(cachedModels) && cachedModels.length > 0) {
    return cachedModels;
  }
  try {
    await ensureChildInit(META_RPC_TIMEOUT_MS);
    const enabledExtensions = resolveEnabledExtensions();
    const res = await childRequest(
      "session/new",
      {
        cwd: String(params.cwd || process.cwd()),
        mcpServers: [],
        _meta: { enabledExtensions },
      },
      META_RPC_TIMEOUT_MS,
    );
    const models = extractModelsFromSessionResult(res);
    mergeCachedModels(models);
    return cachedModels || models;
  } catch {
    return [];
  }
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        const protocolVersion =
          requested === 1 || requested === "1.0" || typeof requested === "string"
            ? requested
            : 1;
        sendResult(id, {
          protocolVersion,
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
        const bin = discoverGooseBinary();
        let version = null;
        if (bin) {
          try {
            const probeSpec = resolveSpawnSpec(bin, ["--version"]);
            const out = spawnSync(probeSpec.command, probeSpec.args, {
              encoding: "utf8",
              timeout: 2500,
              ...probeSpec.options,
            });
            if (out.status === 0) {
              const firstLine = (out.stdout || "")
                .split(/\r?\n/)
                .map((l) => l.trim())
                .find(Boolean);
              version = firstLine ? firstLine.slice(0, 80) : null;
            }
          } catch {
            version = null;
          }
        }
        sendResult(id, {
          available: Boolean(bin),
          binary_path: bin,
          version,
          error: bin
            ? null
            : "goose CLI not found in GOOSE_BINARY, PATH, ~/.local/bin, or ~/.cargo/bin",
        });
        break;
      }

      case "agenthub/discover": {
        const sessions = await discoverSessions(params);
        sendResult(id, { sessions });
        break;
      }

      case "agenthub/models": {
        const models = await listModels(params);
        sendResult(id, { models });
        break;
      }

      case "agenthub/history": {
        const items = await loadHistory(params);
        sendResult(id, { items });
        break;
      }

      case "session/new": {
        await ensureChildInit();
        const enabledExtensions = resolveEnabledExtensions();
        const optInConfigured = enabledExtensions.length > 0;
        const baseMeta =
          params._meta && typeof params._meta === "object" ? { ...params._meta } : {};
        const nextParams = {
          ...params,
          cwd: String(params.cwd || process.cwd()),
          mcpServers:
            optInConfigured && Array.isArray(params.mcpServers) ? params.mcpServers : [],
          _meta: {
            ...baseMeta,
            enabledExtensions,
          },
        };
        const res = await childRequest("session/new", nextParams);
        mergeCachedModels(extractModelsFromSessionResult(res));
        const sid = res?.sessionId ? toPrefixedId(String(res.sessionId)) : "";
        sendResult(id, { ...(res || {}), sessionId: sid });
        break;
      }

      case "session/load": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          return;
        }
        await ensureChildInit();
        const nextParams = {
          ...params,
          sessionId: nativeId,
          cwd: String(params.cwd || process.cwd()),
          mcpServers: [],
        };
        const res = await childRequest("session/load", nextParams);
        mergeCachedModels(extractModelsFromSessionResult(res));
        sendResult(id, { ...(res || {}), sessionId: toPrefixedId(nativeId) });
        break;
      }

      case "session/prompt": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          return;
        }
        if (activePrompts.has(nativeId)) {
          sendError(id, -32000, "Session already has an active prompt");
          return;
        }
        let resolveCancelWait;
        const cancelWaitPromise = new Promise((resolve) => {
          resolveCancelWait = resolve;
        });
        let resolveDone;
        const donePromise = new Promise((resolve) => {
          resolveDone = resolve;
        });
        const promptState = {
          hostReqId: id,
          childReqKey: null,
          cancelling: false,
          settled: false,
          cancelTimer: null,
          onCancel: () => resolveCancelWait(),
          finish: () => resolveDone(),
        };
        activePrompts.set(nativeId, promptState);
        historyInFlight.delete(nativeId);

        const prev = sessionChains.get(nativeId) || Promise.resolve();
        const promptChainPromise = prev
          .catch(() => {})
          .then(() => donePromise)
          .finally(() => {
            if (sessionChains.get(nativeId) === promptChainPromise) {
              sessionChains.delete(nativeId);
            }
          });
        sessionChains.set(nativeId, promptChainPromise);

        try {
          await Promise.race([prev.catch(() => {}), cancelWaitPromise]);
          if (promptState.settled) {
            return;
          }
          if (promptState.cancelling) {
            if (promptState.cancelTimer) clearTimeout(promptState.cancelTimer);
            if (activePrompts.get(nativeId) === promptState) {
              activePrompts.delete(nativeId);
            }
            promptState.settled = true;
            sendResult(id, { stopReason: "cancelled" });
            return;
          }

          await ensureChildInit();
          if (promptState.settled) {
            return;
          }
          if (promptState.cancelling) {
            if (promptState.cancelTimer) clearTimeout(promptState.cancelTimer);
            if (activePrompts.get(nativeId) === promptState) {
              activePrompts.delete(nativeId);
            }
            promptState.settled = true;
            sendResult(id, { stopReason: "cancelled" });
            return;
          }

          const nextParams = { ...params, sessionId: nativeId };
          const reqId = childNextId++;
          const reqKey = String(reqId);
          promptState.childReqKey = reqKey;

          const childPromise = new Promise((resolve, reject) => {
            childPending.set(reqKey, { resolve, reject, timer: null });
            const ok = writeToChild({
              jsonrpc: "2.0",
              id: reqId,
              method: "session/prompt",
              params: nextParams,
            });
            if (!ok) {
              childPending.delete(reqKey);
              reject(new Error("goose acp stdin is not writable"));
            }
          });

          const res = await childPromise;
          if (promptState.cancelTimer) clearTimeout(promptState.cancelTimer);
          if (activePrompts.get(nativeId) === promptState) {
            activePrompts.delete(nativeId);
          }
          cancelPendingPermissionsForSession(nativeId);
          if (!promptState.settled) {
            promptState.settled = true;
            sendResult(id, res);
          }
        } catch (err) {
          if (promptState.cancelTimer) clearTimeout(promptState.cancelTimer);
          if (activePrompts.get(nativeId) === promptState) {
            activePrompts.delete(nativeId);
          }
          cancelPendingPermissionsForSession(nativeId);
          if (!promptState.settled) {
            promptState.settled = true;
            if (promptState.cancelling) {
              sendResult(id, { stopReason: "cancelled" });
            } else {
              const code = typeof err?.code === "number" ? err.code : -32000;
              sendError(id, code, err instanceof Error ? err.message : String(err));
            }
          }
        } finally {
          promptState.finish();
        }
        break;
      }

      case "session/cancel": {
        handleSessionCancel(params, id);
        break;
      }

      case "session/set_mode": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          return;
        }
        await ensureChildInit();
        const res = await childRequest("session/set_mode", { ...params, sessionId: nativeId });
        sendResult(id, res ?? {});
        break;
      }

      case "session/set_config_option": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          return;
        }
        await ensureChildInit();
        const res = await childRequest("session/set_config_option", {
          ...params,
          sessionId: nativeId,
        });
        sendResult(id, res ?? {});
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
      const key = String(msg.id);
      const perm = pendingPermissions.get(key);
      if (perm) {
        pendingPermissions.delete(key);
        if (msg.error) {
          writeToChild({ jsonrpc: "2.0", id: perm.childReqId, error: msg.error });
        } else {
          writeToChild({ jsonrpc: "2.0", id: perm.childReqId, result: msg.result });
        }
      }
      return;
    }

    if (msg.method === "session/cancel" && msg.id === undefined) {
      handleSessionCancel(msg.params || {});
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
