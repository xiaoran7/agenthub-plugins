import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  toPrefixedId,
  toNativeId,
  isValidNativeSessionId,
  resolveSpawnSpec,
  assertSafeClineArgs,
  isAutoApproveConfigId,
  sanitizeConfigOptions,
  sanitizeOutgoingParams,
  extractRequestedMode,
  discoverClineBinary,
  discoverSessions,
  loadHistory,
  listModels,
  pendingPromptTurns,
  registerPromptTurn,
  unregisterPromptTurn,
} from "./support.mjs";
export { isValidNativeSessionId, resolveSpawnSpec, assertSafeClineArgs } from "./support.mjs";


const PLUGIN_NAME = "agenthub-cline-cli-acp";
const PLUGIN_VERSION = "1.0.0";
const CLINE_ACP_ARGS = Object.freeze(["--acp"]);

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
