import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const CHILD_SHUTDOWN_SIGTERM_MS = 400;
const CHILD_SHUTDOWN_SIGKILL_MS = 400;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const STDERR_CAPTURE_LIMIT = 4096;
const TRANSCRIPT_IO_CONCURRENCY = 16;

// Parsed transcript cache keyed by canonical filePath -> { mtimeMs, size, ctimeMs, ino, parsed }.
const parsedSessionCache = new Map();
// Index from nativeId -> Array<{ filePath, groupName }> for O(1) indexed lookups.
const sessionPathIndex = new Map();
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

function syncSessionsRootCache(sessionsRoot) {
  const resolvedRoot = path.resolve(sessionsRoot);
  if (cachedSessionsRoot !== null && cachedSessionsRoot !== resolvedRoot) {
    parsedSessionCache.clear();
    sessionPathIndex.clear();
  }
  cachedSessionsRoot = resolvedRoot;
}

function indexSessionPath(nativeId, filePath, groupName) {
  if (!isValidNativeSessionId(nativeId) || !filePath) return;
  let candidates = sessionPathIndex.get(nativeId);
  if (!candidates) {
    candidates = [];
    sessionPathIndex.set(nativeId, candidates);
  }
  const existing = candidates.find((c) => c.filePath === filePath);
  if (existing) {
    existing.groupName = groupName;
  } else {
    candidates.push({ filePath, groupName });
  }
}

function resolveTimeoutMs(envName, fallbackMs) {
  const raw = (process.env[envName] || "").trim();
  if (!raw || !/^\d+$/.test(raw)) return fallbackMs;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : fallbackMs;
}

function formatDuration(ms) {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

function classifyPiExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'pi' in a terminal to check your installation.",
    };
  }
  const text = String(stderrText || "");
  if (
    /\b(unauthenticated|unauthorized|auth(?:entication|orization)?\s*(?:required|failed|error|expired)|invalid\s+api[\s_-]?key|api[\s_-]?key\s+(?:missing|invalid|required)|please\s+(?:sign\s*in|log\s*in|login|authenticate)|not\s+(?:logged|signed)\s+in|401)\b/i.test(
      text,
    )
  ) {
    return {
      category: "authentication error",
      hint: "Run 'pi' in a terminal to sign in or refresh your credentials.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'pi' in a terminal to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Pi CLI is installed properly or update PI_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'pi' in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'pi' in a terminal to inspect local diagnostics and check your installation or authentication.",
  };
}

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function discoverPiAgentDir() {
  const override = (process.env.PI_CODING_AGENT_DIR || "").trim();
  return override || path.join(homeDir(), ".pi", "agent");
}

function discoverPiSessionsRoot() {
  const override = (process.env.PI_CODING_AGENT_SESSION_DIR || "").trim();
  return override || path.join(discoverPiAgentDir(), "sessions");
}

