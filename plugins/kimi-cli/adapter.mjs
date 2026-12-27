import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-kimi-cli-acp";
const PLUGIN_VERSION = "1.0.0";
const SESSION_PREFIX = "kimi_";
const MISSING_CLI_HINT =
  "kimi CLI not found in PATH or ~/.local/bin. Install @moonshot-ai/kimi-code (e.g. npm install -g @moonshot-ai/kimi-code) or set KIMI_BINARY.";

const CAPABILITIES = Object.freeze({
  discover: false,
  launch: true,
  resume: true,
  models: false,
  history: false,
  approvals: true,
});

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function toHostSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return "";
  return `${SESSION_PREFIX}${nativeId}`;
}

function toNativeId(hostOrRawId) {
  if (typeof hostOrRawId !== "string" || !hostOrRawId) return "";
  return hostOrRawId.startsWith(SESSION_PREFIX)
    ? hostOrRawId.slice(SESSION_PREFIX.length)
    : hostOrRawId;
}

export function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (
    nativeId === "." ||
    nativeId === ".." ||
    nativeId.includes("..") ||
    nativeId.includes("\0")
  ) {
    return false;
  }
  return NATIVE_SESSION_ID_RE.test(nativeId);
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
    for (const arg of [bin, ...args]) {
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

function discoverKimiBinary() {
  const override = (process.env.KIMI_BINARY || "").trim();
  if (override) {
    return fs.existsSync(override) && fs.statSync(override).isFile() ? override : null;
  }
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", "kimi"),
    path.join(home, ".local", "bin", "kimi.exe"),
    path.join(home, ".local", "bin", "kimi.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "kimi.cmd"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `kimi${ext}`);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    }
  }
  return null;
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
let permSeq = 1;
const childPending = new Map();
const hostPermissions = new Map();
const suppressedLoadSessions = new Map();
const activePromptTurns = new Map();

function registerPromptTurn(nativeId) {
  const turn = { cancelled: false, dispatched: false };
  let turns = activePromptTurns.get(nativeId);
  if (!turns) {
    turns = new Set();
    activePromptTurns.set(nativeId, turns);
  }
  turns.add(turn);
  return turn;
}

function unregisterPromptTurn(nativeId, turn) {
  const turns = activePromptTurns.get(nativeId);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    activePromptTurns.delete(nativeId);
  }
}

function cancelPromptTurns(nativeId) {
  const turns = activePromptTurns.get(nativeId);
  if (!turns || turns.size === 0) {
    return { shouldForward: true };
  }
  let hasDispatched = false;
  for (const turn of turns) {
    turn.cancelled = true;
    if (turn.dispatched) {
      hasDispatched = true;
    }
  }
  return { shouldForward: hasDispatched };
}

function resetChildState(errMessage) {
  for (const [, pending] of childPending.entries()) {
    pending.reject(new Error(errMessage));
  }
  childPending.clear();
  hostPermissions.clear();
  suppressedLoadSessions.clear();
  childProc = null;
  childInitialized = false;
  childInitPromise = null;
}

function ensureKimiChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverKimiBinary();
  if (!bin) throw new Error(MISSING_CLI_HINT);
  const spec = resolveSpawnSpec(bin, ["acp"]);
  childProc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "ignore"],
    ...spec.options,
  });
  childInitialized = false;
  childInitPromise = null;

  const rl = readline.createInterface({ input: childProc.stdout, crlfDelay: Infinity });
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
      if (pending) {
        childPending.delete(String(msg.id));
        if (msg.error) {
          const err = new Error(msg.error.message || "kimi_acp_error");
          err.code = msg.error.code;
          pending.reject(err);
        } else {
          pending.resolve(msg.result ?? null);
        }
      }
      return;
    }
    if (msg.method === "session/update" && msg.params?.sessionId) {
      const nativeSid = String(msg.params.sessionId);
      if ((suppressedLoadSessions.get(nativeSid) || 0) > 0) {
        return;
      }
      writeOut({
        ...msg,
        params: {
          ...msg.params,
          sessionId: toHostSessionId(nativeSid),
        },
      });
      return;
    }
    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      const hostReqId = `kimiperm_${Date.now()}_${permSeq++}`;
      hostPermissions.set(hostReqId, msg.id);
      const nextParams = msg.params ? { ...msg.params } : {};
      if (nextParams.sessionId) {
        nextParams.sessionId = toHostSessionId(String(nextParams.sessionId));
      }
      writeOut({ ...msg, id: hostReqId, params: nextParams });
    }
  });

  childProc.on("error", (err) => {
    resetChildState(err instanceof Error ? err.message : "kimi_acp_spawn_error");
  });

  childProc.on("exit", () => {
    resetChildState("kimi_acp_exited");
  });

  return childProc;
}

