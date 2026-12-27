import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-augment-code-acp";
const PLUGIN_VERSION = "0.1.0";
const SESSION_PREFIX = "augment_";
const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function parseCacheDirArg(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--augment-cache-dir" && argv[i + 1]) {
      return String(argv[i + 1]).trim();
    }
    if (arg.startsWith("--augment-cache-dir=")) {
      return arg.slice("--augment-cache-dir=".length).trim();
    }
  }
  return "";
}

const CLI_CACHE_DIR = parseCacheDirArg();

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function discoverAugmentDir() {
  const fromCli = CLI_CACHE_DIR;
  if (fromCli) return fromCli;
  const fromAgentDir = (process.env.AUGGIE_CODING_AGENT_DIR || "").trim();
  if (fromAgentDir) return fromAgentDir;
  const fromCacheDir = (process.env.AUGMENT_CACHE_DIR || "").trim();
  if (fromCacheDir) return fromCacheDir;
  return path.join(homeDir(), ".augment");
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

function resolveContainedFile(baseDir, ...segments) {
  const resolvedBase = path.resolve(baseDir);
  const candidate = path.resolve(resolvedBase, ...segments);
  if (!isContainedPath(resolvedBase, candidate)) return null;
  try {
    const realBase = fs.realpathSync(resolvedBase);
    const realCandidate = fs.realpathSync(candidate);
    if (!isContainedPath(realBase, realCandidate)) return null;
    if (!fs.statSync(realCandidate).isFile()) return null;
    return realCandidate;
  } catch {
    return null;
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

function discoverAuggieBinary() {
  const override = (process.env.AUGGIE_BINARY || "").trim();
  if (override) {
    return fs.existsSync(override) && fs.statSync(override).isFile() ? override : null;
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "auggie"),
    path.join(home, ".local", "bin", "auggie.exe"),
    path.join(home, ".local", "bin", "auggie.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "auggie.cmd"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `auggie${ext}`);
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

function parseTimeMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value) : Math.floor(value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text || part?.content || ""))
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (typeof content.content === "string") return content.content;
  }
  return "";
}

function parseSessionPayload(filePath, fallbackId) {
  const raw = fs.readFileSync(filePath, "utf8");
  if (filePath.endsWith(".jsonl")) {
    const messages = [];
    let meta = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let val;
      try {
        val = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (val && typeof val === "object") {
        if (val.sessionId || val.cwd || val.workspaceRoot || val.workspace_root || val.title) {
          meta = { ...meta, ...val };
        }
        if (val.role || val.type || val.request_message || val.response_text) {
          messages.push(val);
        }
      }
    }
    return {
      nativeId: String(meta.sessionId || meta.id || fallbackId || "").trim(),
      cwd: String(
        meta.cwd ||
          meta.workspaceRoot ||
          meta.workspace_root ||
          meta.workingDirectory ||
          meta.info?.cwd ||
          "",
      ).trim(),
      title: typeof (meta.title || meta.generated_title || meta.name) === "string"
        ? String(meta.title || meta.generated_title || meta.name).trim()
        : "",
      model: meta.model || meta.modelId || meta.current_model_id || null,
      timeMs:
        parseTimeMs(meta.last_active_at || meta.lastActiveAt || meta.updated_at || meta.updatedAt || meta.created_at || meta.createdAt) ||
        Math.floor(fs.statSync(filePath).mtimeMs || 0),
      messages,
    };
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;

  const messages = Array.isArray(data.messages)
    ? data.messages
    : Array.isArray(data.chatHistory)
      ? data.chatHistory
      : Array.isArray(data.history)
        ? data.history
        : Array.isArray(data.exchanges)
          ? data.exchanges
          : [];

  return {
    nativeId: String(data.sessionId || data.id || data.info?.id || fallbackId || "").trim(),
    cwd: String(
      data.cwd ||
        data.workspaceRoot ||
        data.workspace_root ||
        data.workingDirectory ||
        data.info?.cwd ||
        "",
    ).trim(),
    title: typeof (data.title || data.generated_title || data.name) === "string"
      ? String(data.title || data.generated_title || data.name).trim()
      : "",
    model: data.model || data.modelId || data.current_model_id || null,
    timeMs:
      parseTimeMs(
        data.last_active_at ||
          data.lastActiveAt ||
          data.updated_at ||
          data.updatedAt ||
          data.created_at ||
          data.createdAt,
      ) || Math.floor(fs.statSync(filePath).mtimeMs || 0),
    messages,
  };
}

function messagesToHistoryItems(messages) {
  const items = [];
  let idx = 0;

  for (const m of messages) {
    if (!m || typeof m !== "object") continue;

    if (m.request_message !== undefined || m.response_text !== undefined) {
      const reqText = extractText(m.request_message).trim();
      if (reqText) {
        idx += 1;
        items.push({ id: `aug_hist_${idx}`, type: "userMessage", text: reqText });
      }
      const resText = extractText(m.response_text).trim();
      if (resText) {
        idx += 1;
        items.push({ id: `aug_hist_${idx}`, type: "agentMessage", text: resText });
      }
      continue;
    }

    const role = String(m.role || m.type || "").toLowerCase();
    if (role === "user" || role === "human") {
      const text = extractText(m.content ?? m.text ?? m.message).trim();
      if (text) {
        idx += 1;
        items.push({ id: `aug_hist_${idx}`, type: "userMessage", text });
      }
      continue;
    }

    if (role === "thinking" || role === "thought") {
      const text = extractText(m.content ?? m.text).trim();
      if (text) {
        idx += 1;
        items.push({ id: `aug_hist_${idx}`, type: "thinking", text });
      }
      continue;
    }

    if (role === "tool_call" || role === "tool_call_update") {
      idx += 1;
      items.push({
        id: `aug_hist_${idx}`,
        type: "commandExecution",
        command: String(m.title || m.toolName || m.name || "tool"),
        output: typeof m.output === "string" ? m.output : "",
        status: String(m.status || (role === "tool_call" ? "in_progress" : "completed")),
      });
      continue;
    }

    if (role === "assistant" || role === "agent" || role === "model") {
      if (Array.isArray(m.thoughts)) {
        for (const th of m.thoughts) {
          const text = extractText(th).trim();
          if (text) {
            idx += 1;
            items.push({ id: `aug_hist_${idx}`, type: "thinking", text });
          }
        }
      }
      const toolCalls = Array.isArray(m.toolCalls)
        ? m.toolCalls
        : Array.isArray(m.tool_calls)
          ? m.tool_calls
          : [];
      for (const tc of toolCalls) {
        idx += 1;
        items.push({
          id: `aug_hist_${idx}`,
          type: "commandExecution",
          command: String(tc?.title || tc?.name || tc?.toolName || "tool"),
          output: typeof tc?.output === "string" ? tc.output : "",
          status: String(tc?.status || "completed"),
        });
      }
      const text = extractText(m.content ?? m.text ?? m.message).trim();
      if (text) {
        idx += 1;
        items.push({ id: `aug_hist_${idx}`, type: "agentMessage", text });
      }
    }
  }

  return items;
}

function findSessionFile(nativeId) {
  if (!isValidNativeSessionId(nativeId)) return null;
  const sessionsDir = path.join(discoverAugmentDir(), "sessions-v2");
  if (!fs.existsSync(sessionsDir)) return null;

  const candidates = [
    [ `${nativeId}.json` ],
    [ `${nativeId}.jsonl` ],
    [ nativeId, "session.json" ],
    [ nativeId, "summary.json" ],
    [ nativeId, "messages.jsonl" ],
    [ nativeId, "updates.jsonl" ],
  ];
  for (const parts of candidates) {
    const resolved = resolveContainedFile(sessionsDir, ...parts);
    if (resolved) return resolved;
  }
  return null;
}

function findSessionCwd(nativeId) {
  const filePath = findSessionFile(nativeId);
  if (!filePath) return null;
  const parsed = parseSessionPayload(filePath, nativeId);
  return parsed?.cwd || null;
}

function discoverSessions() {
  const sessionsDir = path.join(discoverAugmentDir(), "sessions-v2");
  if (!fs.existsSync(sessionsDir) || !fs.statSync(sessionsDir).isDirectory()) return [];

  const hasBin = Boolean(discoverAuggieBinary());
  const seen = new Map();

  const processFile = (resolvedFile, fallbackId) => {
    const parsed = parseSessionPayload(resolvedFile, fallbackId);
    if (!parsed || !isValidNativeSessionId(parsed.nativeId)) return;

    let title = parsed.title;
    if (!title) {
      const items = messagesToHistoryItems(parsed.messages);
      const firstUser = items.find((item) => item.type === "userMessage");
      if (firstUser?.text) title = firstUser.text.slice(0, 160);
    }

    const prefixed = toPrefixedId(parsed.nativeId);
    const existing = seen.get(prefixed);
    if (!existing || parsed.timeMs >= (existing.last_activity_at_ms || 0)) {
      seen.set(prefixed, {
        id: prefixed,
        cwd: parsed.cwd || ".",
        title: title ? title.slice(0, 160) : null,
        model: parsed.model ? String(parsed.model) : null,
        last_activity_at_ms: parsed.timeMs,
        resumable: hasBin,
        status: { type: "idle" },
      });
    }
  };

  for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile() && (entry.name.endsWith(".json") || entry.name.endsWith(".jsonl"))) {
      const fallbackId = path.basename(entry.name, path.extname(entry.name));
      if (!isValidNativeSessionId(fallbackId)) continue;
      const resolved = resolveContainedFile(sessionsDir, entry.name);
      if (resolved) processFile(resolved, fallbackId);
    } else if (entry.isDirectory() && isValidNativeSessionId(entry.name)) {
      for (const name of ["session.json", "summary.json", "messages.jsonl", "updates.jsonl"]) {
        const resolved = resolveContainedFile(sessionsDir, entry.name, name);
        if (resolved) {
          processFile(resolved, entry.name);
          break;
        }
      }
    }
  }

  return Array.from(seen.values())
    .sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0))
    .slice(0, 200);
}