const SESSION_PREFIX = "pi_agent_";

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`;
}

function toNativeId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
}

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (nativeId === "." || nativeId === ".." || nativeId.includes("\0")) return false;
  return NATIVE_SESSION_ID_RE.test(nativeId);
}

function isContainedPath(parentDir, targetPath) {
  const prefix = parentDir.endsWith(path.sep) ? parentDir : `${parentDir}${path.sep}`;
  return targetPath.startsWith(prefix);
}

async function resolveContainedFile(baseDir, candidatePath, realBaseOverride = null) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (!isContainedPath(resolvedBase, resolvedCandidate)) return null;
  try {
    const realBase = realBaseOverride || (await fsp.realpath(resolvedBase));
    const realCandidate = await fsp.realpath(resolvedCandidate);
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

/**
 * Strict LF-only JSONL stream splitter using StringDecoder("utf8").
 * Per earendil-works/pi v1.12.0 jsonl.ts and rpc.md, Node.js readline MUST NOT
 * be used because it splits on Unicode line separators U+2028 and U+2029 inside
 * valid JSON strings.
 */
export function attachLfLineReader(stream, onLine) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const emitLine = (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    onLine(line);
  };

  stream.on("data", (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      emitLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
    }
  });

  stream.on("end", () => {
    buffer += decoder.end();
    if (buffer.length > 0) {
      emitLine(buffer);
      buffer = "";
    }
  });
}

function splitStrictLfLines(text) {
  const rawLines = String(text || "").split("\n");
  return rawLines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function inspectPiBinary() {
  const piBinary = (process.env.PI_BINARY || "").trim();
  const piCodingAgentBinary = (process.env.PI_CODING_AGENT_BINARY || "").trim();
  const envName = piBinary ? "PI_BINARY" : piCodingAgentBinary ? "PI_CODING_AGENT_BINARY" : null;
  const override = piBinary || piCodingAgentBinary;
  if (override && envName) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error: `${envName} points to a path that does not exist: ${override}. Update or unset ${envName} to use default Pi CLI discovery.`,
        };
      }
      if (!fs.statSync(override).isFile()) {
        return {
          binary: null,
          error: `${envName} must point to a file, not a directory: ${override}. Update or unset ${envName} to use default Pi CLI discovery.`,
        };
      }
      return { binary: override, error: null };
    } catch (err) {
      return {
        binary: null,
        error: `${envName} cannot be accessed (${override}): ${err instanceof Error ? err.message : String(err)}. Update or unset ${envName} and try again.`,
      };
    }
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "pi"),
    path.join(home, ".local", "bin", "pi.exe"),
    path.join(home, ".local", "bin", "pi.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "pi.cmd"),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return { binary: c, error: null };
    } catch {
      // ignore inaccessible candidate
    }
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `pi${ext}`);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return { binary: full, error: null };
      } catch {
        // ignore inaccessible candidate
      }
    }
  }
  return {
    binary: null,
    error:
      "pi CLI not found in PATH or ~/.local/bin. Install earendil-works/pi (https://github.com/earendil-works/pi) or set PI_BINARY to its executable path.",
  };
}

function discoverPiBinary() {
  return inspectPiBinary().binary;
}

function parseSemver(versionStr) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(versionStr || ""));
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(versionStr, target) {
  const parsed = parseSemver(versionStr);
  if (!parsed) return true; // Default to modern v1.12.0+ agent_settled protocol
  for (let i = 0; i < 3; i += 1) {
    if (parsed[i] > target[i]) return true;
    if (parsed[i] < target[i]) return false;
  }
  return true;
}

function classifyPiProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `Pi CLI version probe timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'pi --version' in a terminal to verify the CLI is responsive or increase PI_PROBE_TIMEOUT_MS.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Pi CLI version probe failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update PI_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Pi CLI version probe failed (missing binary or dependency: ENOENT). Verify that Pi CLI is installed properly or update PI_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Pi CLI version probe failed (invalid executable: ENOEXEC). Verify that PI_BINARY points to a runnable executable.";
  }
  return `Pi CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Pi CLI is installed and PI_BINARY points to a valid executable.`;
}

