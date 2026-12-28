import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-qoder-cli-acp";
const PLUGIN_VERSION = "1.0.1";
const SESSION_PREFIX = "qoder_";
const DEFAULT_CONFIG_DIR_NAME = ".qoder";
const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TRANSCRIPT_IO_CONCURRENCY = 16;
const STDERR_CAPTURE_LIMIT = 4096;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const MISSING_BINARY_ERROR =
  "Qoder CLI not found. Install it with: npm install -g @qoder-ai/qodercli (or set QODER_BINARY)";

function resolveTimeoutMs(envName, fallbackMs, env = process.env) {
  const raw = String(env?.[envName] || "").trim();
  if (!/^\d+$/.test(raw)) return fallbackMs;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : fallbackMs;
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

// Lightweight metadata cache keyed by canonical file path -> { mtimeMs, size, meta }.
const transcriptSummaryCache = new Map();
// Index from native sessionId -> canonical transcript file path for O(1) lookups.
const sessionPathIndex = new Map();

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

function isMissingPathError(err) {
  return Boolean(err && (err.code === "ENOENT" || err.code === "ENOTDIR"));
}

function homeDir(env = process.env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

export function resolveQoderConfigDir(env = process.env) {
  const configDir = (env.QODER_CONFIG_DIR || "").trim();
  if (configDir) {
    return path.resolve(configDir);
  }
  const cliHome = (env.QODER_CLI_HOME || "").trim();
  if (cliHome) {
    return path.join(path.resolve(cliHome), DEFAULT_CONFIG_DIR_NAME);
  }
  return path.join(homeDir(env), DEFAULT_CONFIG_DIR_NAME);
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
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (nativeId === "." || nativeId === ".." || nativeId.includes("\0")) return false;
  return NATIVE_SESSION_ID_RE.test(nativeId);
}

function isContainedPath(parentDir, targetPath) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const prefix = resolvedParent.endsWith(path.sep) ? resolvedParent : `${resolvedParent}${path.sep}`;
  return resolvedTarget.startsWith(prefix);
}

async function resolveContainedTranscriptFile(projectsDir, projectDirName, nativeId, realProjectsDir = null) {
  if (!isValidNativeSessionId(nativeId)) return null;
  if (!projectDirName || projectDirName === "." || projectDirName === "..") return null;
  try {
    const effectiveRealProjectsDir = realProjectsDir || (await fsp.realpath(projectsDir));
    const candidate = path.resolve(projectsDir, projectDirName, `${nativeId}.jsonl`);
    if (!isContainedPath(projectsDir, candidate)) return null;
    const realCandidate = await fsp.realpath(candidate);
    if (!isContainedPath(effectiveRealProjectsDir, realCandidate)) return null;
    const stat = await fsp.stat(realCandidate);
    if (!stat.isFile()) return null;
    return { realPath: realCandidate, stat };
  } catch {
    return null;
  }
}

function parseNpmCmdTarget(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, "utf8").slice(0, 8192);
    const patterns = [
      /"%dp0%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%~dp0%?[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%_basedir%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /%(?:dp0%|~dp0%?)[\\/]?([^\s"\r\n]+\.(?:mjs|cjs|js))/i,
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
    // Handled by caller without falling back to shell: true
  }
  return null;
}

