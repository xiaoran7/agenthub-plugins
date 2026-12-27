import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-jetbrains-junie-acp";
const PLUGIN_VERSION = "1.0.0";
const SESSION_PREFIX = "junie_";
const PROBE_TIMEOUT_MS = 2500;
const MODELS_TIMEOUT_MS = 5000;
const SHELL_METACHAR_RE = /[\r\n&|<>^%!"']/;

const CAPABILITIES = Object.freeze({
  discover: false,
  launch: true,
  resume: false,
  models: true,
  history: false,
  approvals: true,
});

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isWithinDir(baseDir, targetPath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`;
}

function toNativeId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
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
    // fall through to managed cmd/bat shell wrapper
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
    if (SHELL_METACHAR_RE.test(String(bin))) {
      throw new Error("Unsafe shell metacharacter in Windows command path");
    }
    for (const arg of args) {
      if (SHELL_METACHAR_RE.test(String(arg))) {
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

function resolveManagedCurrentBinary(shareDir, platform) {
  const currentPath = path.join(shareDir, "current");
  if (!fs.existsSync(currentPath)) return null;

  const exeNames = platform === "win32" ? ["junie.exe", "junie"] : ["junie", "junie.exe"];

  try {
    const stat = fs.statSync(currentPath);
    if (stat.isDirectory()) {
      for (const exe of exeNames) {
        const nested = path.join(currentPath, "junie", exe);
        if (isRegularFile(nested)) return nested;
        const direct = path.join(currentPath, exe);
        if (isRegularFile(direct)) return direct;
      }
      return null;
    }

    if (stat.isFile()) {
      const raw = fs.readFileSync(currentPath, "utf8").slice(0, 512).trim();
      if (!raw || /[\0\r\n]/.test(raw)) return null;
      const normalized = raw.replace(/\\/g, path.sep);
      const candidatePaths = [];
      for (const exe of exeNames) {
        candidatePaths.push(path.resolve(shareDir, "versions", normalized, "junie", exe));
        candidatePaths.push(path.resolve(shareDir, "versions", normalized, exe));
        candidatePaths.push(path.resolve(shareDir, normalized, "junie", exe));
        candidatePaths.push(path.resolve(shareDir, normalized, exe));
      }
      candidatePaths.push(path.resolve(shareDir, normalized));

      for (const candidate of candidatePaths) {
        if (isWithinDir(shareDir, candidate) && isRegularFile(candidate)) {
          return candidate;
        }
      }
    }
  } catch {
    return null;
  }

  return null;
}

export function discoverJunieBinary(env = process.env, platform = process.platform) {
  const override = (env.JUNIE_BINARY || "").trim();
  if (override) {
    return isRegularFile(override) ? override : null;
  }

  const home = env.USERPROFILE || env.HOME || os.homedir();
  const localBinCandidates =
    platform === "win32"
      ? [
          path.join(home, ".local", "bin", "junie.exe"),
          path.join(home, ".local", "bin", "junie.bat"),
          path.join(home, ".local", "bin", "junie"),
        ]
      : [
          path.join(home, ".local", "bin", "junie"),
          path.join(home, ".local", "bin", "junie.bat"),
          path.join(home, ".local", "bin", "junie.exe"),
        ];

  for (const candidate of localBinCandidates) {
    if (isRegularFile(candidate)) return candidate;
  }

  const managed = resolveManagedCurrentBinary(path.join(home, ".local", "share", "junie"), platform);
  if (managed) return managed;

  const npmCmd = path.join(home, "AppData", "Roaming", "npm", "junie.cmd");
  if (isRegularFile(npmCmd)) return npmCmd;

  const delimiter = platform === "win32" ? ";" : path.delimiter;
  const pathEnv = (env.PATH || "").split(delimiter).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `junie${ext}`);
      if (isRegularFile(full)) return full;
    }
  }

  return null;
}

export function parseModelsOutput(rawOutput) {
  const text = String(rawOutput || "").trim();
  if (!text) return [];

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }

  let rawList = null;
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.models)) rawList = parsed.models;
    else if (Array.isArray(parsed.data)) rawList = parsed.data;
  }
  if (!rawList) return [];

  const seen = new Set();
  const models = [];
  for (const item of rawList) {
    let id = "";
    let name = "";
    let displayName = "";
    let provider = "jetbrains-junie";
    let contextWindow = null;

    if (typeof item === "string") {
      id = item.trim();
      name = id;
      displayName = id;
    } else if (item && typeof item === "object") {
      id = String(item.id || item.model || item.name || "").trim();
      name = String(item.name || id).trim();
      displayName = String(item.display_name || item.displayName || item.label || name).trim();
      if (item.upstream_provider || item.provider) {
        provider = String(item.upstream_provider || item.provider).trim() || "jetbrains-junie";
      }
      const rawCtx = item.context_window_tokens ?? item.contextWindow ?? item.context_window;
      if (Number.isFinite(Number(rawCtx)) && Number(rawCtx) > 0) {
        contextWindow = Number(rawCtx);
      }
    }

    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const entry = {
      id,
      name: name || id,
      display_name: displayName || name || id,
      upstream_provider: provider,
    };
    if (contextWindow !== null) {
      entry.context_window_tokens = contextWindow;
    }
    models.push(entry);
  }

  return models;
}

function listModels() {
  const bin = discoverJunieBinary();
  if (!bin) return [];
  try {
    const spec = resolveSpawnSpec(bin, ["list-models"]);
    const out = spawnSync(spec.command, spec.args, {
      encoding: "utf8",
      timeout: MODELS_TIMEOUT_MS,
      ...spec.options,
    });
    if (out.error || out.status !== 0) return [];
    return parseModelsOutput(out.stdout);
  } catch {
    return [];
  }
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
let childNextId = 1;
let permSeq = 0;
const childPending = new Map();
const hostPermissions = new Map();
const childInitPromises = new WeakMap();
const activePromptTurns = new Map();

function registerPromptTurn(nativeSessionId) {
  const turn = { cancelled: false, dispatched: false };
  let turns = activePromptTurns.get(nativeSessionId);
  if (!turns) {
    turns = new Set();
    activePromptTurns.set(nativeSessionId, turns);
  }
  turns.add(turn);
  return turn;
}

function unregisterPromptTurn(nativeSessionId, turn) {
  const turns = activePromptTurns.get(nativeSessionId);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    activePromptTurns.delete(nativeSessionId);
  }
}

function resetChildState(proc, errMessage) {
  if (proc) {
    childInitPromises.delete(proc);
  }
  if (proc && childProc !== proc) {
    return;
  }
  for (const [, p] of childPending.entries()) {
    p.reject(new Error(errMessage));
  }
  childPending.clear();
  hostPermissions.clear();
  childProc = null;
}

function ensureJunieChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverJunieBinary();
  if (!bin) {
    throw new Error(
      "junie CLI not found in JUNIE_BINARY, ~/.local/bin, ~/.local/share/junie/current, npm global bin, or PATH",
    );
  }
  const spec = resolveSpawnSpec(bin, ["--acp", "true"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "ignore"],
    ...spec.options,
  });
  childProc = proc;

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
        if (msg.error) p.reject(new Error(msg.error.message || "junie_acp_error"));
        else p.resolve(msg.result ?? null);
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
      permSeq += 1;
      const hostReqId = `junieperm_${permSeq}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      hostPermissions.set(hostReqId, msg.id);
      if (msg.params?.sessionId) {
        msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      }
      writeOut({ ...msg, id: hostReqId });
    }
  });

  proc.on("error", (err) => {
    resetChildState(proc, err instanceof Error ? err.message : "junie_acp_spawn_error");
  });

  proc.on("exit", () => {
    resetChildState(proc, "junie_acp_exited");
  });

  return proc;
}

