import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-copilot-cli-acp";
const PLUGIN_VERSION = "1.0.0";
const ACP_PROTOCOL_VERSION = 1;
const SESSION_PREFIX = "copilot_";
const MAX_STDERR_BYTES = 4096;

const CAPABILITIES = Object.freeze({
  discover: false,
  launch: true,
  resume: false,
  models: false,
  history: false,
  approvals: true,
});

function toPrefixedId(id) {
  if (!id) return "";
  const str = String(id);
  return str.startsWith(SESSION_PREFIX) ? str : `${SESSION_PREFIX}${str}`;
}

function toNativeId(id) {
  if (!id) return "";
  const str = String(id);
  return str.startsWith(SESSION_PREFIX) ? str.slice(SESSION_PREFIX.length) : str;
}

function childEnv(baseEnv = process.env) {
  return {
    ...baseEnv,
    COPILOT_AUTO_UPDATE: "false",
  };
}

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function parseNpmCmdTarget(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, "utf8").slice(0, 8192);
    const patterns = [
      /"%(?:dp0|~dp0)%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%_basedir%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /%(?:dp0|~dp0)%[\\/]?([^\s"\r\n]+\.(?:mjs|cjs|js))/i,
    ];
    for (const re of patterns) {
      const match = re.exec(content);
      if (!match) continue;
      const rel = match[1].replace(/^[\\/]+/, "").replace(/\\/g, path.sep);
      const candidate = path.resolve(path.dirname(cmdPath), rel);
      if (isRegularFile(candidate)) {
        return candidate;
      }
    }
  } catch {
    // fall through to cmd shell wrapper
  }
  return null;
}

export function resolveSpawnSpec(bin, args = [], platform = process.platform) {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const jsTarget = parseNpmCmdTarget(bin);
    if (jsTarget) {
      return {
        command: process.execPath,
        args: [jsTarget, ...args],
        options: { windowsHide: true },
      };
    }
    const unsafe = /[\r\n&|<>^%!"']/;
    for (const arg of args) {
      if (unsafe.test(String(arg))) {
        throw new Error("Unsafe shell metacharacter in Windows command argument");
      }
    }
    return {
      command: bin,
      args,
      options: { shell: true, windowsHide: true },
    };
  }
  return {
    command: bin,
    args,
    options: platform === "win32" ? { windowsHide: true } : {},
  };
}

export function discoverCopilotBinary(env = process.env, platform = process.platform) {
  const override = (env.COPILOT_CLI_BIN || "").trim();
  if (override) {
    return isRegularFile(override) ? override : null;
  }

  const pathEnv = (env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `copilot${ext}`);
      if (isRegularFile(full)) return full;
    }
  }

  const home = env.USERPROFILE || env.HOME || os.homedir();
  const candidates =
    platform === "win32"
      ? [
          path.join(home, "AppData", "Roaming", "npm", "copilot.cmd"),
          path.join(home, ".local", "bin", "copilot.exe"),
          path.join(home, ".local", "bin", "copilot"),
        ]
      : [
          path.join(home, ".local", "bin", "copilot"),
          path.join(home, ".local", "bin", "copilot.exe"),
          path.join(home, "AppData", "Roaming", "npm", "copilot.cmd"),
        ];
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) return candidate;
  }

  return null;
}

function isAuthError(code, message) {
  const text = String(message || "");
  if (code === -32000 && /auth|login|sign\s*in|credential|token|unauthorized/i.test(text)) {
    return true;
  }
  return /authentication required|not authenticated|unauthenticated|login required|run [`']?copilot login[`']?/i.test(
    text,
  );
}

export function formatAuthDiagnostic(rawMessage) {
  const detail = String(rawMessage || "").trim();
  const base =
    "GitHub Copilot CLI authentication required. Run `copilot login` in your terminal to sign in, then retry.";
  if (!detail || /copilot login/i.test(detail)) {
    return detail || base;
  }
  return `${base} (${detail})`;
}

function isStdioFlagRejected(stderrText, errorMessage) {
  const combined = `${stderrText || ""}\n${errorMessage || ""}`;
  return /--stdio/i.test(combined) && /(unknown|unrecognized|invalid|unexpected)\s+(option|flag|argument)/i.test(combined);
}

function missingBinaryDiagnostic() {
  return "GitHub Copilot CLI (`copilot`) was not found via COPILOT_CLI_BIN, PATH, or default install locations. Install `@github/copilot` and run `copilot login`.";
}

