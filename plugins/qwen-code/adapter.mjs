import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import {
  toPrefixedId,
  toNativeId,
  isValidNativeSessionId,
  attachUtf8LineReader,
  resolveSpawnSpec,
  discoverQwenBinary,
  discoverSessions,
  loadHistory,
  listModels,
  activePrompts,
  registerPromptTurn,
  unregisterPromptTurn,
  requireValidNativeId,
} from "./support.mjs";
export { isValidNativeSessionId, attachUtf8LineReader, resolveSpawnSpec } from "./support.mjs";


const PLUGIN_NAME = "agenthub-qwen-code-acp";
const PLUGIN_VERSION = "1.0.0";

function writeOut(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  writeOut({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const errObj = { code, message };
  if (data !== undefined) errObj.data = data;
  writeOut({ jsonrpc: "2.0", id, error: errObj });
}

let childProc = null;
let childNextId = 1;
let permSeq = 0;
const childPending = new Map();
const childInitPromises = new WeakMap();
const hostPermissions = new Map();
const sessionModels = new Map();

function cancelSession(nativeId, params = {}) {
  const turns = activePrompts.get(nativeId);
  if (turns) {
    for (const turn of turns) {
      turn.cancelled = true;
    }
  }
  if (childProc && !childProc.killed) {
    childProc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { ...params, sessionId: nativeId },
      }) + "\n",
    );
  }
}

function createMissingCliError() {
  const err = new Error("qwen CLI not found in PATH or ~/.local/bin (install @qwen-code/qwen-code)");
  err.rpcCode = -32000;
  err.rpcData = { code: "QWEN_CLI_NOT_FOUND", binary: "qwen" };
  return err;
}

function ensureQwenChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverQwenBinary();
  if (!bin) {
    throw createMissingCliError();
  }
  const spec = resolveSpawnSpec(bin, ["--acp"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "ignore"],
    ...spec.options,
  });
  childProc = proc;

  attachUtf8LineReader(proc.stdout, (line) => {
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
        if (msg.error) {
          const err = new Error(msg.error.message || "qwen_acp_error");
          err.rpcCode = msg.error.code;
          err.rpcData = msg.error.data;
          p.reject(err);
        } else {
          p.resolve(msg.result ?? null);
        }
      }
      return;
    }

    if (msg.method === "session/update" && msg.params?.sessionId) {
      msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      writeOut(msg);
      return;
    }

    if (msg.method === "session/request_permission") {
      permSeq += 1;
      const hostReqId = `qwenperm_${permSeq}_${Date.now()}`;
      hostPermissions.set(hostReqId, msg.id);
      if (msg.params?.sessionId) {
        msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      }
      writeOut({ ...msg, id: hostReqId });
    }
  });

  const cleanupChild = (reason) => {
    childInitPromises.delete(proc);
    if (childProc !== proc) return;
    for (const [, p] of childPending.entries()) {
      p.reject(new Error(reason));
    }
    childPending.clear();
    hostPermissions.clear();
    sessionModels.clear();
    childProc = null;
  };

  proc.on("exit", () => cleanupChild("qwen_acp_exited"));
  proc.on("error", (err) => cleanupChild(err?.message || "qwen_acp_error"));

  return proc;
}

function childRequestForProc(proc, method, params) {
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
  return childRequestForProc(ensureQwenChild(), method, params);
}

async function ensureChildInit() {
  const proc = ensureQwenChild();
  let initPromise = childInitPromises.get(proc);
  if (!initPromise) {
    initPromise = childRequestForProc(proc, "initialize", {
      protocolVersion: "1.0",
      clientInfo: { name: "AgentHub", version: "2.8.0" },
      clientCapabilities: {},
    }).catch((err) => {
      if (childInitPromises.get(proc) === initPromise) {
        childInitPromises.delete(proc);
      }
      throw err;
    });
    childInitPromises.set(proc, initPromise);
  }
  await initPromise;
}