export function resolveSpawnSpec(bin, args = [], platform = process.platform) {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const jsTarget = parseNpmCmdTarget(bin);
    if (!jsTarget) {
      throw new Error(
        `Unable to resolve JavaScript entrypoint from Windows shim: ${bin}`,
      );
    }
    return {
      command: process.execPath,
      args: [jsTarget, ...args],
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
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function inspectQoderBinary(env = process.env, platform = process.platform) {
  const override = String(env?.QODER_BINARY || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error:
            "QODER_BINARY points to a path that does not exist. Update or unset QODER_BINARY to use default Qoder CLI discovery.",
        };
      }
      const stat = fs.statSync(override);
      if (!stat.isFile()) {
        return {
          binary: null,
          error:
            "QODER_BINARY must point to a file, not a directory. Update or unset QODER_BINARY to use default Qoder CLI discovery.",
        };
      }
      if (platform !== "win32") {
        try {
          fs.accessSync(override, fs.constants.X_OK);
        } catch (accessErr) {
          const code =
            accessErr && typeof accessErr === "object" && "code" in accessErr && accessErr.code
              ? String(accessErr.code)
              : "EACCES";
          return {
            binary: null,
            error: `QODER_BINARY points to a non-executable file (${code}). Ensure the binary is executable (for example, chmod +x) or update or unset QODER_BINARY.`,
          };
        }
      }
      return { binary: override, error: null };
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err && err.code
          ? String(err.code)
          : "unknown";
      return {
        binary: null,
        error: `QODER_BINARY cannot be accessed (${code}). Update or unset QODER_BINARY and try again.`,
      };
    }
  }

  const home = homeDir(env);
  const searchDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, "AppData", "Roaming", "npm"),
  ];
  if (env?.APPDATA) {
    searchDirs.push(path.join(env.APPDATA, "npm"));
  }
  const pathEnv = String(env?.PATH || "").split(path.delimiter).filter(Boolean);
  searchDirs.push(...pathEnv);

  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  // Prefer qodercli over qoder across all search paths.
  for (const name of ["qodercli", "qoder"]) {
    for (const dir of searchDirs) {
      for (const ext of exts) {
        const full = path.join(dir, `${name}${ext}`);
        if (isExecutableFile(full, platform)) return { binary: full, error: null };
      }
    }
  }
  return { binary: null, error: MISSING_BINARY_ERROR };
}

