import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  toPrefixedId,
  toNativeId,
  isValidNativeSessionId,
  resolveSpawnSpec,
  inspectVibeBinary,
  listModels,
  discoverSessions,
  loadHistory,
  resolveChildCwd,
  activePromptTurns,
  registerPromptTurn,
  unregisterPromptTurn,
  forceKillChild,
} from "./support.mjs";
export { isValidNativeSessionId, resolveSpawnSpec, inspectVibeBinary } from "./support.mjs";


const PLUGIN_NAME = "agenthub-mistral-vibe-acp";
const PLUGIN_VERSION = "1.0.0";
const REAP_TIMEOUT_MS = 1500;
const STDERR_CAPTURE_LIMIT = 4096;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;

function resolveTimeoutMs(envName, fallbackMs) {
  const raw = (process.env[envName] || "").trim();
  if (!/^\d+$/.test(raw)) return fallbackMs;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : fallbackMs;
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

function classifyVibeExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'vibe-acp --version' locally to check your installation.",
    };
  }
  const text = String(stderrText || "");
  if (
    /\b(unauthenticated|unauthorized|auth(?:entication|orization)?\s*(?:required|failed|error|expired)|invalid\s+api[\s_-]?key|api[\s_-]?key\s+(?:missing|invalid|required)|mistral_api_key|please\s+(?:sign\s*in|log\s*in|login|authenticate)|not\s+(?:logged|signed)\s+in|401)\b/i.test(
      text,
    )
  ) {
    return {
      category: "authentication error",
      hint: "Check your MISTRAL_API_KEY or run 'vibe-acp' in a terminal to refresh your credentials.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'vibe-acp --version' locally to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found|modulenotfounderror)\b/i.test(
      text,
    )
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Mistral Vibe is installed properly or update VIBE_ACP_BIN.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'vibe-acp' locally to inspect diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'vibe-acp --version' locally to inspect diagnostics and check your installation or authentication.",
  };
}

function formatVibeExitReason(code, signal, stderrText) {
  if (signal) {
    const { category, hint } = classifyVibeExitDiagnostics(code, signal, stderrText);
    return `vibe-acp terminated unexpectedly (category=process_signal, signal=${signal}, ${category}). ${hint}`;
  }
  if (code !== null && code !== 0) {
    const { category, hint } = classifyVibeExitDiagnostics(code, null, stderrText);
    return `vibe-acp exited unexpectedly (category=process_exit, code=${code}, ${category}). ${hint}`;
  }
  return `vibe-acp closed unexpectedly (category=process_closed, code=${code ?? "null"}). Retry or check local vibe-acp configuration.`;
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
let shuttingDown = false;
const childPending = new Map();
const hostPermissions = new Map();
const sessionModels = new Map();

function cancelSession(nativeId, params) {
  const turns = activePromptTurns.get(nativeId);
  if (turns) {
    for (const turn of turns) {
      turn.cancelled = true;
    }
  }
  if (childProc && !childProc.killed && childProc.stdin && !childProc.stdin.destroyed) {
    const nextParams = { ...(params && typeof params === "object" ? params : {}), sessionId: nativeId };
    childProc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n",
    );
  }
}

function resetChildState(proc, reason) {
  for (const [reqId, p] of childPending.entries()) {
    if (p.proc !== proc) continue;
    childPending.delete(reqId);
    clearTimeout(p.timer);
    p.reject(new Error(reason));
  }
  if (childProc !== proc) return;
  hostPermissions.clear();
  sessionModels.clear();
  childProc = null;
  childInitialized = false;
  childInitPromise = null;
}

