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
  inspectKiroBinary,
  discoverKiroBinary,
  parseMajorVersion,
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
export {
  resolveSpawnSpec,
  getWorkspaceTrust,
  buildAcpArgs,
  inspectKiroBinary,
  discoverKiroBinary,
} from "./support.mjs";


const PLUGIN_NAME = "agenthub-kiro-cli-acp";
const PLUGIN_VERSION = "1.0.1";
const UPSTREAM_TARGET_VERSION = "3.14.0";
const STDERR_CAPTURE_LIMIT = 4096;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function resolveTimeoutMs(envName, fallbackMs) {
  const raw = String(process.env[envName] || "").trim();
  if (!/^\d+$/.test(raw)) return fallbackMs;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_TIMEOUT_MS
    ? parsed
    : fallbackMs;
}

function formatDuration(ms) {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

function createStderrCollector(limit = STDERR_CAPTURE_LIMIT) {
  let text = "";
  let bytes = 0;
  let lineRemainder = "";
  const trustLines = [];
  let trustBytes = 0;

  const recordTrustLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || !/workspace-trust:/i.test(trimmed)) return;
    if (trustBytes >= limit) return;
    const buf = Buffer.from(trimmed, "utf8");
    const remaining = limit - trustBytes;
    const bounded = buf.length > remaining ? buf.subarray(0, remaining).toString("utf8") : trimmed;
    if (bounded) {
      trustLines.push(bounded);
      trustBytes += Buffer.byteLength(bounded, "utf8");
    }
  };

  return {
    append(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (bytes < limit) {
        const remaining = limit - bytes;
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        text += slice.toString("utf8");
        bytes += slice.length;
      }
      if (trustBytes < limit) {
        const combined = lineRemainder + buf.toString("utf8");
        const parts = combined.split(/\r?\n/);
        lineRemainder = (parts.pop() || "").slice(0, limit);
        for (const line of parts) {
          recordTrustLine(line);
        }
      }
    },
    getText() {
      return text.trim();
    },
    getTrustDiagnostics() {
      const result = [...trustLines];
      if (lineRemainder) {
        const trimmed = lineRemainder.trim();
        if (trimmed && /workspace-trust:/i.test(trimmed) && trustBytes < limit) {
          const remaining = limit - trustBytes;
          const buf = Buffer.from(trimmed, "utf8");
          const bounded = buf.length > remaining ? buf.subarray(0, remaining).toString("utf8") : trimmed;
          if (bounded) result.push(bounded);
        }
      }
      return result;
    },
  };
}

function classifyKiroExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'kiro-cli --version' locally to check your installation.",
    };
  }
  const text = String(stderrText || "");
  if (
    /\b(unauthenticated|unauthorized|auth(?:entication|orization)?\s*(?:required|failed|error|expired)|invalid\s+(?:token|credentials?|api[\s_-]?key)|sso\s+(?:expired|required|login)|builder\s+id|please\s+(?:sign\s*in|log\s*in|login|authenticate)|not\s+(?:logged|signed)\s+in|401)\b/i.test(
      text,
    )
  ) {
    return {
      category: "authentication error",
      hint: "Run 'kiro-cli login' in a terminal to sign in or refresh your credentials.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'kiro-cli --version' locally to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found|shared\s+libraries|not\s+found)\b/i.test(
      text,
    )
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Kiro CLI is installed properly or update KIRO_BINARY / KIRO_CLI_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|throttl\w*|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'kiro-cli --version' locally to inspect diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'kiro-cli --version' locally to inspect diagnostics and check your installation or authentication.",
  };
}

function formatKiroExitReason(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyKiroExitDiagnostics(code, signal, stderrText);
  return `Kiro CLI ACP process ${status} (${category}). ${hint}`;
}

