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
  inspectClineBinary,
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
const STDERR_CAPTURE_LIMIT = 4096;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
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

function formatClineSpawnError(bin, err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch Cline CLI (${bin}): permission denied (${code}). Ensure the binary is executable (for example, chmod +x) or update CLINE_BINARY.`,
    );
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Failed to launch Cline CLI (${bin}): ${detail}. Verify that Cline CLI is installed and CLINE_BINARY points to a valid executable.`,
  );
}

function classifyClineExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'cline' in a terminal to check your installation.",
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
      hint: "Run 'cline auth' or 'cline' in a terminal to sign in or refresh your credentials.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'cline' in a terminal to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Cline CLI is installed properly or update CLINE_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'cline' in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'cline' in a terminal to inspect local diagnostics and check your installation or authentication.",
  };
}

function formatClineExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyClineExitDiagnostics(code, signal, stderrText);
  return new Error(`Cline CLI ACP process ${status} (${category}). ${hint}`);
}

function classifyClineProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `Cline CLI version probe timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'cline --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Cline CLI version probe failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update CLINE_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Cline CLI version probe failed (missing binary or dependency: ENOENT). Verify that Cline CLI is installed properly or update CLINE_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Cline CLI version probe failed (invalid executable: ENOEXEC). Verify that CLINE_BINARY points to a runnable executable.";
  }
  return `Cline CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Cline CLI is installed and CLINE_BINARY points to a valid executable.`;
}

function probeClineBinary(bin) {
  const probeTimeoutMs = resolveTimeoutMs("CLINE_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  let probeSpec;
  try {
    probeSpec = resolveSpawnSpec(bin, ["--version"]);
  } catch {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error:
        "Cline CLI version probe failed (invalid executable specification). Verify CLINE_BINARY points to a valid executable.",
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
      error: classifyClineProbeSpawnError(out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyClineExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `Cline CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyClineExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `Cline CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  return {
    available: true,
    binary_path: bin,
    version: (out.stdout || "").trim().slice(0, 80) || null,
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
  if (childProc && !childProc.killed && childProc.exitCode === null && childProc.signalCode === null) {
    const nextParams = { ...(params || {}), sessionId: nativeId };
    try {
      childProc.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n",
      );
    } catch {
      // ignore write errors when child is closing
    }
  }
}

function ensureClineChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null && childProc.signalCode === null) {
    return childProc;
  }
  const { binary: bin, error } = inspectClineBinary();
  if (!bin) {
    throw new Error(error);
  }
  assertSafeClineArgs(CLINE_ACP_ARGS);
  const spec = resolveSpawnSpec(bin, [...CLINE_ACP_ARGS]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });
  childProc = proc;
  childInitProc = null;
  childInitPromise = null;

  const stderrCollector = createStderrCollector();
  if (proc.stderr) {
    proc.stderr.on("data", (chunk) => stderrCollector.append(chunk));
  }
  if (proc.stdin) {
    proc.stdin.on("error", () => {
      // Handled by proc error/close listeners
    });
  }

  let closed = false;
  const failPendingForChild = (err) => {
    for (const [reqId, p] of childPending.entries()) {
      if (p.proc !== proc) continue;
      childPending.delete(reqId);
      clearTimeout(p.timer);
      p.reject(err);
    }
    if (childInitProc === proc) {
      childInitProc = null;
      childInitPromise = null;
    }
    if (childProc === proc) {
      hostPermissions.clear();
      sessionRuntimeState.clear();
      pendingPromptTurns.clear();
      childProc = null;
    }
  };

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
          pending.reject(
            new Error(
              msg.error.message ||
                "Cline CLI ACP returned an unspecified error. Check your Cline CLI configuration and try again.",
            ),
          );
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

  proc.on("error", (err) => {
    if (closed) return;
    closed = true;
    failPendingForChild(formatClineSpawnError(bin, err));
  });

  proc.on("close", (code, signal) => {
    if (closed) return;
    closed = true;
    failPendingForChild(formatClineExitError(code, signal, stderrCollector.getText()));
  });

  return proc;
}

function childRequestOnProc(proc, method, params) {
  const id = childNextId++;
  const timeoutMs =
    method === "session/prompt"
      ? resolveTimeoutMs("CLINE_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
      : resolveTimeoutMs("CLINE_REQUEST_TIMEOUT_MS", DEFAULT_CONTROL_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = childPending.get(String(id));
      if (!pending) return;
      childPending.delete(String(id));
      if (
        method === "session/prompt" &&
        params?.sessionId &&
        !proc.killed &&
        proc.exitCode === null &&
        proc.signalCode === null
      ) {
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
      } else if (method !== "session/prompt") {
        if (childInitProc === proc) {
          childInitProc = null;
          childInitPromise = null;
        }
        if (childProc === proc) {
          hostPermissions.clear();
          sessionRuntimeState.clear();
          pendingPromptTurns.clear();
          childProc = null;
        }
        if (!proc.killed && proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      reject(
        new Error(
          `Cline CLI request '${method}' timed out after ${formatDuration(timeoutMs)}. Run 'cline' in a terminal to complete sign-in or verify the CLI is responsive.`,
        ),
      );
    }, timeoutMs);
    childPending.set(String(id), { resolve, reject, timer, proc });
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch (err) {
      childPending.delete(String(id));
      clearTimeout(timer);
      reject(
        new Error(
          `Failed to send '${method}' request to Cline CLI: ${err instanceof Error ? err.message : String(err)}. Retry or restart the session.`,
        ),
      );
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
        const { binary: bin, error } = inspectClineBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error,
          });
          break;
        }
        sendResult(id, probeClineBinary(bin));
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
          if (
            turn.cancelled &&
            !turn.dispatched &&
            childProc &&
            !childProc.killed &&
            childProc.exitCode === null &&
            childProc.signalCode === null
          ) {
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
      if (
        childReqId !== undefined &&
        childProc &&
        !childProc.killed &&
        childProc.exitCode === null &&
        childProc.signalCode === null
      ) {
        hostPermissions.delete(String(msg.id));
        const reply =
          msg.error !== undefined
            ? { jsonrpc: "2.0", id: childReqId, error: msg.error }
            : { jsonrpc: "2.0", id: childReqId, result: msg.result };
        try {
          childProc.stdin.write(JSON.stringify(reply) + "\n");
        } catch {
          // ignore write errors when child is closing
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
    if (childProc && !childProc.killed) {
      try {
        childProc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    process.exit(0);
  });
}
