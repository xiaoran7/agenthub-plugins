import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_STDOUT_BYTES = 262_144;
export const MAX_TIMEOUT_MS = 5_000;
export const DEFAULT_TIMEOUT_MS = 4_500;
export const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
export const STDERR_CAPTURE_LIMIT = 4_096;
export const MAX_SOURCE_FILES = 200;
export const MAX_SOURCE_FILE_BYTES = 512 * 1024;
export const MAX_DISCOVERY_DEPTH = 6;
export const MAX_RENDERED_FINDINGS = 50;

export const FORBIDDEN_CLI_FLAGS = Object.freeze([
  "--fix",
  "--fix-suggestions",
  "--fix-dangerously",
  "--init",
  "--suppress-all",
  "--prune-suppressions",
  "--lsp",
  "--type-aware",
  "--type-check",
  "--type-check-only",
  "--print-config",
]);

const FORBIDDEN_CLI_FLAG_SET = new Set(FORBIDDEN_CLI_FLAGS);

const EXCLUDED_DIRS = new Set([
  ".git",
  ".jj",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
]);

const JS_TS_EXT_RE = /\.(?:[mc]?[jt]s|[jt]sx)$/i;
const MINIFIED_FILE_RE = /\.min\.[^/\\]+$/i;
const VALID_SEVERITIES = new Set(["error", "warning", "advice"]);
const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const STRIPPED_EXACT_ENV_KEYS = new Set([
  "VP_VERSION",
  "GITHUB_ACTIONS",
  "AI_AGENT",
  "CLAUDECODE",
  "GEMINI_CLI",
  "CURSOR_AGENT",
  "OPENCODE",
  "COPILOT_CLI",
  "REPL_ID",
]);

const STRIPPED_PREFIX_ENV_KEYS = Object.freeze([
  "OXLINT_",
  "OXC_",
  "CODEX_",
  "JUNIE_",
]);

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function defaultAllowlistFile() {
  const override = (process.env.OXLINT_ALLOWLIST_FILE || "").trim();
  return override || path.join(homeDir(), ".agenthub", "oxlint-dirs.json");
}

export function parsePositiveInt(raw, fallback, maxAllowed = Number.MAX_SAFE_INTEGER) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, maxAllowed);
}

export function buildSanitizedChildEnv(baseEnv = process.env) {
  const childEnv = { ...baseEnv, NO_COLOR: "1" };
  for (const key of Object.keys(childEnv)) {
    const upper = key.toUpperCase();
    if (
      STRIPPED_EXACT_ENV_KEYS.has(upper) ||
      STRIPPED_PREFIX_ENV_KEYS.some((prefix) => upper.startsWith(prefix))
    ) {
      delete childEnv[key];
    }
  }
  return childEnv;
}

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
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
      if (isRegularFile(candidate)) {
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
    const quote = (value) => (!value || /[\s()]/.test(value) ? `"${value}"` : value);
    return {
      command: quote(bin),
      args: args.map(quote),
      options: { shell: true, windowsHide: true },
    };
  }
  if (platform === "win32" && /\.exe$/i.test(bin)) {
    return {
      command: bin,
      args,
      options: { windowsHide: true },
    };
  }
  return {
    command: bin,
    args,
    options: {},
  };
}

export function discoverOxlintBinary() {
  const override = (process.env.OXLINT_BINARY || "").trim();
  if (override) {
    return isRegularFile(override) ? path.resolve(override) : null;
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "oxlint"),
    path.join(home, ".local", "bin", "oxlint.exe"),
    path.join(home, ".local", "bin", "oxlint.cmd"),
    path.join(home, ".local", "bin", "oxlint.bat"),
  ];
  for (const c of candidates) {
    if (isRegularFile(c)) return path.resolve(c);
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `oxlint${ext}`);
      if (isRegularFile(full)) return path.resolve(full);
    }
  }
  return null;
}

export function stripAnsi(input) {
  return String(input || "").replace(ANSI_CSI_RE, "");
}