function probePiBinary(binary) {
  if (!binary) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error:
        "pi CLI not found in PATH or ~/.local/bin. Install earendil-works/pi (https://github.com/earendil-works/pi) or set PI_BINARY to its executable path.",
    };
  }
  const probeTimeoutMs = resolveTimeoutMs("PI_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  let probeSpec;
  try {
    probeSpec = resolveSpawnSpec(binary, ["--version"]);
  } catch {
    return {
      available: false,
      binary_path: binary,
      version: null,
      error:
        "Pi CLI version probe failed (invalid executable specification). Verify PI_BINARY points to a valid executable.",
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
      binary_path: binary,
      version: null,
      error: classifyPiProbeSpawnError(out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyPiExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      binary_path: binary,
      version: null,
      error: `Pi CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyPiExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      binary_path: binary,
      version: null,
      error: `Pi CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  const version = (out.stdout || "").trim().slice(0, 80) || null;
  return {
    available: true,
    binary_path: binary,
    version,
    error: null,
  };
}

let cachedBinaryVersion = { binary: null, version: null };

function probeBinaryVersion(binary) {
  if (!binary) return null;
  if (cachedBinaryVersion.binary === binary && cachedBinaryVersion.version !== null) {
    return cachedBinaryVersion.version;
  }
  const result = probePiBinary(binary);
  if (result.available && result.version !== null) {
    cachedBinaryVersion = { binary, version: result.version };
    return result.version;
  }
  return null;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function parseTimeMs(str) {
  if (typeof str === "number" && Number.isFinite(str)) return str;
  if (!str) return 0;
  const ms = Date.parse(String(str));
  return Number.isFinite(ms) ? ms : 0;
}

function decodeEncodedCwdDirName(dirName) {
  if (!dirName.startsWith("--") || !dirName.endsWith("--") || dirName.length <= 4) {
    return null;
  }
  const inner = dirName.slice(2, -2);
  if (!inner) return null;
  return "/" + inner.replace(/-/g, "/");
}

function extractSessionIdFromFileName(fileName) {
  const base = path.basename(fileName, ".jsonl");
  const idx = base.lastIndexOf("_");
  const candidate = idx !== -1 ? base.slice(idx + 1) : base;
  return isValidNativeSessionId(candidate) ? candidate : null;
}

function matchesSessionFileName(fileName, nativeId) {
  if (extractSessionIdFromFileName(fileName) === nativeId) return true;
  const base = path.basename(fileName, ".jsonl");
  return base === nativeId || base.endsWith(`_${nativeId}`);
}

async function collectSessionFiles(sessionsRoot = discoverPiSessionsRoot()) {
  let rootStat;
  try {
    rootStat = await fsp.stat(sessionsRoot);
  } catch {
    return [];
  }
  if (!rootStat.isDirectory()) return [];

  let realBase;
  try {
    realBase = await fsp.realpath(path.resolve(sessionsRoot));
  } catch {
    return [];
  }

  let entries;
  try {
    entries = await fsp.readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const rootCandidates = [];
  const subDirs = [];
  for (const entry of entries) {
    const full = path.join(sessionsRoot, entry.name);
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      rootCandidates.push({ candidatePath: full, groupName: null });
    } else if (entry.isDirectory()) {
      subDirs.push({ dirPath: full, groupName: entry.name });
    }
  }

  const subDirCandidates = (
    await runWithConcurrency(subDirs, TRANSCRIPT_IO_CONCURRENCY, async ({ dirPath, groupName }) => {
      let subEntries;
      try {
        subEntries = await fsp.readdir(dirPath, { withFileTypes: true });
      } catch {
        return [];
      }
      const list = [];
      for (const sub of subEntries) {
        if (!sub.name.endsWith(".jsonl")) continue;
        list.push({ candidatePath: path.join(dirPath, sub.name), groupName });
      }
      return list;
    })
  ).flat();

  const allCandidates = [...rootCandidates, ...subDirCandidates];
  const resolved = await runWithConcurrency(
    allCandidates,
    TRANSCRIPT_IO_CONCURRENCY,
    async ({ candidatePath, groupName }) => {
      const contained = await resolveContainedFile(sessionsRoot, candidatePath, realBase);
      if (!contained) return null;
      return { filePath: contained.filePath, stat: contained.stat, groupName };
    },
  );

  return resolved.filter(Boolean);
}

async function parseSessionFile(filePath, stat = null) {
  let fileStat = stat;
  if (!fileStat) {
    try {
      fileStat = await fsp.stat(filePath);
    } catch {
      parsedSessionCache.delete(filePath);
      return null;
    }
  }

  const cached = parsedSessionCache.get(filePath);
  if (
    cached &&
    cached.mtimeMs === fileStat.mtimeMs &&
    cached.size === fileStat.size &&
    cached.ctimeMs === fileStat.ctimeMs &&
    cached.ino === fileStat.ino
  ) {
    return cached.parsed;
  }

  let raw;
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch {
    parsedSessionCache.delete(filePath);
    return null;
  }

  let header = null;
  const entries = [];
  const entriesById = new Map();
  let leafId = null;

  for (const line of splitStrictLfLines(raw)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    if (obj.type === "session" && !header) {
      header = obj;
      continue;
    }
    entries.push(obj);
    if (typeof obj.id === "string" && obj.id) {
      entriesById.set(obj.id, obj);
      leafId = obj.id;
    }
  }

  // Reconstruct the active branch from leafId via parentId links (JSONL v3 tree).
  let branch;
  if (leafId && entriesById.size > 0) {
    const chain = [];
    const visited = new Set();
    let currId = leafId;
    while (currId && !visited.has(currId)) {
      visited.add(currId);
      const node = entriesById.get(currId);
      if (!node) break;
      chain.push(node);
      currId = typeof node.parentId === "string" && node.parentId ? node.parentId : null;
    }
    chain.reverse();
    branch = chain;
  } else {
    branch = entries;
  }

  const nativeId =
    (typeof header?.id === "string" && isValidNativeSessionId(header.id) ? header.id : null) ||
    extractSessionIdFromFileName(path.basename(filePath));

  const parsed = { header, entries, branch, nativeId };
  parsedSessionCache.set(filePath, {
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
    ctimeMs: fileStat.ctimeMs,
    ino: fileStat.ino,
    parsed,
  });
  return parsed;
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
        return block.text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function formatToolCommand(toolName, args) {
  const name = String(toolName || "tool");
  if (!args || typeof args !== "object") return name;
  if (typeof args.command === "string" && args.command.trim()) {
    return `${name}: ${args.command.trim().slice(0, 140)}`;
  }
  if (typeof args.path === "string" && args.path.trim()) {
    return `${name}: ${args.path.trim()}`;
  }
  return name;
}

function formatModelKey(provider, modelId) {
  const p = String(provider || "").trim();
  const m = String(modelId || "").trim();
  if (!m) return null;
  return p ? `${p}/${m}` : m;
}

async function findSessionRecord(nativeId) {
  if (!isValidNativeSessionId(nativeId)) return null;
  const sessionsRoot = discoverPiSessionsRoot();
  syncSessionsRootCache(sessionsRoot);

  const attemptedPaths = new Set();
  const indexed = sessionPathIndex.get(nativeId);
  if (indexed && indexed.length > 0) {
    let realBase = null;
    try {
      realBase = await fsp.realpath(path.resolve(sessionsRoot));
    } catch {
      realBase = null;
    }

    if (realBase) {
      const evaluations = await runWithConcurrency(indexed, TRANSCRIPT_IO_CONCURRENCY, async (entry) => {
        const contained = await resolveContainedFile(sessionsRoot, entry.filePath, realBase);
        if (!contained) {
          parsedSessionCache.delete(entry.filePath);
          return { entry, valid: false, transientError: false, record: null };
        }
        attemptedPaths.add(contained.filePath);
        const parsed = await parseSessionFile(contained.filePath, contained.stat);
        if (!parsed) {
          return {
            entry: { filePath: contained.filePath, groupName: entry.groupName },
            valid: false,
            transientError: true,
            record: null,
          };
        }
        if (parsed.nativeId !== nativeId) {
          if (parsed.nativeId) {
            indexSessionPath(parsed.nativeId, contained.filePath, entry.groupName);
          }
          return { entry, valid: false, transientError: false, record: null };
        }
        const mtimeMs = Math.floor(contained.stat.mtimeMs || 0);
        return {
          entry: { filePath: contained.filePath, groupName: entry.groupName },
          valid: true,
          transientError: false,
          record: { filePath: contained.filePath, groupName: entry.groupName, parsed, mtimeMs },
        };
      });

      const retained = [];
      let best = null;
      for (const ev of evaluations) {
        if (!ev) continue;
        if (ev.valid && ev.record) {
          retained.push(ev.entry);
          if (!best || ev.record.mtimeMs >= best.mtimeMs) {
            best = ev.record;
          }
        } else if (ev.transientError) {
          retained.push(ev.entry);
        }
      }

      if (retained.length > 0) {
        sessionPathIndex.set(nativeId, retained);
      } else {
        sessionPathIndex.delete(nativeId);
      }

      if (best) {
        return best;
      }
    } else {
      sessionPathIndex.delete(nativeId);
    }
  }

  const files = await collectSessionFiles(sessionsRoot);
  if (files.length === 0) return null;

  const filenameMatches = [];
  const otherFiles = [];
  for (const item of files) {
    if (attemptedPaths.has(item.filePath)) continue;
    if (matchesSessionFileName(path.basename(item.filePath), nativeId)) {
      filenameMatches.push(item);
    } else {
      otherFiles.push(item);
    }
  }

  const evaluateBatch = async (batch) => {
    const parsedItems = await runWithConcurrency(batch, TRANSCRIPT_IO_CONCURRENCY, async (item) => {
      const parsed = await parseSessionFile(item.filePath, item.stat);
      if (!parsed) return null;
      const mtimeMs = Math.floor(item.stat.mtimeMs || 0);
      return { item, parsed, mtimeMs };
    });

    let best = null;
    const matchedEntries = [];
    for (const entry of parsedItems) {
      if (!entry) continue;
      if (entry.parsed.nativeId) {
        indexSessionPath(entry.parsed.nativeId, entry.item.filePath, entry.item.groupName);
      }
      if (entry.parsed.nativeId !== nativeId) continue;
      matchedEntries.push({ filePath: entry.item.filePath, groupName: entry.item.groupName });
      if (!best || entry.mtimeMs >= best.mtimeMs) {
        best = {
          filePath: entry.item.filePath,
          groupName: entry.item.groupName,
          parsed: entry.parsed,
          mtimeMs: entry.mtimeMs,
        };
      }
    }
    return { best, matchedEntries };
  };

  if (filenameMatches.length > 0) {
    const { best, matchedEntries } = await evaluateBatch(filenameMatches);
    if (best) {
      sessionPathIndex.set(nativeId, matchedEntries);
      return best;
    }
  }

  if (otherFiles.length > 0) {
    const { best, matchedEntries } = await evaluateBatch(otherFiles);
    if (best) {
      sessionPathIndex.set(nativeId, matchedEntries);
      return best;
    }
  }

  return null;
}

async function discoverSessions() {
  const sessionsRoot = discoverPiSessionsRoot();
  syncSessionsRootCache(sessionsRoot);

  const files = await collectSessionFiles(sessionsRoot);
  if (files.length === 0) {
    parsedSessionCache.clear();
    sessionPathIndex.clear();
    return [];
  }

  const seenPaths = new Set();
  for (const item of files) {
    seenPaths.add(item.filePath);
  }

  const scanned = await runWithConcurrency(files, TRANSCRIPT_IO_CONCURRENCY, async (item) => {
    const parsed = await parseSessionFile(item.filePath, item.stat);
    if (!parsed || !parsed.nativeId) return null;
    const fileMtimeMs = Math.floor(item.stat.mtimeMs || 0);
    return { item, parsed, fileMtimeMs };
  });

  const seen = new Map();
  const discoveredIndex = new Map();

  for (const scannedEntry of scanned) {
    if (!scannedEntry) continue;
    const { item, parsed, fileMtimeMs } = scannedEntry;

    let candidates = discoveredIndex.get(parsed.nativeId);
    if (!candidates) {
      candidates = [];
      discoveredIndex.set(parsed.nativeId, candidates);
    }
    if (!candidates.some((c) => c.filePath === item.filePath)) {
      candidates.push({ filePath: item.filePath, groupName: item.groupName });
    }

    const cwd =
      (typeof parsed.header?.cwd === "string" && parsed.header.cwd.trim()) ||
      (item.groupName ? decodeEncodedCwdDirName(item.groupName) : null) ||
      ".";

    let title = null;
    let firstUserText = null;
    let model = null;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let totalTokens = 0;
    let requestCount = 0;
    let lastMs = Math.max(parseTimeMs(parsed.header?.timestamp), fileMtimeMs);

    for (const entry of parsed.branch) {
      const ts = parseTimeMs(entry.timestamp);
      if (ts > lastMs) lastMs = ts;

      if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
        title = entry.name.trim().slice(0, 160);
      } else if (entry.type === "model_change") {
        const m = formatModelKey(entry.provider, entry.modelId);
        if (m) model = m;
      } else if (entry.type === "message" && entry.message && typeof entry.message === "object") {
        const msg = entry.message;
        const msgTs = parseTimeMs(msg.timestamp);
        if (msgTs > lastMs) lastMs = msgTs;

        if (msg.role === "user" && !firstUserText) {
          const text = extractTextFromContent(msg.content).trim();
          if (text) firstUserText = text.slice(0, 160);
        } else if (msg.role === "assistant") {
          const msgModel = formatModelKey(msg.provider, msg.model);
          if (msgModel) model = msgModel;
          if (msg.usage && typeof msg.usage === "object") {
            requestCount += 1;
            const inp = Number(msg.usage.input || 0);
            const out = Number(msg.usage.output || 0);
            const cacheRead = Number(msg.usage.cacheRead || 0);
            const tot = Number(msg.usage.totalTokens || inp + out + cacheRead);
            inputTokens += inp;
            outputTokens += out;
            cacheReadTokens += cacheRead;
            totalTokens += tot;
          }
        }
      }
    }

    const prefixed = toPrefixedId(parsed.nativeId);
    const activeSt = sessionState.get(parsed.nativeId);
    const isRunning = Boolean(activeSt?.activeTurn);

    const record = {
      id: prefixed,
      cwd,
      title: title || firstUserText || null,
      model,
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: totalTokens,
      cache_read_tokens: cacheReadTokens,
      request_count: requestCount,
      last_activity_at_ms: lastMs,
      resumable: true,
      status: { type: isRunning ? "running" : "idle" },
    };

    const existing = seen.get(prefixed);
    if (!existing || lastMs >= (existing.last_activity_at_ms || 0)) {
      seen.set(prefixed, record);
    }
  }

  for (const cachedPath of parsedSessionCache.keys()) {
    if (!seenPaths.has(cachedPath)) {
      parsedSessionCache.delete(cachedPath);
    }
  }

  sessionPathIndex.clear();
  for (const [nativeId, candidates] of discoveredIndex.entries()) {
    sessionPathIndex.set(nativeId, candidates);
  }

  return Array.from(seen.values())
    .sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0))
    .slice(0, 200);
}

async function loadHistory(sessionId) {
  const nativeId = toNativeId(sessionId);
  if (!isValidNativeSessionId(nativeId)) return [];
  const found = await findSessionRecord(nativeId);
  if (!found) return [];

  const items = [];
  const toolItemsById = new Map();
  let idx = 0;

  for (const entry of found.parsed.branch) {
    if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") {
      continue;
    }
    const msg = entry.message;
    if (msg.role === "user") {
      const text = extractTextFromContent(msg.content).trim();
      if (text) {
        idx += 1;
        items.push({ id: `pi_hist_${idx}`, type: "userMessage", text });
      }
    } else if (msg.role === "assistant") {
      if (typeof msg.content === "string") {
        const text = msg.content.trim();
        if (text) {
          idx += 1;
          items.push({ id: `pi_hist_${idx}`, type: "agentMessage", text });
        }
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "thinking") {
            const text = String(block.thinking || block.text || "").trim();
            if (text) {
              idx += 1;
              items.push({ id: `pi_hist_${idx}`, type: "thinking", text });
            }
          } else if (block.type === "toolCall") {
            idx += 1;
            const item = {
              id: `pi_hist_${idx}`,
              type: "commandExecution",
              command: formatToolCommand(block.name, block.arguments),
              output: "",
              status: "completed",
            };
            items.push(item);
            if (typeof block.id === "string" && block.id) {
              toolItemsById.set(block.id, item);
            }
          } else if (block.type === "text") {
            const text = String(block.text || "").trim();
            if (text) {
              idx += 1;
              items.push({ id: `pi_hist_${idx}`, type: "agentMessage", text });
            }
          }
        }
      }
    } else if (msg.role === "toolResult") {
      const output = extractTextFromContent(msg.content).trim();
      const status = msg.isError ? "failed" : "completed";
      const existing = typeof msg.toolCallId === "string" ? toolItemsById.get(msg.toolCallId) : null;
      if (existing) {
        existing.output = output;
        existing.status = status;
      } else {
        idx += 1;
        items.push({
          id: `pi_hist_${idx}`,
          type: "commandExecution",
          command: String(msg.toolName || "tool"),
          output,
          status,
        });
      }
    }
  }

  return items;
}