export function discoverQoderBinary(env = process.env, platform = process.platform) {
  return inspectQoderBinary(env, platform).binary;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readOfflinePackageVersion(bin, platform = process.platform) {
  try {
    const resolvedBin =
      platform === "win32" && /\.(cmd|bat)$/i.test(bin)
        ? parseNpmCmdTarget(bin)
        : fs.realpathSync(bin);
    if (!resolvedBin) return null;
    let dir = path.dirname(resolvedBin);
    for (let depth = 0; depth < 3; depth += 1) {
      const pkg = readJsonSafe(path.join(dir, "package.json"));
      if (pkg && typeof pkg.version === "string" && pkg.version.trim()) {
        return pkg.version.trim().slice(0, 80);
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Ignore and fall back
  }
  return null;
}

function classifyProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" && typeof err.code === "string" ? err.code : "";
  if (code === "ETIMEDOUT") {
    return `Qoder CLI version probe timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'qodercli --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Qoder CLI version probe failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update QODER_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Qoder CLI version probe failed (missing binary or dependency: ENOENT). Verify that '@qoder-ai/qodercli' is installed properly or update QODER_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Qoder CLI version probe failed (invalid executable: ENOEXEC). Verify that QODER_BINARY points to a runnable executable.";
  }
  return `Qoder CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Qoder CLI is installed and QODER_BINARY points to a valid executable.`;
}

export function probeQoderBinary(bin, env = process.env, platform = process.platform) {
  const probeTimeoutMs = resolveTimeoutMs("QODER_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS, env);
  if (platform !== "win32" && !isExecutableFile(bin, platform)) {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error:
        "Qoder CLI version probe failed (permission error: EACCES). Ensure the binary is executable (for example, chmod +x) or update QODER_BINARY.",
    };
  }
  let spec;
  try {
    spec = resolveSpawnSpec(bin, ["--version"], platform);
  } catch {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error:
        "Qoder CLI version probe failed (invalid executable specification). Verify that QODER_BINARY points to a valid executable.",
    };
  }

  const offline = readOfflinePackageVersion(bin, platform);
  if (offline) {
    return {
      available: true,
      binary_path: bin,
      version: offline,
      error: null,
    };
  }

  const out = spawnSync(spec.command, spec.args, {
    encoding: "utf8",
    timeout: probeTimeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
    ...spec.options,
  });
  if (out.error) {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: classifyProbeSpawnError(out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyChildExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `Qoder CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyChildExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `Qoder CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  const line = (out.stdout || "").trim().split(/\r?\n/)[0] || "";
  return {
    available: true,
    binary_path: bin,
    version: line.trim().slice(0, 80) || null,
    error: null,
  };
}

function parseTimestampMs(val) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val < 1e12 ? Math.floor(val * 1000) : Math.floor(val);
  }
  if (typeof val === "string" && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return 0;
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (!part || typeof part !== "object") return "";
        if (part.type === "text" && typeof part.text === "string") return part.text;
        if (!part.type && typeof part.text === "string") return part.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object" && typeof content.text === "string") {
    return content.text;
  }
  return "";
}

function nonEmptyTrimmed(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

async function readTranscriptMetadata(filePath, fallbackNativeId, stat) {
  const cached = transcriptSummaryCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ctimeMs === stat.ctimeMs) {
    return cached.meta;
  }
  transcriptSummaryCache.delete(filePath);
  let raw;
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch {
    return null;
  }

  let nativeId = fallbackNativeId;
  let cwd = "";
  let customTitle = "";
  let aiTitle = "";
  let lastPrompt = "";
  let summary = "";
  let firstUserMessage = "";
  let model = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let requests = 0;
  let lastMs = Math.floor(stat.mtimeMs || 0);

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;

    const recSid = nonEmptyTrimmed(rec.sessionId || rec.session_id);
    if (recSid && isValidNativeSessionId(recSid)) {
      nativeId = recSid;
    }

    const recCwd = nonEmptyTrimmed(rec.cwd || rec.metadata?.cwd);
    if (recCwd) cwd = recCwd;

    const ts = parseTimestampMs(rec.timestamp || rec.updatedAt || rec.createdAt);
    if (ts > lastMs) lastMs = ts;

    const ct = nonEmptyTrimmed(rec.customTitle);
    if (ct) customTitle = ct;
    const at = nonEmptyTrimmed(rec.aiTitle);
    if (at) aiTitle = at;
    const lp = nonEmptyTrimmed(rec.lastPrompt);
    if (lp) lastPrompt = lp;
    const sm = nonEmptyTrimmed(rec.summary);
    if (sm) summary = sm;

    const role = rec.message?.role || rec.role || rec.type || "";
    if (role === "user") {
      if (!firstUserMessage) {
        const text = extractText(rec.message?.content ?? rec.content ?? rec.text).trim();
        if (text) firstUserMessage = text;
      }
    } else if (role === "assistant") {
      const m = nonEmptyTrimmed(rec.message?.model || rec.model);
      if (m) model = m;
      const usage = rec.message?.usage || rec.usage;
      if (usage && typeof usage === "object") {
        requests += 1;
        inputTokens += Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
        outputTokens += Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0;
        cacheReadTokens += Number(usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? 0) || 0;
      }
    }
  }

  if (!isValidNativeSessionId(nativeId)) return null;

  const title =
    (customTitle || aiTitle || lastPrompt || summary || firstUserMessage || "").slice(0, 160) || null;
  const totalTokens = inputTokens + outputTokens;

  const meta = {
    nativeId,
    cwd: cwd || ".",
    title,
    model,
    inputTokens,
    outputTokens,
    totalTokens,
    cacheReadTokens,
    requests,
    lastMs,
  };
  transcriptSummaryCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs, meta });
  return meta;
}

export async function discoverSessions() {
  const projectsDir = path.join(resolveQoderConfigDir(), "projects");
  let realProjectsDir;
  let projEntries;
  try {
    const projectsStat = await fsp.stat(projectsDir);
    if (!projectsStat.isDirectory()) {
      transcriptSummaryCache.clear();
      sessionPathIndex.clear();
      return [];
    }
    realProjectsDir = await fsp.realpath(projectsDir);
    projEntries = await fsp.readdir(projectsDir, { withFileTypes: true });
  } catch {
    transcriptSummaryCache.clear();
    sessionPathIndex.clear();
    return [];
  }

  const binaryAvailable = Boolean(discoverQoderBinary());
  const candidateProjEntries = projEntries.filter(
    (projEntry) => projEntry.isDirectory() || projEntry.isSymbolicLink(),
  );

  const perProjectTasks = await runWithConcurrency(
    candidateProjEntries,
    TRANSCRIPT_IO_CONCURRENCY,
    async (projEntry) => {
      const projPath = path.join(projectsDir, projEntry.name);
      let realProjPath;
      let fileEntries;
      try {
        realProjPath = await fsp.realpath(projPath);
        if (!isContainedPath(realProjectsDir, realProjPath)) return [];
        if (!(await fsp.stat(realProjPath)).isDirectory()) return [];
        fileEntries = await fsp.readdir(realProjPath, { withFileTypes: true });
      } catch {
        return [];
      }

      const tasks = [];
      for (const fileEntry of fileEntries) {
        if (!fileEntry.name.endsWith(".jsonl")) continue;
        const fallbackId = fileEntry.name.slice(0, -".jsonl".length);
        tasks.push({ projDirName: projEntry.name, fallbackId });
      }
      return tasks;
    },
  );

  const fileTasks = perProjectTasks.flat();
  const seenPaths = new Set();

  const scanned = await runWithConcurrency(
    fileTasks,
    TRANSCRIPT_IO_CONCURRENCY,
    async ({ projDirName, fallbackId }) => {
      const resolved = await resolveContainedTranscriptFile(
        projectsDir,
        projDirName,
        fallbackId,
        realProjectsDir,
      );
      if (!resolved) return null;

      const { realPath, stat } = resolved;
      seenPaths.add(realPath);

      const meta = await readTranscriptMetadata(realPath, fallbackId, stat);
      if (!meta) return null;
      return { realPath, meta };
    },
  );

  const seen = new Map();
  const nextIndex = new Map();
  for (const entry of scanned) {
    if (!entry) continue;
    const { realPath, meta } = entry;
    const prefixed = toPrefixedId(meta.nativeId);
    const existing = seen.get(prefixed);
    if (!existing || meta.lastMs >= (existing.last_activity_at_ms || 0)) {
      seen.set(prefixed, {
        id: prefixed,
        cwd: meta.cwd,
        title: meta.title,
        model: meta.model,
        ...(meta.totalTokens > 0
          ? {
              prompt_tokens: meta.inputTokens,
              completion_tokens: meta.outputTokens,
              total_tokens: meta.totalTokens,
              cache_read_tokens: meta.cacheReadTokens,
            }
          : {}),
        request_count: Math.max(1, meta.requests),
        last_activity_at_ms: meta.lastMs,
        resumable: binaryAvailable,
        status: { type: "idle" },
      });
      nextIndex.set(meta.nativeId, realPath);
    }
  }

  for (const cachedPath of transcriptSummaryCache.keys()) {
    if (!seenPaths.has(cachedPath)) {
      transcriptSummaryCache.delete(cachedPath);
    }
  }
  sessionPathIndex.clear();
  for (const [sid, realPath] of nextIndex.entries()) {
    sessionPathIndex.set(sid, realPath);
  }

  return Array.from(seen.values())
    .sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0))
    .slice(0, 200);
}

async function findTranscriptFile(nativeId) {
  if (!isValidNativeSessionId(nativeId)) return null;
  const projectsDir = path.join(resolveQoderConfigDir(), "projects");
  let realProjectsDir;
  try {
    const projectsStat = await fsp.stat(projectsDir);
    if (!projectsStat.isDirectory()) return null;
    realProjectsDir = await fsp.realpath(projectsDir);
  } catch {
    return null;
  }

  const indexedPath = sessionPathIndex.get(nativeId);
  if (indexedPath) {
    try {
      const realCandidate = await fsp.realpath(indexedPath);
      if (isContainedPath(realProjectsDir, realCandidate)) {
        const stat = await fsp.stat(realCandidate);
        if (stat.isFile()) {
          if (realCandidate !== indexedPath) {
            sessionPathIndex.set(nativeId, realCandidate);
          }
          return { realPath: realCandidate, stat };
        }
      }
      if (sessionPathIndex.get(nativeId) === indexedPath) {
        sessionPathIndex.delete(nativeId);
      }
    } catch (err) {
      if (isMissingPathError(err)) {
        transcriptSummaryCache.delete(indexedPath);
        if (sessionPathIndex.get(nativeId) === indexedPath) {
          sessionPathIndex.delete(nativeId);
        }
      }
    }
  }

  let projEntries;
  try {
    projEntries = await fsp.readdir(projectsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const dirNames = projEntries
    .filter((projEntry) => projEntry.isDirectory() || projEntry.isSymbolicLink())
    .map((projEntry) => projEntry.name);
  const matches = await runWithConcurrency(dirNames, TRANSCRIPT_IO_CONCURRENCY, (projDirName) =>
    resolveContainedTranscriptFile(projectsDir, projDirName, nativeId, realProjectsDir),
  );
  const found = matches.find(Boolean) || null;
  if (found) {
    sessionPathIndex.set(nativeId, found.realPath);
  }
  return found;
}

export async function findSessionCwd(nativeId) {
  const found = await findTranscriptFile(nativeId);
  if (!found) return null;
  const { realPath, stat } = found;
  const meta = await readTranscriptMetadata(realPath, nativeId, stat);
  return meta?.nativeId === nativeId && meta.cwd !== "." ? meta.cwd : null;
}

function formatToolOutput(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return extractText(content);
  if (content && typeof content === "object") {
    try {
      return JSON.stringify(content);
    } catch {
      return "";
    }
  }
  return "";
}

export async function loadHistory(sessionId) {
  const nativeId = toNativeId(sessionId);
  if (!isValidNativeSessionId(nativeId)) return [];
  const found = await findTranscriptFile(nativeId);
  if (!found) return [];

  let raw;
  try {
    raw = await fsp.readFile(found.realPath, "utf8");
  } catch (err) {
    if (isMissingPathError(err)) {
      transcriptSummaryCache.delete(found.realPath);
      if (sessionPathIndex.get(nativeId) === found.realPath) {
        sessionPathIndex.delete(nativeId);
      }
    }
    return [];
  }

  const items = [];
  const toolItemsById = new Map();
  let idx = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;

    const recordId = nonEmptyTrimmed(rec.sessionId || rec.session_id);
    if (recordId && recordId !== nativeId) return [];
    const role = rec.message?.role || rec.role || rec.type || "";
    const content = rec.message?.content ?? rec.content ?? rec.text;

    if (role === "user") {
      if (Array.isArray(content)) {
        const textParts = [];
        for (const block of content) {
          if (block && typeof block === "object" && block.type === "tool_result") {
            const existing = block.tool_use_id ? toolItemsById.get(String(block.tool_use_id)) : null;
            if (existing) {
              existing.output = formatToolOutput(block.content);
              existing.status = block.is_error ? "failed" : "completed";
            }
          } else {
            const t = extractText(block).trim();
            if (t) textParts.push(t);
          }
        }
        const joined = textParts.join("\n").trim();
        if (joined) {
          idx += 1;
          items.push({ id: `qoder_hist_${idx}`, type: "userMessage", text: joined });
        }
      } else {
        const text = extractText(content).trim();
        if (text) {
          idx += 1;
          items.push({ id: `qoder_hist_${idx}`, type: "userMessage", text });
        }
      }
    } else if (role === "assistant") {
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") {
            const t = extractText(block).trim();
            if (t) {
              idx += 1;
              items.push({ id: `qoder_hist_${idx}`, type: "agentMessage", text: t });
            }
            continue;
          }
          if (block.type === "thinking") {
            const text = String(block.thinking || block.text || "").trim();
            if (text) {
              idx += 1;
              items.push({ id: `qoder_hist_${idx}`, type: "thinking", text });
            }
          } else if (block.type === "tool_use") {
            idx += 1;
            const item = {
              id: `qoder_hist_${idx}`,
              type: "commandExecution",
              command: String(block.name || "tool"),
              output: "",
              status: "completed",
            };
            items.push(item);
            if (block.id) toolItemsById.set(String(block.id), item);
          } else if (block.type === "text") {
            const text = String(block.text || "").trim();
            if (text) {
              idx += 1;
              items.push({ id: `qoder_hist_${idx}`, type: "agentMessage", text });
            }
          }
        }
      } else {
        const text = extractText(content).trim();
        if (text) {
          idx += 1;
          items.push({ id: `qoder_hist_${idx}`, type: "agentMessage", text });
        }
      }
    } else if (rec.type === "thinking") {
      const text = String(rec.thinking || rec.text || "").trim();
      if (text) {
        idx += 1;
        items.push({ id: `qoder_hist_${idx}`, type: "thinking", text });
      }
    } else if (rec.type === "tool_call" || rec.type === "tool_call_update") {
      idx += 1;
      items.push({
        id: `qoder_hist_${idx}`,
        type: "commandExecution",
        command: String(rec.toolName || rec.name || "tool"),
        output: formatToolOutput(rec.output),
        status: String(rec.status || "completed"),
      });
    }
  }

  return items;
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
const childPending = new Map();
const hostPermissions = new Map();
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
    return { hadActiveTurns: false, hasDispatchedTurn: false };
  }
  let hasDispatchedTurn = false;
  for (const turn of turns) {
    turn.cancelled = true;
    if (turn.dispatched) {
      hasDispatchedTurn = true;
    }
  }
  return { hadActiveTurns: true, hasDispatchedTurn };
}

function classifyChildExitDiagnostics(code, signal, stderrText = "") {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'qodercli --acp' locally to inspect diagnostics.",
    };
  }
  const text = String(stderrText || "");
  if (
    /\b(unauthenticated|unauthorized|auth(?:entication|orization)?\s*(?:required|failed|error|expired)|invalid\s+api[\s_-]?key|api[\s_-]?key\s+(?:missing|invalid|required)|qoder_api_key|please\s+(?:sign\s*in|log\s*in|login|authenticate)|not\s+(?:logged|signed)\s+in|401)\b/i.test(
      text,
    )
  ) {
    return {
      category: "authentication error",
      hint: "Run 'qodercli' in a terminal to sign in or refresh your credentials.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'qodercli --version' locally to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found|modulenotfounderror)\b/i.test(
      text,
    )
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that '@qoder-ai/qodercli' is installed properly or update QODER_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'qodercli --acp' locally to inspect diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Check Qoder CLI installation and authentication, or run 'qodercli --acp' locally to inspect diagnostics.",
  };
}

export function formatChildExitError(code, signal, stderrText = "") {
  if (signal) {
    const { category, hint } = classifyChildExitDiagnostics(code, signal, stderrText);
    return `Qoder CLI ACP process terminated by signal ${signal} (${category}). ${hint}`;
  }
  if (typeof code === "number" && code !== 0) {
    const { category, hint } = classifyChildExitDiagnostics(code, null, stderrText);
    return `Qoder CLI ACP process exited with code ${code} (${category}). ${hint}`;
  }
  if (code === 0) {
    return "Qoder CLI ACP process closed unexpectedly (code=0, process closed). Retry the request or inspect local Qoder CLI logs.";
  }
  const { category, hint } = classifyChildExitDiagnostics(code, null, stderrText);
  return `Qoder CLI ACP process exited with code unknown (${category}). ${hint}`;
}

export function formatChildSpawnError(err) {
  const errCode = err && typeof err === "object" && typeof err.code === "string" ? err.code : "";
  if (errCode === "ENOENT") {
    return `Failed to start Qoder CLI ACP process (missing binary: ENOENT). ${MISSING_BINARY_ERROR}`;
  }
  if (errCode === "EACCES" || errCode === "EPERM") {
    return `Failed to start Qoder CLI ACP process (permission error: ${errCode}). Ensure the Qoder CLI binary is executable (for example, chmod +x) or update QODER_BINARY.`;
  }
  if (errCode === "ENOEXEC") {
    return "Failed to start Qoder CLI ACP process (invalid executable: ENOEXEC). Verify QODER_BINARY points to a runnable executable.";
  }
  return `Failed to start Qoder CLI ACP process (spawn error${errCode ? `: ${errCode}` : ""}). Verify QODER_BINARY or reinstall '@qoder-ai/qodercli'.`;
}

function isChildWritable(proc) {
  return Boolean(
    proc &&
      !proc.killed &&
      proc.exitCode === null &&
      proc.signalCode === null &&
      proc.stdin &&
      !proc.stdin.destroyed,
  );
}

function forceKillChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    if (process.platform === "win32" && proc.pid) {
      spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 2000,
      });
    } else {
      proc.kill("SIGKILL");
    }
  } catch {
    // ignore
  }
}

function clearPendingPermissionsForSession(nativeSessionId) {
  if (!nativeSessionId) return;
  for (const [hostReqId, perm] of hostPermissions.entries()) {
    if (perm.sessionId === nativeSessionId) {
      hostPermissions.delete(hostReqId);
    }
  }
}

function resetChildState(proc, reason) {
  const err = new Error(reason);
  for (const [reqId, p] of childPending.entries()) {
    if (p.proc !== proc) continue;
    childPending.delete(reqId);
    clearTimeout(p.timer);
    p.reject(err);
  }
  if (childProc !== proc) return;
  hostPermissions.clear();
  childProc = null;
  childInitialized = false;
  childInitPromise = null;
}

function ensureQoderChild() {
  if (
    childProc &&
    !childProc.killed &&
    childProc.exitCode === null &&
    childProc.signalCode === null
  ) {
    return childProc;
  }
  const { binary: bin, error: inspectError } = inspectQoderBinary();
  if (!bin) {
    throw new Error(inspectError || MISSING_BINARY_ERROR);
  }
  const spec = resolveSpawnSpec(bin, ["--acp"]);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    ...spec.options,
  });
  childProc = proc;
  childInitialized = false;
  childInitPromise = null;

  const stderrCollector = createStderrCollector();
  if (proc.stderr) {
    proc.stderr.on("data", (chunk) => stderrCollector.append(chunk));
  }
  if (proc.stdin) {
    proc.stdin.on("error", () => {
      // Handled by proc error/close listeners
    });
  }

  let closed = false;

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (childProc !== proc) return;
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
      if (p && p.proc === proc) {
        childPending.delete(String(msg.id));
        clearTimeout(p.timer);
        if (msg.error) {
          p.reject(new Error(msg.error.message || "Qoder CLI ACP returned an unspecified error."));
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
      const hostReqId = `qoderperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const nativeSessionId =
        typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "";
      hostPermissions.set(hostReqId, { childReqId: msg.id, sessionId: nativeSessionId });
      if (nativeSessionId) {
        msg.params.sessionId = toPrefixedId(nativeSessionId);
      }
      writeOut({ ...msg, id: hostReqId });
    }
  });

  proc.on("error", (err) => {
    if (closed) return;
    closed = true;
    resetChildState(proc, formatChildSpawnError(err));
  });

  proc.on("close", (code, signal) => {
    if (closed) return;
    closed = true;
    resetChildState(proc, formatChildExitError(code, signal, stderrCollector.getText()));
  });

  return proc;
}

