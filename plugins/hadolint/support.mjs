import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_STDOUT_BYTES = 262_144;
export const MAX_TIMEOUT_MS = 5_000;
export const DEFAULT_TIMEOUT_MS = 4_500;
export const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
export const STDERR_CAPTURE_LIMIT = 4_096;
export const MAX_DOCKERFILE_FILES = 100;
export const MAX_DOCKERFILE_BYTES = 512 * 1024;
export const MAX_DISCOVERY_DEPTH = 6;
export const MAX_RENDERED_FINDINGS = 50;

export const FORBIDDEN_CLI_FLAGS = Object.freeze([
  "-o",
  "--output",
  "-c",
  "--config",
]);

const BASE_HADOLINT_FLAGS = Object.freeze([
  "--format",
  "json",
  "--no-color",
  "--no-fail",
]);

const EXCLUDED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
  "__pycache__",
]);

const DOCKERFILE_NAME_RE = /^(?:Dockerfile(?:\..+)?|.+\.dockerfile)$/i;
const VALID_LEVELS = new Set(["error", "warning", "info", "style", "ignore"]);
const WARNING_AND_ABOVE_LEVELS = new Set(["error", "warning"]);
const RULE_CODE_RE = /^[A-Za-z]{2,8}\d{1,6}$/;
const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function defaultAllowlistFile() {
  const override = (process.env.HADOLINT_ALLOWLIST_FILE || "").trim();
  return override || path.join(homeDir(), ".agenthub", "hadolint-dirs.json");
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

export function discoverHadolintBinary() {
  const override = (process.env.HADOLINT_BINARY || "").trim();
  if (override) {
    return isRegularFile(override) ? path.resolve(override) : null;
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "hadolint"),
    path.join(home, ".local", "bin", "hadolint.exe"),
    path.join(home, ".local", "bin", "hadolint.cmd"),
    path.join(home, ".local", "bin", "hadolint.bat"),
  ];
  for (const c of candidates) {
    if (isRegularFile(c)) return path.resolve(c);
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `hadolint${ext}`);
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
    /(\bhttps?:\/\/)([^\s:@/]+:[^\s@/]+)@/gi,
    /(\b(?:api[_-]?key|secret|token|password|passwd|private[_-]?key|auth[_-]?token)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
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
    allId: `hadolint_all_${slug}_${hash}`,
    warningsId: `hadolint_warnings_${slug}_${hash}`,
  };
}

