import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-kiro-cli-acp";
const PLUGIN_VERSION = "1.0.0";
const UPSTREAM_TARGET_VERSION = "3.14.0";
const DEFAULT_METADATA_TIMEOUT_MS = 4000;
const MAX_METADATA_TIMEOUT_MS = 5000;
const MAX_STDERR_LINES = 50;

export const FORBIDDEN_V2_FLAGS = Object.freeze([
  "--agent",
  "--model",
  "--effort",
  "--trust-all-tools",
  "--trust-tools",
]);

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith("kiro_") ? id : `kiro_${id}`;
}

function toNativeId(id) {
  if (!id) return "";
  return id.startsWith("kiro_") ? id.slice(5) : id;
}

function getMetadataTimeoutMs() {
  const raw = Number(process.env.KIRO_METADATA_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(Math.floor(raw), MAX_METADATA_TIMEOUT_MS);
  }
  return DEFAULT_METADATA_TIMEOUT_MS;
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
    // Fall through to cmd shell wrapper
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

export function getWorkspaceTrust(env = process.env) {
  const raw = (env.KIRO_WORKSPACE_TRUST || "").trim().toLowerCase();
  if (!raw) return null;
  if (raw === "trusted" || raw === "untrusted") return raw;
  const err = new Error(
    `Invalid KIRO_WORKSPACE_TRUST value "${env.KIRO_WORKSPACE_TRUST}": expected "trusted" or "untrusted"`,
  );
  err.code = -32602;
  err.data = { reason: "invalid_workspace_trust", value: env.KIRO_WORKSPACE_TRUST };
  throw err;
}

export function buildAcpArgs(env = process.env) {
  const args = ["acp", "--agent-engine=v3"];
  const trust = getWorkspaceTrust(env);
  if (trust) {
    args.push(`--workspace-trust=${trust}`);
  }
  return args;
}

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function discoverKiroBinary(env = process.env, platform = process.platform) {
  const overridePrimary = (env.KIRO_BINARY || "").trim();
  if (overridePrimary) {
    return isRegularFile(overridePrimary) ? overridePrimary : null;
  }
  const overrideSecondary = (env.KIRO_CLI_BINARY || "").trim();
  if (overrideSecondary) {
    return isRegularFile(overrideSecondary) ? overrideSecondary : null;
  }

  const pathEnv = (env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `kiro-cli${ext}`);
      if (isRegularFile(full)) return full;
    }
  }

  const home = (env.USERPROFILE || env.HOME || os.homedir() || "").trim();
  if (home) {
    const candidates = [
      path.join(home, ".local", "bin", "kiro-cli"),
      path.join(home, ".local", "bin", "kiro-cli.exe"),
      path.join(home, "AppData", "Roaming", "npm", "kiro-cli.cmd"),
      path.join(home, "AppData", "Roaming", "npm", "kiro-cli.bat"),
    ];
    for (const candidate of candidates) {
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return null;
}

function parseMajorVersion(versionStr) {
  const match = /(\d+)\.(\d+)/.exec(String(versionStr || ""));
  return match ? Number(match[1]) : null;
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value) : Math.floor(value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          if (typeof part.text === "string") return part.text;
          if (part.content) return extractTextFromContent(part.content);
        }
        return "";
      })
      .filter(Boolean)
      .join("");
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (content.content) return extractTextFromContent(content.content);
  }
  return "";
}