function formatKiroSpawnError(err) {
  const code = err && typeof err === "object" && "code" in err && err.code ? String(err.code) : "";
  if (code === "EACCES" || code === "EPERM") {
    return `Failed to launch Kiro CLI (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update KIRO_BINARY / KIRO_CLI_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Failed to launch Kiro CLI (missing binary or dependency: ENOENT). Verify that Kiro CLI is installed properly or update KIRO_BINARY / KIRO_CLI_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Failed to launch Kiro CLI (invalid executable: ENOEXEC). Verify that KIRO_BINARY / KIRO_CLI_BINARY points to a runnable executable.";
  }
  return `Failed to launch Kiro CLI (spawn error${code ? `: ${code}` : ""}). Verify that Kiro CLI is installed and KIRO_BINARY / KIRO_CLI_BINARY points to a valid executable.`;
}

function classifyKiroProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" && "code" in err && err.code ? String(err.code) : "";
  if (code === "ETIMEDOUT") {
    return `Kiro CLI version probe timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'kiro-cli --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Kiro CLI version probe failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update KIRO_BINARY / KIRO_CLI_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Kiro CLI version probe failed (missing binary or dependency: ENOENT). Verify that Kiro CLI is installed properly or update KIRO_BINARY / KIRO_CLI_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Kiro CLI version probe failed (invalid executable: ENOEXEC). Verify that KIRO_BINARY / KIRO_CLI_BINARY points to a runnable executable.";
  }
  return `Kiro CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Kiro CLI is installed and KIRO_BINARY / KIRO_CLI_BINARY points to a valid executable.`;
}