function appendBounded(buf, chunk) {
  const next = buf + chunk;
  return next.length > MAX_STDERR_BYTES ? next.slice(next.length - MAX_STDERR_BYTES) : next;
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

function createRpcError(code, message, data) {
  const err = new Error(message || "copilot_acp_error");
  err.code = typeof code === "number" ? code : -32000;
  if (data !== undefined) err.data = data;
  return err;
}

let activeChild = null;
let initPromise = null;
let childNextId = 1;
const sessionMap = new Map();
const activeTurns = new Map();

function resolveSessionIds(rawSessionId) {
  const rawSid = String(rawSessionId || "");
  const nativeSid = sessionMap.get(rawSid) || toNativeId(rawSid);
  const sessionKey = nativeSid ? toPrefixedId(nativeSid) : rawSid;
  return { rawSid, nativeSid, sessionKey };
}

function registerTurn(sessionKey, turn) {
  let turns = activeTurns.get(sessionKey);
  if (!turns) {
    turns = new Set();
    activeTurns.set(sessionKey, turns);
  }
  turns.add(turn);
}

function unregisterTurn(sessionKey, turn) {
  const turns = activeTurns.get(sessionKey);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    activeTurns.delete(sessionKey);
  }
}

function isInstanceAlive(instance) {
  return Boolean(instance && instance.proc && !instance.proc.killed && instance.proc.exitCode === null);
}

function isInstanceReady(instance) {
  return Boolean(isInstanceAlive(instance) && instance.initialized);
}

function detachChildInstance(instance) {
  if (activeChild === instance) {
    activeChild = null;
  }
  if (instance) {
    instance.initialized = false;
    instance.permissions.clear();
  }
}

function rejectInstancePending(instance, err) {
  if (!instance) return;
  for (const [, p] of instance.pending.entries()) {
    p.reject(err);
  }
  instance.pending.clear();
}

function killChildProcess(proc) {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  try {
    proc.kill();
  } catch {
    // ignore
  }
}

function spawnCopilotChild(bin, acpArgs) {
  const spec = resolveSpawnSpec(bin, acpArgs);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: childEnv(),
    ...spec.options,
  });

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const instance = {
    proc,
    rl,
    acpArgs: [...acpArgs],
    initialized: false,
    stderr: "",
    pending: new Map(),
    permissions: new Map(),
  };

  activeChild = instance;

  if (proc.stdin) {
    proc.stdin.on("error", () => {
      // ignore broken pipe errors when child exits early
    });
  }

  if (proc.stderr) {
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      instance.stderr = appendBounded(instance.stderr, chunk);
    });
  }

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && msg.method === undefined) {
      const p = instance.pending.get(String(msg.id));
      if (p) {
        instance.pending.delete(String(msg.id));
        if (msg.error) {
          p.reject(createRpcError(msg.error.code, msg.error.message, msg.error.data));
        } else {
          p.resolve(msg.result ?? null);
        }
      }
      return;
    }

    if (activeChild !== instance) return;

    if (msg.method === "session/update" && msg.params?.sessionId) {
      msg.params.sessionId = toPrefixedId(msg.params.sessionId);
      writeOut(msg);
      return;
    }

    if (msg.method === "session/request_permission" && hasId) {
      const hostReqId = `copilotperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      instance.permissions.set(hostReqId, msg.id);
      const nextParams = msg.params ? { ...msg.params } : {};
      if (nextParams.sessionId) {
        nextParams.sessionId = toPrefixedId(nextParams.sessionId);
      }
      writeOut({ ...msg, id: hostReqId, params: nextParams });
    }
  });

  proc.on("error", (err) => {
    rejectInstancePending(
      instance,
      createRpcError(-32000, `Failed to start GitHub Copilot CLI: ${err.message}`),
    );
    detachChildInstance(instance);
  });

  proc.on("exit", (code, signal) => {
    const detail = instance.stderr.trim();
    const exitSummary = detail
      ? `copilot_acp_exited (code=${code ?? "null"}, signal=${signal ?? "null"}): ${detail}`
      : `copilot_acp_exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
    rejectInstancePending(instance, createRpcError(-32000, exitSummary));
    detachChildInstance(instance);
  });

  proc.on("close", () => {
    try {
      rl.close();
    } catch {
      // ignore
    }
  });

  return instance;
}

function childRequest(instance, method, params, timeoutMs = 0) {
  if (!isInstanceAlive(instance)) {
    return Promise.reject(createRpcError(-32000, "copilot_acp_not_running"));
  }
  const id = childNextId++;
  return new Promise((resolve, reject) => {
    let timer = null;
    const wrappedResolve = (val) => {
      if (timer) clearTimeout(timer);
      resolve(val);
    };
    const wrappedReject = (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        instance.pending.delete(String(id));
        wrappedReject(createRpcError(-32000, `Timed out waiting for Copilot CLI response to ${method}`));
      }, timeoutMs);
    }

    instance.pending.set(String(id), { resolve: wrappedResolve, reject: wrappedReject });
    try {
      instance.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch (err) {
      instance.pending.delete(String(id));
      wrappedReject(createRpcError(-32000, err instanceof Error ? err.message : String(err)));
    }
  });
}

