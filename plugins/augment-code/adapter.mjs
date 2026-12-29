import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-augment-code-acp";
const PLUGIN_VERSION = "0.1.0";
const SESSION_PREFIX = "augment_";
const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const STDERR_CAPTURE_LIMIT = 4096;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const SESSION_IO_CONCURRENCY = 16;

// Parsed session cache keyed by canonical filePath -> { fallbackId, ino, size, mtimeMs, ctimeMs, parsed }.
const parsedSessionCache = new Map();
const discoveredFiles = new Map();
let cachedSessionsRoot = null;

async function runWithConcurrency(items, concurrency, fn) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function syncSessionsRootCache(sessionsDir) {
  const resolvedRoot = path.resolve(sessionsDir);
  if (cachedSessionsRoot !== null && cachedSessionsRoot !== resolvedRoot) {
    parsedSessionCache.clear();
    discoveredFiles.clear();
  }
  cachedSessionsRoot = resolvedRoot;
}

function isMissingPathError(err) {
  return Boolean(err && (err.code === "ENOENT" || err.code === "ENOTDIR"));
}

function isSameStat(cached, stat) {
  return Boolean(
    cached &&
      stat &&
      cached.ino === stat.ino &&
      cached.size === stat.size &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs,
  );
}

function resolveTimeoutMs(envName, fallbackMs) {
  const raw = (process.env[envName] || "").trim();
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : fallbackMs;
}

function formatDuration(ms) {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

function createStderrCollector(limit = STDERR_CAPTURE_LIMIT) {
  let text = "";
  let bytes = 0;
  return {
    append(chunk) {
      if (bytes >= limit) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      const remaining = limit - bytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      text += slice.toString("utf8");
      bytes += slice.length;
    },
    getText() {
      return text.trim();
    },
  };
}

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

async function resolveContainedFileWithBase(baseDir, realBase, ...segments) {
  const resolvedBase = path.resolve(baseDir);
  const candidate = path.resolve(resolvedBase, ...segments);
  if (!isContainedPath(resolvedBase, candidate)) return null;
  try {
    const realCandidate = await fsp.realpath(candidate);
    if (!isContainedPath(realBase, realCandidate)) return null;
    const stat = await fsp.stat(realCandidate);
    if (!stat.isFile()) return null;
    return { filePath: realCandidate, stat };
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

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function inspectAuggieBinary() {
  const override = (process.env.AUGGIE_BINARY || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error: `AUGGIE_BINARY points to a path that does not exist: ${override}. Update or unset AUGGIE_BINARY to use default Augment Code CLI discovery.`,
        };
      }
      if (!fs.statSync(override).isFile()) {
        return {
          binary: null,
          error: `AUGGIE_BINARY must point to a file, not a directory: ${override}. Update or unset AUGGIE_BINARY to use default Augment Code CLI discovery.`,
        };
      }
      return { binary: override, error: null };
    } catch (err) {
      return {
        binary: null,
        error: `AUGGIE_BINARY cannot be accessed (${override}): ${err instanceof Error ? err.message : String(err)}. Update or unset AUGGIE_BINARY and try again.`,
      };
    }
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "auggie"),
    path.join(home, ".local", "bin", "auggie.exe"),
    path.join(home, ".local", "bin", "auggie.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "auggie.cmd"),
  ];
  for (const c of candidates) {
    if (isRegularFile(c)) return { binary: c, error: null };
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `auggie${ext}`);
      if (isRegularFile(full)) return { binary: full, error: null };
    }
  }
  return {
    binary: null,
    error: "Augment Code CLI (auggie) was not found in PATH or ~/.local/bin. Install @augmentcode/auggie or set AUGGIE_BINARY to its executable path.",
  };
}

function discoverAuggieBinary() {
  return inspectAuggieBinary().binary;
}