function writeOut(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  writeOut({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  writeOut({ jsonrpc: "2.0", id, error });
}

function makeRpcError(code, message, data) {
  const err = new Error(message);
  err.code = code;
  if (data !== undefined) err.data = data;
  return err;
}

let childProc = null;
let childInitialized = false;
let childInitPromise = null;
let childCapabilities = null;
let childNextId = 1;
let permSeq = 0;

const childPending = new Map();
const hostPermissions = new Map();
const sessionMeta = new Map();
const activeTurns = new Map();
const historyCollectors = new Map();
const sessionOperationQueues = new Map();
const inflightHistoryLoads = new Map();

let recentStderr = [];
let trustDiagnostics = [];
let cachedModels = null;

function recordStderrLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  recentStderr.push(trimmed);
  if (recentStderr.length > MAX_STDERR_LINES) {
    recentStderr.shift();
  }
  if (/workspace-trust:/i.test(trimmed)) {
    trustDiagnostics.push(trimmed);
    if (trustDiagnostics.length > MAX_STDERR_LINES) {
      trustDiagnostics.shift();
    }
  }
}

function writeChild(msg) {
  if (!childProc || childProc.killed || childProc.exitCode !== null) {
    throw makeRpcError(-32000, "Kiro CLI ACP process is not running");
  }
  if (!childProc.stdin || childProc.stdin.destroyed || !childProc.stdin.writable) {
    throw makeRpcError(-32000, "Kiro CLI ACP stdin is not writable");
  }
  childProc.stdin.write(JSON.stringify(msg) + "\n");
}

function cleanupChildState(reasonMessage) {
  const diagnostics = [...trustDiagnostics];
  const errData = diagnostics.length > 0 ? { diagnostics } : undefined;
  for (const [, p] of childPending.entries()) {
    if (p.timer) clearTimeout(p.timer);
    p.reject(makeRpcError(-32000, reasonMessage, errData));
  }
  childPending.clear();
  hostPermissions.clear();
  for (const [sid, turns] of activeTurns.entries()) {
    for (const turn of turns) {
      if (turn.dispatched) {
        turns.delete(turn);
      }
    }
    if (turns.size === 0) {
      activeTurns.delete(sid);
    }
  }
  historyCollectors.clear();
  inflightHistoryLoads.clear();
  childProc = null;
  childInitialized = false;
  childInitPromise = null;
  childCapabilities = null;
}

function ensureKiroChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverKiroBinary();
  if (!bin) {
    throw makeRpcError(
      -32000,
      "kiro-cli binary not found in KIRO_BINARY, KIRO_CLI_BINARY, PATH, or ~/.local/bin",
    );
  }
  const acpArgs = buildAcpArgs(process.env);
  const spec = resolveSpawnSpec(bin, acpArgs);
  recentStderr = [];
  trustDiagnostics = [];

  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });
  childProc = proc;
  childInitialized = false;
  childCapabilities = null;

  proc.stdin?.on("error", () => {
    // Handled via child exit / pending request rejection
  });

  const stdoutRl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  stdoutRl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    // JSON-RPC response from child
    if (msg.id !== undefined && msg.method === undefined) {
      const key = String(msg.id);
      const pending = childPending.get(key);
      if (pending) {
        childPending.delete(key);
        if (pending.timer) clearTimeout(pending.timer);
        if (msg.error) {
          const code = typeof msg.error.code === "number" ? msg.error.code : -32000;
          const message = String(msg.error.message || "kiro_acp_error");
          pending.reject(makeRpcError(code, message, msg.error.data));
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }

    // JSON-RPC notification: session/update
    if (msg.method === "session/update") {
      const nativeSid = msg.params?.sessionId ? String(msg.params.sessionId) : "";
      if (nativeSid && historyCollectors.has(nativeSid)) {
        historyCollectors.get(nativeSid).push(msg.params?.update ?? msg.params);
        return;
      }
      const forwardedParams = msg.params ? { ...msg.params } : {};
      if (nativeSid) {
        forwardedParams.sessionId = toPrefixedId(nativeSid);
      }
      writeOut({ jsonrpc: "2.0", method: "session/update", params: forwardedParams });
      return;
    }

    // Bidirectional JSON-RPC request: session/request_permission
    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      const hostReqId = `kiroperm_${++permSeq}_${Date.now()}`;
      const nativeSid = msg.params?.sessionId ? String(msg.params.sessionId) : "";
      hostPermissions.set(hostReqId, {
        childReqId: msg.id,
        sessionId: nativeSid,
      });
      // Preserve exact agent-supplied options[] and payload without inventing options
      const forwardedParams = msg.params ? { ...msg.params } : {};
      if (nativeSid) {
        forwardedParams.sessionId = toPrefixedId(nativeSid);
      }
      writeOut({
        jsonrpc: "2.0",
        id: hostReqId,
        method: "session/request_permission",
        params: forwardedParams,
      });
      return;
    }

    // Ignore TurnEnd / non-standard lifecycle notifications so session/prompt settles strictly on JSON-RPC response
  });

  const stderrRl = readline.createInterface({ input: proc.stderr, crlfDelay: Infinity });
  stderrRl.on("line", (line) => {
    recordStderrLine(line);
  });

  proc.on("error", (err) => {
    if (childProc === proc) {
      cleanupChildState(`Kiro CLI ACP spawn error: ${err.message}`);
    }
  });

  proc.on("exit", (code, signal) => {
    if (childProc === proc) {
      const suffix = signal ? `signal ${signal}` : `exit code ${code}`;
      cleanupChildState(`Kiro CLI ACP exited unexpectedly (${suffix})`);
    }
  });

  return proc;
}

