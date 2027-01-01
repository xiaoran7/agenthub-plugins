import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_STDOUT_BYTES = 262_144;
export const MAX_TIMEOUT_MS = 5_000;
export const DEFAULT_TIMEOUT_MS = 4_500;
export const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
export const STDERR_CAPTURE_LIMIT = 4_096;
export const MAX_RENDERED_FINDINGS = 50;

export const FORBIDDEN_CLI_FLAGS = Object.freeze([
  "format",
  "clean",
  "server",
  "--fix",
  "--fix-only",
  "--unsafe-fixes",
  "--add-noqa",
  "--watch",
  "-w",
  "--output-file",
  "-o",
  "--config",
  "-c",
  "--cache-dir",
]);

const FORBIDDEN_CLI_FLAG_SET = new Set(FORBIDDEN_CLI_FLAGS);

const BASE_RUFF_ARGS = Object.freeze([
  "check",
  "--isolated",
  "--no-fix",
  "--no-unsafe-fixes",
  "--no-cache",
  "--output-format",
  "json",
  "--color",
  "never",
]);

const VALID_SEVERITIES = new Set(["error", "warning", "info"]);
const RULE_CODE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function defaultAllowlistFile() {
  const override = (process.env.RUFF_ALLOWLIST_FILE || "").trim();
  return override || path.join(homeDir(), ".agenthub", "ruff-dirs.json");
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

export function isExecutableFile(filePath, platform = process.platform) {
  if (!isRegularFile(filePath)) return false;
  if (platform === "win32") return true;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function checkPosixExecutable(filePath, platform = process.platform) {
  if (platform === "win32") return null;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return null;
  } catch (err) {
    return err;
  }
}

function parseNpmCmdTarget(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, "utf8").slice(0, 8192);
    const patterns = [
      /"%(?:dp0%|~dp0%?)[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%_basedir%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /%(?:dp0%|~dp0%?)[\\/]?([^\s"\r\n]+\.(?:mjs|cjs|js))/i,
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

export function discoverRuffBinary(platform = process.platform) {
  const override =
    (process.env.AGENTHUB_RUFF_BINARY || "").trim() ||
    (process.env.RUFF_BINARY || "").trim();
  if (override) {
    return isRegularFile(override) ? path.resolve(override) : null;
  }

  const home = homeDir();
  const userDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".cargo", "bin"),
  ];
  const userExts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of userDirs) {
    for (const ext of userExts) {
      const candidate = path.join(dir, `ruff${ext}`);
      if (isExecutableFile(candidate, platform)) return path.resolve(candidate);
    }
  }

  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const pathExts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of pathExts) {
      const full = path.join(dir, `ruff${ext}`);
      if (isExecutableFile(full, platform)) return path.resolve(full);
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
    allId: `ruff_all_${slug}_${hash}`,
    securityId: `ruff_security_${slug}_${hash}`,
  };
}

