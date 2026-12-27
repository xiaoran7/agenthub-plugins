import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  getSandboxRoot,
  getKillGraceMs,
  toPrefixedId,
  toNativeId,
  isValidSessionUuid,
  mapPromptItemsToSandbox,
  mapLocationsToHost,
  resolveSpawnSpec,
  discoverOpenHandsBinary,
  listModels,
  discoverSessions,
  loadHistory,
  childPending,
  hostPermissions,
  activeTurns,
  cleanupTimers,
  registerTurn,
  unregisterTurn,
  rejectAllPending,
  clearAllTimers,
  requireValidUuid,
} from "./support.mjs";
export { isValidSessionUuid, mapHostPathToSandbox, mapSandboxPathToHost, resolveSpawnSpec } from "./support.mjs";


const PLUGIN_NAME = "agenthub-openhands-acp";
const PLUGIN_VERSION = "1.0.0";
const PROTOCOL_VERSION = 1;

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
let childRl = null;
let childInitialized = false;
let childInitPromise = null;
let childInitProc = null;
let childNextId = 1;
let permSeq = 0;
let shutdownPromise = null;
const sessionHostRoots = new Map();

function cancelSessionTurns(nativeId, cancelParams = {}) {
  const turns = activeTurns.get(nativeId);
  let hasDispatched = false;
  let hasUndispatched = false;
  if (turns && turns.size > 0) {
    for (const turn of turns) {
      turn.cancelled = true;
      if (turn.dispatched) {
        hasDispatched = true;
      } else {
        hasUndispatched = true;
      }
    }
  }
  if (hasDispatched || !hasUndispatched) {
    childNotify("session/cancel", { ...(cancelParams || {}), sessionId: nativeId });
  }
}

async function shutdownChild(reason = "openhands_shutdown", { exitCode = null } = {}) {
  if (shutdownPromise) {
    await shutdownPromise;
    if (exitCode !== null) process.exit(exitCode);
    return;
  }

  shutdownPromise = (async () => {
    rejectAllPending(reason);
    clearAllTimers();

    const proc = childProc;
    const rl = childRl;
    childProc = null;
    childRl = null;
    childInitialized = false;
    childInitPromise = null;
    childInitProc = null;

    if (rl) {
      try {
        rl.close();
      } catch {
        // ignore
      }
    }

    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.end();
        }
      } catch {
        // ignore
      }

      const waitExit = new Promise((resolve) => {
        proc.once("exit", () => resolve(true));
        proc.once("error", () => resolve(true));
      });

      try {
        proc.kill("SIGTERM");
      } catch {
        // process may have already exited
      }

      const graceMs = getKillGraceMs();
      let graceTimer;
      const exitedInGrace = await Promise.race([
        waitExit,
        new Promise((resolve) => {
          graceTimer = setTimeout(() => resolve(false), graceMs);
          cleanupTimers.add(graceTimer);
        }),
      ]);
      if (graceTimer) {
        clearTimeout(graceTimer);
        cleanupTimers.delete(graceTimer);
      }

      if (!exitedInGrace && proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        let killTimer;
        await Promise.race([
          waitExit,
          new Promise((resolve) => {
            killTimer = setTimeout(() => resolve(true), 200);
            cleanupTimers.add(killTimer);
          }),
        ]);
        if (killTimer) {
          clearTimeout(killTimer);
          cleanupTimers.delete(killTimer);
        }
      }
    }
    clearAllTimers();
  })();

  try {
    await shutdownPromise;
  } finally {
    shutdownPromise = null;
  }

  if (exitCode !== null) {
    process.exit(exitCode);
  }
}

function sanitizeOutgoingUpdate(msg) {
  const nativeId = toNativeId(String(msg.params?.sessionId || ""));
  const hostRoot = sessionHostRoots.get(nativeId) || null;
  const sandboxRoot = getSandboxRoot();

  const nextParams = { ...msg.params };
  if (nextParams.sessionId) {
    nextParams.sessionId = toPrefixedId(nativeId);
  }
  if (Array.isArray(nextParams.locations) && hostRoot) {
    nextParams.locations = mapLocationsToHost(nextParams.locations, hostRoot, sandboxRoot);
  }
  if (nextParams.update && typeof nextParams.update === "object") {
    const nextUpdate = { ...nextParams.update };
    if (Array.isArray(nextUpdate.locations) && hostRoot) {
      nextUpdate.locations = mapLocationsToHost(nextUpdate.locations, hostRoot, sandboxRoot);
    }
    if (nextUpdate.toolCall && typeof nextUpdate.toolCall === "object") {
      const nextTc = { ...nextUpdate.toolCall };
      if (Array.isArray(nextTc.locations) && hostRoot) {
        nextTc.locations = mapLocationsToHost(nextTc.locations, hostRoot, sandboxRoot);
      }
      nextUpdate.toolCall = nextTc;
    }
    nextParams.update = nextUpdate;
  }
  return { ...msg, params: nextParams };
}

function ensureOpenHandsChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverOpenHandsBinary();
  if (!bin) {
    throw new Error("openhands CLI not found in OPENHANDS_BINARY, ~/.local/bin, or PATH");
  }
  const spec = resolveSpawnSpec(bin, ["acp"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "ignore"],
    ...spec.options,
  });
  childProc = proc;
  proc.stdin.on("error", () => {});
  childInitialized = false;
  childInitPromise = null;
  childInitProc = null;

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  childRl = rl;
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
          const err = new Error(msg.error.message || "openhands_acp_error");
          if (typeof msg.error.code === "number") err.code = msg.error.code;
          pending.reject(err);
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }
    if (msg.method === "session/update" && msg.params) {
      writeOut(sanitizeOutgoingUpdate(msg));
      return;
    }
    if (msg.method === "session/request_permission") {
      const nativeId = toNativeId(String(msg.params?.sessionId || ""));
      const hostRoot = sessionHostRoots.get(nativeId) || null;
      const sandboxRoot = getSandboxRoot();
      const hostReqId = `ohperm_${Date.now()}_${++permSeq}`;
      hostPermissions.set(hostReqId, { childReqId: msg.id, sessionId: nativeId });

      const nextParams = { ...(msg.params || {}) };
      if (nextParams.sessionId) {
        nextParams.sessionId = toPrefixedId(nativeId);
      }
      if (nextParams.toolCall && typeof nextParams.toolCall === "object") {
        const nextTc = { ...nextParams.toolCall };
        if (Array.isArray(nextTc.locations) && hostRoot) {
          nextTc.locations = mapLocationsToHost(nextTc.locations, hostRoot, sandboxRoot);
        }
        nextParams.toolCall = nextTc;
      }
      writeOut({ ...msg, id: hostReqId, params: nextParams });
    }
  });

  proc.on("exit", () => {
    if (childProc === proc) {
      rejectAllPending("openhands_acp_exited");
      if (childRl === rl) {
        try {
          childRl.close();
        } catch {
          // ignore
        }
        childRl = null;
      }
      childProc = null;
      childInitialized = false;
    }
    if (childInitProc === proc) {
      childInitPromise = null;
      childInitProc = null;
    }
  });

  return proc;
}