function childRequest(method, params) {
  const proc = ensureKimiChild();
  const id = childNextId++;
  return new Promise((resolve, reject) => {
    childPending.set(String(id), { resolve, reject });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function ensureChildInit() {
  ensureKimiChild();
  if (childInitialized) return;
  if (!childInitPromise) {
    childInitPromise = childRequest("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "AgentHub", version: "2.8.0" },
      clientCapabilities: {},
    })
      .then(() => {
        childInitialized = true;
      })
      .catch((err) => {
        childInitPromise = null;
        throw err;
      });
  }
  await childInitPromise;
}

function beginSuppressReplay(nativeId) {
  suppressedLoadSessions.set(nativeId, (suppressedLoadSessions.get(nativeId) || 0) + 1);
}

function endSuppressReplay(nativeId) {
  const count = (suppressedLoadSessions.get(nativeId) || 0) - 1;
  if (count <= 0) {
    suppressedLoadSessions.delete(nativeId);
  } else {
    suppressedLoadSessions.set(nativeId, count);
  }
}

async function loadSessionReplayFree(nextParams, nativeId) {
  try {
    const res = await childRequest("session/resume", nextParams);
    return {
      ...(res && typeof res === "object" ? res : {}),
      sessionId: toHostSessionId(nativeId),
    };
  } catch (resumeErr) {
    if (!childProc || childProc.killed || childProc.exitCode !== null) {
      throw resumeErr;
    }
    beginSuppressReplay(nativeId);
    try {
      const res = await childRequest("session/load", nextParams);
      return {
        ...(res && typeof res === "object" ? res : {}),
        sessionId: toHostSessionId(nativeId),
      };
    } finally {
      endSuppressReplay(nativeId);
    }
  }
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
          capabilities: { ...CAPABILITIES },
        });
        break;
      }
      case "agenthub/probe": {
        const bin = discoverKimiBinary();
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
          error: bin ? null : MISSING_CLI_HINT,
        });
        break;
      }
      case "session/new": {
        await ensureChildInit();
        const res = await childRequest("session/new", params);
        const nativeId = typeof res?.sessionId === "string" ? res.sessionId.trim() : "";
        if (!isValidNativeSessionId(nativeId)) {
          throw new Error("Upstream kimi acp returned an invalid or empty sessionId");
        }
        sendResult(id, {
          ...(res && typeof res === "object" ? res : {}),
          sessionId: toHostSessionId(nativeId),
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
        const nextParams = { ...params, sessionId: nativeId };
        const res = await loadSessionReplayFree(nextParams, nativeId);
        sendResult(id, res);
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
          const nextParams = { ...params, sessionId: nativeId };
          const res = await childRequest("session/prompt", nextParams);
          sendResult(id, res);
        } finally {
          unregisterPromptTurn(nativeId, turn);
        }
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
      const childReqId = hostPermissions.get(String(msg.id));
      if (childReqId !== undefined && childProc && !childProc.killed) {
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
      const nativeId = toNativeId(typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "");
      if (!isValidNativeSessionId(nativeId)) {
        if (msg.id !== undefined) {
          sendError(msg.id, -32602, "Invalid sessionId");
        }
        return;
      }
      const { shouldForward } = cancelPromptTurns(nativeId);
      if (shouldForward && childProc && !childProc.killed) {
        const nextParams = { ...(msg.params || {}), sessionId: nativeId };
        childProc.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n",
        );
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
