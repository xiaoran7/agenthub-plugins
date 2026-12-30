import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SESSION_PREFIX = "fastagent_";
const DEFAULT_CANCEL_CONVERGE_MS = 500;
const DEFAULT_META_TIMEOUT_MS = 4500;

function homeDir(env = process.env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

export function toPrefixedId(id) {
  if (typeof id !== "string" || !id) return "";
  return `${SESSION_PREFIX}${id}`;
}

export function toNativeId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
}

export function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string") return false;
  const trimmed = nativeId.trim();
  if (!trimmed || trimmed !== nativeId || trimmed.length > 256) return false;
  if (trimmed === "." || trimmed === "..") return false;
  if (/[\x00-\x1f\x7f/\\]/.test(trimmed)) return false;
  return true;
}

export function resolveAbsoluteCwd(cwd) {
  const raw = typeof cwd === "string" && cwd.trim() ? cwd.trim() : process.cwd();
  return path.resolve(raw);
}

function parseNpmCmdTarget(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, "utf8").slice(0, 8192);
    const patterns = [
      /"%(?:~dp0%?|dp0%)[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%_basedir%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /%(?:~dp0%?|dp0%)[\\/]?([^\s"\r\n]+\.(?:mjs|cjs|js))/i,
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
    // Fall through to cmd.exe wrapper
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
    if (unsafe.test(String(bin))) {
      throw new Error("Unsafe shell metacharacter in Windows command path");
    }
    for (const arg of args) {
      if (unsafe.test(String(arg))) {
        throw new Error("Unsafe shell metacharacter in Windows command argument");
      }
    }
    return {
      command: "cmd.exe",
      args: ["/d", "/s", "/c", bin, ...args],
      options: { windowsHide: true },
    };
  }
  return {
    command: bin,
    args,
    options: platform === "win32" ? { windowsHide: true } : {},
  };
}

function isExecutableFile(filePath, platform = process.platform) {
  try {
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return false;
    }
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function inspectExplicitBinary(varName, filePath, platform = process.platform) {
  try {
    if (!fs.existsSync(filePath)) {
      return {
        binary: null,
        error: `${varName} points to a path that does not exist. Update or unset ${varName} to use default fast-agent discovery.`,
      };
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return {
        binary: null,
        error: `${varName} must point to a file, not a directory. Update or unset ${varName} to use default fast-agent discovery.`,
      };
    }
    if (platform !== "win32") {
      try {
        fs.accessSync(filePath, fs.constants.X_OK);
      } catch (accessErr) {
        const code =
          typeof accessErr?.code === "string" && /^[A-Z0-9_]+$/.test(accessErr.code)
            ? accessErr.code
            : "EACCES";
        return {
          binary: null,
          error: `${varName} points to a non-executable file (${code}). Ensure the binary is executable (chmod +x) or update or unset ${varName}.`,
        };
      }
    }
    return { binary: filePath, error: null };
  } catch {
    return {
      binary: null,
      error: `${varName} could not be accessed. Verify permissions or update or unset ${varName}.`,
    };
  }
}

function isAcpEntrypointName(binPath) {
  const base = path.basename(binPath || "");
  return /^fast-agent-acp(?:\.(?:exe|cmd|bat))?$/i.test(base);
}

export function discoverFastAgentLaunch(env = process.env, platform = process.platform) {
  const acpOverride = String(env.FAST_AGENT_ACP_BINARY || "").trim();
  if (acpOverride) {
    const inspected = inspectExplicitBinary("FAST_AGENT_ACP_BINARY", acpOverride, platform);
    if (inspected.binary) {
      return { binary: inspected.binary, mode: "acp", source: "FAST_AGENT_ACP_BINARY", error: null };
    }
    return {
      binary: null,
      mode: null,
      source: "FAST_AGENT_ACP_BINARY",
      error: inspected.error,
    };
  }

  const cliOverride = String(env.FAST_AGENT_BINARY || "").trim();
  if (cliOverride) {
    const inspected = inspectExplicitBinary("FAST_AGENT_BINARY", cliOverride, platform);
    if (inspected.binary) {
      const mode = isAcpEntrypointName(inspected.binary) ? "acp" : "serve";
      return { binary: inspected.binary, mode, source: "FAST_AGENT_BINARY", error: null };
    }
    return {
      binary: null,
      mode: null,
      source: "FAST_AGENT_BINARY",
      error: inspected.error,
    };
  }

  const home = homeDir(env);
  const pathDirs = String(env.PATH || "")
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];

  const userDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(home, "AppData", "Roaming", "npm"),
  ];

  // Prefer dedicated `fast-agent-acp` over `fast-agent serve --transport acp`
  const searchOrder = [
    { name: "fast-agent-acp", mode: "acp" },
    { name: "fast-agent", mode: "serve" },
  ];

  for (const { name, mode } of searchOrder) {
    for (const dir of [...pathDirs, ...userDirs]) {
      for (const ext of exts) {
        const full = path.join(dir, `${name}${ext}`);
        if (isExecutableFile(full, platform)) {
          return { binary: full, mode, source: "auto", error: null };
        }
      }
    }
  }

  return {
    binary: null,
    mode: null,
    source: null,
    error:
      "fast-agent CLI not found. Install fast-agent (`uv tool install fast-agent-mcp` or `pip install fast-agent-mcp`) so `fast-agent-acp` or `fast-agent` is on PATH, or set FAST_AGENT_ACP_BINARY / FAST_AGENT_BINARY.",
  };
}

