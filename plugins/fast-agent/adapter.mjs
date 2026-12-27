import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  toPrefixedId,
  toNativeId,
  isValidNativeSessionId,
  resolveAbsoluteCwd,
  resolveSpawnSpec,
  discoverFastAgentLaunch,
  discoverFastAgentBinary,
  getAcpSpawnArgs,
  getCancelConvergeMs,
  getMetaTimeoutMs,
  parseTimestampMs,
  parseReplayUpdates,
  updatesToHistoryItems,
  classifyUpstreamError,
} from "./support.mjs";

export {
  isValidNativeSessionId,
  resolveSpawnSpec,
  discoverFastAgentLaunch,
  discoverFastAgentBinary,
  getAcpSpawnArgs,
  parseReplayUpdates,
  updatesToHistoryItems,
} from "./support.mjs";

const PLUGIN_NAME = "agenthub-fast-agent-acp";
const PLUGIN_VERSION = "1.0.0";
const PROBE_TIMEOUT_MS = 2500;
const MAX_DISCOVER_PAGES = 20;

const CAPABILITIES = Object.freeze({
  discover: true,
  launch: true,
  resume: true,
  models: false,
  history: true,
  approvals: true,
});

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
    if (entry.nativeSessionId !== nativeSessionId) {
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
  const err = new Error(reason || "fast-agent ACP process exited unexpectedly");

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

function ensureFastAgentChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const launch = discoverFastAgentLaunch();
  if (!launch.binary) {
    throw new Error(launch.error || "fast-agent CLI not found");
  }
  const spawnArgs = getAcpSpawnArgs(launch.binary, launch.mode);
  const spec = resolveSpawnSpec(launch.binary, spawnArgs);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "ignore"],
    ...spec.options,
  });
  childProc = proc;
  childInitialized = false;
  childInitPromise = null;
  proc.stdin.on("error", () => {
    if (childProc === proc) {
      proc.kill();
      handleChildExit("Fast Agent ACP input stream closed");
    }
  });

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (childProc !== proc) return;
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.id !== null && msg.method === undefined) {
      const key = String(msg.id);
      const pending = childPending.get(key);
      if (pending) {
        childPending.delete(key);
        if (pending.timer) clearTimeout(pending.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || "fast_agent_acp_error");
          err.code = typeof msg.error.code === "number" ? msg.error.code : -32000;
          pending.reject(err);
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }

    if (msg.method === "session/update" && msg.params?.sessionId) {
      const nativeId = String(msg.params.sessionId);
      if (!isValidNativeSessionId(nativeId)) return;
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

    if (msg.method === "session/request_permission" && msg.id !== undefined && msg.id !== null) {
      const nativeId = String(msg.params?.sessionId || "");
      const promptState = activePrompts.get(nativeId);
      if (!promptState?.childReqKey || promptState.cancelling) {
        writeToChild({
          jsonrpc: "2.0",
          id: msg.id,
          result: { outcome: { outcome: "cancelled" } },
        });
        return;
      }
      permSeq += 1;
      const hostReqId = `fastagentperm_${Date.now()}_${permSeq}`;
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
      handleChildExit(`fast-agent ACP spawn error (${err.code || "spawn_failed"})`);
    }
  });

  proc.on("exit", (code, signal) => {
    if (childProc === proc) {
      const detail = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      handleChildExit(`fast-agent ACP exited (${detail})`);
    }
  });

  return proc;
}

function childRequest(method, params, timeoutMs = 30_000) {
  const proc = ensureFastAgentChild();
  const id = childNextId++;
  const key = String(id);
  return new Promise((resolve, reject) => {
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (childPending.has(key)) {
          childPending.delete(key);
          if (method === "initialize" && childProc === proc) proc.kill("SIGKILL");
          reject(new Error(`fast-agent ACP request timed out: ${method}`));
        }
      }, timeoutMs);
    }
    childPending.set(key, { resolve, reject, timer });
    const ok = writeToChild({ jsonrpc: "2.0", id, method, params });
    if (!ok) {
      childPending.delete(key);
      if (timer) clearTimeout(timer);
      reject(new Error("fast-agent ACP stdin is not writable"));
    }
  });
}

