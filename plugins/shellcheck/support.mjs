import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_STDOUT_BYTES = 262_144;
export const MAX_TIMEOUT_MS = 5_000;
export const DEFAULT_TIMEOUT_MS = 4_500;
export const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
export const STDERR_CAPTURE_LIMIT = 4_096;
export const MAX_SCRIPT_FILES = 100;
export const MAX_SCRIPT_FILE_BYTES = 512 * 1024;
export const MAX_RENDERED_FINDINGS = 50;
export const ALLOWLIST_SETUP_HINT =
  "Configure SHELLCHECK_ALLOWED_DIRS or ~/.agenthub/shellcheck-dirs.json with one or more canonical absolute directory paths.";
const MAX_REJECTED_DIAGNOSTIC_ENTRIES = 20;

export const FORBIDDEN_CLI_FLAGS = Object.freeze([
  "-x",
  "--external-sources",
  "-a",
  "--check-sourced",
  "-P",
  "--source-path",
  "--rcfile",
  "--files-from",
]);

const BASE_SHELLCHECK_FLAGS = Object.freeze([
  "--format=json1",
  "--norc",
  "--color=never",
]);

const EXCLUDED_DIRS = new Set([".git", "node_modules"]);
const SCRIPT_EXT_RE = /\.(?:sh|bash|ksh)$/i;
const VALID_LEVELS = new Set(["error", "warning", "info", "style"]);
const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function defaultAllowlistFile() {
  const override = (process.env.SHELLCHECK_ALLOWLIST_FILE || "").trim();
  return override || path.join(homeDir(), ".agenthub", "shellcheck-dirs.json");
}

export function parsePositiveInt(raw, fallback, maxAllowed = Number.MAX_SAFE_INTEGER) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, maxAllowed);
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

export function discoverShellcheckBinary() {
  const override = (process.env.SHELLCHECK_BINARY || "").trim();
  if (override) {
    return isRegularFile(override) ? path.resolve(override) : null;
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "shellcheck"),
    path.join(home, ".local", "bin", "shellcheck.exe"),
    path.join(home, ".local", "bin", "shellcheck.cmd"),
    path.join(home, ".local", "bin", "shellcheck.bat"),
  ];
  for (const c of candidates) {
    if (isRegularFile(c)) return path.resolve(c);
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `shellcheck${ext}`);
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
    /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
    /(\b(?:api[_-]?key|secret|token|password|passwd|private[_-]?key)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
  ];
  for (const re of patterns) {
    text = text.replace(re, (match, prefix) => (typeof prefix === "string" ? `${prefix}[REDACTED]` : "[REDACTED]"));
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
    allId: `shellcheck_all_${slug}_${hash}`,
    warnId: `shellcheck_warn_${slug}_${hash}`,
  };
}

function sanitizeDiagnosticEntry(value) {
  if (typeof value !== "string") return "(non-string)";
  return redactSecrets(stripAnsi(value))
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

function parseRawAllowlistEntries() {
  if (process.env.SHELLCHECK_ALLOWED_DIRS !== undefined) {
    const raw = process.env.SHELLCHECK_ALLOWED_DIRS.trim();
    if (!raw) {
      return { source: "none", entries: [], parseError: null };
    }
    if (raw.startsWith("[") || raw.startsWith("{")) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return { source: "env", entries: parsed, parseError: null };
        }
        if (parsed && typeof parsed === "object") {
          const list = parsed.allowed_dirs ?? parsed.dirs ?? parsed.directories;
          if (Array.isArray(list)) {
            return { source: "env", entries: list, parseError: null };
          }
        }
        return {
          source: "env",
          entries: [],
          parseError: "Invalid JSON structure in SHELLCHECK_ALLOWED_DIRS: expected a JSON array of absolute directory paths.",
        };
      } catch {
        return {
          source: "env",
          entries: [],
          parseError: "Malformed JSON in SHELLCHECK_ALLOWED_DIRS: expected a JSON array of absolute directory paths.",
        };
      }
    }
    const entries = raw
      .split(path.delimiter)
      .map((item) => item.trim())
      .filter(Boolean);
    return {
      source: entries.length > 0 ? "env" : "none",
      entries,
      parseError: null,
    };
  }

  const filePath = defaultAllowlistFile();
  if (!fs.existsSync(filePath)) {
    return { source: "none", entries: [], parseError: null };
  }
  let rawText;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch {
    return {
      source: "file",
      entries: [],
      parseError: "Unable to read allowlist file.",
    };
  }
  if (!rawText.trim()) {
    return {
      source: "file",
      entries: [],
      parseError: "Allowlist file is empty: expected a JSON array or an object with an allowed_dirs array.",
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      source: "file",
      entries: [],
      parseError: "Malformed JSON in allowlist file: expected a JSON array or an object with an allowed_dirs array.",
    };
  }
  if (Array.isArray(parsed)) {
    return { source: "file", entries: parsed, parseError: null };
  }
  if (parsed && typeof parsed === "object") {
    const list = parsed.allowed_dirs ?? parsed.dirs ?? parsed.directories;
    if (Array.isArray(list)) {
      return { source: "file", entries: list, parseError: null };
    }
  }
  return {
    source: "file",
    entries: [],
    parseError: "Invalid JSON structure in allowlist file: expected a JSON array or an object with an allowed_dirs array.",
  };
}

