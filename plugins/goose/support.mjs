import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SESSION_PREFIX = "goose_";
const DEFAULT_CANCEL_CONVERGE_MS = 500;

function homeDir(env = process.env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

function toPrefixedId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`;
}

function toNativeId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
}

export function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string") return false;
  const trimmed = nativeId.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (trimmed === "." || trimmed === "..") return false;
  return !/[\r\n\0]/.test(trimmed);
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

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function inspectGooseBinary(env = process.env, platform = process.platform) {
  const override = (env.GOOSE_BINARY || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error: `GOOSE_BINARY points to a path that does not exist: ${override}. Update or unset GOOSE_BINARY to use default Goose CLI discovery.`,
        };
      }
      if (!fs.statSync(override).isFile()) {
        return {
          binary: null,
          error: `GOOSE_BINARY must point to a file, not a directory: ${override}. Update or unset GOOSE_BINARY to use default Goose CLI discovery.`,
        };
      }
      return { binary: override, error: null };
    } catch (err) {
      return {
        binary: null,
        error: `GOOSE_BINARY cannot be accessed (${override}): ${err instanceof Error ? err.message : String(err)}. Update or unset GOOSE_BINARY and try again.`,
      };
    }
  }

  const home = homeDir(env);
  const candidates = [
    path.join(home, ".local", "bin", "goose"),
    path.join(home, ".local", "bin", "goose.exe"),
    path.join(home, ".local", "bin", "goose-acp"),
    path.join(home, ".local", "bin", "goose-acp.exe"),
    path.join(home, ".cargo", "bin", "goose"),
    path.join(home, ".cargo", "bin", "goose.exe"),
    path.join(home, ".cargo", "bin", "goose-acp"),
    path.join(home, ".cargo", "bin", "goose-acp.exe"),
    path.join(home, "AppData", "Roaming", "npm", "goose.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "goose-acp.cmd"),
  ];
  for (const c of candidates) {
    if (isRegularFile(c)) return { binary: c, error: null };
  }

  const pathEnv = (env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const names = ["goose", "goose-acp"];
  for (const name of names) {
    for (const dir of pathEnv) {
      for (const ext of exts) {
        const full = path.join(dir, `${name}${ext}`);
        if (isRegularFile(full)) return { binary: full, error: null };
      }
    }
  }
  return {
    binary: null,
    error:
      "Goose CLI was not found in GOOSE_BINARY, PATH, ~/.local/bin, or ~/.cargo/bin. Install Goose or set GOOSE_BINARY to its executable path.",
  };
}

export function discoverGooseBinary(env = process.env, platform = process.platform) {
  return inspectGooseBinary(env, platform).binary;
}

function getAcpSpawnArgs(bin) {
  const base = path.basename(bin || "");
  if (/^goose-acp(?:\.(?:exe|cmd|bat))?$/i.test(base)) {
    return [];
  }
  return ["acp"];
}

export function resolveEnabledExtensions(env = process.env) {
  const raw = String(env.GOOSE_ACP_ENABLED_EXTENSIONS || "").trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function getCancelConvergeMs(env = process.env) {
  const parsed = Number(env.GOOSE_ACP_CANCEL_TIMEOUT_MS);
  if (Number.isFinite(parsed) && parsed >= 20 && parsed <= 5000) {
    return parsed;
  }
  return DEFAULT_CANCEL_CONVERGE_MS;
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value) : Math.floor(value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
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

function extractModelsFromSessionResult(res) {
  const seen = new Set();
  const models = [];
  const add = (id, name, provider = "goose-acp") => {
    const cleanId = String(id || "").trim();
    if (!cleanId || seen.has(cleanId.toLowerCase())) return;
    seen.add(cleanId.toLowerCase());
    const cleanName = String(name || cleanId).trim() || cleanId;
    models.push({
      id: cleanId,
      name: cleanName,
      display_name: cleanName,
      upstream_provider: provider,
    });
  };

  if (Array.isArray(res?.configOptions)) {
    for (const opt of res.configOptions) {
      if (!opt || typeof opt !== "object") continue;
      const isModelOpt =
        opt.id === "model" ||
        opt.category === "model" ||
        String(opt.name || "").toLowerCase() === "model";
      if (!isModelOpt) continue;
      if (Array.isArray(opt.options)) {
        for (const choice of opt.options) {
          if (typeof choice === "string") {
            add(choice, choice);
          } else if (choice && typeof choice === "object") {
            if (Array.isArray(choice.options)) {
              for (const sub of choice.options) {
                add(sub?.value ?? sub?.id, sub?.name ?? sub?.label ?? sub?.value ?? sub?.id);
              }
            } else {
              add(choice.value ?? choice.id, choice.name ?? choice.label ?? choice.value ?? choice.id);
            }
          }
        }
      }
      if (opt.currentValue) {
        add(opt.currentValue, opt.currentValue);
      }
    }
  }

  if (Array.isArray(res?.models?.availableModels)) {
    for (const m of res.models.availableModels) {
      if (typeof m === "string") add(m, m);
      else if (m && typeof m === "object") {
        add(m.modelId ?? m.id, m.name ?? m.displayName ?? m.modelId ?? m.id);
      }
    }
  }
  if (res?.models?.currentModelId) {
    add(res.models.currentModelId, res.models.currentModelId);
  }

  const envModel = String(process.env.GOOSE_MODEL || "").trim();
  if (envModel) {
    add(envModel, envModel, "goose-env");
  }

  return models;
}

function updatesToHistoryItems(updates) {
  const items = [];
  let idx = 0;
  const toolIndexById = new Map();

  const appendTextItem = (type, text) => {
    if (!text) return;
    const prev = items[items.length - 1];
    if (prev && prev.type === type) {
      prev.text += text;
      return;
    }
    idx += 1;
    items.push({ id: `goose_hist_${idx}`, type, text });
  };

  for (const update of updates) {
    if (!update || typeof update !== "object") continue;
    const kind = update.sessionUpdate || update.type || "";
    if (kind === "user_message_chunk") {
      appendTextItem("userMessage", extractTextFromContent(update.content));
    } else if (kind === "agent_message_chunk") {
      appendTextItem("agentMessage", extractTextFromContent(update.content));
    } else if (kind === "agent_thought_chunk") {
      appendTextItem("thinking", extractTextFromContent(update.content));
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = String(update.toolCallId || update.id || "");
      const command = String(update.title || update.name || "tool");
      const output = extractTextFromContent(update.content ?? update.rawOutput ?? "");
      const status = String(update.status || (kind === "tool_call_update" ? "completed" : "running"));
      if (callId && toolIndexById.has(callId)) {
        const existing = items[toolIndexById.get(callId)];
        if (update.title || update.name) existing.command = command;
        if (output) existing.output = existing.output ? `${existing.output}\n${output}` : output;
        if (update.status) existing.status = status;
      } else {
        idx += 1;
        const item = {
          id: `goose_hist_${idx}`,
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

  return items;
}

export { toPrefixedId, toNativeId, getAcpSpawnArgs, getCancelConvergeMs, parseTimestampMs, extractModelsFromSessionResult, updatesToHistoryItems };