async function ensureChildInit(timeoutMs = getMetaTimeoutMs()) {
  ensureFastAgentChild();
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
  if (!isValidNativeSessionId(nativeId)) {
    if (requestId !== undefined && requestId !== null) sendError(requestId, -32602, "Invalid sessionId");
    return;
  }
  cancelPendingPermissionsForSession(nativeId);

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
          pending?.resolve({ stopReason: "cancelled" });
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

  if (requestId !== undefined && requestId !== null) {
    sendResult(requestId, {});
  }
}

async function discoverSessions(params = {}) {
  const launch = discoverFastAgentLaunch();
  if (!launch.binary) return [];

  const timeoutMs = getMetaTimeoutMs();
  const deadline = Date.now() + timeoutMs;

  try {
    await ensureChildInit(timeoutMs);
    const seenIds = new Set();
    const seenCursors = new Set();
    const sessions = [];
    let cursor = typeof params.cursor === "string" && params.cursor.trim() ? params.cursor.trim() : null;

    for (let page = 0; page < MAX_DISCOVER_PAGES; page += 1) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      const listParams = {};
      if (typeof params.cwd === "string" && params.cwd.trim()) {
        listParams.cwd = resolveAbsoluteCwd(params.cwd);
      }
      if (cursor) {
        listParams.cursor = cursor;
      }

      const res = await childRequest("session/list", listParams, remaining);
      const rawSessions = Array.isArray(res?.sessions) ? res.sessions : [];
      for (const s of rawSessions) {
        if (!s || typeof s !== "object") continue;
        const rawId = String(s.sessionId || s.id || "").trim();
        if (!rawId) continue;
        const nativeId = rawId;
        if (!isValidNativeSessionId(nativeId) || seenIds.has(nativeId)) continue;
        seenIds.add(nativeId);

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

      const nextCursor =
        typeof res?.nextCursor === "string" && res.nextCursor.trim() ? res.nextCursor.trim() : null;
      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    sessions.sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0));
    return sessions;
  } catch {
    return [];
  }
}

async function loadHistory(params = {}) {
  const nativeId = toNativeId(String(params.sessionId || ""));
  if (!isValidNativeSessionId(nativeId)) {
    return { items: [] };
  }
  const launch = discoverFastAgentLaunch();
  if (!launch.binary) {
    return { items: [] };
  }

  const cwd = resolveAbsoluteCwd(params.cwd);
  const existing = historyInFlight.get(nativeId);
  if (existing && existing.cwd === cwd) {
    return existing.promise;
  }

  const timeoutMs = getMetaTimeoutMs();
  const deadline = Date.now() + timeoutMs;
  const prev = sessionChains.get(nativeId) || Promise.resolve();
  let aborted = false;
  let waitTimer = null;

  let resolveResult;
  let rejectResult;
  const resultPromise = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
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
        resolveResult({ items: [] });
        return;
      }

      const updates = [];
      historyCollectors.set(nativeId, updates);
      try {
        await ensureChildInit(remainingForInit);
        const remainingForLoad = deadline - Date.now();
        if (remainingForLoad <= 0) {
          resolveResult({ items: [] });
          return;
        }
        await childRequest(
          "session/load",
          {
            sessionId: nativeId,
            cwd,
            mcpServers: [],
          },
          remainingForLoad,
        );
        const parsed = parseReplayUpdates(updates);
        const result = { items: parsed.items };
        if (parsed.title) {
          result.title = parsed.title;
        }
        if (parsed.updatedAtMs > 0) {
          result.updated_at_ms = parsed.updatedAtMs;
        }
        resolveResult(result);
      } catch (err) {
        if (err?.code === -32002 || err?.code === -32003) {
          rejectResult(err);
        } else {
          resolveResult({ items: [] });
        }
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
    resolveResult({ items: [] });
  }, timeoutMs);

  sessionChains.set(nativeId, chainPromise);
  return resultPromise;
}

