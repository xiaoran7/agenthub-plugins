import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-minimal-acp";
const PLUGIN_VERSION = "0.1.0";
const SESSION_PREFIX = "minacp_";
const CAPABILITIES = Object.freeze({
  discover: false,
  launch: true,
  resume: false,
  models: false,
  history: false,
  approvals: false,
});

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UNSAFE_WIN_SHELL_CHARS = /[\r\n&|<>^%!"']/;

const sessions = new Map();

function toPrefixedId(nativeId) {
  if (!nativeId) return "";
  return nativeId.startsWith(SESSION_PREFIX) ? nativeId : `${SESSION_PREFIX}${nativeId}`;
}

function toNativeId(sessionId) {
  if (typeof sessionId !== "string" || !sessionId) return "";
  return sessionId.startsWith(SESSION_PREFIX) ? sessionId.slice(SESSION_PREFIX.length) : sessionId;
}

function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (nativeId === "." || nativeId === ".." || nativeId.includes("\0")) return false;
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
    // Fall through to plain .cmd shell fallback.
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
    for (const arg of args) {
      if (UNSAFE_WIN_SHELL_CHARS.test(String(arg))) {
        throw new Error("Unsafe shell metacharacter in Windows command argument");
      }
    }
    return {
      command: bin,
      args,
      options: { shell: true, windowsHide: true },
    };
  }
  if (/\.(mjs|cjs|js)$/i.test(bin)) {
    return {
      command: process.execPath,
      args: [bin, ...args],
      options: { windowsHide: true },
    };
  }
  return {
    command: bin,
    args,
    options: {},
  };
}

function discoverCliBinary() {
  const envOverride =
    process.env.MINIMAL_CLI_BIN !== undefined
      ? process.env.MINIMAL_CLI_BIN
      : process.env.AGENTHUB_TEST_CLI_BIN;
  if (envOverride !== undefined) {
    const trimmed = envOverride.trim();
    if (!trimmed) return null;
    try {
      return fs.existsSync(trimmed) && fs.statSync(trimmed).isFile() ? trimmed : null;
    } catch {
      return null;
    }
  }

  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const candidate = path.join(dir, `minimal-cli${ext}`);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // ignore unreadable entries
      }
    }
  }
  return null;
}

function writeJsonRpc(payload) {
  process.stdout.write(JSON.stringify(payload) + "\n");
}

function sendResult(id, result) {
  writeJsonRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = data !== undefined ? { code, message, data } : { code, message };
  writeJsonRpc({ jsonrpc: "2.0", id, error });
}

function sendUpdate(nativeId, update) {
  writeJsonRpc({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: toPrefixedId(nativeId),
      update,
    },
  });
}

function extractPromptText(prompt) {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return "";
  return prompt
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function runPrompt(nativeId, promptText) {
  let state = sessions.get(nativeId);
  if (!state) {
    state = { cwd: ".", activeRun: null };
    sessions.set(nativeId, state);
  }
  if (state.activeRun) {
    return Promise.reject(
      new Error(`Session ${toPrefixedId(nativeId)} already has an active prompt in progress`),
    );
  }

  const binary = discoverCliBinary();
  if (!binary) {
    return Promise.reject(
      new Error("minimal-cli binary not found; set MINIMAL_CLI_BIN or install minimal-cli in PATH"),
    );
  }

  const spec = resolveSpawnSpec(binary, ["--prompt", promptText]);
  const run = { child: null, cancelled: false };
  state.activeRun = run;

  return new Promise((resolve, reject) => {
    let settled = false;
    let rl = null;

    const cleanup = () => {
      if (rl) {
        rl.close();
        rl = null;
      }
      if (state.activeRun === run) {
        state.activeRun = null;
      }
    };

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };

    let child;
    try {
      child = spawn(spec.command, spec.args, {
        cwd: fs.existsSync(state.cwd) ? state.cwd : process.cwd(),
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
        ...spec.options,
      });
    } catch (err) {
      finish(reject, err);
      return;
    }
    run.child = child;

    let stderrBuf = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk;
    });

    rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (run.cancelled || settled) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let text = trimmed;
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed?.text === "string") {
          text = parsed.text;
        }
      } catch {
        // Treat non-JSON stdout lines as plain text output.
      }
      sendUpdate(nativeId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    });

    child.on("error", (err) => {
      finish(reject, err);
    });

    child.on("close", (code, signal) => {
      if (run.cancelled) {
        finish(resolve, { stopReason: "cancelled" });
      } else if (code === 0) {
        finish(resolve, { stopReason: "end_turn" });
      } else {
        const reason = stderrBuf.trim() || (signal ? `terminated by ${signal}` : `exited with code ${code}`);
        finish(reject, new Error(`minimal-cli failed: ${reason}`));
      }
    });
  });
}

function cancelSession(sessionId) {
  const nativeId = toNativeId(typeof sessionId === "string" ? sessionId : "");
  if (!isValidNativeSessionId(nativeId)) return false;
  const state = sessions.get(nativeId);
  const run = state?.activeRun;
  if (!run) return false;
  run.cancelled = true;
  if (run.child && !run.child.killed) {
    try {
      run.child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
  return true;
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
        const binary = discoverCliBinary();
        let version = null;
        if (binary) {
          const spec = resolveSpawnSpec(binary, ["--version"]);
          const out = spawnSync(spec.command, spec.args, {
            encoding: "utf8",
            timeout: 2500,
            ...spec.options,
          });
          if (out.status === 0) {
            version = (out.stdout || "").trim().slice(0, 80) || null;
          }
        }
        sendResult(id, {
          available: Boolean(binary),
          binary_path: binary,
          version,
          error: binary
            ? null
            : "minimal-cli binary not found; set MINIMAL_CLI_BIN or install minimal-cli in PATH",
        });
        break;
      }
      case "session/new": {
        const nativeId = crypto.randomUUID();
        const cwd = typeof params?.cwd === "string" && params.cwd.trim() ? params.cwd : ".";
        sessions.set(nativeId, { cwd, activeRun: null });
        sendResult(id, { sessionId: toPrefixedId(nativeId) });
        break;
      }
      case "session/prompt": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const text = extractPromptText(params?.prompt);
        const outcome = await runPrompt(nativeId, text);
        sendResult(id, outcome);
        break;
      }
      case "session/cancel": {
        const cancelled = cancelSession(params?.sessionId);
        sendResult(id, { cancelled });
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

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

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
    if (msg.method === "session/cancel" && msg.id === undefined) {
      cancelSession(msg.params?.sessionId);
      return;
    }
    if (msg.id !== undefined && typeof msg.method === "string") {
      void handleRequest(msg);
    }
  });
}
