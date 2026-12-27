import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  toPrefixedId,
  toNativeId,
  isValidNativeSessionId,
  resolveSpawnSpec,
  inspectGooseBinary,
  discoverGooseBinary,
  getAcpSpawnArgs,
  resolveEnabledExtensions,
  getCancelConvergeMs,
  parseTimestampMs,
  extractModelsFromSessionResult,
  updatesToHistoryItems,
} from "./support.mjs";
export {
  isValidNativeSessionId,
  resolveSpawnSpec,
  inspectGooseBinary,
  discoverGooseBinary,
  resolveEnabledExtensions,
} from "./support.mjs";


const PLUGIN_NAME = "agenthub-goose-acp";
const PLUGIN_VERSION = "1.0.0";
const META_RPC_TIMEOUT_MS = 4500;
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

function formatGooseSpawnError(bin, err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES") {
    return new Error(
      `Failed to launch Goose CLI (${bin}): permission denied (EACCES). Ensure the binary is executable (for example, chmod +x) or update GOOSE_BINARY.`,
    );
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Failed to launch Goose CLI (${bin}): ${detail}. Verify that Goose CLI is installed and GOOSE_BINARY points to a valid executable.`,
  );
}

function classifyGooseExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'goose acp' in a terminal to check your installation.",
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
      hint: "Run 'goose configure' in a terminal to sign in or refresh your provider credentials.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'goose acp' in a terminal to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Goose CLI is installed properly or update GOOSE_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'goose acp' in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'goose acp' in a terminal to inspect local diagnostics and check your installation or provider configuration.",
  };
}

function formatGooseExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyGooseExitDiagnostics(code, signal, stderrText);
  return new Error(`Goose CLI ACP process ${status} (${category}). ${hint}`);
}

function classifyGooseProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `Goose CLI version probe timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'goose --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Goose CLI version probe failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update GOOSE_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Goose CLI version probe failed (missing binary or dependency: ENOENT). Verify that Goose CLI is installed properly or update GOOSE_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Goose CLI version probe failed (invalid executable: ENOEXEC). Verify that GOOSE_BINARY points to a runnable executable.";
  }
  return `Goose CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Goose CLI is installed and GOOSE_BINARY points to a valid executable.`;
}