export function inspectAllowlist() {
  const { source, entries: rawEntries, parseError } = parseRawAllowlistEntries();
  const seen = new Set();
  const directories = [];
  const rejectedEntries = [];
  const pushRejected = (entry, reason, message) => {
    if (rejectedEntries.length < MAX_REJECTED_DIAGNOSTIC_ENTRIES) {
      rejectedEntries.push({
        entry: sanitizeDiagnosticEntry(entry),
        reason,
        message,
      });
    }
  };

  for (const rawEntry of rawEntries) {
    if (typeof rawEntry !== "string") {
      pushRejected("(non-string)", "invalid_entry", "Allowlist entry must be a string path.");
      continue;
    }
    const trimmed = rawEntry.trim();
    if (!trimmed) {
      pushRejected("", "empty_path", "Allowlist entry is empty.");
      continue;
    }
    if (isRemoteOrFlagInput(trimmed)) {
      pushRejected(trimmed, "remote_or_flag", "Remote URLs, CLI flags, UNC paths, and NUL bytes are rejected.");
      continue;
    }
    if (hasPathTraversal(trimmed)) {
      pushRejected(trimmed, "path_traversal", "Path traversal segments ('..') are rejected.");
      continue;
    }
    if (!isAbsoluteLocalPath(trimmed)) {
      pushRejected(trimmed, "relative_path", "Relative paths are rejected; specify a canonical absolute directory path.");
      continue;
    }
    const resolved = path.resolve(trimmed);
    let lstat;
    try {
      lstat = fs.lstatSync(resolved);
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : undefined;
      if (code === "ENOENT" || code === "ENOTDIR") {
        pushRejected(trimmed, "missing_path", "Allowlisted directory does not exist.");
      } else {
        pushRejected(trimmed, "unreadable_path", "Unable to inspect allowlisted path.");
      }
      continue;
    }
    if (lstat.isSymbolicLink()) {
      pushRejected(trimmed, "symlink", "Symlinked directories are rejected; specify the canonical absolute directory path.");
      continue;
    }
    if (!lstat.isDirectory()) {
      pushRejected(trimmed, "not_a_directory", "Allowlisted path must be a directory, not a file.");
      continue;
    }
    let realPath;
    let stat;
    try {
      realPath = fs.realpathSync(resolved);
      stat = fs.statSync(realPath);
    } catch {
      pushRejected(trimmed, "unreadable_path", "Unable to canonicalize allowlisted directory.");
      continue;
    }
    if (!stat.isDirectory()) {
      pushRejected(trimmed, "not_a_directory", "Allowlisted path must be a directory, not a file.");
      continue;
    }
    if (seen.has(realPath)) continue;
    seen.add(realPath);
    const { allId, warnId } = directoryScanIds(realPath);
    directories.push({
      allId,
      warnId,
      realPath,
      name: path.basename(realPath) || realPath,
      mtimeMs: Math.floor(stat.mtimeMs || 0),
    });
  }

  let status = "unconfigured";
  if (parseError) {
    status = "invalid";
  } else if (directories.length > 0) {
    status = "configured";
  } else if (rejectedEntries.length > 0) {
    status = "invalid";
  }

  return {
    directories,
    diagnostic: {
      status,
      source,
      configured_count: directories.length,
      parse_error: parseError ? redactSecrets(parseError) : null,
      rejected_entries: rejectedEntries,
      setup_hint: ALLOWLIST_SETUP_HINT,
    },
  };
}