function loadHistory(sessionId) {
  const nativeId = toNativeId(sessionId);
  if (!isValidNativeSessionId(nativeId)) return [];
  const filePath = findSessionFile(nativeId);
  if (!filePath) return [];
  const parsed = parseSessionPayload(filePath, nativeId);
  if (!parsed) return [];
  return messagesToHistoryItems(parsed.messages);
}

function listModels() {
  const seen = new Set();
  const models = [];
  const add = (item, provider) => {
    const id = String(typeof item === "string" ? item : item?.id || item?.name || "").trim();
    if (!id || seen.has(id.toLowerCase())) return;
    seen.add(id.toLowerCase());
    const displayName =
      typeof item === "object" && (item.display_name || item.displayName || item.name)
        ? String(item.display_name || item.displayName || item.name).trim()
        : id;
    models.push({
      id,
      name: typeof item === "object" && item.name ? String(item.name) : id,
      display_name: displayName,
      upstream_provider: provider,
    });
  };

  const bin = discoverAuggieBinary();
  if (bin) {
    try {
      const spec = resolveSpawnSpec(bin, ["model", "list", "--json"]);
      const out = spawnSync(spec.command, spec.args, {
        encoding: "utf8",
        timeout: 4000,
        ...spec.options,
      });
      if (out.status === 0 && out.stdout) {
        const parsed = JSON.parse(out.stdout.trim());
        const list = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.models)
            ? parsed.models
            : [];
        for (const entry of list) {
          add(entry, "auggie-cli");
        }
      }
    } catch {
      // Fall back safely to local config below.
    }
  }

  const augmentDir = discoverAugmentDir();
  for (const cfgName of ["settings.json", "config.json"]) {
    const cfg = readJsonSafe(path.join(augmentDir, cfgName));
    if (!cfg || typeof cfg !== "object") continue;
    for (const key of ["model", "defaultModel", "default_model"]) {
      if (typeof cfg[key] === "string") add(cfg[key], "augment-config");
    }
    if (Array.isArray(cfg.models)) {
      for (const entry of cfg.models) add(entry, "augment-config");
    }
  }

  return models;
}