async function ensureChildInit() {
  if (isInstanceReady(activeChild)) {
    return activeChild;
  }

  if (initPromise) {
    return initPromise;
  }

  const currentInit = (async () => {
    const bin = discoverCopilotBinary();
    if (!bin) {
      throw createRpcError(-32000, missingBinaryDiagnostic());
    }

    const initParams = {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientInfo: { name: "AgentHub", version: "2.8.0" },
      clientCapabilities: {},
    };

    const candidates = [
      ["--acp", "--stdio"],
      ["--acp"],
    ];

    let lastErr = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const acpArgs = candidates[i];
      if (activeChild) {
        const stale = activeChild;
        detachChildInstance(stale);
        killChildProcess(stale.proc);
      }
      const instance = spawnCopilotChild(bin, acpArgs);
      try {
        await childRequest(instance, "initialize", initParams, 5000);
        if (!isInstanceAlive(instance) || activeChild !== instance) {
          throw createRpcError(-32000, "copilot_acp_exited during initialize");
        }
        instance.initialized = true;
        return instance;
      } catch (err) {
        lastErr = err;
        const stderrSnapshot = instance.stderr;
        detachChildInstance(instance);
        killChildProcess(instance.proc);
        const canFallback = i === 0 && isStdioFlagRejected(stderrSnapshot, err?.message);
        if (!canFallback) {
          throw err;
        }
      }
    }

    throw lastErr || createRpcError(-32000, "Failed to initialize GitHub Copilot CLI ACP server");
  })();

  initPromise = currentInit;
  try {
    return await currentInit;
  } finally {
    if (initPromise === currentInit) {
      initPromise = null;
    }
  }
}

async function probeAcpInitialize(bin, acpArgs, timeoutMs) {
  const spec = resolveSpawnSpec(bin, acpArgs);
  return new Promise((resolve) => {
    let settled = false;
    let stderrBuf = "";
    let proc;
    try {
      proc = spawn(spec.command, spec.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: childEnv(),
        ...spec.options,
      });
    } catch (err) {
      resolve({
        ok: false,
        stderr: "",
        error: err instanceof Error ? err.message : String(err),
        code: -32000,
      });
      return;
    }

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        rl.close();
      } catch {
        // ignore
      }
      killChildProcess(proc);
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        stderr: stderrBuf,
        error: `Timed out probing \`copilot ${acpArgs.join(" ")}\` initialize`,
        code: -32000,
      });
    }, timeoutMs);

    if (proc.stderr) {
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (chunk) => {
        stderrBuf = appendBounded(stderrBuf, chunk);
      });
    }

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
      if (msg.id === 1 && msg.method === undefined) {
        if (msg.error) {
          finish({
            ok: false,
            stderr: stderrBuf,
            error: msg.error.message || "Copilot CLI ACP initialize error",
            code: typeof msg.error.code === "number" ? msg.error.code : -32000,
          });
        } else {
          finish({
            ok: true,
            stderr: stderrBuf,
            result: msg.result ?? null,
          });
        }
      }
    });

    proc.on("error", (err) => {
      finish({
        ok: false,
        stderr: stderrBuf,
        error: err.message,
        code: -32000,
      });
    });

    proc.on("exit", (code) => {
      finish({
        ok: false,
        stderr: stderrBuf,
        error: stderrBuf.trim() || `Copilot CLI exited with code ${code ?? "null"}`,
        code: -32000,
      });
    });

    try {
      proc.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: ACP_PROTOCOL_VERSION,
            clientInfo: { name: "AgentHub", version: "2.8.0" },
            clientCapabilities: {},
          },
        }) + "\n",
      );
    } catch (err) {
      finish({
        ok: false,
        stderr: stderrBuf,
        error: err instanceof Error ? err.message : String(err),
        code: -32000,
      });
    }
  });
}

