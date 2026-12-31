import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import {
  toPrefixedId,
  toNativeId,
  isValidNativeSessionId,
  attachUtf8LineReader,
  resolveSpawnSpec,
  inspectQwenBinary,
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
const PLUGIN_VERSION = "1.0.1";
const STDERR_CAPTURE_LIMIT = 4096;
const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_SHUTDOWN_GRACE_MS = 500;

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
let shuttingDown = false;
const childPending = new Map();
const childInitPromises = new WeakMap();
const initializedProcs = new WeakSet();
const hostPermissions = new Map();
const sessionModels = new Map();

function isChildRunning(proc) {
  return Boolean(proc && proc.exitCode === null && proc.signalCode === null);
}

function isChildWritable(proc) {
  return Boolean(
    proc &&
      !proc.killed &&
      proc.exitCode === null &&
      proc.signalCode === null &&
      proc.stdin &&
      !proc.stdin.destroyed &&
      proc.stdin.writable,
  );
}

function forceKillChild(proc) {
  if (!isChildRunning(proc)) return;
  try {
    if (process.platform === "win32" && proc.pid) {
      const result = spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 2000,
      });
      if (result.status === 0) return;
    }
    proc.kill("SIGKILL");
  } catch {
    // ignore
  }
}

function terminateChild(
  proc,
  { graceMs = resolveTimeoutMs("QWEN_SHUTDOWN_GRACE_MS", DEFAULT_SHUTDOWN_GRACE_MS), keepAlive = false } = {},
) {
  if (!isChildRunning(proc)) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let killTimer = null;
    let postKillTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (postKillTimer) {
        clearTimeout(postKillTimer);
        postKillTimer = null;
      }
      proc.removeListener("exit", finish);
      proc.removeListener("close", finish);
      resolve();
    };
    proc.once("exit", finish);
    proc.once("close", finish);
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    if (!isChildRunning(proc)) {
      finish();
      return;
    }
    const delay = Math.max(0, Number.isFinite(graceMs) ? Math.floor(graceMs) : DEFAULT_SHUTDOWN_GRACE_MS);
    if (delay === 0) {
      forceKillChild(proc);
      postKillTimer = setTimeout(finish, 100);
      if (!keepAlive) postKillTimer.unref?.();
      return;
    }
    killTimer = setTimeout(() => {
      killTimer = null;
      forceKillChild(proc);
      postKillTimer = setTimeout(finish, 200);
      if (!keepAlive) postKillTimer.unref?.();
    }, delay);
    if (!keepAlive) killTimer.unref?.();
  });
}

function buildPermissionDeclineReply(perm) {
  const options = Array.isArray(perm?.options) ? perm.options : [];
  const rejectOpt =
    options.find((opt) => opt && opt.kind === "reject_once" && opt.optionId !== undefined) ||
    options.find((opt) => opt && opt.kind === "reject_always" && opt.optionId !== undefined) ||
    options.find(
      (opt) => opt && typeof opt.optionId === "string" && /^reject(?:[_-](?:once|always))?$/i.test(opt.optionId),
    ) ||
    options.find(
      (opt) => opt && typeof opt.kind === "string" && /reject/i.test(opt.kind) && opt.optionId !== undefined,
    );
  if (rejectOpt) {
    return {
      jsonrpc: "2.0",
      id: perm.childReqId,
      result: { outcome: { outcome: "selected", optionId: String(rejectOpt.optionId) } },
    };
  }
  return {
    jsonrpc: "2.0",
    id: perm.childReqId,
    error: { code: -32000, message: "Permission request cancelled" },
  };
}

function cancelSession(nativeId, params = {}) {
  const turns = activePrompts.get(nativeId);
  if (turns) {
    for (const turn of turns) {
      turn.cancelled = true;
    }
  }
  for (const [hostReqId, perm] of hostPermissions.entries()) {
    if (perm.sessionId !== nativeId) continue;
    hostPermissions.delete(hostReqId);
    if (isChildWritable(childProc)) {
      try {
        childProc.stdin.write(JSON.stringify(buildPermissionDeclineReply(perm)) + "\n");
      } catch {
        // ignore write errors if child pipe closed concurrently
      }
    }
  }
  if (isChildWritable(childProc)) {
    try {
      childProc.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { ...params, sessionId: nativeId },
        }) + "\n",
      );
    } catch {
      // ignore write errors if child pipe closed concurrently
    }
  }
}