function formatAuggieSpawnError(bin, err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch Augment Code CLI (${bin}): permission denied (${code}). Ensure the binary is executable (for example, chmod +x) or update AUGGIE_BINARY.`,
    );
  }
  if (code === "ENOENT") {
    return new Error(
      `Failed to launch Augment Code CLI (${bin}): missing binary or dependency (ENOENT). Verify that Augment Code CLI (auggie) is installed properly or update AUGGIE_BINARY.`,
    );
  }
  if (code === "ENOEXEC") {
    return new Error(
      `Failed to launch Augment Code CLI (${bin}): invalid executable (ENOEXEC). Verify that AUGGIE_BINARY points to a runnable executable.`,
    );
  }
  return new Error(
    `Failed to launch Augment Code CLI (${bin}): spawn error${code ? ` (${code})` : ""}. Verify that Augment Code CLI (auggie) is installed and AUGGIE_BINARY points to a valid executable.`,
  );
}

function classifyAuggieExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'auggie' in a terminal to check your installation.",
    };
  }
  const text = String(stderrText || "");
  if (
    /\b(unauthenticated|unauthorized|auth(?:entication|orization)?\s*(?:required|failed|error|expired)|invalid\s+(?:api[\s_-]?key|token)|(?:api[\s_-]?key|token)\s+(?:missing|invalid|required)|please\s+(?:sign\s*in|log\s*in|login|authenticate)|not\s+(?:logged|signed)\s+in|401)\b/i.test(
      text,
    )
  ) {
    return {
      category: "authentication error",
      hint: "Run 'auggie login' in a terminal to sign in or refresh your credentials.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'auggie' in a terminal to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Augment Code CLI (auggie) is installed properly or update AUGGIE_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'auggie' in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'auggie' in a terminal to inspect local diagnostics and check your installation or authentication.",
  };
}

function formatAuggieExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyAuggieExitDiagnostics(code, signal, stderrText);
  return new Error(`Augment Code CLI ACP process ${status} (${category}). ${hint}`);
}

function classifyAuggieProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `Augment Code CLI version probe timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'auggie --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Augment Code CLI version probe failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update AUGGIE_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Augment Code CLI version probe failed (missing binary or dependency: ENOENT). Verify that Augment Code CLI (auggie) is installed properly or update AUGGIE_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Augment Code CLI version probe failed (invalid executable: ENOEXEC). Verify that AUGGIE_BINARY points to a runnable executable.";
  }
  return `Augment Code CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Augment Code CLI (auggie) is installed and AUGGIE_BINARY points to a valid executable.`;
}