function childRequest(method, params) {
  const proc = ensureOpenHandsChild();
  const id = childNextId++;
  return new Promise((resolve, reject) => {
    childPending.set(String(id), { resolve, reject });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

function childNotify(method, params) {
  if (!childProc || childProc.killed || childProc.exitCode !== null) return false;
  childProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  return true;
}

async function ensureChildInit() {
  const proc = ensureOpenHandsChild();
  if (childInitialized && childInitProc === proc) return;
  if (childInitPromise && childInitProc === proc) {
    return childInitPromise;
  }
  childInitProc = proc;
  const initPromise = (async () => {
    try {
      await childRequest("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "AgentHub", version: "2.8.0" },
        clientCapabilities: {},
      });
      if (childProc === proc) {
        childInitialized = true;
      }
    } catch (err) {
      if (childProc === proc) {
        childInitialized = false;
      }
      if (childInitProc === proc) {
        childInitProc = null;
      }
      throw err;
    } finally {
      if (childInitPromise === initPromise) {
        childInitPromise = null;
      }
    }
  })();
  childInitPromise = initPromise;
  return initPromise;
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: PROTOCOL_VERSION,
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
        const bin = discoverOpenHandsBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error: "openhands CLI not found in OPENHANDS_BINARY, ~/.local/bin, or PATH",
          });
          break;
        }
        const probeSpec = resolveSpawnSpec(bin, ["--version"]);
        const out = spawnSync(probeSpec.command, probeSpec.args, {
          encoding: "utf8",
          timeout: 5000,
          ...probeSpec.options,
        });
        if (out.status === 0) {
          const text = (out.stdout || out.stderr || "").trim();
          const firstLine = text.split(/\r?\n/)[0]?.trim().slice(0, 120) || null;
          sendResult(id, {
            available: true,
            binary_path: bin,
            version: firstLine,
            error: null,
          });
        } else {
          const detail =
            (out.stderr || out.stdout || out.error?.message || "").trim() ||
            `openhands --version exited with status ${out.status}`;
          sendResult(id, {
            available: false,
            binary_path: bin,
            version: null,
            error: detail.slice(0, 240),
          });
        }
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: discoverSessions() });
        break;
      }
      case "agenthub/models": {
        sendResult(id, { models: listModels() });
        break;
      }
      case "agenthub/history": {
        sendResult(id, { items: loadHistory(String(params.sessionId || "")) });
        break;
      }
      case "session/new": {
        await ensureChildInit();
        const sandboxRoot = getSandboxRoot();
        const hostCwd = params.cwd ? path.resolve(String(params.cwd)) : process.cwd();
        const childParams = {
          ...params,
          cwd: sandboxRoot,
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/new", childParams);
        const rawSid = String(res?.sessionId || "");
        const nativeSid = toNativeId(rawSid);
        if (nativeSid) {
          sessionHostRoots.set(nativeSid, hostCwd);
        }
        sendResult(id, {
          ...(res || {}),
          sessionId: nativeSid ? toPrefixedId(nativeSid) : "",
          cwd: hostCwd,
        });
        break;
      }
      case "session/load": {
        const nativeId = requireValidUuid(params.sessionId);
        await ensureChildInit();
        const sandboxRoot = getSandboxRoot();
        const hostCwd = params.cwd ? path.resolve(String(params.cwd)) : null;
        if (hostCwd) {
          sessionHostRoots.set(nativeId, hostCwd);
        }
        const childParams = {
          ...params,
          sessionId: nativeId,
          ...(hostCwd ? { cwd: sandboxRoot } : {}),
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/load", childParams);
        sendResult(id, {
          ...(res || {}),
          sessionId: toPrefixedId(nativeId),
          ...(hostCwd ? { cwd: hostCwd } : {}),
        });
        break;
      }
      case "session/prompt": {
        const nativeId = requireValidUuid(params.sessionId);
        const hostRoot = sessionHostRoots.get(nativeId) || null;
        const sandboxRoot = getSandboxRoot();
        let mappedPrompt = params.prompt;
        if (Array.isArray(params.prompt) && hostRoot) {
          try {
            mappedPrompt = mapPromptItemsToSandbox(params.prompt, hostRoot, sandboxRoot);
          } catch (mapErr) {
            const err = new Error(
              mapErr instanceof Error ? mapErr.message : String(mapErr),
            );
            err.code = -32602;
            throw err;
          }
        }
        const turn = registerTurn(nativeId);
        try {
          try {
            await ensureChildInit();
          } catch (initErr) {
            if (turn.cancelled) {
              sendResult(id, { stopReason: "cancelled" });
              break;
            }
            throw initErr;
          }
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          turn.dispatched = true;
          const res = await childRequest("session/prompt", {
            ...params,
            sessionId: nativeId,
            prompt: mappedPrompt,
          });
          sendResult(id, res);
        } finally {
          unregisterTurn(nativeId, turn);
        }
        break;
      }
      case "session/set_mode": {
        const nativeId = requireValidUuid(params.sessionId);
        await ensureChildInit();
        const res = await childRequest("session/set_mode", {
          ...params,
          sessionId: nativeId,
        });
        sendResult(id, res);
        break;
      }
      case "session/cancel": {
        const nativeId = requireValidUuid(params.sessionId);
        cancelSessionTurns(nativeId, params);
        sendResult(id, { cancelled: true });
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
      const entry = hostPermissions.get(String(msg.id));
      if (entry && childProc && !childProc.killed && childProc.exitCode === null) {
        hostPermissions.delete(String(msg.id));
        const response = msg.error
          ? { jsonrpc: "2.0", id: entry.childReqId, error: msg.error }
          : { jsonrpc: "2.0", id: entry.childReqId, result: msg.result };
        childProc.stdin.write(JSON.stringify(response) + "\n");
      }
      return;
    }
    if (msg.method === "session/cancel" && msg.id === undefined) {
      const nativeId = toNativeId(String(msg.params?.sessionId || ""));
      if (isValidSessionUuid(nativeId)) {
        cancelSessionTurns(nativeId, msg.params);
      }
      return;
    }
    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  rl.on("close", () => {
    void shutdownChild("stdin_eof", { exitCode: 0 });
  });

  process.on("SIGINT", () => {
    void shutdownChild("sigint", { exitCode: 0 });
  });

  process.on("SIGTERM", () => {
    void shutdownChild("sigterm", { exitCode: 0 });
  });
}