export function discoverFastAgentBinary(env = process.env, platform = process.platform) {
  return discoverFastAgentLaunch(env, platform).binary;
}

export function getAcpSpawnArgs(bin, mode = null) {
  const effectiveMode = mode || (isAcpEntrypointName(bin) ? "acp" : "serve");
  if (effectiveMode === "acp") {
    return [];
  }
  return ["serve", "--transport", "acp"];
}

export function getCancelConvergeMs(env = process.env) {
  const parsed = Number(env.FAST_AGENT_CANCEL_TIMEOUT_MS);
  if (Number.isFinite(parsed) && parsed >= 20 && parsed <= 5000) {
    return Math.floor(parsed);
  }
  return DEFAULT_CANCEL_CONVERGE_MS;
}

export function getMetaTimeoutMs(env = process.env) {
  const parsed = Number(env.FAST_AGENT_METADATA_TIMEOUT_MS);
  if (Number.isFinite(parsed) && parsed >= 200 && parsed <= 5500) {
    return Math.floor(parsed);
  }
  return DEFAULT_META_TIMEOUT_MS;
}

export function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 0 && value < 1e12 ? Math.floor(value * 1000) : Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num)) {
      return num > 0 && num < 1e12 ? Math.floor(num * 1000) : Math.floor(num);
    }
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          if (typeof item.text === "string") return item.text;
          if (item.content && typeof item.content.text === "string") return item.content.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (content.content) return extractTextFromContent(content.content);
  }
  return "";
}

export function parseReplayUpdates(updates) {
  const items = [];
  let idx = 0;
  let title = null;
  let updatedAtMs = 0;
  const toolIndexById = new Map();

  const appendTextItem = (type, text) => {
    if (!text) return;
    const prev = items[items.length - 1];
    if (prev && prev.type === type) {
      prev.text += text;
      return;
    }
    idx += 1;
    items.push({ id: `fastagent_hist_${idx}`, type, text });
  };

  for (const raw of Array.isArray(updates) ? updates : []) {
    const update = raw?.update && typeof raw.update === "object" ? raw.update : raw;
    if (!update || typeof update !== "object") continue;
    const kind = String(update.sessionUpdate || update.type || "");

    if (kind === "session_info_update") {
      if (typeof update.title === "string" && update.title.trim()) {
        title = update.title.trim().slice(0, 160);
      }
      const ts = parseTimestampMs(update.updatedAt ?? update.updated_at);
      if (ts > 0) {
        updatedAtMs = ts;
      }
      continue;
    }

    if (kind === "user_message_chunk") {
      appendTextItem("userMessage", extractTextFromContent(update.content ?? update.text));
    } else if (kind === "agent_message_chunk") {
      appendTextItem("agentMessage", extractTextFromContent(update.content ?? update.text));
    } else if (kind === "agent_thought_chunk") {
      appendTextItem("thinking", extractTextFromContent(update.content ?? update.text));
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = String(update.toolCallId || update.id || "");
      const command = String(update.title || update.name || update.kind || "tool");
      const output = extractTextFromContent(update.content ?? update.rawOutput ?? update.output ?? "");
      const status = String(update.status || (kind === "tool_call_update" ? "completed" : "running"));
      if (callId && toolIndexById.has(callId)) {
        const existing = items[toolIndexById.get(callId)];
        if (update.title || update.name) existing.command = command;
        if (output) existing.output = existing.output ? `${existing.output}\n${output}` : output;
        if (update.status) existing.status = status;
      } else {
        idx += 1;
        const item = {
          id: `fastagent_hist_${idx}`,
          type: "commandExecution",
          command,
          output,
          status,
        };
        if (callId) toolIndexById.set(callId, items.length);
        items.push(item);
      }
    }
  }

  return { items, title, updatedAtMs };
}

export function updatesToHistoryItems(updates) {
  return parseReplayUpdates(updates).items;
}

export function classifyUpstreamError(err, method = "") {
  const rawCode = typeof err?.code === "number" ? err.code : -32000;
  if (rawCode === -32002) {
    return {
      code: -32002,
      message: "Fast Agent session not found (-32002). Refresh sessions or start a new session.",
    };
  }
  if (rawCode === -32003) {
    return {
      code: -32003,
      message: "Fast Agent session is busy (-32003). Wait for the active turn to finish or cancel it before retrying.",
    };
  }
  if (rawCode === -32601) {
    return {
      code: -32601,
      message: method ? `Method not supported by Fast Agent ACP server: ${method}` : "Method not found",
    };
  }
  if (rawCode === -32602) {
    return {
      code: -32602,
      message: err instanceof Error && err.message ? err.message : "Invalid parameters",
    };
  }
  const msg = err instanceof Error && err.message ? err.message : "Fast Agent ACP request failed";
  return { code: rawCode, message: msg };
}