function childRequestOnProc(proc, method, params) {
  const id = childNextId++;
  const timeoutMs =
    method === "session/prompt"
      ? resolveTimeoutMs("QODER_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
      : resolveTimeoutMs("QODER_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = childPending.get(String(id));
      if (!pending) return;
      childPending.delete(String(id));
      const timeoutMsg = `Qoder CLI ACP request '${method}' timed out after ${formatDuration(timeoutMs)}. Run 'qodercli --acp' locally to verify the CLI is responsive.`;
      if (method === "session/prompt") {
        const nativeSessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
        if (nativeSessionId) {
          clearPendingPermissionsForSession(nativeSessionId);
          if (childProc === proc && isChildWritable(proc)) {
            try {
              proc.stdin.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/cancel",
                  params: { sessionId: nativeSessionId },
                }) + "\n",
              );
            } catch {
              // ignore write errors during teardown
            }
          }
        }
      } else {
        forceKillChild(proc);
        resetChildState(proc, timeoutMsg);
      }
      reject(new Error(timeoutMsg));
    }, timeoutMs);

    childPending.set(String(id), { resolve, reject, timer, proc });
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch (err) {
      childPending.delete(String(id));
      clearTimeout(timer);
      reject(
        new Error(
          `Failed to send '${method}' request to Qoder CLI ACP: ${err instanceof Error ? err.message : String(err)}. Retry or restart the session.`,
        ),
      );
    }
  });
}