function childRequest(method, params, timeoutMs = 0) {
  ensureKiroChild();
  const id = childNextId++;
  return new Promise((resolve, reject) => {
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (childPending.has(String(id))) {
          childPending.delete(String(id));
          reject(makeRpcError(-32001, `Kiro CLI ACP request "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
    }
    childPending.set(String(id), { resolve, reject, timer });
    try {
      writeChild({ jsonrpc: "2.0", id, method, params });
    } catch (err) {
      childPending.delete(String(id));
      if (timer) clearTimeout(timer);
      reject(err);
    }
  });
}

function negotiateV3Capabilities(initResult) {
  const agentInfo = initResult?.agentInfo && typeof initResult.agentInfo === "object"
    ? initResult.agentInfo
    : {};
  const agentCapabilities = initResult?.agentCapabilities && typeof initResult.agentCapabilities === "object"
    ? initResult.agentCapabilities
    : {};
  const kiroMeta = agentCapabilities?._meta?.kiro && typeof agentCapabilities._meta.kiro === "object"
    ? agentCapabilities._meta.kiro
    : {};
  const extensionMethods = Array.isArray(kiroMeta.extensionMethods)
    ? kiroMeta.extensionMethods.map((m) => String(m))
    : [];

  const versionStr = typeof agentInfo.version === "string" ? agentInfo.version.trim() : "";
  const majorVersion = parseMajorVersion(versionStr);
  const hasV3Meta = Boolean(
    kiroMeta.engine === "v3" ||
    extensionMethods.length > 0 ||
    agentCapabilities.sessionCapabilities,
  );

  // protocolVersion is 1 for both V2 and V3, so determine V3 strictly from agentInfo.version & agentCapabilities._meta.kiro
  const isV3 = majorVersion !== null ? majorVersion >= 3 : hasV3Meta;

  if (!isV3) {
    const versionDetail = versionStr || "unknown";
    throw makeRpcError(
      -32000,
      `Kiro CLI V3 ACP engine is required (detected agentInfo.version=${versionDetail} without V3 capabilities; protocolVersion alone does not distinguish V2 from V3)`,
      {
        reason: "v3_engine_required",
        detectedVersion: versionDetail,
        protocolVersion: initResult?.protocolVersion ?? null,
      },
    );
  }

  return {
    protocolVersion: initResult?.protocolVersion ?? 1,
    agentInfo,
    agentCapabilities,
    kiroMeta,
    extensionMethods,
    v3: true,
    supportsLoadSession: Boolean(agentCapabilities.loadSession),
    supportsSessionList: Boolean(
      agentCapabilities.sessionCapabilities?.list !== undefined
        ? agentCapabilities.sessionCapabilities.list
        : true,
    ),
    workspaceTrust: getWorkspaceTrust(process.env),
  };
}

async function ensureChildInit(timeoutMs = 0) {
  ensureKiroChild();
  if (childInitialized && childCapabilities) {
    return childCapabilities;
  }
  if (childInitPromise) {
    return childInitPromise;
  }
  childInitPromise = (async () => {
    const res = await childRequest(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: { name: "AgentHub", version: "2.8.0" },
        clientCapabilities: {},
      },
      timeoutMs,
    );
    const negotiated = negotiateV3Capabilities(res);
    childCapabilities = negotiated;
    childInitialized = true;
    return negotiated;
  })();

  try {
    return await childInitPromise;
  } catch (err) {
    childInitialized = false;
    childCapabilities = null;
    throw err;
  } finally {
    childInitPromise = null;
  }
}

async function enrichError(err) {
  const code = typeof err?.code === "number" ? err.code : -32000;
  let message = err instanceof Error ? err.message : String(err);
  const trust = (() => {
    try {
      return getWorkspaceTrust(process.env);
    } catch {
      return null;
    }
  })();

  // Brief yield if -32602 arrived right before stderr flush completes
  if (code === -32602 && trustDiagnostics.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  const diagnostics = [...trustDiagnostics];
  const isTrustRejection =
    code === -32602 &&
    (trust === "untrusted" || diagnostics.length > 0 || /workspace[- ]trust|untrusted/i.test(message));

  if (isTrustRejection) {
    const diagSummary = diagnostics.length > 0 ? ` (${diagnostics.join("; ")})` : "";
    const fullMessage = `Kiro CLI untrusted workspace rejected request: ${message}${diagSummary}`;
    const data = {
      ...(err?.data && typeof err.data === "object" ? err.data : {}),
      reason: "workspace_trust_rejected",
      workspaceTrust: trust || "untrusted",
      diagnostics,
    };
    return makeRpcError(-32602, fullMessage, data);
  }

  if (diagnostics.length > 0 && !err?.data?.diagnostics) {
    return makeRpcError(code, `${message} (${diagnostics.join("; ")})`, {
      ...(err?.data && typeof err.data === "object" ? err.data : {}),
      diagnostics,
    });
  }

  return makeRpcError(code, message, err?.data);
}

function extractModelsFromPayload(payload) {
  const seen = new Set();
  const models = [];

  const addModel = (id, name, description) => {
    const cleanId = String(id || "").trim();
    if (!cleanId || seen.has(cleanId.toLowerCase())) return;
    seen.add(cleanId.toLowerCase());
    const display = String(name || cleanId).trim() || cleanId;
    models.push({
      id: cleanId,
      name: display,
      display_name: display,
      ...(description ? { description: String(description) } : {}),
      upstream_provider: "kiro-cli",
    });
  };

  if (Array.isArray(payload?.configOptions)) {
    for (const opt of payload.configOptions) {
      if (!opt || typeof opt !== "object") continue;
      const isModelOpt =
        String(opt.category || "").toLowerCase() === "model" ||
        String(opt.id || "").toLowerCase() === "model";
      if (!isModelOpt) continue;
      if (Array.isArray(opt.options)) {
        for (const choice of opt.options) {
          if (typeof choice === "string") {
            addModel(choice, choice);
          } else if (choice && typeof choice === "object") {
            // Support flat option entries and grouped options
            if (Array.isArray(choice.options)) {
              for (const nested of choice.options) {
                addModel(nested?.value ?? nested?.id, nested?.name, nested?.description);
              }
            } else {
              addModel(choice.value ?? choice.modelId ?? choice.id, choice.name, choice.description);
            }
          }
        }
      }
      if (opt.currentValue) {
        addModel(opt.currentValue, opt.currentValue);
      }
    }
  }

  const availableModels = payload?.models?.availableModels;
  if (Array.isArray(availableModels)) {
    for (const m of availableModels) {
      if (typeof m === "string") {
        addModel(m, m);
      } else if (m && typeof m === "object") {
        addModel(m.modelId ?? m.id ?? m.value, m.name, m.description);
      }
    }
  }

  return models;
}

function cacheModelsIfPresent(payload) {
  const extracted = extractModelsFromPayload(payload);
  if (extracted.length > 0) {
    cachedModels = extracted;
  }
}

function findConfigOption(configOptions, categoryOrId) {
  if (!Array.isArray(configOptions)) return null;
  const target = categoryOrId.toLowerCase();
  return (
    configOptions.find(
      (opt) =>
        opt &&
        typeof opt === "object" &&
        (String(opt.category || "").toLowerCase() === target ||
          String(opt.id || "").toLowerCase() === target),
    ) || null
  );
}

function convertReplayUpdatesToHistoryItems(updates) {
  const items = [];
  let idx = 0;

  const appendTextItem = (type, text) => {
    if (!text) return;
    const prev = items[items.length - 1];
    if (prev && prev.type === type) {
      prev.text += text;
      return;
    }
    idx += 1;
    items.push({ id: `kiro_hist_${idx}`, type, text });
  };

  const toolItemsById = new Map();

  for (const upd of updates) {
    if (!upd || typeof upd !== "object") continue;
    const kind = String(upd.sessionUpdate || upd.type || "");
    if (kind === "user_message_chunk") {
      appendTextItem("userMessage", extractTextFromContent(upd.content ?? upd.text));
    } else if (kind === "agent_message_chunk") {
      appendTextItem("agentMessage", extractTextFromContent(upd.content ?? upd.text));
    } else if (kind === "agent_thought_chunk") {
      appendTextItem("thinking", extractTextFromContent(upd.content ?? upd.text));
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const toolCallId = String(upd.toolCallId || upd.id || "");
      const failureReason = upd._meta?.kiro?.failureReason
        ? String(upd._meta.kiro.failureReason)
        : undefined;
      const command = String(upd.title || upd.name || upd.rawInput?.command || "tool");
      const output = extractTextFromContent(upd.content ?? upd.rawOutput ?? "");
      const status = String(upd.status || (failureReason ? "failed" : "completed"));

      if (toolCallId && toolItemsById.has(toolCallId)) {
        const existing = toolItemsById.get(toolCallId);
        if (upd.title || upd.name) existing.command = command;
        if (output) existing.output = output;
        if (upd.status) existing.status = status;
        if (failureReason) existing.failureReason = failureReason;
      } else {
        idx += 1;
        const item = {
          id: `kiro_hist_${idx}`,
          type: "commandExecution",
          command,
          output,
          status,
          ...(failureReason ? { failureReason } : {}),
        };
        items.push(item);
        if (toolCallId) {
          toolItemsById.set(toolCallId, item);
        }
      }
    }
  }

  return items;
}

async function handleDiscover(params) {
  if (!discoverKiroBinary()) return { sessions: [] };
  const deadline = Date.now() + getMetadataTimeoutMs();
  try {
    const remaining = () => Math.max(250, deadline - Date.now());
    await ensureChildInit(remaining());
    const reqParams = {};
    if (params?.cwd) reqParams.cwd = String(params.cwd);
    const res = await childRequest("session/list", reqParams, remaining());
    const rawSessions = Array.isArray(res?.sessions) ? res.sessions : [];
    const sessions = rawSessions
      .map((s) => {
        const rawId = String(s?.sessionId || s?.id || "").trim();
        if (!rawId) return null;
        return {
          id: toPrefixedId(rawId),
          cwd: String(s?.cwd || ""),
          title: s?.title ? String(s.title) : null,
          model: s?.model ? String(s.model) : null,
          last_activity_at_ms: parseTimestampMs(
            s?.updatedAt ?? s?.lastActivityAt ?? s?.createdAt ?? 0,
          ),
          resumable: true,
          status: { type: "idle" },
        };
      })
      .filter(Boolean)
      .sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0));
    return { sessions };
  } catch {
    return { sessions: [] };
  }
}

async function handleModels(params) {
  if (cachedModels && cachedModels.length > 0) {
    return { models: cachedModels };
  }
  if (!discoverKiroBinary()) return { models: [] };
  const deadline = Date.now() + getMetadataTimeoutMs();
  try {
    const remaining = () => Math.max(250, deadline - Date.now());
    const negotiated = await ensureChildInit(remaining());
    const fromCaps = extractModelsFromPayload(negotiated.agentCapabilities);
    if (fromCaps.length > 0) {
      cachedModels = fromCaps;
      return { models: fromCaps };
    }
    const res = await childRequest(
      "session/new",
      {
        cwd: params?.cwd || process.cwd(),
        mcpServers: [],
      },
      remaining(),
    );
    cacheModelsIfPresent(res);
    return { models: cachedModels || [] };
  } catch {
    return { models: [] };
  }
}

function enqueueSessionOperation(nativeId, task) {
  const prev = sessionOperationQueues.get(nativeId) || Promise.resolve();
  const run = prev.catch(() => {}).then(task);
  const tail = run.catch(() => {});
  sessionOperationQueues.set(nativeId, tail);
  tail.finally(() => {
    if (sessionOperationQueues.get(nativeId) === tail) {
      sessionOperationQueues.delete(nativeId);
    }
  });
  return run;
}

function makeHistoryDedupeKey(nativeId, cwd, mcpServers) {
  let serializedServers = "[]";
  try {
    serializedServers = JSON.stringify(mcpServers);
  } catch {
    serializedServers = String(mcpServers?.length || 0);
  }
  return `${nativeId}\0${cwd}\0${serializedServers}`;
}

async function handleHistory(params) {
  const nativeId = toNativeId(String(params?.sessionId || "").trim());
  if (!nativeId || !discoverKiroBinary()) return { items: [] };
  const meta = sessionMeta.get(nativeId);
  const cwd = params?.cwd || meta?.cwd || process.cwd();
  const mcpServers = Array.isArray(params?.mcpServers)
    ? params.mcpServers
    : (meta?.mcpServers || []);
  const dedupeKey = makeHistoryDedupeKey(nativeId, cwd, mcpServers);

  const inflight = inflightHistoryLoads.get(dedupeKey);
  if (inflight) {
    return inflight;
  }

  const timeoutMs = getMetadataTimeoutMs();
  const deadline = Date.now() + timeoutMs;
  let timedOut = false;

  const queuedLoad = enqueueSessionOperation(nativeId, async () => {
    if (timedOut || Date.now() >= deadline) {
      return { items: [] };
    }
    const collector = [];
    try {
      const remaining = () => Math.max(250, deadline - Date.now());
      await ensureChildInit(remaining());
      if (timedOut || Date.now() >= deadline) {
        return { items: [] };
      }
      // Register update collector BEFORE calling session/load
      historyCollectors.set(nativeId, collector);
      const res = await childRequest(
        "session/load",
        {
          sessionId: nativeId,
          cwd,
          mcpServers,
        },
        remaining(),
      );
      cacheModelsIfPresent(res);
      return { items: convertReplayUpdatesToHistoryItems(collector) };
    } catch {
      return { items: [] };
    } finally {
      if (historyCollectors.get(nativeId) === collector) {
        historyCollectors.delete(nativeId);
      }
    }
  });

  let timeoutTimer = null;
  const loadPromise = Promise.race([
    queuedLoad,
    new Promise((resolve) => {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        resolve({ items: [] });
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  });

  inflightHistoryLoads.set(dedupeKey, loadPromise);
  loadPromise.finally(() => {
    if (inflightHistoryLoads.get(dedupeKey) === loadPromise) {
      inflightHistoryLoads.delete(dedupeKey);
    }
  });

  return loadPromise;
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        let negotiated = null;
        let negotiationWarning = null;
        if (discoverKiroBinary()) {
          try {
            negotiated = await ensureChildInit(Math.min(getMetadataTimeoutMs(), 3000));
          } catch (err) {
            negotiationWarning = err instanceof Error ? err.message : String(err);
          }
        }
        const responseCaps = {
          loadSession: negotiated ? negotiated.supportsLoadSession : true,
          ...(negotiated?.agentCapabilities?.sessionCapabilities
            ? { sessionCapabilities: negotiated.agentCapabilities.sessionCapabilities }
            : {}),
          _meta: {
            kiro: {
              ...(negotiated?.kiroMeta || {}),
              engine: "v3",
              upstreamTargetVersion: UPSTREAM_TARGET_VERSION,
              upstreamVersion: negotiated?.agentInfo?.version || null,
              extensionMethods: negotiated?.extensionMethods || [],
              workspaceTrust: (() => {
                try {
                  return getWorkspaceTrust(process.env);
                } catch {
                  return null;
                }
              })(),
              ...(negotiationWarning ? { warning: negotiationWarning } : {}),
            },
          },
        };
        sendResult(id, {
          protocolVersion: params.protocolVersion ?? 1,
          agentInfo: {
            name: PLUGIN_NAME,
            version: negotiated?.agentInfo?.version || PLUGIN_VERSION,
            adapterVersion: PLUGIN_VERSION,
          },
          agentCapabilities: responseCaps,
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
        const bin = discoverKiroBinary();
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
              version = ((out.stdout || out.stderr || "").trim()).slice(0, 80) || null;
            }
          } catch {
            version = null;
          }
        }
        sendResult(id, {
          available: Boolean(bin),
          installed: Boolean(bin),
          binary_path: bin,
          version,
          error: bin
            ? null
            : "kiro-cli binary not found in KIRO_BINARY, KIRO_CLI_BINARY, PATH, or ~/.local/bin",
        });
        break;
      }

      case "agenthub/discover": {
        sendResult(id, await handleDiscover(params));
        break;
      }

      case "agenthub/models": {
        sendResult(id, await handleModels(params));
        break;
      }

      case "agenthub/history": {
        sendResult(id, await handleHistory(params));
        break;
      }

      case "session/new": {
        await ensureChildInit();
        const cwd = params.cwd || process.cwd();
        const mcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
        const requestedModel =
          params._meta?.model || params.model || params._meta?.kiro?.modelId || null;
        const requestedMode =
          params._meta?.mode || params._meta?.permissionMode || params._meta?.kiro?.mode || null;

        const childMeta = {
          ...(params._meta && typeof params._meta === "object" ? params._meta : {}),
          kiro: {
            ...(params._meta?.kiro && typeof params._meta.kiro === "object"
              ? params._meta.kiro
              : {}),
            ...(requestedModel ? { modelId: String(requestedModel) } : {}),
            ...(requestedMode ? { mode: String(requestedMode) } : {}),
          },
        };

        const childParams = {
          ...params,
          cwd,
          mcpServers,
          _meta: childMeta,
        };
        delete childParams.model;

        const res = await childRequest("session/new", childParams);
        cacheModelsIfPresent(res);

        const nativeSid = res?.sessionId ? String(res.sessionId) : "";
        let updatedConfigOptions = res?.configOptions;

        if (nativeSid && requestedModel) {
          const modelOpt = findConfigOption(updatedConfigOptions, "model");
          if (modelOpt && String(modelOpt.currentValue || "") !== String(requestedModel)) {
            const setRes = await childRequest("session/set_config_option", {
              sessionId: nativeSid,
              configId: modelOpt.id,
              value: String(requestedModel),
            });
            if (Array.isArray(setRes?.configOptions)) {
              updatedConfigOptions = setRes.configOptions;
              cacheModelsIfPresent(setRes);
            }
          }
        }

        if (nativeSid && requestedMode) {
          const modeOpt = findConfigOption(updatedConfigOptions, "mode");
          if (modeOpt && String(modeOpt.currentValue || "") !== String(requestedMode)) {
            const setRes = await childRequest("session/set_config_option", {
              sessionId: nativeSid,
              configId: modeOpt.id,
              value: String(requestedMode),
            });
            if (Array.isArray(setRes?.configOptions)) {
              updatedConfigOptions = setRes.configOptions;
            }
          }
        }

        if (nativeSid) {
          sessionMeta.set(nativeSid, {
            cwd,
            mcpServers,
            model: requestedModel ? String(requestedModel) : null,
          });
        }

        sendResult(id, {
          ...res,
          ...(updatedConfigOptions !== undefined ? { configOptions: updatedConfigOptions } : {}),
          sessionId: toPrefixedId(nativeSid),
        });
        break;
      }

      case "session/load": {
        const nativeSid = toNativeId(String(params.sessionId || "").trim());
        if (!nativeSid) {
          throw makeRpcError(-32602, "session/load requires a non-empty sessionId");
        }
        const cached = sessionMeta.get(nativeSid);
        const cwd = params.cwd || cached?.cwd || process.cwd();
        const mcpServers = Array.isArray(params.mcpServers)
          ? params.mcpServers
          : (cached?.mcpServers || []);
        const res = await enqueueSessionOperation(nativeSid, async () => {
          await ensureChildInit();
          return childRequest("session/load", {
            ...params,
            sessionId: nativeSid,
            cwd,
            mcpServers,
          });
        });
        cacheModelsIfPresent(res);
        sessionMeta.set(nativeSid, { cwd, mcpServers, model: cached?.model || null });
        sendResult(id, { ...res, sessionId: toPrefixedId(nativeSid) });
        break;
      }

      case "session/prompt": {
        const nativeSid = toNativeId(String(params.sessionId || "").trim());
        if (!nativeSid) {
          throw makeRpcError(-32602, "session/prompt requires a non-empty sessionId");
        }
        const turn = {
          sessionId: nativeSid,
          startedAt: Date.now(),
          dispatched: false,
          cancelled: false,
          resolveEarly: null,
        };
        registerActiveTurn(nativeSid, turn);

        const earlyCancelPromise = new Promise((resolve) => {
          turn.resolveEarly = resolve;
        });

        const queuedPrompt = enqueueSessionOperation(nativeSid, async () => {
          try {
            if (turn.cancelled) {
              return { stopReason: "cancelled" };
            }
            try {
              await ensureChildInit();
            } catch (err) {
              if (turn.cancelled) {
                return { stopReason: "cancelled" };
              }
              throw err;
            }
            if (turn.cancelled) {
              return { stopReason: "cancelled" };
            }
            turn.dispatched = true;
            return await childRequest("session/prompt", {
              ...params,
              sessionId: nativeSid,
            });
          } finally {
            unregisterActiveTurn(nativeSid, turn);
            if (turn.dispatched) {
              for (const [permKey, entry] of hostPermissions.entries()) {
                if (entry.sessionId === nativeSid) {
                  hostPermissions.delete(permKey);
                }
              }
            }
          }
        });

        const res = await Promise.race([queuedPrompt, earlyCancelPromise]);
        sendResult(id, res);
        break;
      }

      case "session/cancel": {
        const nativeSid = toNativeId(String(params.sessionId || "").trim());
        forwardCancel(nativeSid, params);
        sendResult(id, { cancelled: true });
        break;
      }

      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const enriched = await enrichError(err);
    sendError(id, enriched.code ?? -32000, enriched.message, enriched.data);
  }
}

function registerActiveTurn(nativeSid, turn) {
  let turns = activeTurns.get(nativeSid);
  if (!turns) {
    turns = new Set();
    activeTurns.set(nativeSid, turns);
  }
  turns.add(turn);
}

function unregisterActiveTurn(nativeSid, turn) {
  const turns = activeTurns.get(nativeSid);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    activeTurns.delete(nativeSid);
  }
}

function cancelQueuedTurns(nativeSid) {
  let cancelledUndispatched = false;
  let hasDispatched = false;
  const targetSessions = nativeSid ? [nativeSid] : [...activeTurns.keys()];
  for (const sid of targetSessions) {
    const turns = activeTurns.get(sid);
    if (!turns) continue;
    for (const turn of [...turns]) {
      if (!turn.dispatched) {
        turn.cancelled = true;
        turns.delete(turn);
        cancelledUndispatched = true;
        if (turn.resolveEarly) {
          const resolve = turn.resolveEarly;
          turn.resolveEarly = null;
          resolve({ stopReason: "cancelled" });
        }
      } else {
        hasDispatched = true;
      }
    }
    if (turns.size === 0) {
      activeTurns.delete(sid);
    }
  }
  return { cancelledUndispatched, hasDispatched };
}

function forwardCancel(nativeSid, params = {}) {
  const { cancelledUndispatched, hasDispatched } = cancelQueuedTurns(nativeSid);
  if (cancelledUndispatched && !hasDispatched) {
    return;
  }
  if (!childProc || childProc.killed || childProc.exitCode !== null) return;
  try {
    writeChild({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { ...params, sessionId: nativeSid },
    });
  } catch {
    // Child already exited
  }
  for (const [permKey, entry] of hostPermissions.entries()) {
    if (!nativeSid || entry.sessionId === nativeSid) {
      hostPermissions.delete(permKey);
      try {
        writeChild({
          jsonrpc: "2.0",
          id: entry.childReqId,
          result: { outcome: { outcome: "cancelled" } },
        });
      } catch {
        // Ignore if child already closed
      }
    }
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isMainModule()) {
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

    // Host response to bidirectional session/request_permission
    if (msg.id !== undefined && msg.method === undefined) {
      const key = String(msg.id);
      const entry = hostPermissions.get(key);
      if (entry !== undefined && childProc && !childProc.killed && childProc.exitCode === null) {
        hostPermissions.delete(key);
        const reply = msg.error
          ? { jsonrpc: "2.0", id: entry.childReqId, error: msg.error }
          : { jsonrpc: "2.0", id: entry.childReqId, result: msg.result };
        try {
          writeChild(reply);
        } catch {
          // Child exited concurrently
        }
      }
      return;
    }

    // Notification form of session/cancel
    if (msg.method === "session/cancel" && msg.id === undefined) {
      const nativeSid = toNativeId(String(msg.params?.sessionId || "").trim());
      forwardCancel(nativeSid, msg.params || {});
      return;
    }

    // Standard JSON-RPC request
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