function parseAllowlistEnvString(rawValue) {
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
  if (process.env.AGENTHUB_RUFF_ALLOWED_DIRS !== undefined) {
    return parseAllowlistEnvString(process.env.AGENTHUB_RUFF_ALLOWED_DIRS);
  }
  if (process.env.RUFF_ALLOWED_DIRS !== undefined) {
    return parseAllowlistEnvString(process.env.RUFF_ALLOWED_DIRS);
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
      title: `Ruff All: ${entry.name}`,
      model: null,
      last_activity_at_ms: entry.mtimeMs,
      resumable: false,
      status: { type: "idle" },
    });
    sessions.push({
      id: entry.securityId,
      cwd: entry.realPath,
      title: `Ruff Security: ${entry.name}`,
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
      message: "No local directories are allowlisted. Configure AGENTHUB_RUFF_ALLOWED_DIRS or ~/.agenthub/ruff-dirs.json.",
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
      throw { code: -32602, message: "Directory is not in the explicit Ruff allowlist" };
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
    throw { code: -32602, message: "Unknown or unselected Ruff scan sessionId" };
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

function isInsideRoot(candidatePath, rootRealPath) {
  if (candidatePath === rootRealPath) return true;
  const prefix = rootRealPath.endsWith(path.sep) ? rootRealPath : `${rootRealPath}${path.sep}`;
  return candidatePath.startsWith(prefix);
}

export function assertSafeRuffArgs(args) {
  if (!Array.isArray(args) || args.length === 0 || args[0] !== "check") {
    throw new Error("Ruff invocation must use the read-only 'check' subcommand");
  }
  const sepIndex = args.indexOf("--");
  const flagSlice = sepIndex >= 0 ? args.slice(0, sepIndex) : args;
  for (const arg of flagSlice) {
    const token = String(arg || "");
    const flagName = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (FORBIDDEN_CLI_FLAG_SET.has(flagName)) {
      throw new Error(`Forbidden Ruff CLI flag or subcommand detected: ${flagName}`);
    }
  }
}

export function buildRuffArgs(mode, target = ".") {
  if (mode !== "all" && mode !== "security") {
    throw new Error(`Unsupported Ruff scan mode: ${String(mode)}`);
  }
  const safeTarget = String(target || "").trim();
  if (
    !safeTarget ||
    (safeTarget !== "." &&
      (isRemoteOrFlagInput(safeTarget) ||
        hasPathTraversal(safeTarget) ||
        path.isAbsolute(safeTarget) ||
        /^[A-Za-z]:/.test(safeTarget)))
  ) {
    throw new Error("Invalid target path for Ruff invocation");
  }

  const flagArgs = mode === "security" ? [...BASE_RUFF_ARGS, "--select", "S"] : [...BASE_RUFF_ARGS];
  const fullArgs = [...flagArgs, "--", safeTarget];
  assertSafeRuffArgs(fullArgs);
  return fullArgs;
}

function sanitizeShortText(value, maxLen = 200) {
  if (typeof value !== "string") return "";
  return redactSecrets(stripAnsi(value))
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function toSafeRelativeFindingFile(rawFile, rootRealPath = "") {
  if (typeof rawFile !== "string" || !rawFile.trim()) return "(unknown)";
  const stripped = stripAnsi(rawFile).trim();
  if (!stripped || stripped.includes("\0") || isRemoteOrFlagInput(stripped)) {
    return "(unknown)";
  }

  if (rootRealPath) {
    const canonicalRoot = path.resolve(rootRealPath);
    const isAbs = path.isAbsolute(stripped) || /^[A-Za-z]:[\\/]/.test(stripped);
    if (!isAbs && hasPathTraversal(stripped)) {
      return "(unknown)";
    }
    const candidateFull = isAbs ? path.resolve(stripped) : path.resolve(canonicalRoot, stripped);
    if (!isInsideRoot(candidateFull, canonicalRoot)) {
      return "(unknown)";
    }
    try {
      if (fs.existsSync(candidateFull)) {
        const realFile = fs.realpathSync(candidateFull);
        if (!isInsideRoot(realFile, canonicalRoot)) {
          return "(unknown)";
        }
      }
    } catch {
      return "(unknown)";
    }
    const rel = path.relative(canonicalRoot, candidateFull).split(path.sep).join("/");
    if (!rel || rel === "." || hasPathTraversal(rel) || path.isAbsolute(rel)) {
      return "(unknown)";
    }
    return sanitizeShortText(rel, 200) || "(unknown)";
  }

  let candidate = stripped.replace(/\\/g, "/").replace(/^\.\/+/, "");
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

function extractSafeFinding(rawFinding, rootRealPath) {
  if (!rawFinding || typeof rawFinding !== "object" || Array.isArray(rawFinding)) {
    return null;
  }

  // Intentionally never read or retain rawFinding.fix / rawFinding.fix.edits
  const rawCode = typeof rawFinding.code === "string" ? rawFinding.code.trim() : "";
  const rawName = typeof rawFinding.name === "string" ? rawFinding.name.trim() : "";
  let code = null;
  if (rawCode && RULE_CODE_RE.test(rawCode)) {
    code = rawCode.toUpperCase();
  } else if (rawFinding.code === null && rawName && RULE_CODE_RE.test(rawName)) {
    code = rawName;
  }

  const hasMessage = typeof rawFinding.message === "string" && rawFinding.message.trim().length > 0;
  if (!code || !hasMessage) {
    return null;
  }

  const rawSeverity = typeof rawFinding.severity === "string" ? rawFinding.severity.trim().toLowerCase() : "";
  const severity = VALID_SEVERITIES.has(rawSeverity)
    ? rawSeverity
    : rawFinding.code === null
      ? "error"
      : "warning";

  const file = toSafeRelativeFindingFile(rawFinding.filename, rootRealPath);
  const loc = rawFinding.location && typeof rawFinding.location === "object" ? rawFinding.location : null;
  const line = loc && Number.isInteger(loc.row) && loc.row >= 0 ? loc.row : null;
  const column = loc && Number.isInteger(loc.column) && loc.column >= 0 ? loc.column : null;
  const message = sanitizeShortText(rawFinding.message, 200) || "(no message)";

  return {
    file,
    line,
    column,
    severity,
    code,
    message,
  };
}

function formatModeLabel(mode) {
  return mode === "security" ? "security audit (--select S)" : "default lint rules";
}

function formatHeaderLines({ mode, targetName }) {
  return [
    `Ruff Read-Only Python Analysis (${formatModeLabel(mode)})`,
    `Workspace: ${sanitizeShortText(targetName, 80)}`,
  ];
}

export function parseAndFormatRuffOutput({
  stdout,
  stdoutTruncated,
  mode,
  targetName,
  rootRealPath = "",
  maxStdoutBytes = DEFAULT_MAX_STDOUT_BYTES,
}) {
  const headerLines = formatHeaderLines({ mode, targetName });

  if (stdoutTruncated) {
    return {
      status: "truncated",
      items: [
        {
          id: "ruff_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (stdout truncated)",
              `Detail: Ruff JSON output exceeded the ${maxStdoutBytes}-byte capture cap and was truncated safely. Run ruff check locally in a terminal to inspect the full report.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const trimmedStdout = String(stdout || "").trim();
  if (!trimmedStdout) {
    return {
      status: "malformed",
      items: [
        {
          id: "ruff_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (empty stdout / format drift)",
              "Detail: Ruff emitted empty stdout instead of a JSON array. Verify your Ruff CLI version (0.17.8+) and run ruff check locally to inspect diagnostics.",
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
          id: "ruff_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (malformed JSON / format drift)",
              "Detail: Ruff did not emit a valid JSON array on stdout. Verify your Ruff CLI version (0.17.8+) and run ruff check locally to inspect diagnostics.",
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
          id: "ruff_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (schema drift)",
              "Detail: Expected a JSON array of findings from Ruff, but received an unexpected JSON shape.",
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
          id: "ruff_summary",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Findings: 0 (clean — no Python issues detected)",
              "Severity breakdown: error=0, warning=0, info=0",
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const safeFindings = [];
  let driftedEntries = 0;
  for (const item of parsed) {
    const safe = extractSafeFinding(item, rootRealPath);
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
          id: "ruff_diagnostic",
          type: "agentMessage",
          text: redactSecrets(
            [
              ...headerLines,
              "Status: diagnostic (schema drift)",
              `Detail: Ruff JSON array contained ${driftedEntries} unrecognized entry(ies) missing expected code/message fields.`,
            ].join("\n"),
          ),
        },
      ],
    };
  }

  const severityCounts = { error: 0, warning: 0, info: 0 };
  const ruleCounts = new Map();
  for (const f of safeFindings) {
    severityCounts[f.severity] = (severityCounts[f.severity] || 0) + 1;
    ruleCounts.set(f.code, (ruleCounts.get(f.code) || 0) + 1);
  }

  const topRules = [...ruleCounts.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 10)
    .map(([code, count]) => `${code} (${count})`);

  const rendered = safeFindings.slice(0, MAX_RENDERED_FINDINGS);
  const summaryLines = [
    ...headerLines,
    `Findings: ${safeFindings.length}${safeFindings.length > MAX_RENDERED_FINDINGS ? ` (showing first ${MAX_RENDERED_FINDINGS})` : ""}`,
    `Severity breakdown: error=${severityCounts.error}, warning=${severityCounts.warning}, info=${severityCounts.info}`,
    `Top rules: ${topRules.join(", ")}`,
  ];
  if (driftedEntries > 0) {
    summaryLines.push(`Skipped unrecognized entries: ${driftedEntries}`);
  }

  const findingLines = rendered.map((f, idx) => {
    const loc = f.line !== null ? (f.column !== null ? `L${f.line}:C${f.column}` : `L${f.line}`) : "L?";
    return `${idx + 1}. [${f.severity.toUpperCase()}] ${f.code} | File: ${f.file} (${loc}) | ${f.message}`;
  });

  return {
    status: "findings",
    findingsCount: safeFindings.length,
    items: [
      {
        id: "ruff_summary",
        type: "agentMessage",
        text: redactSecrets(summaryLines.join("\n")),
      },
      {
        id: "ruff_findings",
        type: "agentMessage",
        text: redactSecrets(findingLines.join("\n")),
      },
    ],
  };
}

export function parseRuffVersion(stdout) {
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

export function classifyRuffExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the scan or run 'ruff --version' in a terminal to verify your installation.",
    };
  }
  const text = String(stderrText || "");
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and directory permissions, then run 'ruff --version' locally.",
    };
  }
  if (code === 127 || /\b(enoent|command\s+not\s+found)\b/i.test(text)) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Ruff CLI is installed properly or update AGENTHUB_RUFF_BINARY / RUFF_BINARY.",
    };
  }
  if (/\b(unexpected\s+argument|unknown\s+option|unrecognized\s+option|invalid\s+value)\b/i.test(text)) {
    return {
      category: "unsupported CLI version or option error",
      hint: "Verify your Ruff CLI version is 0.17.8 or newer and supports --isolated, --no-fix, --no-cache, and --output-format json.",
    };
  }
  if (code === 2) {
    return {
      category: "fatal or configuration error",
      hint: "Ruff exited with code 2 (fatal error or invalid arguments/environment). Run 'ruff check --isolated .' locally to inspect diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'ruff --version' in a terminal to inspect local diagnostics.",
  };
}

export function formatRuffExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyRuffExitDiagnostics(code, signal, stderrText);
  return new Error(redactSecrets(`Ruff scan ${status} (${category}). ${hint}`));
}

export function formatRuffSpawnError(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch Ruff CLI (permission error: ${code}). Ensure the binary is executable or update AGENTHUB_RUFF_BINARY / RUFF_BINARY.`,
    );
  }
  if (code === "ENOENT") {
    return new Error(
      "Failed to launch Ruff CLI (missing binary: ENOENT). Verify that Ruff CLI is installed or update AGENTHUB_RUFF_BINARY / RUFF_BINARY.",
    );
  }
  if (code === "ENOEXEC") {
    return new Error(
      "Failed to launch Ruff CLI (invalid executable: ENOEXEC). Verify that AGENTHUB_RUFF_BINARY / RUFF_BINARY points to a runnable executable.",
    );
  }
  return new Error(
    `Failed to launch Ruff CLI (spawn error${code ? `: ${code}` : ""}). Verify that Ruff CLI is installed and points to a valid executable.`,
  );
}

export function classifyRuffProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `Ruff CLI version probe timed out after ${timeoutMs}ms (probe timeout). Run 'ruff --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Ruff CLI version probe failed (permission error: ${code}). Ensure the binary is executable or update AGENTHUB_RUFF_BINARY / RUFF_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Ruff CLI version probe failed (missing binary: ENOENT). Verify that Ruff CLI is installed or update AGENTHUB_RUFF_BINARY / RUFF_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Ruff CLI version probe failed (invalid executable: ENOEXEC). Verify that AGENTHUB_RUFF_BINARY / RUFF_BINARY points to a runnable executable.";
  }
  return `Ruff CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Ruff CLI is installed and points to a valid executable.`;
}