function createMissingCliError(message) {
  const err = new Error(
    message ||
      "Qwen Code CLI was not found in PATH or ~/.local/bin. Install @qwen-code/qwen-code or set QWEN_BINARY to its executable path.",
  );
  err.rpcCode = -32000;
  err.rpcData = { code: "QWEN_CLI_NOT_FOUND", binary: "qwen" };
  return err;
}

function formatQwenSpawnError(bin, err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES") {
    return new Error(
      `Failed to launch Qwen Code CLI (${bin}): permission denied (EACCES). Ensure the binary is executable (for example, chmod +x) or update QWEN_BINARY.`,
    );
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Failed to launch Qwen Code CLI (${bin}): ${detail}. Verify that Qwen Code CLI is installed and QWEN_BINARY points to a valid executable.`,
  );
}

function classifyQwenExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'qwen' in a terminal to check your installation.",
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
      hint: "Run 'qwen' in a terminal to sign in or refresh your credentials.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'qwen' in a terminal to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Qwen Code CLI is installed properly or update QWEN_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'qwen' in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'qwen' in a terminal to inspect local diagnostics and check your installation or authentication.",
  };
}

function formatQwenExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyQwenExitDiagnostics(code, signal, stderrText);
  return new Error(`Qwen Code CLI ACP process ${status} (${category}). ${hint}`);
}

function classifyQwenProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `Qwen Code CLI version probe timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'qwen --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Qwen Code CLI version probe failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update QWEN_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Qwen Code CLI version probe failed (missing binary or dependency: ENOENT). Verify that Qwen Code CLI is installed properly or update QWEN_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Qwen Code CLI version probe failed (invalid executable: ENOEXEC). Verify that QWEN_BINARY points to a runnable executable.";
  }
  return `Qwen Code CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Qwen Code CLI is installed and QWEN_BINARY points to a valid executable.`;
}

function extractQwenVersion(stdout) {
  const text = String(stdout || "").slice(0, 4096);
  const semverMatch = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/.exec(text);
  if (semverMatch) {
    return semverMatch[1].slice(0, 64);
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tokenMatch = /^(?:qwen(?:-code)?\s+)?v?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/i.exec(
      line,
    );
    if (tokenMatch) {
      return tokenMatch[1].slice(0, 64);
    }
  }
  return null;
}