function listLocalFallbackModels() {
  const agentDir = discoverPiAgentDir();
  const seen = new Set();
  const models = [];

  const addModel = (provider, modelId, name, contextWindow) => {
    const cleanId = String(modelId || "").trim();
    if (!cleanId) return;
    const cleanProvider = String(provider || "").trim();
    const compositeId = cleanProvider && !cleanId.includes("/") ? `${cleanProvider}/${cleanId}` : cleanId;
    const key = compositeId.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const entry = {
      id: compositeId,
      name: String(name || cleanId),
      display_name: String(name || compositeId),
      upstream_provider: cleanProvider || "pi-local",
    };
    if (cleanProvider) entry.provider = cleanProvider;
    entry.model_id = cleanId.includes("/") && !cleanProvider ? cleanId.slice(cleanId.indexOf("/") + 1) : cleanId;
    if (Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0) {
      entry.context_window = Number(contextWindow);
    }
    models.push(entry);
  };

  const settings = readJsonSafe(path.join(agentDir, "settings.json"));
  if (settings && typeof settings === "object") {
    const defaultProvider = typeof settings.defaultProvider === "string" ? settings.defaultProvider.trim() : "";
    if (typeof settings.defaultModel === "string" && settings.defaultModel.trim()) {
      addModel(defaultProvider, settings.defaultModel, settings.defaultModel);
    }
    if (Array.isArray(settings.enabledModels)) {
      for (const m of settings.enabledModels) {
        if (typeof m === "string" && m.trim()) {
          const slashIdx = m.indexOf("/");
          if (slashIdx > 0) {
            addModel(m.slice(0, slashIdx), m.slice(slashIdx + 1), m);
          } else {
            addModel(defaultProvider, m, m);
          }
        }
      }
    }
  }

  const modelsJson = readJsonSafe(path.join(agentDir, "models.json"));
  if (modelsJson && typeof modelsJson === "object" && modelsJson.providers && typeof modelsJson.providers === "object") {
    for (const [providerName, providerCfg] of Object.entries(modelsJson.providers)) {
      if (!providerCfg || typeof providerCfg !== "object") continue;
      if (Array.isArray(providerCfg.models)) {
        for (const m of providerCfg.models) {
          if (typeof m === "string") {
            addModel(providerName, m, m);
          } else if (m && typeof m === "object" && m.id) {
            addModel(providerName, m.id, m.name || m.id, m.contextWindow);
          }
        }
      }
    }
  }

  return models;
}