export function loadAllowlistedDirectories() {
  return inspectAllowlist().directories;
}

function buildDiscoverSessions(directories) {
  const sessions = [];
  for (const entry of directories) {
    sessions.push({
      id: entry.allId,
      cwd: entry.realPath,
      title: `ShellCheck All: ${entry.name}`,
      model: null,
      last_activity_at_ms: entry.mtimeMs,
      resumable: false,
      status: { type: "idle" },
    });
    sessions.push({
      id: entry.warnId,
      cwd: entry.realPath,
      title: `ShellCheck Warnings: ${entry.name}`,
      model: null,
      last_activity_at_ms: entry.mtimeMs,
      resumable: false,
      status: { type: "idle" },
    });
  }
  return sessions;
}

export function discoverWithDiagnostics() {
  const { directories, diagnostic } = inspectAllowlist();
  return {
    sessions: buildDiscoverSessions(directories),
    allowlist: diagnostic,
  };
}

export function discoverEntries() {
  return discoverWithDiagnostics().sessions;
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
  if (rawMode && rawMode !== "all" && rawMode !== "warn") {
    throw { code: -32602, message: "Invalid mode: only 'all' and 'warn' scan modes are supported" };
  }

  const allowed = loadAllowlistedDirectories();
  if (allowed.length === 0) {
    throw {
      code: -32602,
      message: `No local directories are allowlisted. ${ALLOWLIST_SETUP_HINT}`,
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
      throw { code: -32602, message: "Directory is not in the explicit ShellCheck allowlist" };
    }
  }

  if (rawSessionId) {
    for (const entry of allowed) {
      if (rawSessionId === entry.allId) {
        if (rawMode && rawMode !== "all") {
          throw { code: -32602, message: "Mode does not match the requested scan session" };
        }
        if (matchedDir && matchedDir.realPath !== entry.realPath) {
          throw { code: -32602, message: "sessionId does not match the requested allowlisted directory" };
        }
        return { id: entry.allId, mode: "all", realPath: entry.realPath, name: entry.name };
      }
      if (rawSessionId === entry.warnId) {
        if (rawMode && rawMode !== "warn") {
          throw { code: -32602, message: "Mode does not match the requested scan session" };
        }
        if (matchedDir && matchedDir.realPath !== entry.realPath) {
          throw { code: -32602, message: "sessionId does not match the requested allowlisted directory" };
        }
        return { id: entry.warnId, mode: "warn", realPath: entry.realPath, name: entry.name };
      }
    }
    throw { code: -32602, message: "Unknown or unselected ShellCheck scan sessionId" };
  }

  if (!matchedDir) {
    throw { code: -32602, message: "sessionId or cwd is required" };
  }

  const effectiveMode = rawMode || "all";
  if (effectiveMode === "warn") {
    return { id: matchedDir.warnId, mode: "warn", realPath: matchedDir.realPath, name: matchedDir.name };
  }
  return { id: matchedDir.allId, mode: "all", realPath: matchedDir.realPath, name: matchedDir.name };
}

function isInsideRoot(candidateRealPath, rootRealPath) {
  if (candidateRealPath === rootRealPath) return true;
  const prefix = rootRealPath.endsWith(path.sep) ? rootRealPath : `${rootRealPath}${path.sep}`;
  return candidateRealPath.startsWith(prefix);
}