function childRequest(method, params, targetProc = null) {
  const proc = targetProc || ensureJunieChild();
  if (!proc || proc.killed || proc.exitCode !== null) {
    return Promise.reject(new Error("junie_acp_exited"));
  }
  const id = childNextId++;
  return new Promise((resolve, reject) => {
    childPending.set(String(id), { resolve, reject });
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch (err) {
      childPending.delete(String(id));
      reject(err);
    }
  });
}

function ensureChildInit() {
  const proc = ensureJunieChild();
  const existing = childInitPromises.get(proc);
  if (existing) {
    return existing.then(() => proc);
  }
  const initPromise = childRequest(
    "initialize",
    {
      protocolVersion: "1.0",
      clientInfo: { name: "AgentHub", version: "2.8.0" },
      clientCapabilities: {},
    },
    proc,
  ).catch((err) => {
    if (childInitPromises.get(proc) === initPromise) {
      childInitPromises.delete(proc);
    }
    throw err;
  });
  childInitPromises.set(proc, initPromise);
  return initPromise.then(() => proc);
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: "1.0",
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: false },
          capabilities: { ...CAPABILITIES },
        });
        break;
      }
      case "agenthub/probe": {
        const bin = discoverJunieBinary();
        let version = null;
        if (bin) {
          try {
            const probeSpec = resolveSpawnSpec(bin, ["--version"]);
            const out = spawnSync(probeSpec.command, probeSpec.args, {
              encoding: "utf8",
              timeout: PROBE_TIMEOUT_MS,
              ...probeSpec.options,
            });
            if (!out.error && out.status === 0) {
              version = (out.stdout || "").trim().slice(0, 80) || null;
            }
          } catch {
            version = null;
          }
        }
        sendResult(id, {
          available: Boolean(bin),
          binary_path: bin,
          version,
          error: bin
            ? null
            : "junie CLI not found. Install JetBrains Junie CLI (https://junie.jetbrains.com/docs/junie-cli.html) or set JUNIE_BINARY.",
        });
        break;
      }
      case "agenthub/models": {
        sendResult(id, { models: listModels() });
        break;
      }
      case "session/new": {
        const proc = await ensureChildInit();
        const cwd =
          typeof params.cwd === "string" && params.cwd.trim() ? params.cwd : process.cwd();
        const mcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
        const res = await childRequest(
          "session/new",
          {
            ...params,
            cwd,
            mcpServers,
          },
          proc,
        );
        const sid = res?.sessionId ? toPrefixedId(String(res.sessionId)) : "";
        sendResult(id, { ...res, sessionId: sid });
        break;
      }
      case "session/prompt": {
        const nativeSessionId = toNativeId(String(params.sessionId || ""));
        const turn = registerPromptTurn(nativeSessionId);
        try {
          const proc = await ensureChildInit();
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          const nextParams = {
            ...params,
            sessionId: nativeSessionId,
          };
          turn.dispatched = true;
          const res = await childRequest("session/prompt", nextParams, proc);
          sendResult(id, res);
        } catch (err) {
          if (turn.cancelled && !turn.dispatched) {
            sendResult(id, { stopReason: "cancelled" });
          } else {
            throw err;
          }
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
      if (childReqId !== undefined && childProc && !childProc.killed) {
        hostPermissions.delete(String(msg.id));
        const payload = msg.error
          ? { jsonrpc: "2.0", id: childReqId, error: msg.error }
          : { jsonrpc: "2.0", id: childReqId, result: msg.result };
        childProc.stdin.write(JSON.stringify(payload) + "\n");
      }
      return;
    }
    if (msg.method === "session/cancel") {
      const nativeSessionId = toNativeId(String(msg.params?.sessionId || ""));
      const turns = activePromptTurns.get(nativeSessionId);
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
      if (
        (!hasUndispatched || hasDispatched) &&
        childProc &&
        !childProc.killed &&
        childProc.exitCode === null
      ) {
        const nextParams = {
          ...(msg.params || {}),
          sessionId: nativeSessionId,
        };
        try {
          childProc.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n",
          );
        } catch {
          // ignore write failure if child is closing
        }
      }
      if (msg.id !== undefined) {
        sendResult(msg.id, { cancelled: true });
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
