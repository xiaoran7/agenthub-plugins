import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_STDOUT_BYTES = 262_144;
export const MAX_TIMEOUT_MS = 5_000;
export const DEFAULT_TIMEOUT_MS = 4_500;
export const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
export const STDERR_CAPTURE_LIMIT = 4_096;
export const ALLOWLIST_SETUP_HINT =
  "Configure GITLEAKS_ALLOWED_DIRS or ~/.agenthub/gitleaks-dirs.json with one or more canonical absolute directory paths.";
const MAX_REJECTED_DIAGNOSTIC_ENTRIES = 20;

export const FORBIDDEN_CLI_FLAGS = Object.freeze([
  "--follow-symlinks",
  "--no-git",
  "--source",
  "--baseline-path",
  "--gitleaks-ignore-path",
]);

const BOUNDED_REPORT_FLAGS = Object.freeze([
  "--report-format",
  "json",
  "--report-path",
  "-",
  "--redact=100",
  "--exit-code",
  "0",
  "--no-banner",
  "--no-color",
  "--log-level",
  "error",
  "--max-target-megabytes",
  "1",
  "--max-archive-depth",
  "0",
  "--max-decode-depth",
  "0",
  ".",
]);

const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function defaultAllowlistFile() {
  const override = (process.env.GITLEAKS_ALLOWLIST_FILE || "").trim();
  return override || path.join(homeDir(), ".agenthub", "gitleaks-dirs.json");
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

export function discoverGitleaksBinary() {
  const override = (process.env.GITLEAKS_BINARY || "").trim();
  if (override) {
    return isRegularFile(override) ? path.resolve(override) : null;
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "gitleaks"),
    path.join(home, ".local", "bin", "gitleaks.exe"),
    path.join(home, ".local", "bin", "gitleaks.cmd"),
    path.join(home, ".local", "bin", "gitleaks.bat"),
    path.join(home, "go", "bin", "gitleaks"),
    path.join(home, "go", "bin", "gitleaks.exe"),
  ];
  for (const c of candidates) {
    if (isRegularFile(c)) return path.resolve(c);
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `gitleaks${ext}`);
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

function hasGitMetadata(realPath) {
  try {
    return fs.lstatSync(path.join(realPath, ".git")).isDirectory();
  } catch {
    return false;
  }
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
    dirId: `gitleaks_dir_${slug}_${hash}`,
    stagedId: `gitleaks_staged_${slug}_${hash}`,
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
  if (process.env.GITLEAKS_ALLOWED_DIRS !== undefined) {
    const raw = process.env.GITLEAKS_ALLOWED_DIRS.trim();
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
          parseError: "Invalid JSON structure in GITLEAKS_ALLOWED_DIRS: expected a JSON array of absolute directory paths.",
        };
      } catch {
        return {
          source: "env",
          entries: [],
          parseError: "Malformed JSON in GITLEAKS_ALLOWED_DIRS: expected a JSON array of absolute directory paths.",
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
    const { dirId, stagedId } = directoryScanIds(realPath);
    directories.push({
      dirId,
      stagedId,
      realPath,
      name: path.basename(realPath) || realPath,
      mtimeMs: Math.floor(stat.mtimeMs || 0),
      hasGit: hasGitMetadata(realPath),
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
      id: entry.dirId,
      cwd: entry.realPath,
      title: `Gitleaks Dir: ${entry.name}`,
      model: null,
      last_activity_at_ms: entry.mtimeMs,
      resumable: false,
      status: { type: "idle" },
    });
    if (entry.hasGit) {
      sessions.push({
        id: entry.stagedId,
        cwd: entry.realPath,
        title: `Gitleaks Staged: ${entry.name}`,
        model: null,
        last_activity_at_ms: entry.mtimeMs,
        resumable: false,
        status: { type: "idle" },
      });
    }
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
  if (rawMode && rawMode !== "dir" && rawMode !== "staged") {
    throw { code: -32602, message: "Invalid mode: only 'dir' and 'staged' scan modes are supported" };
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
      throw { code: -32602, message: "Directory is not in the explicit Gitleaks allowlist" };
    }
  }

  if (rawSessionId) {
    for (const entry of allowed) {
      if (rawSessionId === entry.dirId) {
        if (rawMode && rawMode !== "dir") {
          throw { code: -32602, message: "Mode does not match the requested scan session" };
        }
        if (matchedDir && matchedDir.realPath !== entry.realPath) {
          throw { code: -32602, message: "sessionId does not match the requested allowlisted directory" };
        }
        return { id: entry.dirId, mode: "dir", realPath: entry.realPath, name: entry.name };
      }
      if (rawSessionId === entry.stagedId) {
        if (rawMode && rawMode !== "staged") {
          throw { code: -32602, message: "Mode does not match the requested scan session" };
        }
        if (!entry.hasGit) {
          throw { code: -32602, message: "Staged Git scan requires a .git directory in the allowlisted workspace" };
        }
        if (matchedDir && matchedDir.realPath !== entry.realPath) {
          throw { code: -32602, message: "sessionId does not match the requested allowlisted directory" };
        }
        return { id: entry.stagedId, mode: "staged", realPath: entry.realPath, name: entry.name };
      }
    }
    throw { code: -32602, message: "Unknown or unselected Gitleaks scan sessionId" };
  }

  if (!matchedDir) {
    throw { code: -32602, message: "sessionId or cwd is required" };
  }

  const effectiveMode = rawMode || "dir";
  if (effectiveMode === "staged") {
    if (!matchedDir.hasGit) {
      throw { code: -32602, message: "Staged Git scan requires a .git directory in the allowlisted workspace" };
    }
    return { id: matchedDir.stagedId, mode: "staged", realPath: matchedDir.realPath, name: matchedDir.name };
  }
  return { id: matchedDir.dirId, mode: "dir", realPath: matchedDir.realPath, name: matchedDir.name };
}

export function buildGitleaksArgs(mode) {
  let args;
  if (mode === "dir") {
    args = ["dir", ...BOUNDED_REPORT_FLAGS];
  } else if (mode === "staged") {
    args = ["git", "--staged", ...BOUNDED_REPORT_FLAGS];
  } else {
    throw new Error(`Unsupported Gitleaks scan mode: ${String(mode)}`);
  }
  for (const forbidden of FORBIDDEN_CLI_FLAGS) {
    if (args.includes(forbidden)) {
      throw new Error(`Forbidden Gitleaks CLI flag detected: ${forbidden}`);
    }
  }
  return args;
}

function toRelativePosixFile(rawFile, targetRealPath) {
  if (typeof rawFile !== "string" || !rawFile.trim()) return "(unknown)";
  let candidate = stripAnsi(rawFile).trim().replace(/\\/g, "/");
  const normalizedRoot = String(targetRealPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalizedRoot && candidate.startsWith(`${normalizedRoot}/`)) {
    candidate = candidate.slice(normalizedRoot.length + 1);
  }
  candidate = candidate.replace(/^\.\/+/, "");
  if (isRemoteOrFlagInput(candidate) || hasPathTraversal(candidate) || path.isAbsolute(candidate) || /^[A-Za-z]:/.test(candidate)) return "(unknown)";
  return sanitizeShortText(candidate, 200) || "(unknown)";
}

function sanitizeShortText(value, maxLen = 160) {
  if (typeof value !== "string") return "";
  return redactSecrets(stripAnsi(value))
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function formatShortCommit(rawCommit) {
  if (typeof rawCommit !== "string") return "";
  const cleaned = rawCommit.trim();
  if (!cleaned) return "";
  if (/^[0-9a-f]{7,40}$/i.test(cleaned)) {
    return cleaned.slice(0, 12);
  }
  return "";
}

function extractSafeFindingMetadata(rawFinding, targetRealPath) {
  if (!rawFinding || typeof rawFinding !== "object" || Array.isArray(rawFinding)) {
    return null;
  }
  const hasRuleId = typeof rawFinding.RuleID === "string" && rawFinding.RuleID.trim().length > 0;
  const hasFile = typeof rawFinding.File === "string" && rawFinding.File.trim().length > 0;
  if (!hasRuleId && !hasFile) {
    return null;
  }

  const ruleId = sanitizeShortText(rawFinding.RuleID, 80) || "unknown-rule";
  const description = sanitizeShortText(rawFinding.Description, 140);
  const file = toRelativePosixFile(rawFinding.File, targetRealPath);
  const startLine = Number.isInteger(rawFinding.StartLine) && rawFinding.StartLine >= 0 ? rawFinding.StartLine : null;
  const endLine = Number.isInteger(rawFinding.EndLine) && rawFinding.EndLine >= 0 ? rawFinding.EndLine : null;
  const commit = formatShortCommit(rawFinding.Commit);
  const entropy =
    typeof rawFinding.Entropy === "number" && Number.isFinite(rawFinding.Entropy)
      ? Number(rawFinding.Entropy.toFixed(2))
      : null;
  const tags = Array.isArray(rawFinding.Tags)
    ? rawFinding.Tags.filter((t) => typeof t === "string")
        .map((t) => sanitizeShortText(t, 40))
        .filter(Boolean)
        .slice(0, 8)
    : [];

  return {
    RuleID: ruleId,
    Description: description,
    File: file,
    StartLine: startLine,
    EndLine: endLine,
    Commit: commit,
    Entropy: entropy,
    Tags: tags,
  };
}

export function parseAndFormatGitleaksOutput({
  stdout,
  stdoutTruncated,
  mode,
  targetName,
  targetRealPath,
  maxStdoutBytes,
}) {
  const modeLabel = mode === "staged" ? "git --staged" : "dir";
  const headerLines = [
    `Gitleaks Read-Only Secret Scan (${modeLabel})`,
    `Workspace: ${sanitizeShortText(targetName, 80)}`,
    `Redaction: --redact=100 (metadata-only summary; raw secrets, matches, lines, emails, and authors omitted)`,
  ];

  if (stdoutTruncated) {
    return {
      status: "truncated",
      items: [
        {
          id: "gitleaks_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              `Status: diagnostic (stdout truncated)`,
              `Detail: Gitleaks JSON output exceeded the ${maxStdoutBytes}-byte capture cap and was truncated safely. Run gitleaks locally in a terminal to inspect the full report.`,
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
          id: "gitleaks_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              `Status: diagnostic (malformed JSON output)`,
              `Detail: Gitleaks did not emit a valid JSON report on stdout. Verify your Gitleaks CLI version (v8.30.1+) and run gitleaks locally to inspect diagnostics.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  if (parsed === null || (Array.isArray(parsed) && parsed.length === 0)) {
    return {
      status: "clean",
      findingsCount: 0,
      items: [
        {
          id: "gitleaks_summary",
          type: "agentMessage",
          text: redactSecrets(
            [...headerLines, `Findings: 0 (clean — no secrets detected)`].join("\n"),
          ),
        },
      ],
    };
  }

  if (!Array.isArray(parsed)) {
    return {
      status: "drifted",
      items: [
        {
          id: "gitleaks_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              `Status: diagnostic (schema drift)`,
              `Detail: Expected a JSON array or null from Gitleaks report output, but received an unexpected JSON shape.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const safeFindings = [];
  let driftedEntries = 0;
  for (const item of parsed) {
    const safe = extractSafeFindingMetadata(item, targetRealPath);
    if (!safe) {
      driftedEntries += 1;
    } else {
      safeFindings.push(safe);
    }
  }

  if (driftedEntries > 0 && safeFindings.length === 0) {
    return {
      status: "drifted",
      items: [
        {
          id: "gitleaks_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              `Status: diagnostic (schema drift)`,
              `Detail: Gitleaks JSON array contained ${driftedEntries} unrecognized entry(ies) missing expected RuleID/File metadata fields.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const maxRendered = 50;
  const rendered = safeFindings.slice(0, maxRendered);
  const summaryLines = [
    ...headerLines,
    `Findings: ${safeFindings.length}${safeFindings.length > maxRendered ? ` (showing first ${maxRendered})` : ""}`,
  ];
  if (driftedEntries > 0) {
    summaryLines.push(`Skipped unrecognized entries: ${driftedEntries}`);
  }

  const findingLines = rendered.map((f, idx) => {
    const lineRange =
      f.StartLine !== null
        ? f.EndLine !== null && f.EndLine !== f.StartLine
          ? `L${f.StartLine}-L${f.EndLine}`
          : `L${f.StartLine}`
        : "L?";
    const parts = [
      `${idx + 1}. RuleID: ${f.RuleID}`,
      `File: ${f.File} (${lineRange})`,
    ];
    if (f.Description) parts.push(`Description: ${f.Description}`);
    if (f.Commit) parts.push(`Commit: ${f.Commit}`);
    if (f.Entropy !== null) parts.push(`Entropy: ${f.Entropy}`);
    if (f.Tags.length > 0) parts.push(`Tags: ${f.Tags.join(", ")}`);
    return parts.join(" | ");
  });

  return {
    status: "findings",
    findingsCount: safeFindings.length,
    items: [
      {
        id: "gitleaks_summary",
        type: "agentMessage",
        text: redactSecrets(summaryLines.join("\n")),
      },
      {
        id: "gitleaks_findings",
        type: "agentMessage",
        text: redactSecrets(findingLines.join("\n")),
      },
    ],
  };
}

export function classifyGitleaksExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the scan or run 'gitleaks version' in a terminal to verify your installation.",
    };
  }
  const text = String(stderrText || "");
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and directory permissions, then run 'gitleaks version' locally.",
    };
  }
  if (code === 127 || /\b(enoent|command\s+not\s+found)\b/i.test(text)) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Gitleaks CLI is installed properly or update GITLEAKS_BINARY.",
    };
  }
  if (/\b(unknown\s+flag|unknown\s+command|invalid\s+argument|flag\s+provided\s+but\s+not\s+defined)\b/i.test(text)) {
    return {
      category: "unsupported CLI version or flag error",
      hint: "Verify your Gitleaks CLI version is v8.30.1 or newer.",
    };
  }
  if (/\b(not\s+a\s+git\s+repository|git\s+error|failed\s+to\s+open\s+git)\b/i.test(text)) {
    return {
      category: "git repository error",
      hint: "Ensure the allowlisted directory is a valid Git repository before running staged scans.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'gitleaks' in a terminal to inspect local diagnostics.",
  };
}

export function formatGitleaksExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyGitleaksExitDiagnostics(code, signal, stderrText);
  return new Error(redactSecrets(`Gitleaks scan ${status} (${category}). ${hint}`));
}

export function formatGitleaksSpawnError(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch Gitleaks CLI (permission error: ${code}). Ensure the binary is executable or update GITLEAKS_BINARY.`,
    );
  }
  if (code === "ENOENT") {
    return new Error(
      "Failed to launch Gitleaks CLI (missing binary: ENOENT). Verify that Gitleaks CLI is installed or update GITLEAKS_BINARY.",
    );
  }
  if (code === "ENOEXEC") {
    return new Error(
      "Failed to launch Gitleaks CLI (invalid executable: ENOEXEC). Verify that GITLEAKS_BINARY points to a runnable executable.",
    );
  }
  return new Error(
    `Failed to launch Gitleaks CLI (spawn error${code ? `: ${code}` : ""}). Verify that Gitleaks CLI is installed and GITLEAKS_BINARY points to a valid executable.`,
  );
}

export function classifyGitleaksProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `Gitleaks CLI version probe timed out after ${timeoutMs}ms (probe timeout). Run 'gitleaks version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Gitleaks CLI version probe failed (permission error: ${code}). Ensure the binary is executable or update GITLEAKS_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Gitleaks CLI version probe failed (missing binary: ENOENT). Verify that Gitleaks CLI is installed or update GITLEAKS_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Gitleaks CLI version probe failed (invalid executable: ENOEXEC). Verify that GITLEAKS_BINARY points to a runnable executable.";
  }
  return `Gitleaks CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Gitleaks CLI is installed and GITLEAKS_BINARY points to a valid executable.`;
}