function parseRawAllowlistEntries() {
  if (process.env.HADOLINT_ALLOWED_DIRS !== undefined) {
    const raw = process.env.HADOLINT_ALLOWED_DIRS.trim();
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
      const { allId, warningsId } = directoryScanIds(realPath);
      out.push({
        allId,
        warningsId,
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
      title: `Hadolint All: ${entry.name}`,
      model: null,
      last_activity_at_ms: entry.mtimeMs,
      resumable: false,
      status: { type: "idle" },
    });
    sessions.push({
      id: entry.warningsId,
      cwd: entry.realPath,
      title: `Hadolint Warnings: ${entry.name}`,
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
  if (rawMode && rawMode !== "all" && rawMode !== "warnings") {
    throw { code: -32602, message: "Invalid mode: only 'all' and 'warnings' scan modes are supported" };
  }

  const allowed = loadAllowlistedDirectories();
  if (allowed.length === 0) {
    throw {
      code: -32602,
      message: "No local directories are allowlisted. Configure HADOLINT_ALLOWED_DIRS or ~/.agenthub/hadolint-dirs.json.",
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
      throw { code: -32602, message: "Directory is not in the explicit Hadolint allowlist" };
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
      if (rawSessionId === entry.warningsId) {
        if (rawMode && rawMode !== "warnings") {
          throw { code: -32602, message: "Mode does not match the requested scan session" };
        }
        if (matchedDir && matchedDir.realPath !== entry.realPath) {
          throw { code: -32602, message: "sessionId does not match the requested allowlisted directory" };
        }
        return { id: entry.warningsId, mode: "warnings", realPath: entry.realPath, name: entry.name };
      }
    }
    throw { code: -32602, message: "Unknown or unselected Hadolint scan sessionId" };
  }

  if (!matchedDir) {
    throw { code: -32602, message: "sessionId or cwd is required" };
  }

  const effectiveMode = rawMode || "all";
  if (effectiveMode === "warnings") {
    return { id: matchedDir.warningsId, mode: "warnings", realPath: matchedDir.realPath, name: matchedDir.name };
  }
  return { id: matchedDir.allId, mode: "all", realPath: matchedDir.realPath, name: matchedDir.name };
}

function isInsideRoot(candidateRealPath, rootRealPath) {
  if (candidateRealPath === rootRealPath) return true;
  const prefix = rootRealPath.endsWith(path.sep) ? rootRealPath : `${rootRealPath}${path.sep}`;
  return candidateRealPath.startsWith(prefix);
}

export function isDockerfileName(name) {
  return typeof name === "string" && DOCKERFILE_NAME_RE.test(name);
}

export function discoverDockerfiles(
  rootRealPath,
  {
    maxFiles = MAX_DOCKERFILE_FILES,
    maxFileBytes = MAX_DOCKERFILE_BYTES,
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
      if (!isDockerfileName(name)) continue;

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

export function buildHadolintArgs(mode, dockerfilePaths = []) {
  if (mode !== "all" && mode !== "warnings") {
    throw new Error(`Unsupported Hadolint scan mode: ${String(mode)}`);
  }
  if (!Array.isArray(dockerfilePaths) || dockerfilePaths.length === 0) {
    throw new Error("Hadolint requires at least one bounded repo-relative Dockerfile path");
  }

  const flagArgs = [...BASE_HADOLINT_FLAGS];

  for (const arg of flagArgs) {
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (FORBIDDEN_CLI_FLAGS.includes(flagName)) {
      throw new Error(`Forbidden Hadolint CLI flag detected: ${flagName}`);
    }
  }

  const safePaths = [];
  for (const rawPath of dockerfilePaths) {
    if (
      typeof rawPath !== "string" ||
      !rawPath.trim() ||
      isRemoteOrFlagInput(rawPath) ||
      hasPathTraversal(rawPath) ||
      path.isAbsolute(rawPath) ||
      /^[A-Za-z]:/.test(rawPath)
    ) {
      throw new Error("Invalid Dockerfile path for Hadolint invocation");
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

function extractSafeFinding(rawFinding) {
  if (!rawFinding || typeof rawFinding !== "object" || Array.isArray(rawFinding)) {
    return null;
  }
  const level = typeof rawFinding.level === "string" ? rawFinding.level.trim().toLowerCase() : "";
  const rawCode = typeof rawFinding.code === "string" ? rawFinding.code.trim() : "";
  const code = RULE_CODE_RE.test(rawCode) ? rawCode.toUpperCase() : null;
  const hasMessage = typeof rawFinding.message === "string" && rawFinding.message.trim().length > 0;
  if (!VALID_LEVELS.has(level) || !code || !hasMessage) {
    return null;
  }

  const file = toSafeRelativeFindingFile(rawFinding.file);
  const line = Number.isInteger(rawFinding.line) && rawFinding.line >= 0 ? rawFinding.line : null;
  const column = Number.isInteger(rawFinding.column) && rawFinding.column >= 0 ? rawFinding.column : null;
  const message = sanitizeShortText(rawFinding.message, 200) || "(no message)";

  return {
    file,
    line,
    column,
    level,
    code,
    message,
  };
}

function formatModeLabel(mode) {
  return mode === "warnings" ? "warnings & errors only" : "all rules (DL* & SC*)";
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
  if (truncatedByFileCap) fileNotes.push(`capped at ${MAX_DOCKERFILE_FILES} files`);
  if (skippedOversized > 0) fileNotes.push(`${skippedOversized} oversized >512 KiB skipped`);
  if (skippedByDepth > 0) fileNotes.push(`${skippedByDepth} dirs skipped beyond depth ${MAX_DISCOVERY_DEPTH}`);
  const suffix = fileNotes.length > 0 ? ` (${fileNotes.join("; ")})` : "";
  return [
    `Hadolint Read-Only Dockerfile Analysis (${formatModeLabel(mode)})`,
    `Workspace: ${sanitizeShortText(targetName, 80)}`,
    `Scanned files: ${scannedFilesCount}${suffix}`,
  ];
}

export function formatEmptyDockerfilesReport({ mode, targetName, skippedOversized = 0, skippedByDepth = 0 }) {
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
      id: "hadolint_summary",
      type: "agentMessage",
      text: redactSecrets(
        [
          ...headerLines,
          "Findings: 0 (clean — no matching Dockerfiles found; hadolint not invoked)",
          "Severity breakdown: error=0, warning=0, info=0, style=0",
        ].join("\n"),
      ),
    },
  ];
}

export function parseAndFormatHadolintOutput({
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
          id: "hadolint_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (stdout truncated)",
              `Detail: Hadolint JSON output exceeded the ${maxStdoutBytes}-byte capture cap and was truncated safely. Run hadolint locally in a terminal to inspect the full report.`,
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
          id: "hadolint_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (malformed JSON output)",
              "Detail: Hadolint did not emit a valid JSON array on stdout. Verify your Hadolint CLI version (v2.20.0+) and run hadolint locally to inspect diagnostics.",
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
          id: "hadolint_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (schema drift)",
              "Detail: Expected a JSON array of findings from Hadolint, but received an unexpected JSON shape.",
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
          id: "hadolint_summary",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Findings: 0 (clean — no Dockerfile issues detected)",
              "Severity breakdown: error=0, warning=0, info=0, style=0",
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const safeFindings = [];
  let driftedEntries = 0;
  for (const item of parsed) {
    const safe = extractSafeFinding(item);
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
          id: "hadolint_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (schema drift)",
              `Detail: Hadolint JSON array contained ${driftedEntries} unrecognized entry(ies) missing expected level/code/message fields.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const filteredFindings =
    mode === "warnings"
      ? safeFindings.filter((f) => WARNING_AND_ABOVE_LEVELS.has(f.level))
      : safeFindings;

  if (filteredFindings.length === 0) {
    const filteredOutCount = safeFindings.length;
    return {
      status: "clean",
      findingsCount: 0,
      items: [
        {
          id: "hadolint_summary",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              `Findings: 0 (clean — no error or warning issues detected; ${filteredOutCount} lower-severity finding(s) filtered out)`,
              "Severity breakdown: error=0, warning=0, info=0, style=0",
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const severityCounts = { error: 0, warning: 0, info: 0, style: 0, ignore: 0 };
  const ruleCounts = new Map();
  for (const f of filteredFindings) {
    severityCounts[f.level] = (severityCounts[f.level] || 0) + 1;
    ruleCounts.set(f.code, (ruleCounts.get(f.code) || 0) + 1);
  }

  const topRules = [...ruleCounts.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 10)
    .map(([code, count]) => `${code} (${count})`);

  const rendered = filteredFindings.slice(0, MAX_RENDERED_FINDINGS);
  const severityBreakdown =
    severityCounts.ignore > 0
      ? `error=${severityCounts.error}, warning=${severityCounts.warning}, info=${severityCounts.info}, style=${severityCounts.style}, ignore=${severityCounts.ignore}`
      : `error=${severityCounts.error}, warning=${severityCounts.warning}, info=${severityCounts.info}, style=${severityCounts.style}`;
  const summaryLines = [
    ...headerLines,
    `Findings: ${filteredFindings.length}${filteredFindings.length > MAX_RENDERED_FINDINGS ? ` (showing first ${MAX_RENDERED_FINDINGS})` : ""}`,
    `Severity breakdown: ${severityBreakdown}`,
    `Top rules: ${topRules.join(", ")}`,
  ];
  if (mode === "warnings" && safeFindings.length > filteredFindings.length) {
    summaryLines.push(
      `Filtered lower-severity findings: ${safeFindings.length - filteredFindings.length}`,
    );
  }
  if (driftedEntries > 0) {
    summaryLines.push(`Skipped unrecognized entries: ${driftedEntries}`);
  }

  const findingLines = rendered.map((f, idx) => {
    const loc = f.line !== null ? (f.column !== null ? `L${f.line}:C${f.column}` : `L${f.line}`) : "L?";
    return `${idx + 1}. [${f.level.toUpperCase()}] ${f.code} | File: ${f.file} (${loc}) | ${f.message}`;
  });

  return {
    status: "findings",
    findingsCount: filteredFindings.length,
    items: [
      {
        id: "hadolint_summary",
        type: "agentMessage",
        text: redactSecrets(summaryLines.join("\n")),
      },
      {
        id: "hadolint_findings",
        type: "agentMessage",
        text: redactSecrets(findingLines.join("\n")),
      },
    ],
  };
}

export function parseHadolintVersion(stdout) {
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

export function classifyHadolintExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the scan or run 'hadolint --version' in a terminal to verify your installation.",
    };
  }
  const text = String(stderrText || "");
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and directory permissions, then run 'hadolint --version' locally.",
    };
  }
  if (code === 127 || /\b(enoent|command\s+not\s+found)\b/i.test(text)) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Hadolint CLI is installed properly or update HADOLINT_BINARY.",
    };
  }
  if (/\b(invalid\s+option|unrecognized\s+option|unknown\s+option|unknown\s+flag)\b/i.test(text)) {
    return {
      category: "unsupported CLI version or option error",
      hint: "Verify your Hadolint CLI version is v2.20.0 or newer and supports --format json, --no-color, and --no-fail.",
    };
  }
  if (
    code === 1 &&
    /(?:\.hadolint\.ya?ml|yaml|config|aeson|parse\s+error|invalid\s+configuration|decode)/i.test(text)
  ) {
    return {
      category: "configuration error (.hadolint.yaml)",
      hint: "A .hadolint.yaml configuration file appears invalid or failed to parse. Validate it locally with 'hadolint --no-fail Dockerfile'.",
    };
  }
  if (code === 1) {
    return {
      category: "configuration or runtime error",
      hint: "Hadolint exited with code 1 despite --no-fail, which typically indicates an invalid .hadolint.yaml config or unreadable Dockerfile. Run 'hadolint --no-fail Dockerfile' locally to inspect.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'hadolint --version' in a terminal to inspect local diagnostics.",
  };
}

export function formatHadolintExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyHadolintExitDiagnostics(code, signal, stderrText);
  return new Error(redactSecrets(`Hadolint scan ${status} (${category}). ${hint}`));
}

export function formatHadolintSpawnError(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch Hadolint CLI (permission error: ${code}). Ensure the binary is executable or update HADOLINT_BINARY.`,
    );
  }
  if (code === "ENOENT") {
    return new Error(
      "Failed to launch Hadolint CLI (missing binary: ENOENT). Verify that Hadolint CLI is installed or update HADOLINT_BINARY.",
    );
  }
  if (code === "ENOEXEC") {
    return new Error(
      "Failed to launch Hadolint CLI (invalid executable: ENOEXEC). Verify that HADOLINT_BINARY points to a runnable executable.",
    );
  }
  return new Error(
    `Failed to launch Hadolint CLI (spawn error${code ? `: ${code}` : ""}). Verify that Hadolint CLI is installed and HADOLINT_BINARY points to a valid executable.`,
  );
}

export function classifyHadolintProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `Hadolint CLI version probe timed out after ${timeoutMs}ms (probe timeout). Run 'hadolint --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Hadolint CLI version probe failed (permission error: ${code}). Ensure the binary is executable or update HADOLINT_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Hadolint CLI version probe failed (missing binary: ENOENT). Verify that Hadolint CLI is installed or update HADOLINT_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Hadolint CLI version probe failed (invalid executable: ENOEXEC). Verify that HADOLINT_BINARY points to a runnable executable.";
  }
  return `Hadolint CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Hadolint CLI is installed and HADOLINT_BINARY points to a valid executable.`;
}