async function runProbe() {
  const bin = discoverCopilotBinary();
  if (!bin) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: missingBinaryDiagnostic(),
    };
  }

  let version = null;
  try {
    const versionSpec = resolveSpawnSpec(bin, ["--version"]);
    const out = spawnSync(versionSpec.command, versionSpec.args, {
      encoding: "utf8",
      timeout: 1500,
      env: childEnv(),
      ...versionSpec.options,
    });
    if (out.status === 0) {
      const firstLine = (out.stdout || out.stderr || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      version = firstLine ? firstLine.slice(0, 120) : null;
    }
  } catch {
    // continue to ACP probe for detailed diagnostics
  }

  let acpArgs = ["--acp", "--stdio"];
  let acpProbe = await probeAcpInitialize(bin, acpArgs, 2000);
  if (!acpProbe.ok && isStdioFlagRejected(acpProbe.stderr, acpProbe.error)) {
    acpArgs = ["--acp"];
    acpProbe = await probeAcpInitialize(bin, acpArgs, 1500);
  }

  if (!acpProbe.ok) {
    if (isAuthError(acpProbe.code, acpProbe.error) || isAuthError(acpProbe.code, acpProbe.stderr)) {
      return {
        available: false,
        binary_path: bin,
        version,
        authenticated: false,
        error: formatAuthDiagnostic(acpProbe.error || acpProbe.stderr),
      };
    }
    return {
      available: false,
      binary_path: bin,
      version,
      error: `GitHub Copilot CLI ACP probe failed (${acpArgs.join(" ")}): ${acpProbe.error}`,
    };
  }

  return {
    available: true,
    binary_path: bin,
    version,
    acp_args: acpArgs,
    error: null,
  };
}

function forwardCancel(params = {}) {
  const { nativeSid, sessionKey } = resolveSessionIds(params.sessionId);
  const turns = activeTurns.get(sessionKey);
  let hasDispatchedTurn = false;
  let hasPendingTurn = false;
  let targetInstance = activeChild;

  if (turns && turns.size > 0) {
    for (const turn of turns) {
      turn.cancelled = true;
      if (turn.dispatched) {
        hasDispatchedTurn = true;
        if (turn.instance) {
          targetInstance = turn.instance;
        }
      } else {
        hasPendingTurn = true;
      }
    }
  }

  if (hasPendingTurn && !hasDispatchedTurn) {
    return;
  }

  if (!isInstanceAlive(targetInstance)) return;
  const nextParams = { ...params, sessionId: nativeSid };
  try {
    targetInstance.proc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n",
    );
  } catch {
    // ignore broken pipe
  }
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: false },
          capabilities: { ...CAPABILITIES },
        });
        break;
      }
      case "agenthub/probe": {
        sendResult(id, await runProbe());
        break;
      }
      case "session/new": {
        const instance = await ensureChildInit();
        const res = await childRequest(instance, "session/new", params);
        const nativeSid = res?.sessionId ? String(res.sessionId) : "";
        const prefixedSid = nativeSid ? toPrefixedId(nativeSid) : "";
        if (prefixedSid && nativeSid) {
          sessionMap.set(prefixedSid, nativeSid);
        }
        sendResult(id, { ...(res || {}), sessionId: prefixedSid });
        break;
      }
      case "session/prompt": {
        const { rawSid, nativeSid, sessionKey } = resolveSessionIds(params.sessionId);
        const turn = { cancelled: false, dispatched: false, instance: null };
        registerTurn(sessionKey, turn);
        try {
          const instance = await ensureChildInit();
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          if (rawSid && nativeSid) {
            sessionMap.set(toPrefixedId(nativeSid), nativeSid);
          }
          const nextParams = { ...params, sessionId: nativeSid };
          turn.dispatched = true;
          turn.instance = instance;
          const res = await childRequest(instance, "session/prompt", nextParams);
          sendResult(id, res ?? {});
        } finally {
          unregisterTurn(sessionKey, turn);
        }
        break;
      }
      case "session/cancel": {
        forwardCancel(params);
        sendResult(id, {});
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const code = typeof err?.code === "number" ? err.code : -32000;
    const rawMsg = err instanceof Error ? err.message : String(err);
    if (isAuthError(code, rawMsg)) {
      sendError(id, -32000, formatAuthDiagnostic(rawMsg));
    } else {
      sendError(id, code, rawMsg);
    }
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

    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && msg.method === undefined) {
      const hostKey = String(msg.id);
      const child = activeChild;
      if (child && child.permissions.has(hostKey)) {
        const childReqId = child.permissions.get(hostKey);
        child.permissions.delete(hostKey);
        if (childReqId !== undefined && childReqId !== null && isInstanceAlive(child)) {
          const reply =
            msg.error !== undefined
              ? { jsonrpc: "2.0", id: childReqId, error: msg.error }
              : { jsonrpc: "2.0", id: childReqId, result: msg.result };
          child.proc.stdin.write(JSON.stringify(reply) + "\n");
        }
      }
      return;
    }

    if (msg.method === "session/cancel" && !hasId) {
      forwardCancel(msg.params || {});
      return;
    }

    if (hasId && typeof msg.method === "string") {
      void handleRequest(msg);
    }
  });

  rl.on("close", () => {
    killChildProcess(activeChild?.proc);
    process.exit(0);
  });
}