function probeGooseBinary(bin) {
  const probeTimeoutMs = resolveTimeoutMs("GOOSE_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  let probeSpec;
  try {
    probeSpec = resolveSpawnSpec(bin, ["--version"]);
  } catch {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error:
        "Goose CLI version probe failed (invalid executable specification). Verify GOOSE_BINARY points to a valid executable.",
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
      error: classifyGooseProbeSpawnError(out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyGooseExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `Goose CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyGooseExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `Goose CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  const firstLine = (out.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return {
    available: true,
    binary_path: bin,
    version: firstLine ? firstLine.slice(0, 80) : null,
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
let childInitialized = false;
let childInitPromise = null;
let childNextId = 1;
let permSeq = 0;
let cachedModels = null;

function mergeCachedModels(models) {
  if (!Array.isArray(models) || models.length === 0) return;
  if (!Array.isArray(cachedModels) || cachedModels.length === 0) {
    cachedModels = models.slice();
    return;
  }
  const seen = new Set(cachedModels.map((m) => String(m.id || "").toLowerCase()));
  for (const m of models) {
    const key = String(m?.id || "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    cachedModels.push(m);
  }
}

const childPending = new Map();
const pendingPermissions = new Map();
const activePrompts = new Map();
const historyCollectors = new Map();
const historyInFlight = new Map();
const sessionChains = new Map();

function writeToChild(msg) {
  if (
    !childProc ||
    childProc.killed ||
    childProc.exitCode !== null ||
    childProc.signalCode !== null ||
    !childProc.stdin.writable
  ) {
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
    if (nativeSessionId !== null && entry.nativeSessionId !== nativeSessionId) {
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

function handleChildExit(proc, error) {
  const err =
    error instanceof Error
      ? error
      : new Error(error || "Goose CLI ACP process exited unexpectedly.");

  for (const [reqKey, p] of Array.from(childPending.entries())) {
    if (p.proc !== proc) continue;
    childPending.delete(reqKey);
    if (p.timer) clearTimeout(p.timer);
    p.reject(err);
  }

  if (childProc === proc) {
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
}

function ensureGooseChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null && childProc.signalCode === null) {
    return childProc;
  }
  const { binary: bin, error } = inspectGooseBinary();
  if (!bin) {
    throw new Error(error);
  }
  const spawnArgs = getAcpSpawnArgs(bin);
  const spec = resolveSpawnSpec(bin, spawnArgs);
  const proc = spawn(spec.command, spec.args, {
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
      // Handled by proc error/close listeners
    });
  }

  let closed = false;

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
      const key = String(msg.id);
      const pending = childPending.get(key);
      if (pending) {
        childPending.delete(key);
        if (pending.timer) clearTimeout(pending.timer);
        if (msg.error) {
          const err = new Error(
            msg.error.message ||
              "Goose CLI ACP returned an unspecified error. Check your Goose CLI configuration and try again.",
          );
          err.code = typeof msg.error.code === "number" ? msg.error.code : -32000;
          pending.reject(err);
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }

    if (msg.method === "session/update" && msg.params?.sessionId) {
      const nativeId = toNativeId(String(msg.params.sessionId));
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

    if (msg.method === "session/request_permission") {
      const nativeId = toNativeId(String(msg.params?.sessionId || ""));
      const promptState = activePrompts.get(nativeId);
      if (promptState?.cancelling) {
        writeToChild({
          jsonrpc: "2.0",
          id: msg.id,
          result: { outcome: { outcome: "cancelled" } },
        });
        return;
      }
      permSeq += 1;
      const hostReqId = `gooseperm_${Date.now()}_${permSeq}`;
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
    if (closed) return;
    closed = true;
    handleChildExit(proc, formatGooseSpawnError(bin, err));
  });

  proc.on("close", (code, signal) => {
    if (closed) return;
    closed = true;
    handleChildExit(proc, formatGooseExitError(code, signal, stderrCollector.getText()));
  });

  return proc;
}

function childRequest(method, params, timeoutMs) {
  const proc = ensureGooseChild();
  const id = childNextId++;
  const key = String(id);
  const effectiveTimeoutMs =
    timeoutMs === undefined
      ? resolveTimeoutMs("GOOSE_ACP_REQUEST_TIMEOUT_MS", DEFAULT_CONTROL_TIMEOUT_MS)
      : timeoutMs;
  return new Promise((resolve, reject) => {
    let timer = null;
    if (effectiveTimeoutMs > 0) {
      timer = setTimeout(() => {
        if (childPending.has(key)) {
          childPending.delete(key);
          if (method === "initialize" && !childInitialized && childProc === proc && !proc.killed) {
            try {
              proc.kill("SIGTERM");
            } catch {
              // ignore
            }
            childProc = null;
            childInitialized = false;
            childInitPromise = null;
          }
          reject(
            new Error(
              `Goose CLI request '${method}' timed out after ${formatDuration(effectiveTimeoutMs)}. Run 'goose acp' in a terminal to verify the CLI is responsive.`,
            ),
          );
        }
      }, effectiveTimeoutMs);
    }
    childPending.set(key, { resolve, reject, timer, proc });
    const ok = writeToChild({ jsonrpc: "2.0", id, method, params });
    if (!ok) {
      childPending.delete(key);
      if (timer) clearTimeout(timer);
      reject(new Error("Goose CLI ACP stdin is not writable. Retry or restart the session."));
    }
  });
}

async function ensureChildInit(timeoutMs) {
  ensureGooseChild();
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

  if (requestId !== undefined) {
    sendResult(requestId, {});
  }
}

async function discoverSessions(params = {}) {
  if (!discoverGooseBinary()) return [];
  try {
    await ensureChildInit(META_RPC_TIMEOUT_MS);
    const listParams = params.cwd ? { cwd: String(params.cwd) } : {};
    const res = await childRequest("session/list", listParams, META_RPC_TIMEOUT_MS);
    const rawSessions = Array.isArray(res?.sessions) ? res.sessions : [];
    const sessions = [];
    for (const s of rawSessions) {
      if (!s || typeof s !== "object") continue;
      const rawId = String(s.sessionId || s.id || "").trim();
      if (!rawId) continue;
      const nativeId = toNativeId(rawId);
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
    sessions.sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0));
    return sessions;
  } catch {
    return [];
  }
}

async function loadHistory(params = {}) {
  const nativeId = toNativeId(String(params.sessionId || ""));
  if (!isValidNativeSessionId(nativeId) || !discoverGooseBinary()) {
    return [];
  }
  const cwd = String(params.cwd || process.cwd());
  const existing = historyInFlight.get(nativeId);
  if (existing && existing.cwd === cwd) {
    return existing.promise;
  }

  const deadline = Date.now() + META_RPC_TIMEOUT_MS;
  const prev = sessionChains.get(nativeId) || Promise.resolve();
  let aborted = false;
  let waitTimer = null;

  let resolveResult;
  const resultPromise = new Promise((resolve) => {
    resolveResult = resolve;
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
        resolveResult([]);
        return;
      }
      const updates = [];
      historyCollectors.set(nativeId, updates);
      try {
        await ensureChildInit(remainingForInit);
        const remainingForLoad = deadline - Date.now();
        if (remainingForLoad <= 0) {
          resolveResult([]);
          return;
        }
        const res = await childRequest(
          "session/load",
          {
            sessionId: nativeId,
            cwd,
            mcpServers: [],
          },
          remainingForLoad,
        );
        mergeCachedModels(extractModelsFromSessionResult(res));
        resolveResult(updatesToHistoryItems(updates));
      } catch {
        resolveResult([]);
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
    resolveResult([]);
  }, META_RPC_TIMEOUT_MS);

  sessionChains.set(nativeId, chainPromise);
  return resultPromise;
}

async function listModels(params = {}) {
  if (!discoverGooseBinary()) {
    return [];
  }
  if (Array.isArray(cachedModels) && cachedModels.length > 0) {
    return cachedModels;
  }
  try {
    await ensureChildInit(META_RPC_TIMEOUT_MS);
    const enabledExtensions = resolveEnabledExtensions();
    const res = await childRequest(
      "session/new",
      {
        cwd: String(params.cwd || process.cwd()),
        mcpServers: [],
        _meta: { enabledExtensions },
      },
      META_RPC_TIMEOUT_MS,
    );
    const models = extractModelsFromSessionResult(res);
    mergeCachedModels(models);
    return cachedModels || models;
  } catch {
    return [];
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
        const { binary: bin, error } = inspectGooseBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error,
          });
          break;
        }
        sendResult(id, probeGooseBinary(bin));
        break;
      }

      case "agenthub/discover": {
        const sessions = await discoverSessions(params);
        sendResult(id, { sessions });
        break;
      }

      case "agenthub/models": {
        const models = await listModels(params);
        sendResult(id, { models });
        break;
      }

      case "agenthub/history": {
        const items = await loadHistory(params);
        sendResult(id, { items });
        break;
      }

      case "session/new": {
        await ensureChildInit();
        const enabledExtensions = resolveEnabledExtensions();
        const optInConfigured = enabledExtensions.length > 0;
        const baseMeta =
          params._meta && typeof params._meta === "object" ? { ...params._meta } : {};
        const nextParams = {
          ...params,
          cwd: String(params.cwd || process.cwd()),
          mcpServers:
            optInConfigured && Array.isArray(params.mcpServers) ? params.mcpServers : [],
          _meta: {
            ...baseMeta,
            enabledExtensions,
          },
        };
        const res = await childRequest("session/new", nextParams);
        mergeCachedModels(extractModelsFromSessionResult(res));
        const sid = res?.sessionId ? toPrefixedId(String(res.sessionId)) : "";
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
          cwd: String(params.cwd || process.cwd()),
          mcpServers: [],
        };
        const res = await childRequest("session/load", nextParams);
        mergeCachedModels(extractModelsFromSessionResult(res));
        sendResult(id, { ...(res || {}), sessionId: toPrefixedId(nativeId) });
        break;
      }

      case "session/prompt": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          return;
        }
        if (activePrompts.has(nativeId)) {
          sendError(id, -32000, "Session already has an active prompt");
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
          if (promptState.settled) {
            return;
          }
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
          if (promptState.settled) {
            return;
          }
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
          const proc = ensureGooseChild();
          const promptTimeoutMs = resolveTimeoutMs(
            "GOOSE_ACP_PROMPT_TIMEOUT_MS",
            DEFAULT_PROMPT_TIMEOUT_MS,
          );

          const childPromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              if (!childPending.has(reqKey)) return;
              childPending.delete(reqKey);
              if (promptState.cancelTimer) {
                clearTimeout(promptState.cancelTimer);
                promptState.cancelTimer = null;
              }
              if (activePrompts.get(nativeId) === promptState) {
                activePrompts.delete(nativeId);
              }
              cancelPendingPermissionsForSession(nativeId);
              if (
                childProc === proc &&
                !proc.killed &&
                proc.exitCode === null &&
                proc.signalCode === null
              ) {
                writeToChild({
                  jsonrpc: "2.0",
                  method: "session/cancel",
                  params: { sessionId: nativeId },
                });
              }
              reject(
                new Error(
                  `Goose CLI request 'session/prompt' timed out after ${formatDuration(promptTimeoutMs)}. Run 'goose acp' in a terminal to verify the CLI is responsive.`,
                ),
              );
            }, promptTimeoutMs);
            childPending.set(reqKey, { resolve, reject, timer, proc });
            const ok = writeToChild({
              jsonrpc: "2.0",
              id: reqId,
              method: "session/prompt",
              params: nextParams,
            });
            if (!ok) {
              childPending.delete(reqKey);
              clearTimeout(timer);
              reject(
                new Error("Goose CLI ACP stdin is not writable. Retry or restart the session."),
              );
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
              const code = typeof err?.code === "number" ? err.code : -32000;
              sendError(id, code, err instanceof Error ? err.message : String(err));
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

      case "session/set_config_option": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          return;
        }
        await ensureChildInit();
        const res = await childRequest("session/set_config_option", {
          ...params,
          sessionId: nativeId,
        });
        sendResult(id, res ?? {});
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

    if (msg.method === "session/cancel" && msg.id === undefined) {
      handleSessionCancel(msg.params || {});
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