function probeKiroBinary() {
  const { binary: bin, error: inspectError } = inspectKiroBinary();
  if (!bin) {
    return {
      available: false,
      installed: false,
      binary_path: null,
      version: null,
      error: inspectError,
    };
  }
  const probeTimeoutMs = resolveTimeoutMs("KIRO_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  let probeSpec;
  try {
    probeSpec = resolveSpawnSpec(bin, ["--version"]);
  } catch {
    return {
      available: false,
      installed: true,
      binary_path: bin,
      version: null,
      error:
        "Kiro CLI version probe failed (invalid executable specification). Verify KIRO_BINARY / KIRO_CLI_BINARY points to a valid executable.",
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
      installed: true,
      binary_path: bin,
      version: null,
      error: classifyKiroProbeSpawnError(out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyKiroExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      installed: true,
      binary_path: bin,
      version: null,
      error: `Kiro CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyKiroExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      installed: true,
      binary_path: bin,
      version: null,
      error: `Kiro CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  const firstLine = (out.stdout || "").trim().split(/\r?\n/, 1)[0].trim();
  const version = /^(?:kiro(?:-cli)?\s+)?v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?$/i.test(firstLine)
    ? firstLine.slice(0, 80)
    : null;
  if (!version) {
    return {
      available: false,
      installed: true,
      binary_path: bin,
      version: null,
      error: "Unable to verify Kiro CLI V3. Run 'kiro-cli --version' locally to check the installation.",
    };
  }
  const major = parseMajorVersion(version);
  if (major !== null && major < 3) {
    return {
      available: false,
      installed: true,
      binary_path: bin,
      version,
      error: `Kiro CLI V3 is required (detected version ${version}; major version ${major} < 3). Upgrade kiro-cli to 3.x or update KIRO_BINARY / KIRO_CLI_BINARY.`,
    };
  }
  return {
    available: true,
    installed: true,
    binary_path: bin,
    version,
    error: null,
  };
}

function isChildAlive(proc) {
  return Boolean(proc && !proc.killed && proc.exitCode === null && proc.signalCode === null);
}

function forceKillChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill("SIGKILL");
  } catch {
    // Ignore if already terminated
  }
}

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

let childStderrCollector = null;
let cachedModels = null;

function writeChild(msg, proc = childProc) {
  if (!isChildAlive(proc)) {
    throw makeRpcError(-32000, "Kiro CLI ACP process is not running");
  }
  if (!proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
    throw makeRpcError(-32000, "Kiro CLI ACP stdin is not writable");
  }
  proc.stdin.write(JSON.stringify(msg) + "\n");
}

function cleanupChildState(proc, reasonMessage, stderrCollector = null) {
  const diagnostics = stderrCollector ? stderrCollector.getTrustDiagnostics() : [];
  const errData = diagnostics.length > 0 ? { diagnostics } : undefined;
  for (const [reqId, p] of childPending.entries()) {
    if (p.proc !== proc) continue;
    childPending.delete(reqId);
    if (p.timer) clearTimeout(p.timer);
    p.reject(makeRpcError(-32000, reasonMessage, errData));
  }
  if (childProc !== proc) return;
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
  childStderrCollector = null;
  childInitialized = false;
  childInitPromise = null;
  childCapabilities = null;
}

function ensureKiroChild() {
  if (isChildAlive(childProc)) {
    return childProc;
  }
  const { binary: bin, error: inspectError } = inspectKiroBinary();
  if (!bin) {
    throw makeRpcError(-32000, inspectError);
  }
  const acpArgs = buildAcpArgs(process.env);
  const spec = resolveSpawnSpec(bin, acpArgs);
  const stderrCollector = createStderrCollector();

  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });
  childProc = proc;
  childStderrCollector = stderrCollector;
  childInitialized = false;
  childInitPromise = null;
  childCapabilities = null;

  if (proc.stdin) {
    proc.stdin.on("error", () => {
      // Handled via child error / close and pending request rejection
    });
  }
  if (proc.stderr) {
    proc.stderr.on("data", (chunk) => {
      stderrCollector.append(chunk);
    });
  }

  let closed = false;

  const stdoutRl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  stdoutRl.on("line", (line) => {
    if (childProc !== proc) return;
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
      if (pending && pending.proc === proc) {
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

  proc.on("error", (err) => {
    if (closed) return;
    closed = true;
    cleanupChildState(proc, formatKiroSpawnError(err), stderrCollector);
  });

  proc.on("close", (code, signal) => {
    if (closed) return;
    closed = true;
    cleanupChildState(
      proc,
      formatKiroExitReason(code, signal, stderrCollector.getText()),
      stderrCollector,
    );
  });

  return proc;
}

function childRequest(method, params, explicitTimeoutMs = 0) {
  const proc = ensureKiroChild();
  const id = childNextId++;
  const timeoutMs =
    explicitTimeoutMs > 0
      ? explicitTimeoutMs
      : method === "session/prompt"
        ? resolveTimeoutMs("KIRO_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
        : resolveTimeoutMs("KIRO_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const key = String(id);
      const pending = childPending.get(key);
      if (!pending || pending.proc !== proc) return;
      childPending.delete(key);
      const timeoutMsg = `Kiro CLI ACP request "${method}" timed out after ${formatDuration(timeoutMs)}. Run 'kiro-cli --version' locally to verify responsiveness.`;
      if (method === "session/prompt") {
        if (params?.sessionId && proc === childProc) cancelDispatchedPrompt(params.sessionId);
      } else {
        forceKillChild(proc);
        cleanupChildState(proc, timeoutMsg);
      }
      reject(makeRpcError(-32001, timeoutMsg));
    }, timeoutMs);

    childPending.set(String(id), { resolve, reject, timer, proc });
    try {
      writeChild({ jsonrpc: "2.0", id, method, params }, proc);
    } catch (err) {
      childPending.delete(String(id));
      clearTimeout(timer);
      reject(err);
    }
  });
}

async function ensureChildInit(timeoutMs = 0) {
  const proc = ensureKiroChild();
  if (childInitialized && childCapabilities && childProc === proc) {
    return childCapabilities;
  }
  if (childInitPromise && childProc === proc) {
    return childInitPromise;
  }
  const initPromise = (async () => {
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
    if (childProc === proc) {
      childCapabilities = negotiated;
      childInitialized = true;
    }
    return negotiated;
  })();
  childInitPromise = initPromise;

  try {
    return await initPromise;
  } catch (err) {
    if (childProc === proc) {
      childInitialized = false;
      childCapabilities = null;
    }
    throw err;
  } finally {
    if (childInitPromise === initPromise) {
      childInitPromise = null;
    }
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

  const getTrustDiagnostics = () =>
    childStderrCollector ? childStderrCollector.getTrustDiagnostics() : [];

  // Brief yield if -32602 arrived right before stderr flush completes
  if (code === -32602 && getTrustDiagnostics().length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  const diagnostics = getTrustDiagnostics();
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
            negotiated = await ensureChildInit();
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
        sendResult(id, probeKiroBinary());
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
  cancelDispatchedPrompt(nativeSid, params);
}

function cancelDispatchedPrompt(nativeSid, params = {}) {
  if (!isChildAlive(childProc)) return;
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
      if (entry !== undefined && isChildAlive(childProc)) {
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
    const proc = childProc;
    if (!isChildAlive(proc)) return;
    proc.stdin.end();
    proc.kill("SIGTERM");
    const timer = setTimeout(() => forceKillChild(proc), 500);
    proc.once("exit", () => clearTimeout(timer));
  });
  process.once("SIGTERM", () => rl.close());
  process.once("SIGINT", () => rl.close());
}