function probeAuggieBinary(bin) {
  const probeTimeoutMs = resolveTimeoutMs("AUGGIE_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  let probeSpec;
  try {
    probeSpec = resolveSpawnSpec(bin, ["--version"]);
  } catch {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: "Augment Code CLI version probe failed (invalid executable specification). Verify AUGGIE_BINARY points to a valid executable.",
    };
  }
  const out = spawnSync(probeSpec.command, probeSpec.args, {
    encoding: "utf8",
    timeout: probeTimeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
    ...probeSpec.options,
  });
  if (out.error) {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: classifyAuggieProbeSpawnError(out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyAuggieExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `Augment Code CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyAuggieExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `Augment Code CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  return {
    available: true,
    binary_path: bin,
    version: (out.stdout || "").trim().slice(0, 80) || null,
    error: null,
  };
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

function findFirstUserMessageText(messages) {
  if (!Array.isArray(messages)) return "";
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    if (m.request_message !== undefined || m.response_text !== undefined) {
      const reqText = extractText(m.request_message).trim();
      if (reqText) return reqText;
      continue;
    }
    const role = String(m.role || m.type || "").toLowerCase();
    if (role === "user" || role === "human") {
      const text = extractText(m.content ?? m.text ?? m.message).trim();
      if (text) return text;
    }
  }
  return "";
}

async function parseSessionPayload(filePath, fallbackId, stat = null) {
  let fileStat = stat;
  if (!fileStat) {
    try {
      fileStat = await fsp.stat(filePath);
    } catch {
      parsedSessionCache.delete(filePath);
      return null;
    }
  }

  const normalizedFallbackId = String(fallbackId || "");
  const cached = parsedSessionCache.get(filePath);
  if (cached && cached.fallbackId === normalizedFallbackId && isSameStat(cached, fileStat)) {
    return cached.parsed;
  }

  let raw;
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch (err) {
    if (isMissingPathError(err)) {
      parsedSessionCache.delete(filePath);
      return null;
    }
    parsedSessionCache.delete(filePath);
    return null;
  }

  let parsed;
  if (filePath.endsWith(".jsonl")) {
    const messages = [];
    const meta = {};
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
          Object.assign(meta, val);
        }
        if (val.role || val.type || val.request_message || val.response_text) {
          messages.push(val);
        }
      }
    }
    const title =
      typeof (meta.title || meta.generated_title || meta.name) === "string"
        ? String(meta.title || meta.generated_title || meta.name).trim()
        : "";
    parsed = {
      nativeId: String(meta.sessionId || meta.id || fallbackId || "").trim(),
      cwd: String(
        meta.cwd ||
          meta.workspaceRoot ||
          meta.workspace_root ||
          meta.workingDirectory ||
          meta.info?.cwd ||
          "",
      ).trim(),
      title,
      firstUserText: title ? "" : findFirstUserMessageText(messages).slice(0, 160),
      model: meta.model || meta.modelId || meta.current_model_id || null,
      timeMs:
        parseTimeMs(
          meta.last_active_at ||
            meta.lastActiveAt ||
            meta.updated_at ||
            meta.updatedAt ||
            meta.created_at ||
            meta.createdAt,
        ) || Math.floor(fileStat.mtimeMs || 0),
      messages,
    };
  } else {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      parsedSessionCache.delete(filePath);
      return null;
    }
    if (!data || typeof data !== "object") {
      parsedSessionCache.delete(filePath);
      return null;
    }

    const messages = Array.isArray(data.messages)
      ? data.messages
      : Array.isArray(data.chatHistory)
        ? data.chatHistory
        : Array.isArray(data.history)
          ? data.history
          : Array.isArray(data.exchanges)
            ? data.exchanges
            : [];

    const title =
      typeof (data.title || data.generated_title || data.name) === "string"
        ? String(data.title || data.generated_title || data.name).trim()
        : "";

    parsed = {
      nativeId: String(data.sessionId || data.id || data.info?.id || fallbackId || "").trim(),
      cwd: String(
        data.cwd ||
          data.workspaceRoot ||
          data.workspace_root ||
          data.workingDirectory ||
          data.info?.cwd ||
          "",
      ).trim(),
      title,
      firstUserText: title ? "" : findFirstUserMessageText(messages).slice(0, 160),
      model: data.model || data.modelId || data.current_model_id || null,
      timeMs:
        parseTimeMs(
          data.last_active_at ||
            data.lastActiveAt ||
            data.updated_at ||
            data.updatedAt ||
            data.created_at ||
            data.createdAt,
        ) || Math.floor(fileStat.mtimeMs || 0),
      messages,
    };
  }

  parsedSessionCache.set(filePath, {
    fallbackId: normalizedFallbackId,
    ino: fileStat.ino,
    size: fileStat.size,
    mtimeMs: fileStat.mtimeMs,
    ctimeMs: fileStat.ctimeMs,
    parsed,
  });
  return parsed;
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

async function findSessionPayload(nativeId) {
  if (!isValidNativeSessionId(nativeId)) return null;
  const sessionsDir = path.join(discoverAugmentDir(), "sessions-v2");
  syncSessionsRootCache(sessionsDir);
  let realBase;
  try {
    const dirStat = await fsp.stat(sessionsDir);
    if (!dirStat.isDirectory()) return null;
    realBase = await fsp.realpath(path.resolve(sessionsDir));
  } catch {
    return null;
  }

  const selected = discoveredFiles.get(nativeId);
  if (selected) {
    const resolved = await resolveContainedFileWithBase(sessionsDir, realBase, ...selected.parts);
    const parsed = resolved && await parseSessionPayload(resolved.filePath, selected.fallbackId, resolved.stat);
    if (parsed?.nativeId === nativeId) return parsed;
    discoveredFiles.delete(nativeId);
  }
  const candidates = [
    [`${nativeId}.json`],
    [`${nativeId}.jsonl`],
    [nativeId, "session.json"],
    [nativeId, "summary.json"],
    [nativeId, "messages.jsonl"],
    [nativeId, "updates.jsonl"],
  ];
  let latest = null;
  for (const parts of candidates) {
    const resolved = await resolveContainedFileWithBase(sessionsDir, realBase, ...parts);
    if (!resolved) continue;
    const parsed = await parseSessionPayload(resolved.filePath, nativeId, resolved.stat);
    if (parsed?.nativeId === nativeId && (!latest || parsed.timeMs >= latest.timeMs)) latest = parsed;
    if (parts.length === 2) break;
  }
  return latest;
}