function normalizeRpcModels(rawModels) {
  const seen = new Set();
  const out = [];
  for (const m of Array.isArray(rawModels) ? rawModels : []) {
    if (!m || typeof m !== "object") continue;
    const modelId = String(m.id || m.modelId || "").trim();
    if (!modelId) continue;
    const provider = String(m.provider || "").trim();
    const compositeId = provider ? `${provider}/${modelId}` : modelId;
    const key = compositeId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = {
      id: compositeId,
      name: String(m.name || modelId),
      display_name: String(m.name || compositeId),
      upstream_provider: provider || "pi-rpc",
      model_id: modelId,
    };
    if (provider) entry.provider = provider;
    if (Number.isFinite(Number(m.contextWindow)) && Number(m.contextWindow) > 0) {
      entry.context_window = Number(m.contextWindow);
    }
    out.push(entry);
  }
  return out;
}

function inferToolKind(toolName) {
  const lower = String(toolName || "").toLowerCase();
  if (["read", "grep", "find", "ls", "glob"].includes(lower)) return "read";
  if (["edit", "write"].includes(lower)) return "edit";
  return "execute";
}

function formatToolResultOutput(result) {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  if (typeof result.content === "string") return result.content;
  if (Array.isArray(result.content)) {
    return extractTextFromContent(result.content);
  }
  if (typeof result.output === "string") return result.output;
  return "";
}