export function isIndexingPermissionRequest(params) {
  if (!params || typeof params !== "object") return false;
  const candidates = [
    params.title,
    params.message,
    params.description,
    params.toolCall?.title,
    params.toolCall?.description,
    typeof params.toolCall?.rawInput === "string"
      ? params.toolCall.rawInput
      : params.toolCall?.rawInput
        ? JSON.stringify(params.toolCall.rawInput)
        : "",
    params.metadata ? JSON.stringify(params.metadata) : "",
    params._meta ? JSON.stringify(params._meta) : "",
  ];
  return candidates.some((val) => typeof val === "string" && /Allow indexing for/i.test(val));
}

export function selectRejectOnceOption(params) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const byKind = options.find((opt) => opt?.kind === "reject_once" && opt?.optionId);
  if (byKind) return String(byKind.optionId);
  const byName = options.find(
    (opt) => typeof opt?.name === "string" && /skip indexing/i.test(opt.name) && opt?.optionId,
  );
  if (byName) return String(byName.optionId);
  const byId = options.find(
    (opt) => typeof opt?.optionId === "string" && /reject_once/i.test(opt.optionId),
  );
  if (byId) return String(byId.optionId);
  return "reject_once";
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

const sessionProcesses = new Map();
const sessionCwds = new Map();
const activePrompts = new Map();
const allProcesses = new Set();
const hostPermissions = new Map();