function probeFastAgent() {
  const launch = discoverFastAgentLaunch();
  if (!launch.binary) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: launch.error,
    };
  }

  try {
    const probeSpec = resolveSpawnSpec(launch.binary, ["--version"]);
    const out = spawnSync(probeSpec.command, probeSpec.args, {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
      ...probeSpec.options,
    });

    if (out.error) {
      const code = out.error.code || "spawn_error";
      return {
        available: false,
        binary_path: launch.binary,
        version: null,
        error: `Failed to execute fast-agent binary (${code}). Verify executable permissions or FAST_AGENT_ACP_BINARY / FAST_AGENT_BINARY.`,
      };
    }

    if (out.signal) {
      return {
        available: false,
        binary_path: launch.binary,
        version: null,
        error: `fast-agent version probe terminated by signal ${out.signal}.`,
      };
    }

    if (out.status !== 0) {
      return {
        available: false,
        binary_path: launch.binary,
        version: null,
        error: `fast-agent version probe exited with code ${out.status ?? "unknown"}.`,
      };
    }

    const firstLine = String(out.stdout || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);

    return {
      available: true,
      binary_path: launch.binary,
      version: firstLine ? firstLine.slice(0, 80) : null,
      error: null,
    };
  } catch {
    return {
      available: false,
      binary_path: launch.binary,
      version: null,
      error: "Failed to probe fast-agent binary. Verify executable permissions and configuration.",
    };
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
          capabilities: { ...CAPABILITIES },
        });
        break;
      }

      case "agenthub/probe": {
        sendResult(id, probeFastAgent());
        break;
      }

      case "agenthub/discover": {
        const sessions = await discoverSessions(params);
        sendResult(id, { sessions });
        break;
      }

      case "agenthub/history": {
        const history = await loadHistory(params);
        sendResult(id, history);
        break;
      }

      case "session/new": {
        await ensureChildInit();
        const nextParams = {
          ...params,
          cwd: resolveAbsoluteCwd(params.cwd),
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/new", nextParams);
        if (!isValidNativeSessionId(res?.sessionId)) {
          sendError(id, -32000, "Fast Agent returned an invalid sessionId");
          return;
        }
        const sid = toPrefixedId(res.sessionId);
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
          cwd: resolveAbsoluteCwd(params.cwd),
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/load", nextParams);
        sendResult(id, { ...(res || {}), sessionId: toPrefixedId(nativeId) });
        break;
      }

      case "session/resume": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          return;
        }
        await ensureChildInit();
        const nextParams = {
          ...params,
          sessionId: nativeId,
          cwd: resolveAbsoluteCwd(params.cwd),
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        try {
          const res = await childRequest("session/resume", nextParams);
          sendResult(id, { ...(res || {}), sessionId: toPrefixedId(nativeId) });
        } catch (err) {
          if (err?.code === -32601) {
            const suppressed = [];
            historyCollectors.set(nativeId, suppressed);
            try {
              const res = await childRequest("session/load", nextParams);
              sendResult(id, { ...(res || {}), sessionId: toPrefixedId(nativeId) });
            } finally {
              if (historyCollectors.get(nativeId) === suppressed) {
                historyCollectors.delete(nativeId);
              }
            }
          } else {
            throw err;
          }
        }
        break;
      }

      case "session/prompt": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          return;
        }
        if (activePrompts.has(nativeId)) {
          sendError(id, -32003, "Fast Agent session already has an active prompt");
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
          if (promptState.settled) return;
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
          if (promptState.settled) return;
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
            const timer = setTimeout(() => {
              childPending.delete(reqKey);
              writeToChild({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: nativeId } });
              reject(new Error("Fast Agent ACP request timed out: session/prompt"));
            }, 600_000);
            childPending.set(reqKey, { resolve, reject, timer });
            const ok = writeToChild({
              jsonrpc: "2.0",
              id: reqId,
              method: "session/prompt",
              params: nextParams,
            });
            if (!ok) {
              childPending.delete(reqKey);
              clearTimeout(timer);
              reject(new Error("fast-agent ACP stdin is not writable"));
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
            sendResult(id, promptState.cancelling ? { stopReason: "cancelled" } : res);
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
              const classified = classifyUpstreamError(err, method);
              sendError(id, classified.code, classified.message);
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

      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const classified = classifyUpstreamError(err, method);
    sendError(id, classified.code, classified.message);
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

    if (msg.id !== undefined && msg.id !== null && msg.method === undefined) {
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

    if (msg.method === "session/cancel" && (msg.id === undefined || msg.id === null)) {
      handleSessionCancel(msg.params || {});
      return;
    }

    if (msg.id !== undefined && msg.id !== null && msg.method) {
      void handleRequest(msg);
    }
  });

  rl.on("close", () => {
    if (childProc && !childProc.killed) {
      try {
        childProc.kill();
      } catch {
        // Ignore cleanup errors
      }
    }
  });
}