function probeQwenBinary(bin) {
  const probeTimeoutMs = resolveTimeoutMs("QWEN_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  let probeSpec;
  try {
    probeSpec = resolveSpawnSpec(bin, ["--version"]);
  } catch {
    return {
      available: false,
      binary_path: null,
      version: null,
      error:
        "Qwen Code CLI version probe failed (invalid executable specification). Verify QWEN_BINARY points to a valid executable.",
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
      binary_path: null,
      version: null,
      error: classifyQwenProbeSpawnError(out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyQwenExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      binary_path: null,
      version: null,
      error: `Qwen Code CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyQwenExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      binary_path: null,
      version: null,
      error: `Qwen Code CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  return {
    available: true,
    binary_path: bin,
    version: extractQwenVersion(out.stdout),
    error: null,
  };
}

function ensureQwenChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null && childProc.signalCode === null) {
    return childProc;
  }
  const { binary: bin, error } = inspectQwenBinary();
  if (!bin) {
    throw createMissingCliError(error);
  }
  const spec = resolveSpawnSpec(bin, ["--acp"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });
  childProc = proc;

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
    childInitPromises.delete(proc);
    for (const [reqId, p] of childPending.entries()) {
      if (p.proc !== proc) continue;
      childPending.delete(reqId);
      clearTimeout(p.timer);
      p.reject(err);
    }
    if (childProc === proc) {
      hostPermissions.clear();
      sessionModels.clear();
      childProc = null;
    }
  };

  attachUtf8LineReader(proc.stdout, (line) => {
    if (childProc !== proc || proc.killed) return;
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
        clearTimeout(p.timer);
        if (msg.error) {
          const err = new Error(
            msg.error.message ||
              "Qwen Code CLI ACP returned an unspecified error. Check your Qwen Code CLI configuration and try again.",
          );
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
      const nativeSessionId = msg.params?.sessionId ? toNativeId(String(msg.params.sessionId)) : "";
      const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
      hostPermissions.set(hostReqId, {
        childReqId: msg.id,
        sessionId: nativeSessionId,
        options,
      });
      if (msg.params?.sessionId) {
        msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      }
      writeOut({ ...msg, id: hostReqId });
    }
  });

  proc.on("error", (err) => {
    if (closed) return;
    closed = true;
    failPendingForChild(formatQwenSpawnError(bin, err));
  });
  proc.on("close", (code, signal) => {
    if (closed) return;
    closed = true;
    failPendingForChild(formatQwenExitError(code, signal, stderrCollector.getText()));
  });

  return proc;
}

function childRequestForProc(proc, method, params) {
  const id = childNextId++;
  const timeoutMs =
    method === "session/prompt"
      ? resolveTimeoutMs("QWEN_ACP_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
      : resolveTimeoutMs("QWEN_ACP_REQUEST_TIMEOUT_MS", DEFAULT_CONTROL_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = childPending.get(String(id));
      if (!pending) return;
      childPending.delete(String(id));
      if (method === "session/prompt" && params?.sessionId && isChildWritable(proc)) {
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
      } else if (method !== "session/prompt" && childProc === proc) {
        childInitPromises.delete(proc);
        initializedProcs.delete(proc);
        childProc = null;
        hostPermissions.clear();
        sessionModels.clear();
        for (const [reqId, p] of childPending.entries()) {
          if (p.proc !== proc) continue;
          childPending.delete(reqId);
          clearTimeout(p.timer);
          p.reject(
            new Error(`Qwen Code CLI ACP process was restarted after '${method}' timed out.`),
          );
        }
        void terminateChild(proc);
      }
      reject(
        new Error(
          `Qwen Code CLI request '${method}' timed out after ${formatDuration(timeoutMs)}. Run 'qwen' in a terminal to complete sign-in or verify the CLI is responsive.`,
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
          `Failed to send '${method}' request to Qwen Code CLI: ${err instanceof Error ? err.message : String(err)}. Retry or restart the session.`,
        ),
      );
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
    })
      .then((res) => {
        initializedProcs.add(proc);
        return res;
      })
      .catch((err) => {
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
        const { binary: bin, error } = inspectQwenBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error,
          });
          break;
        }
        sendResult(id, probeQwenBinary(bin));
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
        sendResult(id, { items: await loadHistory(String(params.sessionId || "")) });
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

async function shutdownAdapter(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const proc = childProc;
  childProc = null;
  hostPermissions.clear();
  sessionModels.clear();
  if (proc && isChildRunning(proc)) {
    await terminateChild(proc, { keepAlive: true });
  }
  process.exit(exitCode);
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

      if (msg.id !== undefined && msg.id !== null && msg.method === undefined) {
        const perm = hostPermissions.get(String(msg.id));
        if (perm !== undefined && isChildWritable(childProc)) {
          hostPermissions.delete(String(msg.id));
          const reply = { jsonrpc: "2.0", id: perm.childReqId };
          if (msg.error !== undefined && msg.error !== null) reply.error = msg.error;
          else reply.result = msg.result ?? null;
          try {
            childProc.stdin.write(JSON.stringify(reply) + "\n");
          } catch {
            // ignore write errors if child pipe closed concurrently
          }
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
      void shutdownAdapter(0);
    },
  );

  process.on("SIGTERM", () => {
    void shutdownAdapter(0);
  });

  process.on("SIGINT", () => {
    void shutdownAdapter(0);
  });
}
