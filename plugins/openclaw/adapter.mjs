import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-openclaw-acp";
const PLUGIN_VERSION = "1.0.1";
const SESSION_PREFIX = "openclaw_";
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
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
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
    options: {},
  };
}

function isExecutableFile(filePath, platform = process.platform) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function inspectOpenClawBinary(env = process.env, platform = process.platform) {
  const override = String(env?.OPENCLAW_BINARY || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error:
            "OPENCLAW_BINARY points to a path that does not exist. Update or unset OPENCLAW_BINARY to use default openclaw discovery.",
        };
      }
      const stat = fs.statSync(override);
      if (!stat.isFile()) {
        return {
          binary: null,
          error:
            "OPENCLAW_BINARY must point to a file, not a directory. Update or unset OPENCLAW_BINARY to use default openclaw discovery.",
        };
      }
      if (platform !== "win32") {
        try {
          fs.accessSync(override, fs.constants.X_OK);
        } catch (accessErr) {
          const code =
            typeof accessErr?.code === "string" && /^[A-Z0-9_]+$/.test(accessErr.code)
              ? accessErr.code
              : "EACCES";
          return {
            binary: null,
            error: `OPENCLAW_BINARY points to a non-executable file (${code}). Ensure the binary is executable (chmod +x) or update or unset OPENCLAW_BINARY.`,
          };
        }
      }
      return { binary: override, error: null };
    } catch {
      return {
        binary: null,
        error:
          "OPENCLAW_BINARY could not be accessed. Verify permissions or update or unset OPENCLAW_BINARY.",
      };
    }
  }
  const home = env?.USERPROFILE || env?.HOME || os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", "openclaw"),
    path.join(home, ".local", "bin", "openclaw.exe"),
    path.join(home, ".openclaw", "bin", "openclaw"),
    path.join(home, ".openclaw", "bin", "openclaw.exe"),
    path.join(home, "AppData", "Roaming", "npm", "openclaw.cmd"),
  ];
  for (const c of candidates) {
    if (isExecutableFile(c, platform)) return { binary: c, error: null };
  }
  const pathEnv = String(env?.PATH || "")
    .split(path.delimiter)
    .filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `openclaw${ext}`);
      if (isExecutableFile(full, platform)) return { binary: full, error: null };
    }
  }
  return {
    binary: null,
    error:
      "openclaw CLI not found in OPENCLAW_BINARY, standard user bin directories, or PATH. Install OpenClaw (https://github.com/openclaw/openclaw) or set OPENCLAW_BINARY to its executable path.",
  };
}

function openClawEnv() {
  return {
    ...process.env,
    OPENCLAW_HIDE_BANNER: "1",
    OPENCLAW_SUPPRESS_NOTES: "1",
  };
}

function normalizeCwd(cwd) {
  if (typeof cwd === "string" && cwd.trim()) {
    return path.resolve(cwd.trim());
  }
  return path.resolve(process.cwd());
}

function buildSessionMeta(meta) {
  const out = meta && typeof meta === "object" && !Array.isArray(meta) ? { ...meta } : {};
  const envSession = (process.env.AGENTHUB_OPENCLAW_SESSION || "").trim();
  const envLabel = (process.env.AGENTHUB_OPENCLAW_SESSION_LABEL || "").trim();
  if (envSession && out.sessionKey === undefined) {
    out.sessionKey = envSession;
  }
  if (envLabel && out.sessionLabel === undefined) {
    out.sessionLabel = envLabel;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value) : Math.floor(value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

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
let initPromise = null;
let childNextId = 1;
const childPending = new Map();
const hostPermissions = new Map();
const activePromptTurns = new Map();

function registerPromptTurn(nativeSessionId, turn) {
  if (!nativeSessionId) return;
  let turns = activePromptTurns.get(nativeSessionId);
  if (!turns) {
    turns = new Set();
    activePromptTurns.set(nativeSessionId, turns);
  }
  turns.add(turn);
}

function unregisterPromptTurn(nativeSessionId, turn) {
  if (!nativeSessionId) return;
  const turns = activePromptTurns.get(nativeSessionId);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    activePromptTurns.delete(nativeSessionId);
    clearPendingPermissionsForSession(nativeSessionId);
  }
}

function formatSpawnError(spawnErr) {
  const errCode =
    typeof spawnErr?.code === "string" && /^[A-Z0-9_]+$/.test(spawnErr.code)
      ? ` (${spawnErr.code})`
      : "";
  return `openclaw_acp_spawn_error${errCode}: failed to launch openclaw acp (check that the openclaw CLI is executable and the local OpenClaw Gateway is running)`;
}

function formatChildExitError(initialized, code, signal) {
  const status =
    code !== null
      ? `exit code ${code}`
      : signal
        ? `signal ${signal}`
        : "unknown status";
  if (!initialized) {
    return `openclaw_acp_startup_failed: openclaw acp exited with ${status} before initialize (check that the local OpenClaw Gateway is running)`;
  }
  return `openclaw_acp_exited: openclaw acp exited unexpectedly with ${status} (check that the local OpenClaw Gateway is running)`;
}

function isChildWritable(proc) {
  return Boolean(
    proc &&
      !proc.killed &&
      proc.exitCode === null &&
      proc.signalCode === null &&
      proc.stdin &&
      !proc.stdin.destroyed,
  );
}

function forceKillChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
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

function clearPendingPermissionsForSession(nativeSessionId) {
  if (!nativeSessionId) return;
  for (const [hostReqId, perm] of hostPermissions.entries()) {
    if (perm.sessionId === nativeSessionId) {
      hostPermissions.delete(hostReqId);
    }
  }
}

function sendChildCancel(proc, params) {
  if (!isChildWritable(proc)) return;
  try {
    proc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params }) + "\n",
    );
  } catch {
    // ignore write failures if child stdin already closed
  }
}

