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
  inspectOpenHandsBinary,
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
const PLUGIN_VERSION = "1.0.1";
const PROTOCOL_VERSION = 1;
const STDERR_CAPTURE_LIMIT = 4096;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;

function resolveTimeoutMs(envName, fallbackMs) {
  const raw = (process.env[envName] || "").trim();
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : fallbackMs;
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

function isChildAlive(proc = childProc) {
  return Boolean(proc && !proc.killed && proc.exitCode === null && proc.signalCode === null);
}

function writeChildStdin(proc, payload) {
  if (!isChildAlive(proc) || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
    throw new Error("OpenHands CLI child stdin is not writable");
  }
  proc.stdin.write(JSON.stringify(payload) + "\n");
}

function clearSessionHostPermissions(nativeId) {
  if (!nativeId) return;
  for (const [hostReqId, entry] of hostPermissions.entries()) {
    if (entry && entry.sessionId === nativeId) {
      hostPermissions.delete(hostReqId);
    }
  }
}

function terminateProcessWithEscalation(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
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
    // process may have already exited
  }
  const graceMs = getKillGraceMs();
  const killTimer = setTimeout(() => {
    cleanupTimers.delete(killTimer);
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }, graceMs);
  if (typeof killTimer.unref === "function") killTimer.unref();
  cleanupTimers.add(killTimer);
  proc.once("exit", () => {
    clearTimeout(killTimer);
    cleanupTimers.delete(killTimer);
  });
}

function formatOpenHandsSpawnError(bin, err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch OpenHands CLI (${bin}): permission denied (${code}). Ensure the binary is executable (for example, chmod +x) or update OPENHANDS_BINARY.`,
    );
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Failed to launch OpenHands CLI (${bin}): ${detail}. Verify that OpenHands CLI is installed and OPENHANDS_BINARY points to a valid executable.`,
  );
}

function classifyOpenHandsExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'openhands' in a terminal to check your installation.",
    };
  }
  const text = String(stderrText || "");
  if (
    /\b(unauthenticated|unauthorized|auth(?:entication|orization)?\s*(?:required|failed|error|expired)|invalid\s+api[\s_-]?key|api[\s_-]?key\s+(?:missing|invalid|required)|please\s+(?:sign\s*in|log\s*in|login|authenticate)|not\s+(?:logged|signed)\s+in|401)\b/i.test(
      text,
    )
  ) {
    return {
      category: "authentication error",
      hint: "Check your LLM API credentials or run 'openhands' in a terminal to verify configuration.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'openhands' in a terminal to verify.",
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
      hint: "Verify that OpenHands CLI is installed properly or update OPENHANDS_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'openhands' in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'openhands' in a terminal to inspect local diagnostics and check your installation or configuration.",
  };
}

function formatOpenHandsExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyOpenHandsExitDiagnostics(code, signal, stderrText);
  return new Error(`OpenHands CLI ACP process ${status} (${category}). ${hint}`);
}

function classifyOpenHandsProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `OpenHands CLI version probe timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'openhands --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `OpenHands CLI version probe failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update OPENHANDS_BINARY.`;
  }
  if (code === "ENOENT") {
    return "OpenHands CLI version probe failed (missing binary or dependency: ENOENT). Verify that OpenHands CLI is installed properly or update OPENHANDS_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "OpenHands CLI version probe failed (invalid executable: ENOEXEC). Verify that OPENHANDS_BINARY points to a runnable executable.";
  }
  return `OpenHands CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that OpenHands CLI is installed and OPENHANDS_BINARY points to a valid executable.`;
}

function probeOpenHandsBinary(bin) {
  const probeTimeoutMs = resolveTimeoutMs("OPENHANDS_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  let probeSpec;
  try {
    probeSpec = resolveSpawnSpec(bin, ["--version"]);
  } catch {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error:
        "OpenHands CLI version probe failed (invalid executable specification). Verify OPENHANDS_BINARY points to a valid executable.",
    };
  }
  const out = spawnSync(probeSpec.command, probeSpec.args, {
    encoding: "utf8",
    timeout: probeTimeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
    ...probeSpec.options,
  });
  if (out.error) {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: classifyOpenHandsProbeSpawnError(out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyOpenHandsExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `OpenHands CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyOpenHandsExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `OpenHands CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  const text = (out.stdout || out.stderr || "").trim();
  const firstLine = text.split(/\r?\n/)[0]?.trim().slice(0, 120) || null;
  return {
    available: true,
    binary_path: bin,
    version: firstLine,
    error: null,
  };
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
let childRl = null;
let childInitialized = false;
let childInitPromise = null;
let childInitProc = null;
let childNextId = 1;
let permSeq = 0;
let shutdownPromise = null;
const sessionHostRoots = new Map();

function cancelSessionTurns(nativeId, cancelParams = {}) {
  clearSessionHostPermissions(nativeId);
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
  if (isChildAlive(childProc)) {
    return childProc;
  }
  const { binary: bin, error } = inspectOpenHandsBinary();
  if (!bin) {
    throw new Error(error);
  }
  const spec = resolveSpawnSpec(bin, ["acp"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });
  childProc = proc;
  childInitialized = false;
  childInitPromise = null;
  childInitProc = null;

  const stderrCollector = createStderrCollector();
  if (proc.stderr) {
    proc.stderr.on("data", (chunk) => stderrCollector.append(chunk));
  }
  if (proc.stdin) {
    proc.stdin.on("error", () => {
      // Handled by proc error/close listeners and guarded stdin writes
    });
  }

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  childRl = rl;

  let closed = false;
  const failPendingForChild = (err) => {
    for (const [reqId, pending] of childPending.entries()) {
      if (pending.proc !== proc) continue;
      childPending.delete(reqId);
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    try {
      rl.close();
    } catch {
      // ignore
    }
    if (childRl === rl) {
      childRl = null;
    }
    if (childProc === proc) {
      hostPermissions.clear();
      activeTurns.clear();
      childProc = null;
      childInitialized = false;
    }
    if (childInitProc === proc) {
      childInitPromise = null;
      childInitProc = null;
    }
  };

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
      if (pending && pending.proc === proc) {
        childPending.delete(String(msg.id));
        clearTimeout(pending.timer);
        if (msg.error) {
          const err = new Error(
            msg.error.message ||
              "OpenHands CLI ACP returned an unspecified error. Check your OpenHands CLI configuration and try again.",
          );
          if (typeof msg.error.code === "number") err.code = msg.error.code;
          pending.reject(err);
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }
    if (childProc !== proc) return;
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

  proc.on("error", (err) => {
    if (closed) return;
    closed = true;
    failPendingForChild(formatOpenHandsSpawnError(bin, err));
  });

  proc.on("close", (code, signal) => {
    if (closed) return;
    closed = true;
    failPendingForChild(formatOpenHandsExitError(code, signal, stderrCollector.getText()));
  });

  return proc;
}

function childRequest(method, params) {
  const proc = ensureOpenHandsChild();
  const id = childNextId++;
  const timeoutMs =
    method === "session/prompt"
      ? resolveTimeoutMs("OPENHANDS_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
      : resolveTimeoutMs("OPENHANDS_REQUEST_TIMEOUT_MS", DEFAULT_CONTROL_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = childPending.get(String(id));
      if (!pending) return;
      childPending.delete(String(id));
      if (method === "session/prompt" && params?.sessionId) {
        clearSessionHostPermissions(String(params.sessionId));
        try {
          writeChildStdin(proc, {
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: params.sessionId },
          });
        } catch {
          // ignore
        }
      } else if ((method === "initialize" || !childInitialized) && childProc === proc) {
        const rlToClose = childRl;
        childProc = null;
        childRl = null;
        childInitialized = false;
        if (childInitProc === proc) {
          childInitPromise = null;
          childInitProc = null;
        }
        if (rlToClose) {
          try {
            rlToClose.close();
          } catch {
            // ignore
          }
        }
        terminateProcessWithEscalation(proc);
      }
      reject(
        new Error(
          `OpenHands CLI request '${method}' timed out after ${formatDuration(timeoutMs)}. Run 'openhands' in a terminal to verify your configuration and confirm the CLI is responsive.`,
        ),
      );
    }, timeoutMs);
    childPending.set(String(id), { resolve, reject, timer, proc });
    try {
      writeChildStdin(proc, { jsonrpc: "2.0", id, method, params });
    } catch (err) {
      childPending.delete(String(id));
      clearTimeout(timer);
      reject(
        new Error(
          `Failed to send '${method}' request to OpenHands CLI: ${err instanceof Error ? err.message : String(err)}. Retry or restart the session.`,
        ),
      );
    }
  });
}

function childNotify(method, params) {
  if (!isChildAlive(childProc)) return false;
  try {
    writeChildStdin(childProc, { jsonrpc: "2.0", method, params });
    return true;
  } catch {
    return false;
  }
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
        const { binary: bin, error } = inspectOpenHandsBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error,
          });
          break;
        }
        sendResult(id, probeOpenHandsBinary(bin));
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
      if (entry && isChildAlive(childProc)) {
        hostPermissions.delete(String(msg.id));
        const response = msg.error
          ? { jsonrpc: "2.0", id: entry.childReqId, error: msg.error }
          : { jsonrpc: "2.0", id: entry.childReqId, result: msg.result };
        try {
          writeChildStdin(childProc, response);
        } catch {
          // ignore
        }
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