async function applySessionModel(nativeId, modelId, extraParams = {}, isCancelled = null) {
  const cleanModel = String(modelId || "").trim();
  if (!cleanModel) return null;
  try {
    const res = await childRequest("session/set_model", {
      ...extraParams,
      sessionId: nativeId,
      modelId: cleanModel,
    });
    sessionModels.set(nativeId, cleanModel);
    return res;
  } catch (err) {
    if (isCancelled?.()) return null;
    const fallbackRes = await childRequest("session/set_config_option", {
      sessionId: nativeId,
      configId: "model",
      value: cleanModel,
    });
    sessionModels.set(nativeId, cleanModel);
    return fallbackRes;
  }
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: params.protocolVersion || "1.0",
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: true },
          capabilities: {
            probe: true,
            discover: true,
            launch: true,
            resume: true,
            models: true,
            modes: true,
            history: true,
            cancel: true,
            approvals: true,
            permissions: true,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const bin = discoverQwenBinary();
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
            : "qwen CLI not found in PATH or ~/.local/bin (install @qwen-code/qwen-code)",
        });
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
        const res = await childRequest("session/new", params);
        const nativeId = res?.sessionId ? String(res.sessionId) : "";
        if (nativeId && res?.models?.currentModelId) {
          sessionModels.set(nativeId, String(res.models.currentModelId));
        }
        const metaModel = typeof params?._meta?.model === "string" ? params._meta.model.trim() : "";
        if (nativeId && metaModel) {
          await applySessionModel(nativeId, metaModel);
          if (res?.models && typeof res.models === "object") {
            res.models = { ...res.models, currentModelId: metaModel };
          }
        }
        const sid = nativeId ? toPrefixedId(nativeId) : "";
        sendResult(id, { ...res, sessionId: sid });
        break;
      }
      case "session/load": {
        const nativeId = requireValidNativeId(params.sessionId);
        await ensureChildInit();
        const nextParams = { ...params, sessionId: nativeId };
        const res = await childRequest("session/load", nextParams);
        if (res?.models?.currentModelId) {
          sessionModels.set(nativeId, String(res.models.currentModelId));
        }
        const metaModel = typeof params?._meta?.model === "string" ? params._meta.model.trim() : "";
        if (metaModel) {
          await applySessionModel(nativeId, metaModel);
        }
        sendResult(id, { ...res, sessionId: toPrefixedId(nativeId) });
        break;
      }
      case "session/prompt": {
        const nativeId = requireValidNativeId(params.sessionId);
        const turn = registerPromptTurn(nativeId);
        try {
          await ensureChildInit();
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          const metaModel = typeof params?._meta?.model === "string" ? params._meta.model.trim() : "";
          if (metaModel && sessionModels.get(nativeId) !== metaModel) {
            await applySessionModel(nativeId, metaModel, {}, () => turn.cancelled);
            if (turn.cancelled) {
              sendResult(id, { stopReason: "cancelled" });
              break;
            }
          }
          const nextParams = { ...params, sessionId: nativeId };
          const res = await childRequest("session/prompt", nextParams);
          sendResult(id, res);
        } finally {
          unregisterPromptTurn(nativeId, turn);
        }
        break;
      }
      case "session/set_model": {
        const nativeId = requireValidNativeId(params.sessionId);
        const modelId = String(params.modelId ?? params.model ?? "").trim();
        if (!modelId) {
          sendError(id, -32602, "Missing modelId");
          break;
        }
        await ensureChildInit();
        const { sessionId: _ignored, ...rest } = params;
        const res = await applySessionModel(nativeId, modelId, rest);
        sendResult(id, res && typeof res === "object" && res.sessionId
          ? { ...res, sessionId: toPrefixedId(String(res.sessionId)) }
          : res);
        break;
      }
      case "session/set_mode": {
        const nativeId = requireValidNativeId(params.sessionId);
        await ensureChildInit();
        const res = await childRequest("session/set_mode", { ...params, sessionId: nativeId });
        sendResult(id, res && typeof res === "object" && res.sessionId
          ? { ...res, sessionId: toPrefixedId(String(res.sessionId)) }
          : res);
        break;
      }
      case "session/set_config_option": {
        const nativeId = requireValidNativeId(params.sessionId);
        await ensureChildInit();
        const res = await childRequest("session/set_config_option", { ...params, sessionId: nativeId });
        if (params.configId === "model" && typeof params.value === "string" && params.value.trim()) {
          sessionModels.set(nativeId, params.value.trim());
        }
        sendResult(id, res && typeof res === "object" && res.sessionId
          ? { ...res, sessionId: toPrefixedId(String(res.sessionId)) }
          : res);
        break;
      }
      case "session/cancel": {
        const nativeId = requireValidNativeId(params.sessionId);
        cancelSession(nativeId, params);
        sendResult(id, { cancelled: true });
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const code = typeof err?.rpcCode === "number" ? err.rpcCode : -32000;
    const message = err instanceof Error ? err.message : String(err);
    sendError(id, code, message, err?.rpcData);
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  attachUtf8LineReader(
    process.stdin,
    (line) => {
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
          const reply = { jsonrpc: "2.0", id: childReqId };
          if (msg.error) reply.error = msg.error;
          else reply.result = msg.result;
          childProc.stdin.write(JSON.stringify(reply) + "\n");
        }
        return;
      }

      if (msg.method === "session/cancel" && msg.id === undefined) {
        const nativeId = toNativeId(String(msg.params?.sessionId || ""));
        if (isValidNativeSessionId(nativeId)) {
          cancelSession(nativeId, msg.params || {});
        }
        return;
      }

      if (msg.id !== undefined && msg.method) {
        void handleRequest(msg);
      }
    },
    () => {
      if (childProc && !childProc.killed) {
        try {
          childProc.kill();
        } catch {
          // ignore
        }
      }
      process.exit(0);
    },
  );
}
