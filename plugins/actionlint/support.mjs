import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_STDOUT_BYTES = 262_144;
export const MAX_TIMEOUT_MS = 5_000;
export const DEFAULT_TIMEOUT_MS = 4_500;
export const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
export const STDERR_CAPTURE_LIMIT = 4_096;
export const MAX_WORKFLOW_FILES = 100;
export const MAX_WORKFLOW_FILE_BYTES = 512 * 1024;
export const MAX_RENDERED_FINDINGS = 50;

export const SECURITY_RULE_KINDS = Object.freeze([
  "credentials",
  "permissions",
  "expression",
  "action",
  "deprecated-commands",
  "workflow-call",
]);

const SECURITY_RULE_KIND_SET = new Set(SECURITY_RULE_KINDS);

export const FORBIDDEN_CLI_FLAGS = Object.freeze([
  "-init-config",
  "-config-file",
  "-verbose",
  "-debug",
  "-color",
  "-stdin-filename",
  "-ignore",
]);

const FORBIDDEN_CLI_FLAG_SET = new Set(FORBIDDEN_CLI_FLAGS);

const BASE_ACTIONLINT_FLAGS = Object.freeze([
  "-no-color",
  "-shellcheck",
  "",
  "-pyflakes",
  "",
  "-format",
  "{{json .}}",
]);

const WORKFLOW_EXT_RE = /\.ya?ml$/i;
const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function defaultAllowlistFile() {
  const override = (process.env.ACTIONLINT_ALLOWLIST_FILE || "").trim();
  return override || path.join(homeDir(), ".agenthub", "actionlint-dirs.json");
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

export function discoverActionlintBinary() {
  const explicitOverride =
    (process.env.AGENTHUB_ACTIONLINT_BIN || "").trim() ||
    (process.env.ACTIONLINT_BINARY || "").trim();
  if (explicitOverride) {
    return isRegularFile(explicitOverride) ? path.resolve(explicitOverride) : null;
  }

  const home = homeDir();
  const userDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, "go", "bin"),
    path.join(home, "bin"),
  ];
  const userExts = [".exe", ".cmd", ".bat", ""];
  for (const dir of userDirs) {
    for (const ext of userExts) {
      const candidate = path.join(dir, `actionlint${ext}`);
      if (isRegularFile(candidate)) return path.resolve(candidate);
    }
  }

  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const pathExts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of pathExts) {
      const full = path.join(dir, `actionlint${ext}`);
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
    /(\b(?:api[_-]?key|secret|token|password|passwd|private[_-]?key|access[_-]?key)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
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
    allId: `actionlint_all_${slug}_${hash}`,
    securityId: `actionlint_security_${slug}_${hash}`,
  };
}

