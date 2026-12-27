import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  toPrefixedId,
  toNativeId,
  getMetadataTimeoutMs,
  resolveSpawnSpec,
  getWorkspaceTrust,
  buildAcpArgs,
  discoverKiroBinary,
  parseTimestampMs,
  makeRpcError,
  activeTurns,
  negotiateV3Capabilities,
  extractModelsFromPayload,
  findConfigOption,
  convertReplayUpdatesToHistoryItems,
  enqueueSessionOperation,
  makeHistoryDedupeKey,
  registerActiveTurn,
  unregisterActiveTurn,
  cancelQueuedTurns,
} from "./support.mjs";
export { resolveSpawnSpec, getWorkspaceTrust, buildAcpArgs, discoverKiroBinary } from "./support.mjs";


const PLUGIN_NAME = "agenthub-kiro-cli-acp";
const PLUGIN_VERSION = "1.0.0";
const UPSTREAM_TARGET_VERSION = "3.14.0";
const MAX_STDERR_LINES = 50;

export const FORBIDDEN_V2_FLAGS = Object.freeze([
  "--agent",
  "--model",
  "--effort",
  "--trust-all-tools",
  "--trust-tools",
]);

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

let childProc = null;
let childInitialized = false;
let childInitPromise = null;
let childCapabilities = null;
let childNextId = 1;
let permSeq = 0;

const childPending = new Map();
const hostPermissions = new Map();
const sessionMeta = new Map();
const historyCollectors = new Map();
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

function cacheModelsIfPresent(payload) {
  const extracted = extractModelsFromPayload(payload);
  if (extracted.length > 0) {
    cachedModels = extracted;
  }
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