export function discoverShellScripts(
  rootRealPath,
  { maxFiles = MAX_SCRIPT_FILES, maxFileBytes = MAX_SCRIPT_FILE_BYTES } = {},
) {
  const canonicalRoot = fs.realpathSync(rootRealPath);
  const files = [];
  let skippedOversized = 0;
  let truncatedByFileCap = false;

  function walk(currentDir) {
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
        let realDir;
        try {
          realDir = fs.realpathSync(fullPath);
        } catch {
          continue;
        }
        if (!isInsideRoot(realDir, canonicalRoot)) continue;
        walk(fullPath);
        continue;
      }

      if (!lstat.isFile()) continue;
      if (!SCRIPT_EXT_RE.test(name)) continue;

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

  walk(canonicalRoot);
  return {
    files,
    skippedOversized,
    truncatedByFileCap,
  };
}

export function buildShellcheckArgs(mode, scriptPaths = []) {
  if (mode !== "all" && mode !== "warn") {
    throw new Error(`Unsupported ShellCheck scan mode: ${String(mode)}`);
  }
  if (!Array.isArray(scriptPaths) || scriptPaths.length === 0) {
    throw new Error("ShellCheck requires at least one bounded repo-relative script path");
  }

  const flagArgs = [...BASE_SHELLCHECK_FLAGS];
  if (mode === "warn") {
    flagArgs.push("--severity=warning");
  }

  for (const arg of flagArgs) {
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (FORBIDDEN_CLI_FLAGS.includes(flagName)) {
      throw new Error(`Forbidden ShellCheck CLI flag detected: ${flagName}`);
    }
  }

  const safePaths = [];
  for (const rawPath of scriptPaths) {
    if (
      typeof rawPath !== "string" ||
      !rawPath.trim() ||
      isRemoteOrFlagInput(rawPath) ||
      hasPathTraversal(rawPath) ||
      path.isAbsolute(rawPath) ||
      /^[A-Za-z]:/.test(rawPath)
    ) {
      throw new Error("Invalid script path for ShellCheck invocation");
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

function extractSafeComment(rawComment) {
  if (!rawComment || typeof rawComment !== "object" || Array.isArray(rawComment)) {
    return null;
  }
  const level = typeof rawComment.level === "string" ? rawComment.level.trim().toLowerCase() : "";
  const code = Number.isInteger(rawComment.code) && rawComment.code > 0 ? rawComment.code : null;
  const hasMessage = typeof rawComment.message === "string" && rawComment.message.trim().length > 0;
  if (!VALID_LEVELS.has(level) || (code === null && !hasMessage)) {
    return null;
  }

  const file = toSafeRelativeFindingFile(rawComment.file);
  const line = Number.isInteger(rawComment.line) && rawComment.line >= 0 ? rawComment.line : null;
  const endLine = Number.isInteger(rawComment.endLine) && rawComment.endLine >= 0 ? rawComment.endLine : null;
  const column = Number.isInteger(rawComment.column) && rawComment.column >= 0 ? rawComment.column : null;
  const endColumn = Number.isInteger(rawComment.endColumn) && rawComment.endColumn >= 0 ? rawComment.endColumn : null;
  const message = sanitizeShortText(rawComment.message, 200) || "(no message)";
  const hasFix = Boolean(
    rawComment.fix &&
      typeof rawComment.fix === "object" &&
      !Array.isArray(rawComment.fix) &&
      Array.isArray(rawComment.fix.replacements) &&
      rawComment.fix.replacements.length > 0,
  );

  return {
    file,
    line,
    endLine,
    column,
    endColumn,
    level,
    code: code !== null ? `SC${code}` : "SC?",
    message,
    has_fix: hasFix,
  };
}

function formatModeLabel(mode) {
  return mode === "warn" ? "warnings & errors (--severity=warning)" : "all severities";
}

function formatHeaderLines({ mode, targetName, scannedFilesCount, skippedOversized = 0, truncatedByFileCap = false }) {
  const fileNotes = [];
  if (truncatedByFileCap) fileNotes.push(`capped at ${MAX_SCRIPT_FILES} files`);
  if (skippedOversized > 0) fileNotes.push(`${skippedOversized} oversized >512 KiB skipped`);
  const suffix = fileNotes.length > 0 ? ` (${fileNotes.join("; ")})` : "";
  return [
    `ShellCheck Read-Only Static Analysis (${formatModeLabel(mode)})`,
    `Workspace: ${sanitizeShortText(targetName, 80)}`,
    `Scanned files: ${scannedFilesCount}${suffix}`,
  ];
}

export function formatEmptyScriptsReport({ mode, targetName, skippedOversized = 0 }) {
  const headerLines = formatHeaderLines({
    mode,
    targetName,
    scannedFilesCount: 0,
    skippedOversized,
    truncatedByFileCap: false,
  });
  return [
    {
      id: "shellcheck_summary",
      type: "agentMessage",
      text: redactSecrets(
        [
          ...headerLines,
          "Findings: 0 (clean — no matching shell scripts found; shellcheck not invoked)",
          "Severity breakdown: error=0, warning=0, info=0, style=0",
        ].join("\n"),
      ),
    },
  ];
}

export function parseAndFormatShellcheckOutput({
  stdout,
  stdoutTruncated,
  mode,
  targetName,
  scannedFilesCount = 0,
  skippedOversized = 0,
  truncatedByFileCap = false,
  maxStdoutBytes = DEFAULT_MAX_STDOUT_BYTES,
}) {
  const headerLines = formatHeaderLines({
    mode,
    targetName,
    scannedFilesCount,
    skippedOversized,
    truncatedByFileCap,
  });

  if (stdoutTruncated) {
    return {
      status: "truncated",
      items: [
        {
          id: "shellcheck_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (stdout truncated)",
              `Detail: ShellCheck JSON1 output exceeded the ${maxStdoutBytes}-byte capture cap and was truncated safely. Run shellcheck locally in a terminal to inspect the full report.`,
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
          id: "shellcheck_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (malformed JSON output)",
              "Detail: ShellCheck did not emit a valid JSON1 report on stdout. Verify your ShellCheck CLI version (v0.12.0+) and run shellcheck locally to inspect diagnostics.",
            ].join("\n"),
          ),
        },
      ],
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.comments)) {
    return {
      status: "drifted",
      items: [
        {
          id: "shellcheck_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (schema drift)",
              "Detail: Expected a JSON1 object with a 'comments' array from ShellCheck, but received an unexpected JSON shape.",
            ].join("\n"),
          ),
        },
      ],
    };
  }

  if (parsed.comments.length === 0) {
    return {
      status: "clean",
      findingsCount: 0,
      items: [
        {
          id: "shellcheck_summary",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Findings: 0 (clean — no shell issues detected)",
              "Severity breakdown: error=0, warning=0, info=0, style=0",
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const safeComments = [];
  let driftedEntries = 0;
  for (const item of parsed.comments) {
    const safe = extractSafeComment(item);
    if (!safe) {
      driftedEntries += 1;
    } else {
      safeComments.push(safe);
    }
  }

  if (driftedEntries > 0 && safeComments.length === 0) {
    return {
      status: "drifted",
      items: [
        {
          id: "shellcheck_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (schema drift)",
              `Detail: ShellCheck JSON1 comments array contained ${driftedEntries} unrecognized entry(ies) missing expected level/code/message fields.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const severityCounts = { error: 0, warning: 0, info: 0, style: 0 };
  const ruleCounts = new Map();
  for (const c of safeComments) {
    severityCounts[c.level] += 1;
    ruleCounts.set(c.code, (ruleCounts.get(c.code) || 0) + 1);
  }

  const topRules = [...ruleCounts.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 10)
    .map(([code, count]) => `${code} (${count})`);

  const rendered = safeComments.slice(0, MAX_RENDERED_FINDINGS);
  const summaryLines = [
    ...headerLines,
    `Findings: ${safeComments.length}${safeComments.length > MAX_RENDERED_FINDINGS ? ` (showing first ${MAX_RENDERED_FINDINGS})` : ""}`,
    `Severity breakdown: error=${severityCounts.error}, warning=${severityCounts.warning}, info=${severityCounts.info}, style=${severityCounts.style}`,
    `Top rules: ${topRules.join(", ")}`,
  ];
  if (driftedEntries > 0) {
    summaryLines.push(`Skipped unrecognized entries: ${driftedEntries}`);
  }

  const findingLines = rendered.map((c, idx) => {
    const lineRange =
      c.line !== null
        ? c.endLine !== null && c.endLine !== c.line
          ? `L${c.line}-L${c.endLine}`
          : `L${c.line}`
        : "L?";
    const parts = [
      `${idx + 1}. [${c.level.toUpperCase()}] ${c.code}`,
      `File: ${c.file} (${lineRange})`,
      c.message,
    ];
    if (c.has_fix) parts.push("has_fix: true");
    return parts.join(" | ");
  });

  return {
    status: "findings",
    findingsCount: safeComments.length,
    items: [
      {
        id: "shellcheck_summary",
        type: "agentMessage",
        text: redactSecrets(summaryLines.join("\n")),
      },
      {
        id: "shellcheck_findings",
        type: "agentMessage",
        text: redactSecrets(findingLines.join("\n")),
      },
    ],
  };
}

export function parseShellcheckVersion(stdout) {
  const text = stripAnsi(String(stdout || ""));
  const versionLineMatch = /^\s*version:\s*v?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)\s*$/im.exec(text);
  if (versionLineMatch) {
    return versionLineMatch[1].slice(0, 80);
  }
  const firstLine = text.trim().split(/\r?\n/, 1)[0].trim();
  const bareMatch = /^(?:shellcheck\s+)?v?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)$/i.exec(firstLine);
  if (bareMatch) {
    return bareMatch[1].slice(0, 80);
  }
  return null;
}

export function classifyShellcheckExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the scan or run 'shellcheck --version' in a terminal to verify your installation.",
    };
  }
  const text = String(stderrText || "");
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and directory permissions, then run 'shellcheck --version' locally.",
    };
  }
  if (code === 127 || /\b(enoent|command\s+not\s+found)\b/i.test(text)) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that ShellCheck CLI is installed properly or update SHELLCHECK_BINARY.",
    };
  }
  if (code === 2) {
    return {
      category: "file processing error",
      hint: "One or more shell scripts could not be read or processed. Run 'shellcheck' locally to inspect file permissions.",
    };
  }
  if (code === 3) {
    return {
      category: "CLI syntax error",
      hint: "ShellCheck reported invalid command syntax. Verify your ShellCheck CLI version (v0.12.0+).",
    };
  }
  if (code === 4 || /\b(unrecognized\s+option|unknown\s+option|unknown\s+flag|invalid\s+option)\b/i.test(text)) {
    return {
      category: "unsupported CLI version or option error",
      hint: "Verify your ShellCheck CLI version is v0.12.0 or newer and supports --format=json1 and --norc.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'shellcheck --version' in a terminal to inspect local diagnostics.",
  };
}

export function formatShellcheckExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyShellcheckExitDiagnostics(code, signal, stderrText);
  return new Error(redactSecrets(`ShellCheck scan ${status} (${category}). ${hint}`));
}

export function formatShellcheckSpawnError(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch ShellCheck CLI (permission error: ${code}). Ensure the binary is executable or update SHELLCHECK_BINARY.`,
    );
  }
  if (code === "ENOENT") {
    return new Error(
      "Failed to launch ShellCheck CLI (missing binary: ENOENT). Verify that ShellCheck CLI is installed or update SHELLCHECK_BINARY.",
    );
  }
  if (code === "ENOEXEC") {
    return new Error(
      "Failed to launch ShellCheck CLI (invalid executable: ENOEXEC). Verify that SHELLCHECK_BINARY points to a runnable executable.",
    );
  }
  return new Error(
    `Failed to launch ShellCheck CLI (spawn error${code ? `: ${code}` : ""}). Verify that ShellCheck CLI is installed and SHELLCHECK_BINARY points to a valid executable.`,
  );
}

export function classifyShellcheckProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `ShellCheck CLI version probe timed out after ${timeoutMs}ms (probe timeout). Run 'shellcheck --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `ShellCheck CLI version probe failed (permission error: ${code}). Ensure the binary is executable or update SHELLCHECK_BINARY.`;
  }
  if (code === "ENOENT") {
    return "ShellCheck CLI version probe failed (missing binary: ENOENT). Verify that ShellCheck CLI is installed or update SHELLCHECK_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "ShellCheck CLI version probe failed (invalid executable: ENOEXEC). Verify that SHELLCHECK_BINARY points to a runnable executable.";
  }
  return `ShellCheck CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that ShellCheck CLI is installed and SHELLCHECK_BINARY points to a valid executable.`;
}