async function findSessionCwd(nativeId) {
  const parsed = await findSessionPayload(nativeId);
  return parsed?.cwd || null;
}

async function discoverSessions() {
  const sessionsDir = path.join(discoverAugmentDir(), "sessions-v2");
  syncSessionsRootCache(sessionsDir);

  let realBase;
  let entries;
  try {
    const dirStat = await fsp.stat(sessionsDir);
    if (!dirStat.isDirectory()) {
      parsedSessionCache.clear();
      discoveredFiles.clear();
      return [];
    }
    realBase = await fsp.realpath(path.resolve(sessionsDir));
    entries = await fsp.readdir(sessionsDir, { withFileTypes: true });
  } catch {
    parsedSessionCache.clear();
    discoveredFiles.clear();
    return [];
  }

  const hasBin = Boolean(discoverAuggieBinary());
  const fileTasks = [];

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile() && (entry.name.endsWith(".json") || entry.name.endsWith(".jsonl"))) {
      const fallbackId = path.basename(entry.name, path.extname(entry.name));
      if (!isValidNativeSessionId(fallbackId)) continue;
      fileTasks.push({ type: "file", name: entry.name, fallbackId });
    } else if (entry.isDirectory() && isValidNativeSessionId(entry.name)) {
      fileTasks.push({ type: "dir", name: entry.name, fallbackId: entry.name });
    }
  }

  const seenPaths = new Set();
  const scanned = await runWithConcurrency(fileTasks, SESSION_IO_CONCURRENCY, async (task) => {
    let parts = [task.name];
    let resolved = null;
    if (task.type === "file") {
      resolved = await resolveContainedFileWithBase(sessionsDir, realBase, task.name);
    } else {
      for (const name of ["session.json", "summary.json", "messages.jsonl", "updates.jsonl"]) {
        resolved = await resolveContainedFileWithBase(sessionsDir, realBase, task.name, name);
        if (resolved) {
          parts = [task.name, name];
          break;
        }
      }
    }
    if (!resolved) return null;
    seenPaths.add(resolved.filePath);
    const parsed = await parseSessionPayload(resolved.filePath, task.fallbackId, resolved.stat);
    if (!parsed || !isValidNativeSessionId(parsed.nativeId)) return null;
    return { parsed, parts, fallbackId: task.fallbackId };
  });

  for (const cachedPath of parsedSessionCache.keys()) {
    if (!seenPaths.has(cachedPath)) {
      parsedSessionCache.delete(cachedPath);
    }
  }

  const seen = new Map();
  discoveredFiles.clear();
  for (const item of scanned) {
    if (!item) continue;
    const { parsed, parts, fallbackId } = item;
    const title = parsed.title || parsed.firstUserText || "";
    const prefixed = toPrefixedId(parsed.nativeId);
    const existing = seen.get(prefixed);
    if (!existing || parsed.timeMs >= (existing.last_activity_at_ms || 0)) {
      discoveredFiles.set(parsed.nativeId, { parts, fallbackId });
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
  }

  return Array.from(seen.values())
    .sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0))
    .slice(0, 200);
}