export function redactSecrets(input) {
  let text = String(input || "");
  if (!text) return "";
  const patterns = [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
    /\bnpm_[A-Za-z0-9]{20,}\b/g,
    /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
    /(\bhttps?:\/\/)([^\s:@/]+:[^\s@/]+)@/gi,
    /(\b(?:api[_-]?key|secret|token|password|passwd|private[_-]?key|auth[_-]?token|access[_-]?key)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
  ];
  for (const re of patterns) {
    text = text.replace(re, (match, prefix) => {
      if (typeof prefix === "string") {
        if (/^https?:\/\/$/i.test(prefix)) return `${prefix}[REDACTED]@`;
        return `${prefix}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return text;
}

export function isRemoteOrFlagInput(value) {
  if (typeof value !== "string") return true;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\0")) return true;
  if (trimmed.startsWith("-") || /^[\\/]{2}/.test(trimmed)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return true;
  if (/^git@[^:\s]+:/i.test(trimmed)) return true;
  return false;
}

export function hasPathTraversal(value) {
  if (typeof value !== "string") return true;
  return /(^|[\\/])\.\.([\\/]|$)/.test(value);
}

function isAbsoluteLocalPath(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return path.isAbsolute(trimmed);
}

function buildDirectorySlugAndHash(realPath) {
  const hash = crypto.createHash("sha256").update(realPath).digest("hex").slice(0, 12);
  const slug =
    path
      .basename(realPath)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "dir";
  return { slug, hash };
}

export function directoryScanIds(realPath) {
  const { slug, hash } = buildDirectorySlugAndHash(realPath);
  return {
    defaultId: `oxlint_default_${slug}_${hash}`,
    strictId: `oxlint_strict_${slug}_${hash}`,
  };
}

function parseRawAllowlistEntries() {
  if (process.env.OXLINT_ALLOWED_DIRS !== undefined) {
    const raw = process.env.OXLINT_ALLOWED_DIRS.trim();
    if (!raw) return [];
    if (raw.startsWith("[")) {
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
      } catch {
        return [];
      }
    }
    return raw
      .split(path.delimiter)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  const filePath = defaultAllowlistFile();
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (Array.isArray(parsed)) {
      return parsed.filter((v) => typeof v === "string");
    }
    if (parsed && typeof parsed === "object") {
      const list = parsed.allowed_dirs || parsed.dirs || parsed.directories;
      if (Array.isArray(list)) {
        return list.filter((v) => typeof v === "string");
      }
    }
  } catch {
    return [];
  }
  return [];
}

export function loadAllowlistedDirectories() {
  const rawEntries = parseRawAllowlistEntries();
  const seen = new Set();
  const out = [];

  for (const rawEntry of rawEntries) {
    const trimmed = String(rawEntry || "").trim();
    if (!trimmed || isRemoteOrFlagInput(trimmed) || hasPathTraversal(trimmed) || !isAbsoluteLocalPath(trimmed)) {
      continue;
    }
    const resolved = path.resolve(trimmed);
    let lstat;
    let realPath;
    try {
      lstat = fs.lstatSync(resolved);
      if (lstat.isSymbolicLink()) continue;
      realPath = fs.realpathSync(resolved);
      const stat = fs.statSync(realPath);
      if (!stat.isDirectory()) continue;
      if (seen.has(realPath)) continue;
      seen.add(realPath);
      const { defaultId, strictId } = directoryScanIds(realPath);
      out.push({
        defaultId,
        strictId,
        realPath,
        name: path.basename(realPath) || realPath,
        mtimeMs: Math.floor(stat.mtimeMs || 0),
      });
    } catch {
      continue;
    }
  }

  return out;
}

export function discoverEntries() {
  const sessions = [];
  for (const entry of loadAllowlistedDirectories()) {
    sessions.push({
      id: entry.defaultId,
      cwd: entry.realPath,
      title: `Oxlint Default: ${entry.name}`,
      model: null,
      last_activity_at_ms: entry.mtimeMs,
      resumable: false,
      status: { type: "idle" },
    });
    sessions.push({
      id: entry.strictId,
      cwd: entry.realPath,
      title: `Oxlint Strict: ${entry.name}`,
      model: null,
      last_activity_at_ms: entry.mtimeMs,
      resumable: false,
      status: { type: "idle" },
    });
  }
  return sessions;
}

export function resolveTargetScan(params) {
  if (params?.remote !== undefined || params?.url !== undefined) {
    throw {
      code: -32602,
      message: "Remote repositories are not allowed; only local allowlisted directories are supported",
    };
  }

  const rawSessionId = typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
  const rawCwd = typeof params?.cwd === "string" ? params.cwd.trim() : "";
  const rawMode = typeof params?.mode === "string" ? params.mode.trim().toLowerCase() : "";

  if (rawSessionId && (isRemoteOrFlagInput(rawSessionId) || hasPathTraversal(rawSessionId))) {
    throw { code: -32602, message: "Invalid sessionId: remote URLs, flags, and path traversal are rejected" };
  }
  if (rawCwd) {
    if (isRemoteOrFlagInput(rawCwd) || hasPathTraversal(rawCwd)) {
      throw { code: -32602, message: "Invalid cwd: remote URLs, flags, and path traversal are rejected" };
    }
    if (!isAbsoluteLocalPath(rawCwd)) {
      throw { code: -32602, message: "Invalid cwd: relative paths are rejected; specify an absolute allowlisted directory" };
    }
  }
  if (rawMode && rawMode !== "default" && rawMode !== "strict") {
    throw { code: -32602, message: "Invalid mode: only 'default' and 'strict' scan modes are supported" };
  }

  const allowed = loadAllowlistedDirectories();
  if (allowed.length === 0) {
    throw {
      code: -32602,
      message: "No local directories are allowlisted. Configure OXLINT_ALLOWED_DIRS or ~/.agenthub/oxlint-dirs.json.",
    };
  }

  let matchedDir = null;
  if (rawCwd) {
    const resolvedCwd = path.resolve(rawCwd);
    let lstat;
    try {
      lstat = fs.lstatSync(resolvedCwd);
    } catch {
      throw { code: -32602, message: "Target directory does not exist" };
    }
    if (lstat.isSymbolicLink()) {
      throw {
        code: -32602,
        message: "Symlink directory targets are rejected; specify the canonical allowlisted directory",
      };
    }
    let realCwd;
    try {
      realCwd = fs.realpathSync(resolvedCwd);
    } catch {
      throw { code: -32602, message: "Unable to canonicalize target directory" };
    }
    matchedDir = allowed.find((entry) => entry.realPath === realCwd) || null;
    if (!matchedDir) {
      throw { code: -32602, message: "Directory is not in the explicit Oxlint allowlist" };
    }
  }

  if (rawSessionId) {
    for (const entry of allowed) {
      if (rawSessionId === entry.defaultId) {
        if (rawMode && rawMode !== "default") {
          throw { code: -32602, message: "Mode does not match the requested scan session" };
        }
        if (matchedDir && matchedDir.realPath !== entry.realPath) {
          throw { code: -32602, message: "sessionId does not match the requested allowlisted directory" };
        }
        return { id: entry.defaultId, mode: "default", realPath: entry.realPath, name: entry.name };
      }
      if (rawSessionId === entry.strictId) {
        if (rawMode && rawMode !== "strict") {
          throw { code: -32602, message: "Mode does not match the requested scan session" };
        }
        if (matchedDir && matchedDir.realPath !== entry.realPath) {
          throw { code: -32602, message: "sessionId does not match the requested allowlisted directory" };
        }
        return { id: entry.strictId, mode: "strict", realPath: entry.realPath, name: entry.name };
      }
    }
    throw { code: -32602, message: "Unknown or unselected Oxlint scan sessionId" };
  }

  if (!matchedDir) {
    throw { code: -32602, message: "sessionId or cwd is required" };
  }

  const effectiveMode = rawMode || "default";
  if (effectiveMode === "strict") {
    return { id: matchedDir.strictId, mode: "strict", realPath: matchedDir.realPath, name: matchedDir.name };
  }
  return { id: matchedDir.defaultId, mode: "default", realPath: matchedDir.realPath, name: matchedDir.name };
}

function isInsideRoot(candidateRealPath, rootRealPath) {
  if (candidateRealPath === rootRealPath) return true;
  const prefix = rootRealPath.endsWith(path.sep) ? rootRealPath : `${rootRealPath}${path.sep}`;
  return candidateRealPath.startsWith(prefix);
}

export function isJsTsSourceFile(name) {
  if (typeof name !== "string" || !name) return false;
  if (MINIFIED_FILE_RE.test(name)) return false;
  return JS_TS_EXT_RE.test(name);
}

export function discoverJsTsFiles(
  rootRealPath,
  {
    maxFiles = MAX_SOURCE_FILES,
    maxFileBytes = MAX_SOURCE_FILE_BYTES,
    maxDepth = MAX_DISCOVERY_DEPTH,
  } = {},
) {
  const canonicalRoot = fs.realpathSync(rootRealPath);
  const files = [];
  let skippedOversized = 0;
  let skippedByDepth = 0;
  let truncatedByFileCap = false;

  function walk(currentDir, depth) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const dirent of entries) {
      if (truncatedByFileCap) return;
      const name = dirent.name;
      if (!name || name.includes("\0")) continue;
      if (dirent.isSymbolicLink()) continue;

      const fullPath = path.join(currentDir, name);
      let lstat;
      try {
        lstat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) continue;

      if (lstat.isDirectory()) {
        if (EXCLUDED_DIRS.has(name)) continue;
        if (depth >= maxDepth) {
          skippedByDepth += 1;
          continue;
        }
        let realDir;
        try {
          realDir = fs.realpathSync(fullPath);
        } catch {
          continue;
        }
        if (!isInsideRoot(realDir, canonicalRoot)) continue;
        walk(fullPath, depth + 1);
        continue;
      }

      if (!lstat.isFile()) continue;
      if (!isJsTsSourceFile(name)) continue;

      let realFile;
      try {
        realFile = fs.realpathSync(fullPath);
      } catch {
        continue;
      }
      if (!isInsideRoot(realFile, canonicalRoot)) continue;

      if (lstat.size > maxFileBytes) {
        skippedOversized += 1;
        continue;
      }

      const relPosix = path.relative(canonicalRoot, realFile).split(path.sep).join("/");
      if (!relPosix || isRemoteOrFlagInput(relPosix) || hasPathTraversal(relPosix) || path.isAbsolute(relPosix)) {
        continue;
      }

      if (files.length >= maxFiles) {
        truncatedByFileCap = true;
        return;
      }
      files.push(relPosix);
    }
  }

  walk(canonicalRoot, 0);
  return {
    files,
    skippedOversized,
    skippedByDepth,
    truncatedByFileCap,
  };
}

export function createIsolatedEmptyConfig() {
  const filename = `agenthub-oxlint-empty-${process.pid}-${crypto.randomBytes(8).toString("hex")}.json`;
  const configPath = path.join(os.tmpdir(), filename);
  fs.writeFileSync(configPath, "{}\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(configPath, 0o600);
    } catch {
      // Best-effort permission tightening
    }
  }
  return configPath;
}

export function cleanupIsolatedConfig(configPath) {
  if (!configPath) return;
  try {
    fs.rmSync(configPath, { force: true });
  } catch {
    // Best-effort cleanup
  }
}

export function buildOxlintArgs(mode, sourcePaths = [], configPath = "") {
  if (mode !== "default" && mode !== "strict") {
    throw new Error(`Unsupported Oxlint scan mode: ${String(mode)}`);
  }
  if (!Array.isArray(sourcePaths) || sourcePaths.length === 0) {
    throw new Error("Oxlint requires at least one bounded repo-relative JS/TS file path");
  }
  if (typeof configPath !== "string" || !configPath.trim() || !path.isAbsolute(configPath)) {
    throw new Error("Oxlint requires an absolute isolated temporary config file path");
  }

  const flagArgs = [
    "--format",
    "json",
    "--disable-nested-config",
    "--config",
    configPath,
    "--no-error-on-unmatched-pattern",
  ];
  if (mode === "strict") {
    flagArgs.push("-W", "suspicious", "-W", "perf");
  }

  for (const arg of flagArgs) {
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (FORBIDDEN_CLI_FLAG_SET.has(flagName)) {
      throw new Error(`Forbidden Oxlint CLI flag detected: ${flagName}`);
    }
  }

  const safePaths = [];
  for (const rawPath of sourcePaths) {
    if (
      typeof rawPath !== "string" ||
      !rawPath.trim() ||
      isRemoteOrFlagInput(rawPath) ||
      hasPathTraversal(rawPath) ||
      path.isAbsolute(rawPath) ||
      /^[A-Za-z]:/.test(rawPath)
    ) {
      throw new Error("Invalid source file path for Oxlint invocation");
    }
    safePaths.push(rawPath);
  }

  return [...flagArgs, "--", ...safePaths];
}

function sanitizeShortText(value, maxLen = 200) {
  if (typeof value !== "string") return "";
  return redactSecrets(stripAnsi(value))
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function toSafeRelativeFindingFile(rawFile) {
  if (typeof rawFile !== "string" || !rawFile.trim()) return "(unknown)";
  let candidate = stripAnsi(rawFile).trim().replace(/\\/g, "/");
  candidate = candidate.replace(/^\.\/+/, "");
  if (
    !candidate ||
    isRemoteOrFlagInput(candidate) ||
    hasPathTraversal(candidate) ||
    path.isAbsolute(candidate) ||
    /^[A-Za-z]:/.test(candidate)
  ) {
    return "(unknown)";
  }
  return sanitizeShortText(candidate, 200) || "(unknown)";
}

export function parseOxlintJsonPayload(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || ""));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.diagnostics)) {
    return null;
  }
  return parsed;
}

function extractLocationAndLabel(rawDiagnostic) {
  let line = null;
  let column = null;
  let label = "";

  if (Array.isArray(rawDiagnostic.labels)) {
    for (const entry of rawDiagnostic.labels) {
      if (!entry || typeof entry !== "object") continue;
      if (line === null && entry.span && typeof entry.span === "object") {
        if (Number.isInteger(entry.span.line) && entry.span.line >= 0) {
          line = entry.span.line;
        }
        if (Number.isInteger(entry.span.column) && entry.span.column >= 0) {
          column = entry.span.column;
        }
      }
      if (!label && typeof entry.label === "string" && entry.label.trim()) {
        label = sanitizeShortText(entry.label, 120);
      }
    }
  }

  if (line === null && Number.isInteger(rawDiagnostic.line) && rawDiagnostic.line >= 0) {
    line = rawDiagnostic.line;
  }
  if (column === null && Number.isInteger(rawDiagnostic.column) && rawDiagnostic.column >= 0) {
    column = rawDiagnostic.column;
  }

  return { line, column, label };
}

function extractSafeDiagnostic(rawDiagnostic) {
  if (!rawDiagnostic || typeof rawDiagnostic !== "object" || Array.isArray(rawDiagnostic)) {
    return null;
  }
  const rawSeverity = typeof rawDiagnostic.severity === "string" ? rawDiagnostic.severity.trim().toLowerCase() : "";
  const severity = rawSeverity === "warn" ? "warning" : rawSeverity;
  const hasMessage = typeof rawDiagnostic.message === "string" && rawDiagnostic.message.trim().length > 0;
  const rawCode = typeof rawDiagnostic.code === "string" ? rawDiagnostic.code.trim() : "";
  if (!VALID_SEVERITIES.has(severity) || !hasMessage || !rawCode) {
    return null;
  }

  const filename = toSafeRelativeFindingFile(rawDiagnostic.filename);
  const code = sanitizeShortText(rawCode, 80) || "(unknown)";
  const message = sanitizeShortText(rawDiagnostic.message, 200) || "(no message)";
  const help = typeof rawDiagnostic.help === "string" ? sanitizeShortText(rawDiagnostic.help, 160) : "";
  const note = typeof rawDiagnostic.note === "string" ? sanitizeShortText(rawDiagnostic.note, 160) : "";
  const { line, column, label } = extractLocationAndLabel(rawDiagnostic);

  return {
    filename,
    line,
    column,
    severity,
    code,
    message,
    help,
    note,
    label,
  };
}

function formatModeLabel(mode) {
  return mode === "strict" ? "strict (correctness + suspicious + perf)" : "default (correctness)";
}

function formatHeaderLines({
  mode,
  targetName,
  scannedFilesCount,
  skippedOversized = 0,
  skippedByDepth = 0,
  truncatedByFileCap = false,
}) {
  const fileNotes = [];
  if (truncatedByFileCap) fileNotes.push(`capped at ${MAX_SOURCE_FILES} files`);
  if (skippedOversized > 0) fileNotes.push(`${skippedOversized} oversized >512 KiB skipped`);
  if (skippedByDepth > 0) fileNotes.push(`${skippedByDepth} dirs skipped beyond depth ${MAX_DISCOVERY_DEPTH}`);
  const suffix = fileNotes.length > 0 ? ` (${fileNotes.join("; ")})` : "";
  return [
    `Oxlint Read-Only JS/TS Analysis (${formatModeLabel(mode)})`,
    `Workspace: ${sanitizeShortText(targetName, 80)}`,
    `Scanned files: ${scannedFilesCount}${suffix}`,
  ];
}

export function formatEmptyFilesReport({ mode, targetName, skippedOversized = 0, skippedByDepth = 0 }) {
  const headerLines = formatHeaderLines({
    mode,
    targetName,
    scannedFilesCount: 0,
    skippedOversized,
    skippedByDepth,
    truncatedByFileCap: false,
  });
  return [
    {
      id: "oxlint_summary",
      type: "agentMessage",
      text: redactSecrets(
        [
          ...headerLines,
          "Findings: 0 (clean — no matching JS/TS files found; oxlint not invoked)",
          "Severity breakdown: error=0, warning=0, advice=0",
        ].join("\n"),
      ),
    },
  ];
}

export function parseAndFormatOxlintOutput({
  stdout,
  stdoutTruncated,
  mode,
  targetName,
  scannedFilesCount = 0,
  skippedOversized = 0,
  skippedByDepth = 0,
  truncatedByFileCap = false,
  maxStdoutBytes = DEFAULT_MAX_STDOUT_BYTES,
}) {
  const headerLines = formatHeaderLines({
    mode,
    targetName,
    scannedFilesCount,
    skippedOversized,
    skippedByDepth,
    truncatedByFileCap,
  });

  if (stdoutTruncated) {
    return {
      status: "truncated",
      items: [
        {
          id: "oxlint_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (stdout truncated)",
              `Detail: Oxlint JSON output exceeded the ${maxStdoutBytes}-byte capture cap and was truncated safely. Run oxlint locally in a terminal to inspect the full report.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(String(stdout || ""));
  } catch {
    return {
      status: "malformed",
      items: [
        {
          id: "oxlint_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (malformed JSON output)",
              "Detail: Oxlint did not emit valid JSON on stdout. Verify your Oxlint CLI version (v1.100.0+) and run oxlint locally to inspect diagnostics.",
            ].join("\n"),
          ),
        },
      ],
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.diagnostics)) {
    return {
      status: "drifted",
      items: [
        {
          id: "oxlint_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (schema drift)",
              "Detail: Expected a JSON object with a diagnostics array from Oxlint, but received an unexpected JSON shape.",
            ].join("\n"),
          ),
        },
      ],
    };
  }

  if (parsed.diagnostics.length === 0) {
    return {
      status: "clean",
      findingsCount: 0,
      items: [
        {
          id: "oxlint_summary",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Findings: 0 (clean — no JS/TS issues detected)",
              "Severity breakdown: error=0, warning=0, advice=0",
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const safeDiagnostics = [];
  let driftedEntries = 0;
  for (const item of parsed.diagnostics) {
    const safe = extractSafeDiagnostic(item);
    if (!safe) {
      driftedEntries += 1;
    } else {
      safeDiagnostics.push(safe);
    }
  }

  if (driftedEntries > 0 && safeDiagnostics.length === 0) {
    return {
      status: "drifted",
      items: [
        {
          id: "oxlint_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (schema drift)",
              `Detail: Oxlint diagnostics array contained ${driftedEntries} unrecognized entry(ies) missing expected severity/code/message fields.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const severityCounts = { error: 0, warning: 0, advice: 0 };
  const ruleCounts = new Map();
  for (const d of safeDiagnostics) {
    severityCounts[d.severity] = (severityCounts[d.severity] || 0) + 1;
    ruleCounts.set(d.code, (ruleCounts.get(d.code) || 0) + 1);
  }

  const topRules = [...ruleCounts.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 10)
    .map(([code, count]) => `${code} (${count})`);

  const rendered = safeDiagnostics.slice(0, MAX_RENDERED_FINDINGS);
  const summaryLines = [
    ...headerLines,
    `Findings: ${safeDiagnostics.length}${safeDiagnostics.length > MAX_RENDERED_FINDINGS ? ` (showing first ${MAX_RENDERED_FINDINGS})` : ""}`,
    `Severity breakdown: error=${severityCounts.error}, warning=${severityCounts.warning}, advice=${severityCounts.advice}`,
    `Top rules: ${topRules.join(", ")}`,
  ];
  if (driftedEntries > 0) {
    summaryLines.push(`Skipped unrecognized entries: ${driftedEntries}`);
  }

  const findingLines = rendered.map((d, idx) => {
    const loc = d.line !== null ? (d.column !== null ? `L${d.line}:C${d.column}` : `L${d.line}`) : "L?";
    const parts = [`${idx + 1}. [${d.severity.toUpperCase()}] ${d.code} | File: ${d.filename} (${loc}) | ${d.message}`];
    if (d.label) parts.push(`Label: ${d.label}`);
    if (d.help) parts.push(`Help: ${d.help}`);
    if (d.note) parts.push(`Note: ${d.note}`);
    return parts.join(" | ");
  });

  return {
    status: "findings",
    findingsCount: safeDiagnostics.length,
    items: [
      {
        id: "oxlint_summary",
        type: "agentMessage",
        text: redactSecrets(summaryLines.join("\n")),
      },
      {
        id: "oxlint_findings",
        type: "agentMessage",
        text: redactSecrets(findingLines.join("\n")),
      },
    ],
  };
}

export function parseOxlintVersion(stdout) {
  const text = stripAnsi(String(stdout || "")).trim();
  if (!text) return null;
  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/.exec(firstLine);
  if (match) {
    return match[1].slice(0, 80);
  }
  const shortMatch = /\bv?(\d+\.\d+(?:[-+][\w.-]+)?)\b/.exec(firstLine);
  if (shortMatch) {
    return shortMatch[1].slice(0, 80);
  }
  return null;
}

export function classifyOxlintExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the scan or run 'oxlint --version' in a terminal to verify your installation.",
    };
  }
  const text = String(stderrText || "");
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and directory permissions, then run 'oxlint --version' locally.",
    };
  }
  if (code === 127 || /\b(enoent|command\s+not\s+found)\b/i.test(text)) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Oxlint CLI is installed properly or update OXLINT_BINARY.",
    };
  }
  if (/\b(invalid\s+option|unrecognized\s+option|unknown\s+option|unknown\s+flag|unexpected\s+argument)\b/i.test(text)) {
    return {
      category: "unsupported CLI version or option error",
      hint: "Verify your Oxlint CLI version is v1.100.0 or newer and supports --format json, --disable-nested-config, --config, and --no-error-on-unmatched-pattern.",
    };
  }
  if (code === 1 && /(?:config|json|parse\s+error|invalid\s+configuration)/i.test(text)) {
    return {
      category: "configuration or diagnostic error",
      hint: "Oxlint exited with code 1 without valid JSON diagnostics. Verify your Oxlint installation locally with 'oxlint --version'.",
    };
  }
  if (code === 1) {
    return {
      category: "diagnostic or runtime error",
      hint: "Oxlint exited with code 1 without valid JSON diagnostics. Run 'oxlint --format json' locally to inspect.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'oxlint --version' in a terminal to inspect local diagnostics.",
  };
}

export function formatOxlintExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyOxlintExitDiagnostics(code, signal, stderrText);
  return new Error(redactSecrets(`Oxlint scan ${status} (${category}). ${hint}`));
}

export function formatOxlintSpawnError(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch Oxlint CLI (permission error: ${code}). Ensure the binary is executable or update OXLINT_BINARY.`,
    );
  }
  if (code === "ENOENT") {
    return new Error(
      "Failed to launch Oxlint CLI (missing binary: ENOENT). Verify that Oxlint CLI is installed or update OXLINT_BINARY.",
    );
  }
  if (code === "ENOEXEC") {
    return new Error(
      "Failed to launch Oxlint CLI (invalid executable: ENOEXEC). Verify that OXLINT_BINARY points to a runnable executable.",
    );
  }
  return new Error(
    `Failed to launch Oxlint CLI (spawn error${code ? `: ${code}` : ""}). Verify that Oxlint CLI is installed and OXLINT_BINARY points to a valid executable.`,
  );
}

export function classifyOxlintProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `Oxlint CLI version probe timed out after ${timeoutMs}ms (probe timeout). Run 'oxlint --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Oxlint CLI version probe failed (permission error: ${code}). Ensure the binary is executable or update OXLINT_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Oxlint CLI version probe failed (missing binary: ENOENT). Verify that Oxlint CLI is installed or update OXLINT_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Oxlint CLI version probe failed (invalid executable: ENOEXEC). Verify that OXLINT_BINARY points to a runnable executable.";
  }
  return `Oxlint CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Oxlint CLI is installed and OXLINT_BINARY points to a valid executable.`;
}