function childRequest(method, params) {
  const proc = ensureQoderChild();
  return childRequestOnProc(proc, method, params);
}

async function ensureChildInit() {
  const proc = ensureQoderChild();
  if (childInitialized && childProc === proc) return;
  if (!childInitPromise) {
    childInitPromise = childRequestOnProc(proc, "initialize", {
      // Upstream @qoder-ai/qodercli@1.2.6 validates protocolVersion as integer (0..65535).
      protocolVersion: 1,
      clientInfo: { name: "AgentHub", version: "2.8.0" },
      clientCapabilities: {},
    })
      .then(() => {
        if (childProc !== proc) {
          throw new Error("Qoder CLI ACP process was replaced during initialization. Retry the request.");
        }
        childInitialized = true;
      })
      .catch((err) => {
        if (childProc === proc) {
          childInitPromise = null;
        }
        throw err;
      });
  }
  await childInitPromise;
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: 1,
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: true },
          capabilities: {
            discover: true,
            launch: true,
            resume: true,
            models: false,
            history: true,
            approvals: true,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const { binary: bin, error: inspectError } = inspectQoderBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error: inspectError || MISSING_BINARY_ERROR,
          });
          break;
        }
        sendResult(id, probeQoderBinary(bin));
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: await discoverSessions() });
        break;
      }
      case "agenthub/models": {
        sendResult(id, { models: [] });
        break;
      }
      case "agenthub/history": {
        const sid = typeof params?.sessionId === "string" ? params.sessionId : "";
        sendResult(id, { items: await loadHistory(sid) });
        break;
      }
      case "session/new": {
        await ensureChildInit();
        const nextParams = {
          ...params,
          mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/new", nextParams);
        const sid = res?.sessionId ? toPrefixedId(String(res.sessionId)) : "";
        sendResult(id, { ...res, sessionId: sid });
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        await ensureChildInit();
        const cwd =
          (typeof params?.cwd === "string" && params.cwd.trim()) ||
          (await findSessionCwd(nativeId)) ||
          ".";
        const nextParams = {
          ...params,
          sessionId: nativeId,
          cwd,
          mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/load", nextParams);
        sendResult(id, { ...res, sessionId: toPrefixedId(nativeId) });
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
          await ensureChildInit();
          if (turn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          const nextParams = { ...params, sessionId: nativeId };
          turn.dispatched = true;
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
      const perm = hostPermissions.get(String(msg.id));
      if (perm !== undefined) {
        hostPermissions.delete(String(msg.id));
        if (isChildWritable(childProc)) {
          const reply = msg.error
            ? { jsonrpc: "2.0", id: perm.childReqId, error: msg.error }
            : { jsonrpc: "2.0", id: perm.childReqId, result: msg.result };
          try {
            childProc.stdin.write(JSON.stringify(reply) + "\n");
          } catch {
            // ignore write errors during teardown
          }
        }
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
      clearPendingPermissionsForSession(nativeId);
      const { hadActiveTurns, hasDispatchedTurn } = cancelPromptTurns(nativeId);
      if ((!hadActiveTurns || hasDispatchedTurn) && isChildWritable(childProc)) {
        const nextParams = { ...(msg.params || {}), sessionId: nativeId };
        try {
          childProc.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: nextParams }) + "\n",
          );
        } catch {
          // ignore write errors during teardown
        }
      }
      if (msg.id !== undefined) {
        sendResult(msg.id, {});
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
