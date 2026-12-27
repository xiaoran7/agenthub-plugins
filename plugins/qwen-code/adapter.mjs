import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-qwen-code-acp";
const PLUGIN_VERSION = "1.0.0";
const SESSION_PREFIX = "qwen_";

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function resolveQwenRoot() {
  const runtimeDir = (process.env.QWEN_RUNTIME_DIR || "").trim();
  if (runtimeDir) {
    return path.resolve(runtimeDir);
  }
  const qwenHome = (process.env.QWEN_HOME || "").trim();
  if (qwenHome) {
    const resolved = path.resolve(qwenHome);
    if (
      fs.existsSync(path.join(resolved, "projects")) ||
      fs.existsSync(path.join(resolved, "settings.json"))
    ) {
      return resolved;
    }
    const nested = path.join(resolved, ".qwen");
    if (fs.existsSync(nested)) {
      return nested;
    }
    return resolved;
  }
  return path.join(homeDir(), ".qwen");
}

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`;
}

function toNativeId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
}

export function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (nativeId === "." || nativeId === ".." || nativeId.includes("\0")) return false;
  return NATIVE_SESSION_ID_RE.test(nativeId);
}

function isContainedPath(parentDir, targetPath) {
  const prefix = parentDir.endsWith(path.sep) ? parentDir : `${parentDir}${path.sep}`;
  return targetPath.startsWith(prefix);
}

function resolveContainedFile(rootRealDir, parentDir, fileName) {
  const candidate = path.resolve(parentDir, fileName);
  if (!isContainedPath(parentDir, candidate)) return null;
  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return null;
    const realCandidate = fs.realpathSync(candidate);
    if (!isContainedPath(rootRealDir, realCandidate)) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

export function attachUtf8LineReader(stream, onLine, onClose) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  stream.on("data", (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let nlIdx = buffer.indexOf("\n");
    while (nlIdx !== -1) {
      let line = buffer.slice(0, nlIdx);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      buffer = buffer.slice(nlIdx + 1);
      onLine(line);
      nlIdx = buffer.indexOf("\n");
    }
  });

  stream.on("end", () => {
    buffer += decoder.end();
    if (buffer.length > 0) {
      const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      buffer = "";
      onLine(line);
    }
    if (onClose) onClose();
  });
}

function splitStrictLines(raw) {
  const lines = raw.split("\n");
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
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

function discoverQwenBinary() {
  const override = (process.env.QWEN_BINARY || "").trim();
  if (override) {
    return fs.existsSync(override) && fs.statSync(override).isFile() ? override : null;
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "qwen"),
    path.join(home, ".local", "bin", "qwen.exe"),
    path.join(home, ".local", "bin", "qwen.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "qwen.cmd"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `qwen${ext}`);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    }
  }
  return null;
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function listProjectChatDirs() {
  const projectsDir = path.join(resolveQwenRoot(), "projects");
  if (!fs.existsSync(projectsDir)) return [];
  let realProjectsDir;
  try {
    const lstat = fs.lstatSync(projectsDir);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return [];
    realProjectsDir = fs.realpathSync(projectsDir);
  } catch {
    return [];
  }

  const dirs = [];
  for (const entry of fs.readdirSync(realProjectsDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const chatsDir = path.join(realProjectsDir, entry.name, "chats");
    try {
      const chatStat = fs.lstatSync(chatsDir);
      if (chatStat.isSymbolicLink() || !chatStat.isDirectory()) continue;
      const realChatsDir = fs.realpathSync(chatsDir);
      if (!isContainedPath(realProjectsDir, realChatsDir)) continue;
      dirs.push({ realProjectsDir, realChatsDir });
    } catch {
      // skip inaccessible or missing chats dir
    }
  }
  return dirs;
}

function readSidecarCwd(realProjectsDir, realChatsDir, nativeId) {
  const filePath = resolveContainedFile(realProjectsDir, realChatsDir, `${nativeId}.cwd.json`);
  const val = readJsonSafe(filePath);
  if (typeof val === "string" && val.trim()) return val.trim();
  if (val && typeof val === "object") {
    const candidate = val.cwd || val.projectPath || val.path || val.workingDirectory;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return null;
}

function readSidecarTitle(realProjectsDir, realChatsDir, nativeId) {
  const filePath = resolveContainedFile(realProjectsDir, realChatsDir, `${nativeId}.title.json`);
  const val = readJsonSafe(filePath);
  if (typeof val === "string" && val.trim()) return val.trim().slice(0, 160);
  if (val && typeof val === "object") {
    const candidate = val.title || val.generatedTitle || val.summary;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 160);
  }
  return null;
}

function extractTextFromValue(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      if (typeof item === "string") {
        if (item) parts.push(item);
      } else if (item && typeof item === "object") {
        if (item.thought === true) continue;
        if (typeof item.text === "string" && item.text) {
          parts.push(item.text);
        } else if (item.content !== undefined) {
          const nested = extractTextFromValue(item.content);
          if (nested) parts.push(nested);
        }
      }
    }
    return parts.join("\n");
  }
  if (value && typeof value === "object") {
    if (typeof value.text === "string") return value.text;
    if (Array.isArray(value.parts)) return extractTextFromValue(value.parts);
    if (value.content !== undefined) return extractTextFromValue(value.content);
    if (typeof value.output === "string") return value.output;
  }
  return "";
}

function parseJsonlRecords(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const records = [];
  for (const line of splitStrictLines(raw)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        records.push(parsed);
      }
    } catch {
      // ignore malformed JSONL line
    }
  }
  return records;
}

function discoverSessions() {
  const chatDirs = listProjectChatDirs();
  if (chatDirs.length === 0) return [];

  const binAvailable = Boolean(discoverQwenBinary());
  const seen = new Map();

  for (const { realProjectsDir, realChatsDir } of chatDirs) {
    for (const entry of fs.readdirSync(realChatsDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!entry.name.endsWith(".jsonl")) continue;
      const nativeId = entry.name.slice(0, -".jsonl".length);
      if (!isValidNativeSessionId(nativeId)) continue;

      const jsonlPath = resolveContainedFile(realProjectsDir, realChatsDir, entry.name);
      if (!jsonlPath) continue;

      let records;
      try {
        records = parseJsonlRecords(jsonlPath);
      } catch {
        continue;
      }

      let cwd = readSidecarCwd(realProjectsDir, realChatsDir, nativeId);
      let title = readSidecarTitle(realProjectsDir, realChatsDir, nativeId);
      let model = null;
      let inputTokens = 0;
      let outputTokens = 0;
      let cachedTokens = 0;
      let requests = 0;
      let lastMs = Math.floor(fs.statSync(jsonlPath).mtimeMs || 0);

      for (const rec of records) {
        if (rec.timestamp) {
          const ts = typeof rec.timestamp === "number" ? rec.timestamp : Date.parse(rec.timestamp);
          if (Number.isFinite(ts) && ts > lastMs) lastMs = ts;
        }
        if (!cwd && typeof rec.cwd === "string" && rec.cwd.trim()) {
          cwd = rec.cwd.trim();
        }
        const recType = String(rec.type || rec.role || rec.message?.role || "");
        if (!title && recType === "user") {
          const text = extractTextFromValue(rec.message ?? rec.content ?? rec.text).trim();
          if (text) title = text.slice(0, 160);
        }
        if (typeof rec.model === "string" && rec.model.trim()) {
          model = rec.model.trim();
        } else if (typeof rec.message?.model === "string" && rec.message.model.trim()) {
          model = rec.message.model.trim();
        }

        const usage = rec.usageMetadata || rec.usage || rec.tokens;
        if (usage && typeof usage === "object") {
          requests += 1;
          const rawIn = Number(usage.promptTokenCount ?? usage.input ?? usage.input_tokens ?? 0);
          const cached = Number(usage.cachedContentTokenCount ?? usage.cached ?? usage.cache_read_tokens ?? 0);
          const out =
            Number(usage.candidatesTokenCount ?? usage.output ?? usage.output_tokens ?? 0) +
            Number(usage.thoughtsTokenCount ?? usage.thoughts ?? 0);
          inputTokens += Math.max(0, rawIn - cached);
          cachedTokens += cached;
          outputTokens += out;
        }
      }

      const prefixed = toPrefixedId(nativeId);
      const existing = seen.get(prefixed);
      if (!existing || lastMs >= (existing.last_activity_at_ms || 0)) {
        seen.set(prefixed, {
          id: prefixed,
          cwd: cwd || homeDir(),
          title,
          model,
          prompt_tokens: inputTokens,
          completion_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
          cache_read_tokens: cachedTokens,
          context_used_tokens: inputTokens + cachedTokens,
          context_window_tokens: 1_000_000,
          request_count: Math.max(1, requests),
          last_activity_at_ms: lastMs,
          resumable: binAvailable,
          status: { type: "idle" },
        });
      }
    }
  }

  return Array.from(seen.values()).sort(
    (a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0),
  );
}

function findContainedSessionJsonl(nativeId) {
  if (!isValidNativeSessionId(nativeId)) return null;
  for (const { realProjectsDir, realChatsDir } of listProjectChatDirs()) {
    const filePath = resolveContainedFile(realProjectsDir, realChatsDir, `${nativeId}.jsonl`);
    if (filePath) return filePath;
  }
  return null;
}

function formatToolOutput(raw) {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "string") return raw;
  const text = extractTextFromValue(raw);
  if (text) return text;
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

function loadHistory(sessionId) {
  const nativeId = toNativeId(sessionId);
  const jsonlPath = findContainedSessionJsonl(nativeId);
  if (!jsonlPath) return [];

  const records = parseJsonlRecords(jsonlPath);
  const items = [];
  const toolItemsByCallId = new Map();
  let idx = 0;

  const upsertToolResult = ({ callId, name, output, status, rawOutput }) => {
    const key = callId ? String(callId) : "";
    if (key && toolItemsByCallId.has(key)) {
      const existing = toolItemsByCallId.get(key);
      if (name && existing.command === "tool") existing.command = String(name);
      existing.output = output;
      existing.status = status;
      if (rawOutput !== undefined) existing.rawOutput = rawOutput;
      return;
    }
    idx += 1;
    const item = {
      id: `qwen_hist_${idx}`,
      type: "commandExecution",
      ...(key ? { toolCallId: key } : {}),
      command: String(name || "tool"),
      output,
      status,
      ...(rawOutput !== undefined ? { rawOutput } : {}),
    };
    items.push(item);
    if (key) toolItemsByCallId.set(key, item);
  };

  for (const rec of records) {
    const recType = String(rec.type || rec.role || rec.message?.role || "");
    const parts = Array.isArray(rec.message?.parts) ? rec.message.parts : null;

    if (recType === "tool_result" || rec.toolCallResult) {
      const tr = rec.toolCallResult && typeof rec.toolCallResult === "object" ? rec.toolCallResult : rec;
      const callId = tr.callId || tr.toolCallId || rec.toolCallId || rec.callId || "";
      const name = tr.name || tr.toolName || tr.title || rec.name || rec.toolName || "tool";
      const isErr = Boolean(tr.error || rec.error || tr.isError || rec.isError);
      const status = String(tr.status || rec.status || (isErr ? "failed" : "completed"));
      const rawOutput = tr.rawOutput ?? rec.rawOutput ?? tr.response ?? tr.output;
      const output = formatToolOutput(
        tr.resultDisplay ?? tr.output ?? tr.content ?? tr.responseParts ?? rawOutput ?? tr.error ?? "",
      );
      upsertToolResult({ callId, name, output, status, rawOutput });
      continue;
    }

    if (recType === "tool_call") {
      const callId = String(rec.toolCallId || rec.callId || rec.id || "");
      const name = String(rec.title || rec.name || rec.toolName || "tool");
      idx += 1;
      const item = {
        id: `qwen_hist_${idx}`,
        type: "commandExecution",
        ...(callId ? { toolCallId: callId } : {}),
        command: name,
        output: formatToolOutput(rec.content ?? rec.rawOutput ?? ""),
        status: String(rec.status || "running"),
        ...(rec.rawInput !== undefined ? { rawInput: rec.rawInput } : {}),
      };
      items.push(item);
      if (callId) toolItemsByCallId.set(callId, item);
      continue;
    }

    if (recType === "user") {
      if (parts) {
        const userTextParts = [];
        for (const part of parts) {
          if (part?.functionResponse && typeof part.functionResponse === "object") {
            const fr = part.functionResponse;
            const rawOutput = fr.response;
            upsertToolResult({
              callId: fr.id || "",
              name: fr.name || "tool",
              output: formatToolOutput(fr.response?.output ?? fr.response),
              status: fr.response?.error ? "failed" : "completed",
              rawOutput,
            });
          } else if (typeof part?.text === "string" && part.text.trim()) {
            userTextParts.push(part.text);
          }
        }
        const text = userTextParts.join("\n").trim();
        if (text) {
          idx += 1;
          items.push({ id: `qwen_hist_${idx}`, type: "userMessage", text });
        }
      } else {
        const text = extractTextFromValue(rec.message ?? rec.content ?? rec.text).trim();
        if (text) {
          idx += 1;
          items.push({ id: `qwen_hist_${idx}`, type: "userMessage", text });
        }
      }
      continue;
    }

    if (recType === "assistant" || recType === "model") {
      if (Array.isArray(rec.thoughts)) {
        for (const th of rec.thoughts) {
          const text = String(th?.description || th?.subject || th?.text || th || "").trim();
          if (text) {
            idx += 1;
            items.push({ id: `qwen_hist_${idx}`, type: "thinking", text });
          }
        }
      }

      if (parts) {
        const agentTextParts = [];
        for (const part of parts) {
          if (part?.thought === true && typeof part.text === "string" && part.text.trim()) {
            idx += 1;
            items.push({ id: `qwen_hist_${idx}`, type: "thinking", text: part.text.trim() });
          } else if (part?.functionCall && typeof part.functionCall === "object") {
            const fc = part.functionCall;
            const callId = String(fc.id || "");
            idx += 1;
            const item = {
              id: `qwen_hist_${idx}`,
              type: "commandExecution",
              ...(callId ? { toolCallId: callId } : {}),
              command: String(fc.name || "tool"),
              output: "",
              status: "running",
              ...(fc.args !== undefined ? { rawInput: fc.args } : {}),
            };
            items.push(item);
            if (callId) toolItemsByCallId.set(callId, item);
          } else if (typeof part?.text === "string" && part.text) {
            agentTextParts.push(part.text);
          }
        }
        const text = agentTextParts.join("\n").trim();
        if (text) {
          idx += 1;
          items.push({ id: `qwen_hist_${idx}`, type: "agentMessage", text });
        }
      } else {
        const text = extractTextFromValue(rec.message ?? rec.content ?? rec.text).trim();
        if (text) {
          idx += 1;
          items.push({ id: `qwen_hist_${idx}`, type: "agentMessage", text });
        }
      }
    }
  }

  return items;
}

function listModels() {
  const root = resolveQwenRoot();
  const seen = new Set();
  const models = [];

  const add = (id, source, displayName) => {
    const clean = String(id || "").trim();
    if (!clean || seen.has(clean.toLowerCase())) return;
    seen.add(clean.toLowerCase());
    models.push({
      id: clean,
      name: clean,
      display_name: String(displayName || clean),
      upstream_provider: source,
    });
  };

  if (process.env.QWEN_MODEL) {
    add(process.env.QWEN_MODEL, "qwen-env");
  }

  const settings = readJsonSafe(path.join(root, "settings.json"));
  if (settings && typeof settings === "object") {
    const defaultModel = typeof settings.model === "string" ? settings.model : settings.model?.name;
    add(defaultModel, "qwen-settings");

    if (Array.isArray(settings.models)) {
      for (const m of settings.models) {
        if (typeof m === "string") add(m, "qwen-settings");
        else if (m && typeof m === "object") add(m.id || m.name, "qwen-settings", m.display_name || m.name);
      }
    }

    if (settings.modelProviders && typeof settings.modelProviders === "object") {
      for (const [providerKey, list] of Object.entries(settings.modelProviders)) {
        if (!Array.isArray(list)) continue;
        for (const m of list) {
          if (typeof m === "string") add(m, `qwen-${providerKey}`);
          else if (m && typeof m === "object") add(m.id || m.name, `qwen-${providerKey}`, m.name || m.id);
        }
      }
    }
  }

  return models;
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
const childPending = new Map();
const childInitPromises = new WeakMap();
const hostPermissions = new Map();
const sessionModels = new Map();
const activePrompts = new Map();

function registerPromptTurn(nativeId) {
  const turn = { cancelled: false };
  let turns = activePrompts.get(nativeId);
  if (!turns) {
    turns = new Set();
    activePrompts.set(nativeId, turns);
  }
  turns.add(turn);
  return turn;
}

function unregisterPromptTurn(nativeId, turn) {
  const turns = activePrompts.get(nativeId);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    activePrompts.delete(nativeId);
  }
}

function cancelSession(nativeId, params = {}) {
  const turns = activePrompts.get(nativeId);
  if (turns) {
    for (const turn of turns) {
      turn.cancelled = true;
    }
  }
  if (childProc && !childProc.killed) {
    childProc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { ...params, sessionId: nativeId },
      }) + "\n",
    );
  }
}

function createMissingCliError() {
  const err = new Error("qwen CLI not found in PATH or ~/.local/bin (install @qwen-code/qwen-code)");
  err.rpcCode = -32000;
  err.rpcData = { code: "QWEN_CLI_NOT_FOUND", binary: "qwen" };
  return err;
}

function ensureQwenChild() {
  if (childProc && !childProc.killed && childProc.exitCode === null) {
    return childProc;
  }
  const bin = discoverQwenBinary();
  if (!bin) {
    throw createMissingCliError();
  }
  const spec = resolveSpawnSpec(bin, ["--acp"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "ignore"],
    ...spec.options,
  });
  childProc = proc;

  attachUtf8LineReader(proc.stdout, (line) => {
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
          const err = new Error(msg.error.message || "qwen_acp_error");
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
      hostPermissions.set(hostReqId, msg.id);
      if (msg.params?.sessionId) {
        msg.params.sessionId = toPrefixedId(String(msg.params.sessionId));
      }
      writeOut({ ...msg, id: hostReqId });
    }
  });

  const cleanupChild = (reason) => {
    childInitPromises.delete(proc);
    if (childProc !== proc) return;
    for (const [, p] of childPending.entries()) {
      p.reject(new Error(reason));
    }
    childPending.clear();
    hostPermissions.clear();
    sessionModels.clear();
    childProc = null;
  };

  proc.on("exit", () => cleanupChild("qwen_acp_exited"));
  proc.on("error", (err) => cleanupChild(err?.message || "qwen_acp_error"));

  return proc;
}

function childRequestForProc(proc, method, params) {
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
    }).catch((err) => {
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

function requireValidNativeId(rawSessionId) {
  const nativeId = toNativeId(String(rawSessionId || ""));
  if (!isValidNativeSessionId(nativeId)) {
    const err = new Error("Invalid sessionId");
    err.rpcCode = -32602;
    throw err;
  }
  return nativeId;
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
        const bin = discoverQwenBinary();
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
          error: bin
            ? null
            : "qwen CLI not found in PATH or ~/.local/bin (install @qwen-code/qwen-code)",
        });
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: discoverSessions() });
        break;
      }
      case "agenthub/models": {
        sendResult(id, { models: listModels() });
        break;
      }
      case "agenthub/history": {
        sendResult(id, { items: loadHistory(String(params.sessionId || "")) });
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

      if (msg.id !== undefined && msg.method === undefined) {
        const childReqId = hostPermissions.get(String(msg.id));
        if (childReqId !== undefined && childProc && !childProc.killed) {
          hostPermissions.delete(String(msg.id));
          const reply = { jsonrpc: "2.0", id: childReqId };
          if (msg.error) reply.error = msg.error;
          else reply.result = msg.result;
          childProc.stdin.write(JSON.stringify(reply) + "\n");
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
      if (childProc && !childProc.killed) {
        try {
          childProc.kill();
        } catch {
          // ignore
        }
      }
      process.exit(0);
    },
  );
}