function resetChildState(proc, err) {
  for (const [reqId, pending] of childPending.entries()) {
    if (pending.proc !== proc) continue;
    childPending.delete(reqId);
    clearTimeout(pending.timer);
    pending.reject(err);
  }
  if (childProc !== proc) return;
  childProc = null;
  childInitialized = false;
  initPromise = null;
  hostPermissions.clear();
}

function ensureOpenClawChild() {
  if (isChildWritable(childProc)) {
    return childProc;
  }
  if (childProc) {
    forceKillChild(childProc);
    resetChildState(childProc, new Error("openclaw_acp_write_failed: child stdin closed"));
  }
  const { binary: bin, error: inspectError } = inspectOpenClawBinary();
  if (!bin) {
    throw new Error(inspectError);
  }
  const spec = resolveSpawnSpec(bin, ["acp"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "ignore"],
    env: openClawEnv(),
    ...spec.options,
  });
  childProc = proc;
  childInitialized = false;
  initPromise = null;

  if (proc.stdin) {
    proc.stdin.on("error", () => {
      // Ignore EPIPE when child exits before stdin write finishes; exit/error handlers reject pending RPCs.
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
      const p = childPending.get(String(msg.id));
      if (p && p.proc === proc) {
        childPending.delete(String(msg.id));
        clearTimeout(p.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || "openclaw_acp_error");
          if (typeof msg.error.code === "number") err.code = msg.error.code;
          if (msg.error.data !== undefined) err.data = msg.error.data;
          p.reject(err);
        } else {
          p.resolve(msg.result ?? null);
        }
      }
      return;
    }
    if (msg.method === "session/update") {
      if (msg.params?.sessionId) {
        msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      }
      writeOut(msg);
      return;
    }
    if (msg.method === "session/request_permission") {
      const hostReqId = `ocperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const nativeSessionId =
        typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "";
      hostPermissions.set(hostReqId, {
        childReqId: msg.id,
        sessionId: nativeSessionId,
      });
      if (msg.params?.sessionId) {
        msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      }
      writeOut({ ...msg, id: hostReqId });
    }
  });

  proc.on("error", (spawnErr) => {
    if (closed) return;
    closed = true;
    resetChildState(proc, new Error(formatSpawnError(spawnErr)));
  });

  proc.on("exit", (code, signal) => {
    if (closed) return;
    closed = true;
    const wasInitialized = childProc === proc && childInitialized;
    resetChildState(proc, new Error(formatChildExitError(wasInitialized, code, signal)));
  });

  return proc;
}

function childRequest(method, params) {
  const proc = childProc;
  const id = childNextId++;
  const timeoutMs =
    method === "session/prompt"
      ? resolveTimeoutMs("OPENCLAW_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
      : resolveTimeoutMs("OPENCLAW_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = childPending.get(String(id));
      if (!pending) return;
      childPending.delete(String(id));
      const timeoutErr = new Error(
        `openclaw_acp_timeout: openclaw acp request '${method}' timed out after ${formatDuration(timeoutMs)} (check that the local OpenClaw Gateway is running)`,
      );
      if (method === "session/prompt") {
        if (childProc === proc && params?.sessionId) {
          const nativeSessionId = String(params.sessionId);
          clearPendingPermissionsForSession(nativeSessionId);
          sendChildCancel(proc, { sessionId: nativeSessionId });
        }
      } else {
        forceKillChild(proc);
        resetChildState(proc, timeoutErr);
      }
      reject(timeoutErr);
    }, timeoutMs);
    childPending.set(String(id), { resolve, reject, timer, proc });
    if (!isChildWritable(proc)) {
      childPending.delete(String(id));
      clearTimeout(timer);
      reject(
        new Error(
          "openclaw_acp_write_failed: failed to send request to openclaw acp (check that the local OpenClaw Gateway is running)",
        ),
      );
      return;
    }
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch {
      childPending.delete(String(id));
      clearTimeout(timer);
      reject(
        new Error(
          "openclaw_acp_write_failed: failed to send request to openclaw acp (check that the local OpenClaw Gateway is running)",
        ),
      );
    }
  });
}

async function ensureChildInit() {
  const proc = ensureOpenClawChild();
  if (childInitialized) return;
  if (initPromise) {
    await initPromise;
    return;
  }
  initPromise = (async () => {
    try {
      const init = await childRequest("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "AgentHub", version: "2.8.0" },
        clientCapabilities: {},
      });
      if (init?.protocolVersion !== 1) {
        const error = new Error("openclaw_acp_startup_failed: expected ACP protocol version 1");
        forceKillChild(proc);
        resetChildState(proc, error);
        throw error;
      }
      if (childProc === proc) childInitialized = true;
    } finally {
      if (childProc === proc) {
        initPromise = null;
      }
    }
  })();
  await initPromise;
}

function mapDiscoveredSessions(rawSessions, fallbackCwd) {
  if (!Array.isArray(rawSessions)) return [];
  const sessions = [];
  for (const s of rawSessions) {
    if (!s || typeof s !== "object") continue;
    const nativeId = s.sessionId || s.id;
    if (!nativeId) continue;
    const entry = {
      id: toPrefixedId(String(nativeId)),
      cwd: typeof s.cwd === "string" && s.cwd.trim() ? s.cwd : fallbackCwd,
      title: s.title || s.label || s.sessionLabel || null,
      last_activity_at_ms: parseTimestampMs(
        s.updatedAt ?? s.lastActivityAt ?? s.last_activity_at_ms,
      ),
      resumable: true,
      status: s.status && typeof s.status === "object" ? s.status : { type: "idle" },
    };
    if (s._meta && typeof s._meta === "object") {
      entry._meta = s._meta;
    }
    sessions.push(entry);
  }
  return sessions.sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0));
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: params.protocolVersion ?? 1,
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: true },
          capabilities: {
            discover: true,
            launch: true,
            resume: true,
            models: false,
            history: false,
            approvals: true,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const { binary: bin, error: inspectError } = inspectOpenClawBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error: inspectError,
          });
          break;
        }
        const probeTimeoutMs = resolveTimeoutMs(
          "OPENCLAW_PROBE_TIMEOUT_MS",
          DEFAULT_PROBE_TIMEOUT_MS,
        );
        let available = false;
        let version = null;
        let error = null;
        try {
          const probeSpec = resolveSpawnSpec(bin, ["--version"]);
          const out = spawnSync(probeSpec.command, probeSpec.args, {
            encoding: "utf8",
            timeout: probeTimeoutMs,
            killSignal: "SIGKILL",
            maxBuffer: 1024 * 1024,
            env: openClawEnv(),
            ...probeSpec.options,
          });
          if (out.error) {
            const errCode =
              typeof out.error?.code === "string" && /^[A-Z0-9_]+$/.test(out.error.code)
                ? out.error.code
                : "";
            if (errCode === "ETIMEDOUT") {
              error = `openclaw_probe_timeout: openclaw --version timed out after ${formatDuration(probeTimeoutMs)} (verify openclaw CLI responsiveness locally)`;
            } else {
              const codeSuffix = errCode ? ` (${errCode})` : "";
              error = `openclaw_probe_spawn_error${codeSuffix}: failed to execute openclaw --version (check that the openclaw CLI is executable and properly installed)`;
            }
          } else if (out.status === 0) {
            available = true;
            const firstLine = out.stdout.trim().split(/\r?\n/, 1)[0].trim();
            const match = firstLine.match(/^((?:openclaw\s+)?v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?:\s+\([a-f\d]+\))?$/i);
            version = match?.[1].slice(0, 120) ?? null;
          } else if (out.signal) {
            error = `openclaw_probe_failed: openclaw --version terminated by signal ${out.signal} (check your local openclaw CLI installation)`;
          } else {
            error = `openclaw_probe_failed: openclaw --version exited with code ${out.status ?? "unknown"} (check your local openclaw CLI installation)`;
          }
        } catch (probeErr) {
          const errCode =
            typeof probeErr?.code === "string" && /^[A-Z0-9_]+$/.test(probeErr.code)
              ? ` (${probeErr.code})`
              : "";
          error = `openclaw_probe_spawn_error${errCode}: failed to execute openclaw --version (check that the openclaw CLI is executable and properly installed)`;
        }
        sendResult(id, {
          available,
          binary_path: available ? bin : null,
          version,
          error,
        });
        break;
      }
      case "agenthub/discover": {
        const { binary: bin } = inspectOpenClawBinary();
        if (!bin) {
          sendResult(id, { sessions: [] });
          break;
        }
        const absCwd = normalizeCwd(params.cwd);
        try {
          await ensureChildInit();
          const res = await childRequest("session/list", { cwd: absCwd });
          const sessions = mapDiscoveredSessions(res?.sessions, absCwd);
          sendResult(id, { sessions });
        } catch {
          sendResult(id, { sessions: [] });
        }
        break;
      }
      case "session/list": {
        await ensureChildInit();
        const absCwd = normalizeCwd(params.cwd);
        const res = await childRequest("session/list", { ...params, cwd: absCwd });
        const sessions = Array.isArray(res?.sessions)
          ? res.sessions.map((s) => {
              if (!s || typeof s !== "object") return s;
              const nativeId = s.sessionId || s.id;
              return nativeId
                ? { ...s, sessionId: toPrefixedId(String(nativeId)) }
                : s;
            })
          : [];
        sendResult(id, { ...res, sessions });
        break;
      }
      case "session/new": {
        await ensureChildInit();
        const meta = buildSessionMeta(params._meta);
        const nextParams = {
          ...params,
          cwd: normalizeCwd(params.cwd),
          mcpServers: [],
        };
        if (meta !== undefined) {
          nextParams._meta = meta;
        } else {
          delete nextParams._meta;
        }
        const res = await childRequest("session/new", nextParams);
        const sid = res?.sessionId ? toPrefixedId(String(res.sessionId)) : "";
        sendResult(id, { ...res, sessionId: sid });
        break;
      }
      case "session/load":
      case "session/resume": {
        await ensureChildInit();
        const nativeId = toNativeId(String(params.sessionId || ""));
        const meta = buildSessionMeta(params._meta);
        const nextParams = {
          ...params,
          sessionId: nativeId,
          cwd: normalizeCwd(params.cwd),
          mcpServers: [],
        };
        if (meta !== undefined) {
          nextParams._meta = meta;
        } else {
          delete nextParams._meta;
        }
        const res = await childRequest(method, nextParams);
        const sid = toPrefixedId(String(res?.sessionId || nativeId));
        sendResult(id, { ...res, sessionId: sid });
        break;
      }
      case "session/prompt": {
        const nativeSessionId = toNativeId(String(params.sessionId || ""));
        const turn = { dispatched: false, cancelled: false };
        registerPromptTurn(nativeSessionId, turn);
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
          const nextParams = {
            ...params,
            sessionId: nativeSessionId,
          };
          turn.dispatched = true;
          const res = await childRequest("session/prompt", nextParams);
          sendResult(id, res);
        } finally {
          unregisterPromptTurn(nativeSessionId, turn);
        }
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const code = typeof err?.code === "number" ? err.code : -32000;
    const message = err instanceof Error ? err.message : String(err);
    sendError(id, code, message, err?.data);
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
      const perm = hostPermissions.get(key);
      if (perm !== undefined) {
        hostPermissions.delete(key);
        if (isChildWritable(childProc)) {
          const reply =
            msg.error !== undefined
              ? { jsonrpc: "2.0", id: perm.childReqId, error: msg.error }
              : { jsonrpc: "2.0", id: perm.childReqId, result: msg.result };
          try {
            childProc.stdin.write(JSON.stringify(reply) + "\n");
          } catch {
            // ignore write failures if child stdin already closed
          }
        }
      }
      return;
    }
    if (msg.method === "session/cancel") {
      const nativeSessionId = toNativeId(String(msg.params?.sessionId || ""));
      clearPendingPermissionsForSession(nativeSessionId);
      const turns = nativeSessionId ? activePromptTurns.get(nativeSessionId) : undefined;
      let shouldForward = true;
      if (turns && turns.size > 0) {
        shouldForward = false;
        for (const turn of turns) {
          turn.cancelled = true;
          if (turn.dispatched) {
            shouldForward = true;
          }
        }
      }
      if (shouldForward) {
        const nextParams = {
          ...(msg.params || {}),
          sessionId: nativeSessionId,
        };
        sendChildCancel(childProc, nextParams);
      }
      if (msg.id !== undefined) {
        sendResult(msg.id, null);
      }
      return;
    }
    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  rl.on("close", () => {
    forceKillChild(childProc);
    process.exit(0);
  });
}