// Map<nativeId, SessionRecord>
const sessionState = new Map();

function terminateChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    let sigtermTimer = null;
    let sigkillTimer = null;

    const finish = () => {
      if (done) return;
      done = true;
      if (sigtermTimer) clearTimeout(sigtermTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      resolve();
    };

    child.once("exit", finish);
    child.once("close", finish);

    // 1. Close child stdin first so Pi can dispose cleanly.
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // ignore
    }

    // 2. Escalate to SIGTERM if still alive.
    sigtermTimer = setTimeout(() => {
      if (done || child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      // 3. Escalate to SIGKILL as final fallback.
      sigkillTimer = setTimeout(() => {
        if (done || child.exitCode !== null || child.signalCode !== null) return;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish();
      }, CHILD_SHUTDOWN_SIGKILL_MS);
    }, CHILD_SHUTDOWN_SIGTERM_MS);
  });
}

export { discoverPiAgentDir, toPrefixedId, toNativeId, inspectPiBinary, discoverPiBinary, isVersionAtLeast, probePiBinary, probeBinaryVersion, resolveTimeoutMs, formatDuration, classifyPiExitDiagnostics, readJsonSafe, decodeEncodedCwdDirName, formatToolCommand, findSessionRecord, discoverSessions, loadHistory, listLocalFallbackModels, normalizeRpcModels, inferToolKind, formatToolResultOutput, sessionState, terminateChildProcess };
