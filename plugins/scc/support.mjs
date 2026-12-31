import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_STDOUT_BYTES = 262_144;
export const MAX_TIMEOUT_MS = 5_500;
export const DEFAULT_TIMEOUT_MS = 4_500;
export const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
export const STDERR_CAPTURE_LIMIT = 4_096;
export const DEFAULT_HOTSPOTS_LIMIT = 25;
export const MAX_RENDERED_LANGUAGES = 50;
export const ALLOWLIST_SETUP_HINT =
  "Configure SCC_ALLOWED_DIRS or ~/.agenthub/scc-dirs.json with one or more canonical absolute directory paths.";
const MAX_REJECTED_DIAGNOSTIC_ENTRIES = 20;

export const FORBIDDEN_CLI_FLAGS = Object.freeze([
  "-o",
  "--output",
  "--report",
  "--format-multi",
  "--mcp",
  "--config",
  "--include-symlinks",
]);

const SUMMARY_CLI_ARGS = Object.freeze([
  "--format",
  "json2",
  "--no-config",
  "--no-large",
  "--large-line-count",
  "40000",
  "--large-byte-count",
  "1000000",
  "--no-duplicates",
  "--sort",
  "code",
  ".",
]);

const HOTSPOTS_CLI_ARGS = Object.freeze([
  "--format",
  "json2",
  "--by-file",
  "--no-config",
  "--no-large",
  "--large-line-count",
  "40000",
  "--large-byte-count",
  "1000000",
  "--no-duplicates",
  "--sort",
  "complexity",
  ".",
]);

