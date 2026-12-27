import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-openclaw-acp";
const PLUGIN_VERSION = "1.0.0";
const SESSION_PREFIX = "openclaw_";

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

function isExecutableFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function discoverOpenClawBinary() {
  const override = (process.env.OPENCLAW_BINARY || "").trim();
  if (override) {
    return isExecutableFile(override) ? override : null;
  }
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", "openclaw"),
    path.join(home, ".local", "bin", "openclaw.exe"),
    path.join(home, ".openclaw", "bin", "openclaw"),
    path.join(home, ".openclaw", "bin", "openclaw.exe"),
    path.join(home, "AppData", "Roaming", "npm", "openclaw.cmd"),
  ];
  for (const c of candidates) {
    if (isExecutableFile(c)) return c;
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `openclaw${ext}`);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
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

function resetChildState(proc, err) {
  if (childProc === proc) {
    childProc = null;
    childInitialized = false;
    initPromise = null;
  }
  for (const [, pending] of childPending.entries()) {
    pending.reject(err);
  }
  childPending.clear();
  hostPermissions.clear();
}

function ensureOpenClawChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverOpenClawBinary();
  if (!bin) {
    throw new Error("openclaw CLI not found in OPENCLAW_BINARY, standard user bin directories, or PATH");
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
      const p = childPending.get(String(msg.id));
      if (p) {
        childPending.delete(String(msg.id));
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
      hostPermissions.set(hostReqId, msg.id);
      if (msg.params?.sessionId) {
        msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      }
      writeOut({ ...msg, id: hostReqId });
    }
  });

  proc.on("error", (spawnErr) => {
    resetChildState(proc, new Error(formatSpawnError(spawnErr)));
  });

  proc.on("exit", (code, signal) => {
    resetChildState(proc, new Error(formatChildExitError(childInitialized, code, signal)));
  });

  return proc;
}

function childRequest(method, params) {
  const proc = ensureOpenClawChild();
  const id = childNextId++;
  return new Promise((resolve, reject) => {
    childPending.set(String(id), { resolve, reject });
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch {
      childPending.delete(String(id));
      reject(
        new Error(
          "openclaw_acp_write_failed: failed to send request to openclaw acp (check that the local OpenClaw Gateway is running)",
        ),
      );
    }
  });
}

async function ensureChildInit() {
  ensureOpenClawChild();
  if (childInitialized) return;
  if (initPromise) {
    await initPromise;
    return;
  }
  initPromise = (async () => {
    try {
      await childRequest("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "AgentHub", version: "2.8.0" },
        clientCapabilities: {},
      });
      childInitialized = true;
    } finally {
      initPromise = null;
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
        const bin = discoverOpenClawBinary();
        let version = null;
        if (bin) {
          const probeSpec = resolveSpawnSpec(bin, ["--version"]);
          const out = spawnSync(probeSpec.command, probeSpec.args, {
            encoding: "utf8",
            timeout: 5000,
            env: openClawEnv(),
            ...probeSpec.options,
          });
          if (out.status === 0) {
            const firstLine = (out.stdout || "")
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find(Boolean);
            version = firstLine ? firstLine.slice(0, 120) : null;
          }
        }
        sendResult(id, {
          available: Boolean(bin),
          binary_path: bin,
          version,
          error: bin
            ? null
            : "openclaw CLI not found in OPENCLAW_BINARY, standard user bin directories, or PATH",
        });
        break;
      }
      case "agenthub/discover": {
        if (!discoverOpenClawBinary()) {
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
      const childReqId = hostPermissions.get(String(msg.id));
      if (childReqId !== undefined && childProc && !childProc.killed && childProc.exitCode === null) {
        hostPermissions.delete(String(msg.id));
        const reply =
          msg.error !== undefined
            ? { jsonrpc: "2.0", id: childReqId, error: msg.error }
            : { jsonrpc: "2.0", id: childReqId, result: msg.result };
        childProc.stdin.write(JSON.stringify(reply) + "\n");
      }
      return;
    }
    if (msg.method === "session/cancel") {
      const nativeSessionId = toNativeId(String(msg.params?.sessionId || ""));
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
      if (shouldForward && childProc && !childProc.killed && childProc.exitCode === null) {
        const nextParams = {
          ...(msg.params || {}),
          sessionId: nativeSessionId,
        };
        try {
          childProc.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n",
          );
        } catch {
          // ignore write failures if child stdin already closed
        }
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