function ensureVibeChild(cwd) {
  if (childProc && !childProc.killed && childProc.exitCode === null && childProc.signalCode === null) {
    return childProc;
  }
  const { binary: bin, error: inspectError } = inspectVibeBinary();
  if (!bin) {
    throw new Error(inspectError);
  }
  const spec = resolveSpawnSpec(bin, []);
  const proc = spawn(spec.command, spec.args, {
    cwd: resolveChildCwd(cwd),
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });
  childProc = proc;
  childInitialized = false;
  childInitPromise = null;

  const stderrCollector = createStderrCollector();
  if (proc.stderr) {
    proc.stderr.on("data", (chunk) => stderrCollector.append(chunk));
  }
  if (proc.stdin) {
    proc.stdin.on("error", () => {
      // ignore EPIPE during teardown
    });
  }

  let closed = false;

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

    if (msg.id !== undefined && msg.method === undefined) {
      const pending = childPending.get(String(msg.id));
      if (pending) {
        childPending.delete(String(msg.id));
        clearTimeout(pending.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || "vibe_acp_error");
          if (typeof msg.error.code === "number") err.rpcCode = msg.error.code;
          pending.reject(err);
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }

    if (msg.method === "session/update") {
      const nextParams = msg.params && typeof msg.params === "object" ? { ...msg.params } : {};
      if (nextParams.sessionId) {
        nextParams.sessionId = toPrefixedId(String(nextParams.sessionId));
      }
      writeOut({ jsonrpc: "2.0", method: "session/update", params: nextParams });
      return;
    }

    if (msg.method === "session/request_permission") {
      permSeq += 1;
      const hostReqId = `vibeperm_${Date.now()}_${permSeq}`;
      hostPermissions.set(hostReqId, msg.id);
      const nextParams = msg.params && typeof msg.params === "object" ? { ...msg.params } : {};
      if (nextParams.sessionId) {
        nextParams.sessionId = toPrefixedId(String(nextParams.sessionId));
      }
      writeOut({ jsonrpc: "2.0", id: hostReqId, method: msg.method, params: nextParams });
    }
  });

  proc.on("error", (err) => {
    if (closed) return;
    closed = true;
    const errCode =
      err && typeof err === "object" && "code" in err && err.code
        ? String(err.code)
        : "unknown";
    resetChildState(
      proc,
      `vibe-acp failed to start (category=spawn_error, code=${errCode}). Verify VIBE_ACP_BIN or PATH configuration.`,
    );
  });

  proc.on("close", (code, signal) => {
    if (closed) return;
    closed = true;
    resetChildState(proc, formatVibeExitReason(code, signal, stderrCollector.getText()));
  });

  return proc;
}

function childRequest(method, params, cwd) {
  const proc = ensureVibeChild(cwd);
  const id = childNextId++;
  const timeoutMs =
    method === "session/prompt"
      ? resolveTimeoutMs("VIBE_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
      : resolveTimeoutMs("VIBE_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = childPending.get(String(id));
      if (!pending) return;
      childPending.delete(String(id));
      const timeoutMsg = `vibe-acp request '${method}' timed out after ${formatDuration(timeoutMs)}. Run 'vibe-acp --version' locally to verify responsiveness.`;
      if (method === "session/prompt" && params?.sessionId && !proc.killed && proc.stdin && !proc.stdin.destroyed) {
        try {
          proc.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/cancel",
              params: { sessionId: params.sessionId },
            }) + "\n",
          );
        } catch {
          // ignore
        }
      } else if (!childInitialized && childProc === proc) {
        forceKillChild(proc);
        resetChildState(proc, timeoutMsg);
      }
      reject(new Error(timeoutMsg));
    }, timeoutMs);
    childPending.set(String(id), { resolve, reject, timer, proc });
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch (err) {
      childPending.delete(String(id));
      clearTimeout(timer);
      reject(err);
    }
  });
}

async function ensureChildInit(cwd) {
  ensureVibeChild(cwd);
  if (childInitialized) return;
  if (!childInitPromise) {
    childInitPromise = childRequest(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: { name: "AgentHub", version: "2.8.0" },
        clientCapabilities: {},
      },
      cwd,
    ).then(() => {
      childInitialized = true;
    }).catch((err) => {
      childInitPromise = null;
      throw err;
    });
  }
  await childInitPromise;
}

async function applySessionModelIfNeeded(nativeSid, requestedModel, cwd) {
  const model = typeof requestedModel === "string" ? requestedModel.trim() : "";
  if (!model || !nativeSid) return;
  if (sessionModels.get(nativeSid) === model) return;
  await childRequest(
    "session/set_config_option",
    {
      sessionId: nativeSid,
      configId: "model",
      value: model,
    },
    cwd,
  );
  sessionModels.set(nativeSid, model);
}

function reapChildProcess(timeoutMs = REAP_TIMEOUT_MS) {
  const proc = childProc;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    let graceTimer = null;
    let killTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve();
    };

    proc.once("exit", finish);

    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.end();
      }
    } catch {
      // ignore
    }

    try {
      proc.kill("SIGTERM");
    } catch {
      finish();
      return;
    }

    graceTimer = setTimeout(() => {
      forceKillChild(proc);
      killTimer = setTimeout(finish, 300);
      killTimer.unref?.();
    }, timeoutMs);
    graceTimer.unref?.();
  });
}