const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function defaultAllowlistFile() {
  const override = (process.env.SCC_ALLOWLIST_FILE || "").trim();
  return override || path.join(homeDir(), ".agenthub", "scc-dirs.json");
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
    return {
      command: bin,
      args,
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

export function discoverSccBinary() {
  const override = (process.env.SCC_BINARY || "").trim();
  if (override) {
    return isRegularFile(override) ? path.resolve(override) : null;
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "scc"),
    path.join(home, ".local", "bin", "scc.exe"),
    path.join(home, ".local", "bin", "scc.cmd"),
    path.join(home, ".local", "bin", "scc.bat"),
    path.join(home, "go", "bin", "scc"),
    path.join(home, "go", "bin", "scc.exe"),
  ];
  for (const c of candidates) {
    if (isRegularFile(c)) return path.resolve(c);
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `scc${ext}`);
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

export function directoryViewIds(realPath) {
  const { slug, hash } = buildDirectorySlugAndHash(realPath);
  return {
    summaryId: `scc_summary_${slug}_${hash}`,
    hotspotsId: `scc_hotspots_${slug}_${hash}`,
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
  if (process.env.SCC_ALLOWED_DIRS !== undefined) {
    const raw = process.env.SCC_ALLOWED_DIRS.trim();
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
          parseError: "Invalid JSON structure in SCC_ALLOWED_DIRS: expected a JSON array of absolute directory paths.",
        };
      } catch {
        return {
          source: "env",
          entries: [],
          parseError: "Malformed JSON in SCC_ALLOWED_DIRS: expected a JSON array of absolute directory paths.",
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
    const { summaryId, hotspotsId } = directoryViewIds(realPath);
    directories.push({
      summaryId,
      hotspotsId,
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
      id: entry.summaryId,
      cwd: entry.realPath,
      title: `SCC Summary: ${entry.name}`,
      model: null,
      last_activity_at_ms: entry.mtimeMs,
      resumable: false,
      status: { type: "idle" },
    });
    sessions.push({
      id: entry.hotspotsId,
      cwd: entry.realPath,
      title: `SCC Hotspots: ${entry.name}`,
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

export function resolveTargetView(params) {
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
  if (rawMode && rawMode !== "summary" && rawMode !== "hotspots") {
    throw { code: -32602, message: "Invalid mode: only 'summary' and 'hotspots' view modes are supported" };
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
      throw { code: -32602, message: "Directory is not in the explicit scc allowlist" };
    }
  }

  if (rawSessionId) {
    for (const entry of allowed) {
      if (rawSessionId === entry.summaryId) {
        if (rawMode && rawMode !== "summary") {
          throw { code: -32602, message: "Mode does not match the requested scc view session" };
        }
        if (matchedDir && matchedDir.realPath !== entry.realPath) {
          throw { code: -32602, message: "sessionId does not match the requested allowlisted directory" };
        }
        return { id: entry.summaryId, mode: "summary", realPath: entry.realPath, name: entry.name };
      }
      if (rawSessionId === entry.hotspotsId) {
        if (rawMode && rawMode !== "hotspots") {
          throw { code: -32602, message: "Mode does not match the requested scc view session" };
        }
        if (matchedDir && matchedDir.realPath !== entry.realPath) {
          throw { code: -32602, message: "sessionId does not match the requested allowlisted directory" };
        }
        return { id: entry.hotspotsId, mode: "hotspots", realPath: entry.realPath, name: entry.name };
      }
    }
    throw { code: -32602, message: "Unknown or unselected scc view sessionId" };
  }

  if (!matchedDir) {
    throw { code: -32602, message: "sessionId or cwd is required" };
  }

  const effectiveMode = rawMode || "summary";
  if (effectiveMode === "hotspots") {
    return { id: matchedDir.hotspotsId, mode: "hotspots", realPath: matchedDir.realPath, name: matchedDir.name };
  }
  return { id: matchedDir.summaryId, mode: "summary", realPath: matchedDir.realPath, name: matchedDir.name };
}

export function assertNoForbiddenCliFlags(args) {
  for (const arg of args) {
    const token = String(arg);
    const flagName = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (FORBIDDEN_CLI_FLAGS.includes(token) || FORBIDDEN_CLI_FLAGS.includes(flagName)) {
      throw new Error(`Forbidden scc CLI flag detected: ${flagName}`);
    }
  }
}

export function buildSccArgs(mode) {
  let args;
  if (mode === "summary") {
    args = [...SUMMARY_CLI_ARGS];
  } else if (mode === "hotspots") {
    args = [...HOTSPOTS_CLI_ARGS];
  } else {
    throw new Error(`Unsupported scc view mode: ${String(mode)}`);
  }
  assertNoForbiddenCliFlags(args);
  return args;
}

function sanitizeShortText(value, maxLen = 160) {
  if (typeof value !== "string") return "";
  return redactSecrets(stripAnsi(value))
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function toRelativePosixFile(rawFile, targetRealPath) {
  if (typeof rawFile !== "string" || !rawFile.trim()) return "(unknown)";
  let candidate = stripAnsi(rawFile).trim().replace(/\\/g, "/");
  const normalizedRoot = String(targetRealPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalizedRoot && candidate.startsWith(`${normalizedRoot}/`)) {
    candidate = candidate.slice(normalizedRoot.length + 1);
  }
  candidate = candidate.replace(/^\.\/+/, "");
  if (
    isRemoteOrFlagInput(candidate) ||
    hasPathTraversal(candidate) ||
    path.isAbsolute(candidate) ||
    /^[A-Za-z]:/.test(candidate)
  ) {
    return "(unknown)";
  }
  return sanitizeShortText(candidate, 200) || "(unknown)";
}

function toNonNegativeInt(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

function toNonNegativeNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function extractSafeLanguageMetadata(rawLang) {
  if (!rawLang || typeof rawLang !== "object" || Array.isArray(rawLang)) {
    return null;
  }
  const name = typeof rawLang.Name === "string" ? sanitizeShortText(rawLang.Name, 80) : "";
  const lines = toNonNegativeInt(rawLang.Lines);
  const code = toNonNegativeInt(rawLang.Code);
  const comment = toNonNegativeInt(rawLang.Comment);
  const blank = toNonNegativeInt(rawLang.Blank);
  const complexity = toNonNegativeInt(rawLang.Complexity);
  const count = toNonNegativeInt(rawLang.Count);

  if (!name || (lines === null && code === null && count === null)) {
    return null;
  }

  return {
    Name: name,
    Count: count ?? 0,
    Lines: lines ?? 0,
    Code: code ?? 0,
    Comment: comment ?? 0,
    Blank: blank ?? 0,
    Complexity: complexity ?? 0,
    Files: Array.isArray(rawLang.Files) ? rawLang.Files : null,
  };
}

function extractSafeFileMetadata(rawFile, fallbackLanguage, targetRealPath) {
  if (!rawFile || typeof rawFile !== "object" || Array.isArray(rawFile)) {
    return null;
  }
  const rawLoc =
    typeof rawFile.Location === "string" && rawFile.Location.trim()
      ? rawFile.Location
      : typeof rawFile.Filename === "string" && rawFile.Filename.trim()
        ? rawFile.Filename
        : "";
  if (!rawLoc) return null;

  const lines = toNonNegativeInt(rawFile.Lines);
  const code = toNonNegativeInt(rawFile.Code);
  const complexity = toNonNegativeInt(rawFile.Complexity);
  if (lines === null && code === null && complexity === null) {
    return null;
  }

  const language =
    typeof rawFile.Language === "string" && rawFile.Language.trim()
      ? sanitizeShortText(rawFile.Language, 80)
      : fallbackLanguage || "Unknown";

  return {
    Path: toRelativePosixFile(rawLoc, targetRealPath),
    Language: language,
    Lines: lines ?? 0,
    Code: code ?? 0,
    Comment: toNonNegativeInt(rawFile.Comment) ?? 0,
    Blank: toNonNegativeInt(rawFile.Blank) ?? 0,
    Complexity: complexity ?? 0,
  };
}

function formatCurrency(value) {
  return `$${Math.round(value).toLocaleString("en-US")}`;
}

export function parseAndFormatSccOutput({
  stdout,
  stdoutTruncated,
  mode,
  targetName,
  targetRealPath,
  maxStdoutBytes,
  hotspotsLimit = DEFAULT_HOTSPOTS_LIMIT,
}) {
  const modeLabel = mode === "hotspots" ? "hotspots" : "summary";
  const headerLines = [
    `SCC Read-Only Code Metrics (${modeLabel})`,
    `Workspace: ${sanitizeShortText(targetName, 80)}`,
  ];

  if (stdoutTruncated) {
    return {
      status: "truncated",
      items: [
        {
          id: "scc_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              `Status: diagnostic (stdout truncated)`,
              `Detail: scc JSON2 output exceeded the ${maxStdoutBytes}-byte capture cap and was truncated safely. Run scc locally in a terminal to inspect the full report.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const trimmedStdout = String(stdout || "").trim();
  if (!trimmedStdout) {
    return {
      status: "empty",
      items: [
        {
          id: "scc_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              `Status: diagnostic (empty output)`,
              `Detail: scc produced empty stdout. Verify your scc CLI installation (v4.1.0+) and run scc locally to inspect diagnostics.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmedStdout);
  } catch {
    return {
      status: "malformed",
      items: [
        {
          id: "scc_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              `Status: diagnostic (malformed JSON output)`,
              `Detail: scc did not emit valid JSON2 output on stdout. Verify your scc CLI version (v4.1.0+) and run scc locally to inspect diagnostics.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      status: "drifted",
      items: [
        {
          id: "scc_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              `Status: diagnostic (schema drift)`,
              `Detail: Expected a JSON2 object from scc output, but received an unexpected JSON shape.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  if (!Object.prototype.hasOwnProperty.call(parsed, "languageSummary")) {
    return {
      status: "drifted",
      items: [
        {
          id: "scc_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              `Status: diagnostic (schema drift)`,
              `Detail: scc JSON2 output is missing the expected languageSummary field.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const rawSummary = parsed.languageSummary;
  if (rawSummary !== null && !Array.isArray(rawSummary)) {
    return {
      status: "drifted",
      items: [
        {
          id: "scc_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              `Status: diagnostic (schema drift)`,
              `Detail: Expected languageSummary to be an array or null in scc JSON2 output.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  if (rawSummary === null || rawSummary.length === 0) {
    return {
      status: "empty_repo",
      fileCount: 0,
      languageCount: 0,
      items: [
        {
          id: mode === "hotspots" ? "scc_hotspots" : "scc_summary",
          type: "agentMessage",
          text: redactSecrets(
            [...headerLines, `Files: 0 (no countable source files detected)`].join("\n"),
          ),
        },
      ],
    };
  }

  const safeLanguages = [];
  let driftedLanguages = 0;
  for (const item of rawSummary) {
    const safe = extractSafeLanguageMetadata(item);
    if (!safe) {
      driftedLanguages += 1;
    } else {
      safeLanguages.push(safe);
    }
  }

  if (driftedLanguages > 0 && safeLanguages.length === 0) {
    return {
      status: "drifted",
      items: [
        {
          id: "scc_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              `Status: diagnostic (schema drift)`,
              `Detail: scc languageSummary contained ${driftedLanguages} unrecognized entry(ies) missing expected Name/Lines/Code metadata fields.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  if (mode === "hotspots") {
    const safeFiles = [];
    let driftedFiles = 0;
    let sawFilesArray = false;
    let totalCountedFiles = 0;

    for (const lang of safeLanguages) {
      totalCountedFiles += lang.Count;
      if (Array.isArray(lang.Files)) {
        sawFilesArray = true;
        for (const rawFile of lang.Files) {
          const safeFile = extractSafeFileMetadata(rawFile, lang.Name, targetRealPath);
          if (!safeFile) {
            driftedFiles += 1;
          } else {
            safeFiles.push(safeFile);
          }
        }
      }
    }

    if (!sawFilesArray && totalCountedFiles > 0) {
      return {
        status: "drifted",
        items: [
          {
            id: "scc_diagnostic",
            type: "agentMessage",
            text: redactSecrets(
              [
                ...headerLines,
                `Status: diagnostic (schema drift)`,
                `Detail: scc --by-file JSON2 output is missing per-file Files[] metadata.`,
              ].join("\n"),
            ),
          },
        ],
      };
    }

    if (driftedFiles > 0 && safeFiles.length === 0) {
      return {
        status: "drifted",
        items: [
          {
            id: "scc_diagnostic",
            type: "agentMessage",
            text: redactSecrets(
              [
                ...headerLines,
                `Status: diagnostic (schema drift)`,
                `Detail: scc Files[] contained ${driftedFiles} unrecognized entry(ies) missing expected Location/Complexity metadata fields.`,
              ].join("\n"),
            ),
          },
        ],
      };
    }

    if (safeFiles.length === 0) {
      return {
        status: "empty_repo",
        fileCount: 0,
        languageCount: safeLanguages.length,
        items: [
          {
            id: "scc_hotspots",
            type: "agentMessage",
            text: redactSecrets(
              [...headerLines, `Files: 0 (no countable source files detected)`].join("\n"),
            ),
          },
        ],
      };
    }

    safeFiles.sort((a, b) => {
      if (b.Complexity !== a.Complexity) return b.Complexity - a.Complexity;
      if (b.Code !== a.Code) return b.Code - a.Code;
      if (b.Lines !== a.Lines) return b.Lines - a.Lines;
      return a.Path.localeCompare(b.Path);
    });

    const limit = Math.max(1, hotspotsLimit);
    const topFiles = safeFiles.slice(0, limit);
    const summaryLines = [
      ...headerLines,
      `Files scanned: ${safeFiles.length} (showing top ${topFiles.length} by complexity)`,
    ];
    if (driftedFiles > 0) {
      summaryLines.push(`Skipped unrecognized file entries: ${driftedFiles}`);
    }

    const hotspotLines = topFiles.map(
      (f, idx) =>
        `${idx + 1}. ${f.Path} | Language: ${f.Language} | Complexity: ${f.Complexity} | Code: ${f.Code} | Lines: ${f.Lines}`,
    );

    return {
      status: "ok",
      fileCount: safeFiles.length,
      renderedCount: topFiles.length,
      items: [
        {
          id: "scc_hotspots_summary",
          type: "agentMessage",
          text: redactSecrets(summaryLines.join("\n")),
        },
        {
          id: "scc_hotspots",
          type: "agentMessage",
          text: redactSecrets(hotspotLines.join("\n")),
        },
      ],
    };
  }

  // Summary view
  safeLanguages.sort((a, b) => {
    if (b.Code !== a.Code) return b.Code - a.Code;
    if (b.Lines !== a.Lines) return b.Lines - a.Lines;
    return a.Name.localeCompare(b.Name);
  });

  const totals = safeLanguages.reduce(
    (acc, lang) => {
      acc.files += lang.Count;
      acc.lines += lang.Lines;
      acc.code += lang.Code;
      acc.comment += lang.Comment;
      acc.blank += lang.Blank;
      acc.complexity += lang.Complexity;
      return acc;
    },
    { files: 0, lines: 0, code: 0, comment: 0, blank: 0, complexity: 0 },
  );

  const estimatedCost = toNonNegativeNumber(parsed.estimatedCost);
  const estimatedScheduleMonths = toNonNegativeNumber(parsed.estimatedScheduleMonths);
  const estimatedPeople = toNonNegativeNumber(parsed.estimatedPeople);

  const renderedLanguages = safeLanguages.slice(0, MAX_RENDERED_LANGUAGES);
  const summaryLines = [
    ...headerLines,
    `Languages: ${safeLanguages.length}${safeLanguages.length > MAX_RENDERED_LANGUAGES ? ` (showing top ${MAX_RENDERED_LANGUAGES})` : ""}`,
    `Totals: Files ${totals.files} | Lines ${totals.lines} | Code ${totals.code} | Comments ${totals.comment} | Blank ${totals.blank} | Complexity ${totals.complexity}`,
  ];
  if (estimatedCost !== null || estimatedScheduleMonths !== null || estimatedPeople !== null) {
    const cocomoParts = [];
    if (estimatedCost !== null) cocomoParts.push(`Cost ${formatCurrency(estimatedCost)}`);
    if (estimatedScheduleMonths !== null) cocomoParts.push(`Schedule ${estimatedScheduleMonths.toFixed(2)} months`);
    if (estimatedPeople !== null) cocomoParts.push(`People ${estimatedPeople.toFixed(2)}`);
    summaryLines.push(`COCOMO Estimates: ${cocomoParts.join(" | ")}`);
  }
  if (driftedLanguages > 0) {
    summaryLines.push(`Skipped unrecognized language entries: ${driftedLanguages}`);
  }

  const languageLines = renderedLanguages.map(
    (lang, idx) =>
      `${idx + 1}. ${lang.Name} | Files: ${lang.Count} | Lines: ${lang.Lines} | Code: ${lang.Code} | Comments: ${lang.Comment} | Blank: ${lang.Blank} | Complexity: ${lang.Complexity}`,
  );

  return {
    status: "ok",
    fileCount: totals.files,
    languageCount: safeLanguages.length,
    items: [
      {
        id: "scc_summary",
        type: "agentMessage",
        text: redactSecrets(summaryLines.join("\n")),
      },
      {
        id: "scc_languages",
        type: "agentMessage",
        text: redactSecrets(languageLines.join("\n")),
      },
    ],
  };
}

export function classifySccExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the scan or run 'scc --version' in a terminal to verify your installation.",
    };
  }
  const text = String(stderrText || "");
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and directory permissions, then run 'scc --version' locally.",
    };
  }
  if (code === 127 || /\b(enoent|command\s+not\s+found)\b/i.test(text)) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that scc CLI is installed properly or update SCC_BINARY.",
    };
  }
  if (/\b(unknown\s+flag|unknown\s+command|invalid\s+argument|flag\s+provided\s+but\s+not\s+defined)\b/i.test(text)) {
    return {
      category: "unsupported CLI version or flag error",
      hint: "Verify your scc CLI version is v4.1.0 or newer.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'scc' in a terminal to inspect local diagnostics.",
  };
}

export function formatSccExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifySccExitDiagnostics(code, signal, stderrText);
  return new Error(redactSecrets(`scc scan ${status} (${category}). ${hint}`));
}

export function formatSccSpawnError(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch scc CLI (permission error: ${code}). Ensure the binary is executable or update SCC_BINARY.`,
    );
  }
  if (code === "ENOENT") {
    return new Error(
      "Failed to launch scc CLI (missing binary: ENOENT). Verify that scc CLI is installed or update SCC_BINARY.",
    );
  }
  if (code === "ENOEXEC") {
    return new Error(
      "Failed to launch scc CLI (invalid executable: ENOEXEC). Verify that SCC_BINARY points to a runnable executable.",
    );
  }
  return new Error(
    `Failed to launch scc CLI (spawn error${code ? `: ${code}` : ""}). Verify that scc CLI is installed and SCC_BINARY points to a valid executable.`,
  );
}

export function classifySccProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `scc CLI version probe timed out after ${timeoutMs}ms (probe timeout). Run 'scc --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `scc CLI version probe failed (permission error: ${code}). Ensure the binary is executable or update SCC_BINARY.`;
  }
  if (code === "ENOENT") {
    return "scc CLI version probe failed (missing binary: ENOENT). Verify that scc CLI is installed or update SCC_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "scc CLI version probe failed (invalid executable: ENOEXEC). Verify that SCC_BINARY points to a runnable executable.";
  }
  return `scc CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that scc CLI is installed and SCC_BINARY points to a valid executable.`;
}