function registerActivePrompt(nativeId) {
  const turn = { cancelled: false, dispatched: false };
  let turns = activePrompts.get(nativeId);
  if (!turns) {
    turns = new Set();
    activePrompts.set(nativeId, turns);
  }
  turns.add(turn);
  return turn;
}

function unregisterActivePrompt(nativeId, turn) {
  const turns = activePrompts.get(nativeId);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) activePrompts.delete(nativeId);
}

function spawnAuggieProcess(cwd) {
  const bin = discoverAuggieBinary();
  if (!bin) {
    throw new Error("auggie CLI 未在 PATH 或 ~/.local/bin 中找到");
  }
  const resolvedCwd = path.resolve(String(cwd || process.cwd()));
  const args = [
    "--acp",
    "--workspace-root",
    resolvedCwd,
    "--no-discover-workspaces",
    "--no-cloud",
  ];
  if (CLI_CACHE_DIR) {
    args.push("--augment-cache-dir", CLI_CACHE_DIR);
  }
  const spec = resolveSpawnSpec(bin, args);
  const child = spawn(spec.command, spec.args, {
    cwd: fs.existsSync(resolvedCwd) ? resolvedCwd : undefined,
    stdio: ["pipe", "pipe", "ignore"],
    ...spec.options,
  });

  const ctx = {
    cwd: resolvedCwd,
    child,
    initialized: false,
    nextId: 1,
    pending: new Map(),
    sessionIds: new Set(),
    isAlive() {
      return Boolean(this.child && !this.child.killed && this.child.exitCode === null);
    },
    write(payload) {
      if (!this.isAlive()) {
        throw new Error("auggie_acp_exited");
      }
      this.child.stdin.write(JSON.stringify(payload) + "\n");
    },
    request(method, params) {
      const reqId = this.nextId++;
      return new Promise((resolve, reject) => {
        if (!this.isAlive()) {
          reject(new Error("auggie_acp_exited"));
          return;
        }
        this.pending.set(String(reqId), { resolve, reject });
        this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, method, params }) + "\n");
      });
    },
    kill() {
      if (this.child && !this.child.killed) {
        try {
          this.child.kill();
        } catch {
          // ignore
        }
      }
    },
  };

  allProcesses.add(ctx);

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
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
      const p = ctx.pending.get(String(msg.id));
      if (p) {
        ctx.pending.delete(String(msg.id));
        if (msg.error) p.reject(new Error(msg.error.message || "auggie_acp_error"));
        else p.resolve(msg.result ?? null);
      }
      return;
    }

    if (msg.method === "session/update" && msg.params?.sessionId) {
      writeOut({
        ...msg,
        params: {
          ...msg.params,
          sessionId: toPrefixedId(String(msg.params.sessionId)),
        },
      });
      return;
    }

    if (msg.method === "session/request_permission") {
      if (isIndexingPermissionRequest(msg.params)) {
        const optionId = selectRejectOnceOption(msg.params);
        try {
          ctx.write({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              outcome: {
                outcome: "selected",
                optionId,
              },
            },
          });
        } catch {
          // ignore if child already exited
        }
        return;
      }

      const hostReqId = `augperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      hostPermissions.set(hostReqId, { ctx, childReqId: msg.id });
      const forwardedParams = msg.params
        ? {
            ...msg.params,
            ...(msg.params.sessionId
              ? { sessionId: toPrefixedId(String(msg.params.sessionId)) }
              : {}),
          }
        : {};
      writeOut({ ...msg, id: hostReqId, params: forwardedParams });
    }
  });

  child.on("error", (err) => {
    for (const [, p] of ctx.pending.entries()) p.reject(err);
    ctx.pending.clear();
  });

  child.on("exit", () => {
    for (const [, p] of ctx.pending.entries()) p.reject(new Error("auggie_acp_exited"));
    ctx.pending.clear();
    for (const [hostReqId, entry] of hostPermissions.entries()) {
      if (entry.ctx === ctx) hostPermissions.delete(hostReqId);
    }
    for (const sid of ctx.sessionIds) {
      if (sessionProcesses.get(sid) === ctx) sessionProcesses.delete(sid);
    }
    allProcesses.delete(ctx);
  });

  return ctx;
}

async function createInitializedProcess(cwd) {
  const ctx = spawnAuggieProcess(cwd);
  try {
    await ctx.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "AgentHub", version: "2.8.0" },
      clientCapabilities: {},
    });
    ctx.initialized = true;
    return ctx;
  } catch (err) {
    ctx.kill();
    throw err;
  }
}

function bindSessionToProcess(nativeId, ctx) {
  if (!nativeId) return;
  const previous = sessionProcesses.get(nativeId);
  if (previous && previous !== ctx) {
    previous.sessionIds.delete(nativeId);
    if (previous.sessionIds.size === 0 && previous.pending.size === 0) {
      previous.kill();
    }
  }
  sessionProcesses.set(nativeId, ctx);
  sessionCwds.set(nativeId, ctx.cwd);
  ctx.sessionIds.add(nativeId);
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        const reqProto = params?.protocolVersion;
        if (reqProto !== undefined && reqProto !== 1 && reqProto !== "1.0") {
          sendError(id, -32602, `Unsupported protocolVersion: ${String(reqProto)}`);
          break;
        }
        const negotiatedProto = reqProto === 1 ? 1 : "1.0";
        sendResult(id, {
          protocolVersion: negotiatedProto,
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: true },
          capabilities: {
            discover: true,
            launch: true,
            resume: true,
            models: true,
            history: true,
            approvals: true,
            slash_commands: false,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const bin = discoverAuggieBinary();
        let version = null;
        if (bin) {
          const probeSpec = resolveSpawnSpec(bin, ["--version"]);
          const out = spawnSync(probeSpec.command, probeSpec.args, {
            encoding: "utf8",
            timeout: 2500,
            ...probeSpec.options,
          });
          if (out.status === 0) version = (out.stdout || "").trim().slice(0, 80) || null;
        }
        sendResult(id, {
          available: Boolean(bin),
          binary_path: bin,
          version,
          error: bin ? null : "auggie CLI 未在 PATH 或 ~/.local/bin 中找到",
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
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendResult(id, { items: [] });
          break;
        }
        sendResult(id, { items: loadHistory(nativeId) });
        break;
      }
      case "session/new": {
        const cwd = String(params?.cwd || process.cwd());
        const ctx = await createInitializedProcess(cwd);
        try {
          const res = await ctx.request("session/new", { ...params, cwd: ctx.cwd });
          const nativeId = res?.sessionId ? toNativeId(String(res.sessionId)) : "";
          if (nativeId) {
            bindSessionToProcess(nativeId, ctx);
          }
          sendResult(id, { ...res, sessionId: nativeId ? toPrefixedId(nativeId) : "" });
        } catch (err) {
          ctx.kill();
          throw err;
        }
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const resolvedCwd = path.resolve(
          String(
            params?.cwd || sessionCwds.get(nativeId) || findSessionCwd(nativeId) || process.cwd(),
          ),
        );
        const existingCtx = sessionProcesses.get(nativeId);
        const needsNewProcess =
          !existingCtx || !existingCtx.isAlive() || existingCtx.cwd !== resolvedCwd;
        const ctx = needsNewProcess ? await createInitializedProcess(resolvedCwd) : existingCtx;
        try {
          const nextParams = { ...params, sessionId: nativeId, cwd: ctx.cwd };
          const res = await ctx.request("session/load", nextParams);
          bindSessionToProcess(nativeId, ctx);
          sendResult(id, { ...res, sessionId: toPrefixedId(nativeId) });
        } catch (err) {
          if (needsNewProcess && ctx.sessionIds.size === 0) ctx.kill();
          throw err;
        }
        break;
      }
      case "session/prompt": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const turn = registerActivePrompt(nativeId);
        try {
          let ctx = sessionProcesses.get(nativeId);
          const requestedCwd = params?.cwd ? path.resolve(String(params.cwd)) : null;
          if (!ctx || !ctx.isAlive() || (requestedCwd && ctx.cwd !== requestedCwd)) {
            const fallbackCwd =
              requestedCwd ||
              sessionCwds.get(nativeId) ||
              findSessionCwd(nativeId) ||
              process.cwd();
            let nextCtx;
            try {
              nextCtx = await createInitializedProcess(fallbackCwd);
            } catch (err) {
              if (turn.cancelled) {
                sendResult(id, { stopReason: "cancelled" });
                break;
              }
              throw err;
            }
            if (turn.cancelled) {
              if (nextCtx.sessionIds.size === 0) nextCtx.kill();
              sendResult(id, { stopReason: "cancelled" });
              break;
            }
            try {
              await nextCtx.request("session/load", {
                sessionId: nativeId,
                cwd: nextCtx.cwd,
                mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
              });
            } catch (err) {
              if (nextCtx.sessionIds.size === 0) nextCtx.kill();
              if (turn.cancelled) {
                sendResult(id, { stopReason: "cancelled" });
                break;
              }
              throw err;
            }
            if (turn.cancelled) {
              if (nextCtx.sessionIds.size === 0) nextCtx.kill();
              sendResult(id, { stopReason: "cancelled" });
              break;
            }
            bindSessionToProcess(nativeId, nextCtx);
            ctx = nextCtx;
          }
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          turn.dispatched = true;
          const nextParams = { ...params, sessionId: nativeId };
          const res = await ctx.request("session/prompt", nextParams);
          sendResult(id, res);
        } finally {
          unregisterActivePrompt(nativeId, turn);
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

function shutdownChildren() {
  for (const ctx of allProcesses) {
    ctx.kill();
  }
  allProcesses.clear();
  sessionProcesses.clear();
  sessionCwds.clear();
  activePrompts.clear();
  hostPermissions.clear();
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
      const entry = hostPermissions.get(String(msg.id));
      if (entry) {
        hostPermissions.delete(String(msg.id));
        if (entry.ctx.isAlive()) {
          try {
            entry.ctx.write({
              jsonrpc: "2.0",
              id: entry.childReqId,
              result: msg.result,
            });
          } catch {
            // ignore
          }
        }
      }
      return;
    }

    if (msg.method === "session/cancel") {
      const nativeId = toNativeId(
        typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "",
      );
      if (!isValidNativeSessionId(nativeId)) {
        if (msg.id !== undefined) sendError(msg.id, -32602, "Invalid sessionId");
        return;
      }
      let cancelledPreparing = false;
      const turns = activePrompts.get(nativeId);
      if (turns) {
        for (const turn of turns) {
          turn.cancelled = true;
          if (!turn.dispatched) cancelledPreparing = true;
        }
      }
      const ctx = sessionProcesses.get(nativeId);
      const forwarded = Boolean(ctx && ctx.isAlive());
      if (forwarded) {
        try {
          ctx.write({
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { ...(msg.params || {}), sessionId: nativeId },
          });
        } catch {
          // ignore
        }
      }
      if (msg.id !== undefined) {
        sendResult(msg.id, { cancelled: forwarded || cancelledPreparing });
      }
      return;
    }

    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  rl.on("close", () => {
    shutdownChildren();
    process.exit(0);
  });

  process.on("SIGTERM", () => {
    shutdownChildren();
    process.exit(0);
  });
  process.on("SIGINT", () => {
    shutdownChildren();
    process.exit(0);
  });
}