async function shutdownAndExit(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  await reapChildProcess(REAP_TIMEOUT_MS);
  process.exit(code);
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
        const { binary: bin, error: inspectError } = inspectVibeBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error: inspectError,
          });
          break;
        }
        const probeTimeoutMs = resolveTimeoutMs("VIBE_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
        let version = null;
        let error = null;
        let available = false;
        try {
          const probeSpec = resolveSpawnSpec(bin, ["--version"]);
          const out = spawnSync(probeSpec.command, probeSpec.args, {
            encoding: "utf8",
            timeout: probeTimeoutMs,
            killSignal: "SIGKILL",
            maxBuffer: 1024 * 1024,
            ...probeSpec.options,
          });
          if (out.error) {
            const errCode =
              typeof out.error === "object" && "code" in out.error && out.error.code
                ? String(out.error.code)
                : "unknown";
            if (errCode === "ETIMEDOUT") {
              error = `vibe-acp --version timed out after ${formatDuration(probeTimeoutMs)} (category=probe_timeout). Verify vibe-acp responsiveness locally.`;
            } else if (errCode === "EACCES" || errCode === "EPERM") {
              error = `vibe-acp --version failed to execute (category=probe_spawn_error, code=${errCode}, permission error). Ensure the binary is executable (chmod +x) or update VIBE_ACP_BIN.`;
            } else if (errCode === "ENOENT") {
              error = "vibe-acp --version failed to execute (category=probe_spawn_error, code=ENOENT, missing binary or dependency). Verify VIBE_ACP_BIN or PATH configuration.";
            } else if (errCode === "ENOEXEC") {
              error = "vibe-acp --version failed to execute (category=probe_spawn_error, code=ENOEXEC, invalid executable). Verify VIBE_ACP_BIN points to a runnable executable.";
            } else {
              error = `vibe-acp --version failed to execute (category=probe_spawn_error, code=${errCode}). Verify VIBE_ACP_BIN or PATH configuration.`;
            }
          } else if (out.status === 0) {
            available = true;
            const rawVer = (out.stdout || "").trim();
            version = rawVer ? rawVer.split(/\r?\n/)[0].trim().slice(0, 80) : null;
          } else if (out.signal) {
            const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
            const { category, hint } = classifyVibeExitDiagnostics(out.status, out.signal, stderrText);
            error = `vibe-acp --version terminated by signal (category=probe_signal, signal=${out.signal}, ${category}). ${hint}`;
          } else {
            const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
            const { category, hint } = classifyVibeExitDiagnostics(out.status, null, stderrText);
            error = `vibe-acp --version failed (category=probe_exit, code=${out.status ?? "unknown"}, ${category}). ${hint}`;
          }
        } catch (err) {
          const errCode =
            err && typeof err === "object" && "code" in err && err.code
              ? String(err.code)
              : "unknown";
          error = `vibe-acp probe failed (category=probe_error, code=${errCode}). Verify VIBE_ACP_BIN or PATH configuration.`;
        }
        sendResult(id, {
          available,
          binary_path: bin,
          version,
          error,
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
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        sendResult(id, { items: loadHistory(nativeId) });
        break;
      }
      case "session/new": {
        const cwd = resolveChildCwd(params?.cwd);
        await ensureChildInit(cwd);
        const childParams = {
          ...params,
          cwd,
          mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/new", childParams, cwd);
        const nativeSid = res?.sessionId ? String(res.sessionId) : "";
        if (nativeSid && params?._meta?.model) {
          await applySessionModelIfNeeded(nativeSid, params._meta.model, cwd);
        }
        sendResult(id, { ...res, sessionId: nativeSid ? toPrefixedId(nativeSid) : "" });
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const cwd = resolveChildCwd(params?.cwd);
        await ensureChildInit(cwd);
        const childParams = {
          ...params,
          sessionId: nativeId,
          cwd,
          mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/load", childParams, cwd);
        sendResult(id, { ...res, sessionId: toPrefixedId(nativeId) });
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
          const cwd = resolveChildCwd(params?.cwd);
          await ensureChildInit(cwd);
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          if (params?._meta?.model) {
            await applySessionModelIfNeeded(nativeId, params._meta.model, cwd);
          }
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          const childParams = { ...params, sessionId: nativeId };
          const res = await childRequest("session/prompt", childParams, cwd);
          sendResult(id, res);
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
        sendResult(id, {});
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const code = typeof err?.rpcCode === "number" ? err.rpcCode : -32000;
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
      const childReqId = hostPermissions.get(key);
      if (childReqId !== undefined) {
        hostPermissions.delete(key);
        if (childProc && !childProc.killed && childProc.stdin && !childProc.stdin.destroyed) {
          if (msg.error !== undefined) {
            childProc.stdin.write(
              JSON.stringify({ jsonrpc: "2.0", id: childReqId, error: msg.error }) + "\n",
            );
          } else {
            const result = msg.result ?? { outcome: { outcome: "cancelled" } };
            childProc.stdin.write(
              JSON.stringify({ jsonrpc: "2.0", id: childReqId, result }) + "\n",
            );
          }
        }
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
    void shutdownAndExit(0);
  });
  process.on("SIGINT", () => {
    void shutdownAndExit(0);
  });
  process.on("SIGTERM", () => {
    void shutdownAndExit(0);
  });
}