function parseDelimitedOrJsonDirList(rawValue) {
  const raw = String(rawValue || "").trim();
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

function parseRawAllowlistEntries() {
  if (process.env.AGENTHUB_ACTIONLINT_ALLOWED_DIRS !== undefined) {
    return parseDelimitedOrJsonDirList(process.env.AGENTHUB_ACTIONLINT_ALLOWED_DIRS);
  }
  if (process.env.ACTIONLINT_ALLOWED_DIRS !== undefined) {
    return parseDelimitedOrJsonDirList(process.env.ACTIONLINT_ALLOWED_DIRS);
  }
  if (process.env.AGENTHUB_TOOL_ALLOWED_DIRS !== undefined) {
    return parseDelimitedOrJsonDirList(process.env.AGENTHUB_TOOL_ALLOWED_DIRS);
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
      const { allId, securityId } = directoryScanIds(realPath);
      out.push({
        allId,
        securityId,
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
      id: entry.allId,
      cwd: entry.realPath,
      title: `actionlint All: ${entry.name}`,
      model: null,
      last_activity_at_ms: entry.mtimeMs,
      resumable: false,
      status: { type: "idle" },
    });
    sessions.push({
      id: entry.securityId,
      cwd: entry.realPath,
      title: `actionlint Security: ${entry.name}`,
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
  if (rawMode && rawMode !== "all" && rawMode !== "security") {
    throw { code: -32602, message: "Invalid mode: only 'all' and 'security' scan modes are supported" };
  }

  const allowed = loadAllowlistedDirectories();
  if (allowed.length === 0) {
    throw {
      code: -32602,
      message:
        "No local directories are allowlisted. Configure AGENTHUB_ACTIONLINT_ALLOWED_DIRS, AGENTHUB_TOOL_ALLOWED_DIRS, or ~/.agenthub/actionlint-dirs.json.",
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
      throw { code: -32602, message: "Directory is not in the explicit actionlint allowlist" };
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
      if (rawSessionId === entry.securityId) {
        if (rawMode && rawMode !== "security") {
          throw { code: -32602, message: "Mode does not match the requested scan session" };
        }
        if (matchedDir && matchedDir.realPath !== entry.realPath) {
          throw { code: -32602, message: "sessionId does not match the requested allowlisted directory" };
        }
        return { id: entry.securityId, mode: "security", realPath: entry.realPath, name: entry.name };
      }
    }
    throw { code: -32602, message: "Unknown or unselected actionlint scan sessionId" };
  }

  if (!matchedDir) {
    throw { code: -32602, message: "sessionId or cwd is required" };
  }

  const effectiveMode = rawMode || "all";
  if (effectiveMode === "security") {
    return { id: matchedDir.securityId, mode: "security", realPath: matchedDir.realPath, name: matchedDir.name };
  }
  return { id: matchedDir.allId, mode: "all", realPath: matchedDir.realPath, name: matchedDir.name };
}

function isInsideRoot(candidateRealPath, rootRealPath) {
  if (candidateRealPath === rootRealPath) return true;
  const prefix = rootRealPath.endsWith(path.sep) ? rootRealPath : `${rootRealPath}${path.sep}`;
  return candidateRealPath.startsWith(prefix);
}

export function discoverWorkflowFiles(
  rootRealPath,
  { maxFiles = MAX_WORKFLOW_FILES, maxFileBytes = MAX_WORKFLOW_FILE_BYTES } = {},
) {
  const canonicalRoot = fs.realpathSync(rootRealPath);
  const githubDir = path.join(canonicalRoot, ".github");
  const workflowsDir = path.join(githubDir, "workflows");

  const emptyResult = (extra = {}) => ({
    files: [],
    skippedOversized: 0,
    skippedSymlinks: 0,
    truncatedByFileCap: false,
    workflowsDirMissing: false,
    ...extra,
  });

  // Verify .github and .github/workflows exist as real non-symlink directories inside canonicalRoot
  for (const dirPath of [githubDir, workflowsDir]) {
    let lstat;
    try {
      lstat = fs.lstatSync(dirPath);
    } catch {
      return emptyResult({ workflowsDirMissing: true });
    }
    if (lstat.isSymbolicLink()) {
      return emptyResult({ skippedSymlinks: 1 });
    }
    if (!lstat.isDirectory()) {
      return emptyResult({ workflowsDirMissing: true });
    }
    let realDir;
    try {
      realDir = fs.realpathSync(dirPath);
    } catch {
      return emptyResult({ workflowsDirMissing: true });
    }
    if (!isInsideRoot(realDir, canonicalRoot)) {
      return emptyResult({ skippedSymlinks: 1 });
    }
  }

  const canonicalWorkflowsDir = fs.realpathSync(workflowsDir);
  let entries;
  try {
    entries = fs.readdirSync(canonicalWorkflowsDir, { withFileTypes: true });
  } catch {
    return emptyResult({ workflowsDirMissing: true });
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const files = [];
  let skippedOversized = 0;
  let skippedSymlinks = 0;
  let truncatedByFileCap = false;

  for (const dirent of entries) {
    const name = dirent.name;
    if (!name || name.includes("\0")) continue;
    if (dirent.isSymbolicLink()) {
      skippedSymlinks += 1;
      continue;
    }

    const fullPath = path.join(canonicalWorkflowsDir, name);
    let lstat;
    try {
      lstat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (lstat.isSymbolicLink()) {
      skippedSymlinks += 1;
      continue;
    }
    if (!lstat.isFile()) continue;
    if (!WORKFLOW_EXT_RE.test(name)) continue;

    let realFile;
    try {
      realFile = fs.realpathSync(fullPath);
    } catch {
      continue;
    }
    if (!isInsideRoot(realFile, canonicalWorkflowsDir) || !isInsideRoot(realFile, canonicalRoot)) {
      skippedSymlinks += 1;
      continue;
    }

    if (lstat.size > maxFileBytes) {
      skippedOversized += 1;
      continue;
    }

    const relPosix = path.relative(canonicalRoot, realFile).split(path.sep).join("/");
    if (
      !relPosix ||
      !relPosix.startsWith(".github/workflows/") ||
      isRemoteOrFlagInput(relPosix) ||
      hasPathTraversal(relPosix) ||
      path.isAbsolute(relPosix)
    ) {
      continue;
    }

    if (files.length >= maxFiles) {
      truncatedByFileCap = true;
      break;
    }
    files.push(relPosix);
  }

  return {
    files,
    skippedOversized,
    skippedSymlinks,
    truncatedByFileCap,
    workflowsDirMissing: false,
  };
}

export function validateCliFlags(flagArgs = []) {
  for (const rawArg of flagArgs) {
    if (typeof rawArg !== "string") continue;
    const eqIdx = rawArg.indexOf("=");
    const rawFlag = eqIdx >= 0 ? rawArg.slice(0, eqIdx) : rawArg;
    const normalized = rawFlag.startsWith("--") ? rawFlag.slice(1) : rawFlag;
    if (FORBIDDEN_CLI_FLAG_SET.has(normalized)) {
      throw new Error(`Forbidden actionlint CLI flag detected: ${rawFlag}`);
    }
  }
}

export function buildActionlintArgs(workflowPaths = []) {
  if (!Array.isArray(workflowPaths) || workflowPaths.length === 0) {
    throw new Error("actionlint requires at least one bounded repo-relative workflow path");
  }

  const flagArgs = [...BASE_ACTIONLINT_FLAGS];
  validateCliFlags(flagArgs);

  const safePaths = [];
  for (const rawPath of workflowPaths) {
    if (
      typeof rawPath !== "string" ||
      !rawPath.trim() ||
      !rawPath.startsWith(".github/workflows/") ||
      isRemoteOrFlagInput(rawPath) ||
      hasPathTraversal(rawPath) ||
      path.isAbsolute(rawPath) ||
      /^[A-Za-z]:/.test(rawPath)
    ) {
      throw new Error("Invalid workflow path for actionlint invocation");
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

function toSafeRelativeWorkflowPath(rawFile) {
  if (typeof rawFile !== "string" || !rawFile.trim()) return "(unknown)";
  let candidate = stripAnsi(rawFile).trim().replace(/\\/g, "/");
  candidate = candidate.replace(/^\.\/+/, "");
  if (
    !candidate ||
    !candidate.startsWith(".github/workflows/") ||
    isRemoteOrFlagInput(candidate) ||
    hasPathTraversal(candidate) ||
    path.isAbsolute(candidate) ||
    /^[A-Za-z]:/.test(candidate)
  ) {
    return "(unknown)";
  }
  return sanitizeShortText(candidate, 200) || "(unknown)";
}

function extractSafeFinding(rawFinding) {
  if (!rawFinding || typeof rawFinding !== "object" || Array.isArray(rawFinding)) {
    return null;
  }
  const kind =
    typeof rawFinding.kind === "string"
      ? sanitizeShortText(rawFinding.kind, 64).toLowerCase()
      : "";
  const hasMessage = typeof rawFinding.message === "string" && rawFinding.message.trim().length > 0;
  if (!kind || !hasMessage) {
    return null;
  }

  // Intentionally omit rawFinding.snippet so raw workflow source lines never appear in output.
  const filepath = toSafeRelativeWorkflowPath(rawFinding.filepath);
  const line = Number.isInteger(rawFinding.line) && rawFinding.line >= 0 ? rawFinding.line : null;
  const column = Number.isInteger(rawFinding.column) && rawFinding.column >= 0 ? rawFinding.column : null;
  const endColumn =
    Number.isInteger(rawFinding.end_column) && rawFinding.end_column >= 0 ? rawFinding.end_column : null;
  const message = sanitizeShortText(rawFinding.message, 200) || "(no message)";

  return {
    filepath,
    line,
    column,
    endColumn,
    kind,
    message,
  };
}

function formatModeLabel(mode) {
  return mode === "security"
    ? `security rules (${SECURITY_RULE_KINDS.join(", ")})`
    : "all built-in rules";
}

function formatHeaderLines({
  mode,
  targetName,
  scannedFilesCount,
  skippedOversized = 0,
  skippedSymlinks = 0,
  truncatedByFileCap = false,
}) {
  const fileNotes = [];
  if (truncatedByFileCap) fileNotes.push(`capped at ${MAX_WORKFLOW_FILES} files`);
  if (skippedOversized > 0) fileNotes.push(`${skippedOversized} oversized >512 KiB skipped`);
  if (skippedSymlinks > 0) fileNotes.push(`${skippedSymlinks} symlink/escaping path(s) skipped`);
  const suffix = fileNotes.length > 0 ? ` (${fileNotes.join("; ")})` : "";
  return [
    `actionlint Read-Only Workflow Analysis (${formatModeLabel(mode)})`,
    `Workspace: ${sanitizeShortText(targetName, 80)}`,
    `Scanned workflow files: ${scannedFilesCount}${suffix}`,
  ];
}

export function formatEmptyWorkflowsReport({
  mode,
  targetName,
  skippedOversized = 0,
  skippedSymlinks = 0,
  workflowsDirMissing = false,
}) {
  const headerLines = formatHeaderLines({
    mode,
    targetName,
    scannedFilesCount: 0,
    skippedOversized,
    skippedSymlinks,
    truncatedByFileCap: false,
  });
  const reason = workflowsDirMissing
    ? "Findings: 0 (clean — no .github/workflows directory found; actionlint not invoked)"
    : "Findings: 0 (clean — no matching workflow files in .github/workflows; actionlint not invoked)";
  return [
    {
      id: "actionlint_summary",
      type: "agentMessage",
      text: redactSecrets([...headerLines, reason].join("\n")),
    },
  ];
}

export function parseAndFormatActionlintOutput({
  stdout,
  stdoutTruncated,
  exitCode = 0,
  mode,
  targetName,
  scannedFilesCount = 0,
  skippedOversized = 0,
  skippedSymlinks = 0,
  truncatedByFileCap = false,
  maxStdoutBytes = DEFAULT_MAX_STDOUT_BYTES,
}) {
  const headerLines = formatHeaderLines({
    mode,
    targetName,
    scannedFilesCount,
    skippedOversized,
    skippedSymlinks,
    truncatedByFileCap,
  });

  if (stdoutTruncated) {
    return {
      status: "truncated",
      items: [
        {
          id: "actionlint_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (stdout truncated)",
              `Detail: actionlint JSON output exceeded the ${maxStdoutBytes}-byte capture cap and was truncated safely. Run actionlint locally in a terminal to inspect the full report.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const trimmedStdout = String(stdout || "").trim();
  if (!trimmedStdout && exitCode === 0) {
    return {
      status: "clean",
      findingsCount: 0,
      items: [
        {
          id: "actionlint_summary",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Findings: 0 (clean — no workflow issues detected)",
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
          id: "actionlint_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (malformed JSON output)",
              "Detail: actionlint did not emit a valid JSON array on stdout. Verify your actionlint CLI version (v1.7.12+) and run actionlint locally to inspect diagnostics.",
            ].join("\n"),
          ),
        },
      ],
    };
  }

  if (parsed === null && exitCode === 0) {
    return {
      status: "clean",
      findingsCount: 0,
      items: [
        {
          id: "actionlint_summary",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Findings: 0 (clean — no workflow issues detected)",
            ].join("\n"),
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
          id: "actionlint_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (schema drift)",
              "Detail: Expected a JSON array from actionlint -format '{{json .}}', but received an unexpected JSON shape.",
            ].join("\n"),
          ),
        },
      ],
    };
  }

  if (parsed.length === 0) {
    return {
      status: "clean",
      findingsCount: 0,
      items: [
        {
          id: "actionlint_summary",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Findings: 0 (clean — no workflow issues detected)",
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const allSafeFindings = [];
  let driftedEntries = 0;
  for (const item of parsed) {
    const safe = extractSafeFinding(item);
    if (!safe) {
      driftedEntries += 1;
    } else {
      allSafeFindings.push(safe);
    }
  }

  if (driftedEntries > 0 && allSafeFindings.length === 0) {
    return {
      status: "drifted",
      items: [
        {
          id: "actionlint_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (schema drift)",
              `Detail: actionlint JSON output contained ${driftedEntries} unrecognized entry(ies) missing expected kind/message fields.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const scopedFindings =
    mode === "security"
      ? allSafeFindings.filter((f) => SECURITY_RULE_KIND_SET.has(f.kind))
      : allSafeFindings;

  if (scopedFindings.length === 0) {
    const suppressedCount = allSafeFindings.length;
    return {
      status: "clean",
      findingsCount: 0,
      items: [
        {
          id: "actionlint_summary",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              `Findings: 0 (clean — no security workflow issues detected; ${suppressedCount} non-security finding(s) filtered out)`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const kindCounts = new Map();
  const fileCounts = new Map();
  for (const f of scopedFindings) {
    kindCounts.set(f.kind, (kindCounts.get(f.kind) || 0) + 1);
    fileCounts.set(f.filepath, (fileCounts.get(f.filepath) || 0) + 1);
  }

  const topKinds = [...kindCounts.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 10)
    .map(([kind, count]) => `${kind} (${count})`);

  const topFiles = [...fileCounts.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 10)
    .map(([file, count]) => `${file} (${count})`);

  const rendered = scopedFindings.slice(0, MAX_RENDERED_FINDINGS);
  const truncatedFindingsCount = scopedFindings.length - rendered.length;
  const summaryLines = [
    ...headerLines,
    `Findings: ${scopedFindings.length}${
      truncatedFindingsCount > 0
        ? ` (showing first ${MAX_RENDERED_FINDINGS}; ${truncatedFindingsCount} additional finding(s) truncated)`
        : ""
    }`,
    `Rule kinds: ${topKinds.join(", ")}`,
    `Affected workflows: ${topFiles.join(", ")}`,
  ];
  if (mode === "security" && allSafeFindings.length > scopedFindings.length) {
    summaryLines.push(
      `Filtered out non-security findings: ${allSafeFindings.length - scopedFindings.length}`,
    );
  }
  if (driftedEntries > 0) {
    summaryLines.push(`Skipped unrecognized entries: ${driftedEntries}`);
  }

  const findingLines = rendered.map((f, idx) => {
    const loc =
      f.line !== null
        ? f.column !== null
          ? f.endColumn !== null && f.endColumn !== f.column
            ? `L${f.line}:C${f.column}-C${f.endColumn}`
            : `L${f.line}:C${f.column}`
          : `L${f.line}`
        : "L?";
    return `${idx + 1}. [${f.kind}] | File: ${f.filepath} (${loc}) | ${f.message}`;
  });

  return {
    status: "findings",
    findingsCount: scopedFindings.length,
    items: [
      {
        id: "actionlint_summary",
        type: "agentMessage",
        text: redactSecrets(summaryLines.join("\n")),
      },
      {
        id: "actionlint_findings",
        type: "agentMessage",
        text: redactSecrets(findingLines.join("\n")),
      },
    ],
  };
}

export function parseActionlintVersion(stdout) {
  const text = stripAnsi(String(stdout || "")).trim();
  if (!text) return null;
  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  const match = /^(?:actionlint\s+)?v?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)$/i.exec(firstLine);
  if (match) {
    return match[1].slice(0, 80);
  }
  return null;
}

export function classifyActionlintExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the scan or run 'actionlint -version' in a terminal to verify your installation.",
    };
  }
  const text = String(stderrText || "");
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and directory permissions, then run 'actionlint -version' locally.",
    };
  }
  if (code === 127 || /\b(enoent|command\s+not\s+found)\b/i.test(text)) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that actionlint CLI is installed properly or update AGENTHUB_ACTIONLINT_BIN.",
    };
  }
  if (code === 2 || /\b(flag\s+provided\s+but\s+not\s+defined|invalid\s+option|unknown\s+flag)\b/i.test(text)) {
    return {
      category: "invalid CLI option",
      hint: "actionlint rejected a command-line option (exit code 2). Verify your actionlint CLI version is v1.7.12 or newer.",
    };
  }
  if (code === 3) {
    return {
      category: "fatal analysis error",
      hint: "actionlint encountered a fatal runtime or I/O error (exit code 3). Run 'actionlint' locally to inspect workflow files.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'actionlint -version' in a terminal to inspect local diagnostics.",
  };
}

export function formatActionlintExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyActionlintExitDiagnostics(code, signal, stderrText);
  return new Error(redactSecrets(`actionlint scan ${status} (${category}). ${hint}`));
}

export function formatActionlintSpawnError(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch actionlint CLI (permission error: ${code}). Ensure the binary is executable or update AGENTHUB_ACTIONLINT_BIN.`,
    );
  }
  if (code === "ENOENT") {
    return new Error(
      "Failed to launch actionlint CLI (missing binary: ENOENT). Verify that actionlint CLI is installed or update AGENTHUB_ACTIONLINT_BIN.",
    );
  }
  if (code === "ENOEXEC") {
    return new Error(
      "Failed to launch actionlint CLI (invalid executable: ENOEXEC). Verify that AGENTHUB_ACTIONLINT_BIN points to a runnable executable.",
    );
  }
  return new Error(
    `Failed to launch actionlint CLI (spawn error${code ? `: ${code}` : ""}). Verify that actionlint CLI is installed and AGENTHUB_ACTIONLINT_BIN points to a valid executable.`,
  );
}

export function classifyActionlintProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `actionlint CLI version probe timed out after ${timeoutMs}ms (probe timeout). Run 'actionlint -version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `actionlint CLI version probe failed (permission error: ${code}). Ensure the binary is executable or update AGENTHUB_ACTIONLINT_BIN.`;
  }
  if (code === "ENOENT") {
    return "actionlint CLI version probe failed (missing binary: ENOENT). Verify that actionlint CLI is installed or update AGENTHUB_ACTIONLINT_BIN.";
  }
  if (code === "ENOEXEC") {
    return "actionlint CLI version probe failed (invalid executable: ENOEXEC). Verify that AGENTHUB_ACTIONLINT_BIN points to a runnable executable.";
  }
  return `actionlint CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that actionlint CLI is installed and AGENTHUB_ACTIONLINT_BIN points to a valid executable.`;
}