async function loadHistory(sessionId) {
  const nativeId = toNativeId(sessionId);
  const parsed = await findSessionPayload(nativeId);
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
        killSignal: "SIGKILL",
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
  const { binary: bin, error } = inspectAuggieBinary();
  if (!bin) {
    throw new Error(error);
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
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });

  const stderrCollector = createStderrCollector();
  if (child.stderr) {
    child.stderr.on("data", (chunk) => stderrCollector.append(chunk));
  }
  if (child.stdin) {
    child.stdin.on("error", () => {
      // Handled by child error/close listeners
    });
  }

  let closed = false;
  let closeError = null;

  const ctx = {
    cwd: resolvedCwd,
    child,
    initialized: false,
    nextId: 1,
    pending: new Map(),
    sessionIds: new Set(),
    isAlive() {
      return Boolean(
        this.child &&
          !this.child.killed &&
          this.child.exitCode === null &&
          this.child.signalCode === null,
      );
    },
    write(payload) {
      if (!this.isAlive()) {
        throw (
          closeError ||
          formatAuggieExitError(
            this.child?.exitCode ?? null,
            this.child?.signalCode ?? null,
            stderrCollector.getText(),
          )
        );
      }
      this.child.stdin.write(JSON.stringify(payload) + "\n");
    },
    request(method, params, timeoutMs) {
      const reqId = this.nextId++;
      const effectiveTimeoutMs =
        typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? Math.floor(timeoutMs)
          : method === "session/prompt"
            ? resolveTimeoutMs("AUGGIE_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
            : resolveTimeoutMs("AUGGIE_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
      return new Promise((resolve, reject) => {
        if (!this.isAlive()) {
          reject(
            closeError ||
              formatAuggieExitError(
                this.child?.exitCode ?? null,
                this.child?.signalCode ?? null,
                stderrCollector.getText(),
              ),
          );
          return;
        }
        const timer = setTimeout(() => {
          const pending = this.pending.get(String(reqId));
          if (!pending) return;
          this.pending.delete(String(reqId));
          if (method === "session/prompt" && params?.sessionId && this.isAlive()) {
            try {
              this.child.stdin.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/cancel",
                  params: { sessionId: params.sessionId },
                }) + "\n",
              );
            } catch {
              // ignore
            }
          } else if (
            (!this.initialized ||
              method === "initialize" ||
              method === "session/new" ||
              method === "session/load") &&
            this.isAlive()
          ) {
            this.kill();
          }
          reject(
            new Error(
              `Augment Code CLI request '${method}' timed out after ${formatDuration(effectiveTimeoutMs)}. Run 'auggie' in a terminal to complete sign-in or verify the CLI is responsive.`,
            ),
          );
        }, effectiveTimeoutMs);
        if (typeof timer.unref === "function") timer.unref();
        this.pending.set(String(reqId), { resolve, reject, timer });
        try {
          this.child.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", id: reqId, method, params }) + "\n",
          );
        } catch (err) {
          this.pending.delete(String(reqId));
          clearTimeout(timer);
          reject(
            new Error(
              `Failed to send '${method}' request to Augment Code CLI: ${err instanceof Error ? err.message : String(err)}. Retry or restart the session.`,
            ),
          );
        }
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

  const cleanup = (err) => {
    if (closed) return;
    closed = true;
    closeError = err;
    for (const [reqId, p] of ctx.pending.entries()) {
      ctx.pending.delete(reqId);
      clearTimeout(p.timer);
      p.reject(err);
    }
    for (const [hostReqId, entry] of hostPermissions.entries()) {
      if (entry.ctx === ctx) hostPermissions.delete(hostReqId);
    }
    for (const sid of ctx.sessionIds) {
      if (sessionProcesses.get(sid) === ctx) sessionProcesses.delete(sid);
    }
    allProcesses.delete(ctx);
  };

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
        clearTimeout(p.timer);
        if (msg.error) {
          p.reject(
            new Error(
              msg.error.message ||
                "Augment Code CLI ACP returned an unspecified error. Check your Augment Code CLI configuration and try again.",
            ),
          );
        } else {
          p.resolve(msg.result ?? null);
        }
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
    cleanup(formatAuggieSpawnError(bin, err));
  });

  child.on("close", (code, signal) => {
    cleanup(formatAuggieExitError(code, signal, stderrCollector.getText()));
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
        const { binary: bin, error } = inspectAuggieBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error,
          });
          break;
        }
        sendResult(id, probeAuggieBinary(bin));
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: await discoverSessions() });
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
        sendResult(id, { items: await loadHistory(nativeId) });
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
            params?.cwd ||
              sessionCwds.get(nativeId) ||
              (await findSessionCwd(nativeId)) ||
              process.cwd(),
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
              (await findSessionCwd(nativeId)) ||
              process.cwd();
            if (turn.cancelled) {
              sendResult(id, { stopReason: "cancelled" });
              break;
            }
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
