import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_TOP_FILES_LEN = 10;
export const ALLOWLIST_SETUP_HINT =
  "Configure REPOMIX_ALLOWED_DIRS or ~/.agenthub/repomix-dirs.json with one or more canonical absolute directory paths.";
const MAX_REJECTED_DIAGNOSTIC_ENTRIES = 20;

export const DEFAULT_SENSITIVE_IGNORE_PATTERNS = Object.freeze([
  ".env*",
  "*.pem",
  "*.key",
  "*id_rsa*",
  "*.p12",
  "*.pfx",
]);

export const FORBIDDEN_CLI_FLAGS = Object.freeze([
  "--no-gitignore",
  "--no-dot-ignore",
  "--no-default-patterns",
  "--no-security-check",
  "--remote",
  "--copy",
  "--watch",
]);

export const LEGACY_REPOPACK_FILES = Object.freeze([
  "repopack.config.json",
  ".repopackignore",
  "repopack-instruction.md",
  "repopack-output.txt",
  "repopack-output.xml",
  "repopack-output.md",
]);

const PREFLIGHT_SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_PREFLIGHT_FILES = 10_000;

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function defaultAllowlistFile() {
  const override = (process.env.REPOMIX_ALLOWLIST_FILE || "").trim();
  return override || path.join(homeDir(), ".agenthub", "repomix-dirs.json");
}

function parsePositiveInt(raw, fallback, maxAllowed = Number.MAX_SAFE_INTEGER) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, maxAllowed);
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

export function discoverRepomixBinary() {
  const override = (process.env.REPOMIX_BINARY || "").trim();
  if (override) {
    return fs.existsSync(override) && fs.statSync(override).isFile() ? override : null;
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "repomix"),
    path.join(home, ".local", "bin", "repomix.exe"),
    path.join(home, ".local", "bin", "repomix.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "repomix.cmd"),
    path.join(home, ".npm-global", "bin", "repomix"),
    path.join(home, ".volta", "bin", "repomix"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `repomix${ext}`);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    }
  }
  return null;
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
    text = text.replace(re, (match, prefix) => typeof prefix === "string" ? `${prefix}[REDACTED]` : "[REDACTED]");
  }
  return text;
}

function isRemoteOrFlagInput(value) {
  if (typeof value !== "string") return true;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\0")) return true;
  if (trimmed.startsWith("-") || /^[\\/]{2}/.test(trimmed)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return true;
  if (/^git@[^:\s]+:/i.test(trimmed)) return true;
  if (/^--remote(?:\s|=|$)/i.test(trimmed)) return true;
  if (/(?:^|\s)--remote(?:\s|=|$)/i.test(trimmed)) return true;
  return false;
}

function hasPathTraversal(value) {
  if (typeof value !== "string") return true;
  return /(^|[\\/])\.\.([\\/]|$)/.test(value);
}

function isAbsoluteLocalPath(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return path.isAbsolute(trimmed);
}

function isContainedOrEqual(parentDir, targetPath) {
  if (parentDir === targetPath) return true;
  const prefix = parentDir.endsWith(path.sep) ? parentDir : `${parentDir}${path.sep}`;
  return targetPath.startsWith(prefix);
}

function directorySessionId(realPath) {
  const hash = crypto.createHash("sha256").update(realPath).digest("hex").slice(0, 12);
  const base = path
    .basename(realPath)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return base ? `repomix_${base}_${hash}` : `repomix_${hash}`;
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
  if (process.env.REPOMIX_ALLOWED_DIRS !== undefined) {
    const raw = process.env.REPOMIX_ALLOWED_DIRS.trim();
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
          parseError: "Invalid JSON structure in REPOMIX_ALLOWED_DIRS: expected a JSON array of absolute directory paths.",
        };
      } catch {
        return {
          source: "env",
          entries: [],
          parseError: "Malformed JSON in REPOMIX_ALLOWED_DIRS: expected a JSON array of absolute directory paths.",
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
    directories.push({
      id: directorySessionId(realPath),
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

function resolveTargetDirectory(params) {
  if (params?.remote !== undefined || params?.url !== undefined) {
    throw { code: -32602, message: "Remote repositories are not allowed; only local allowlisted directories are supported" };
  }

  const rawSessionId = typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
  const rawCwd = typeof params?.cwd === "string" ? params.cwd.trim() : "";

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

  const allowed = loadAllowlistedDirectories();
  if (allowed.length === 0) {
    throw {
      code: -32602,
      message: `No local directories are allowlisted. ${ALLOWLIST_SETUP_HINT}`,
    };
  }

  if (rawCwd) {
    const resolvedCwd = path.resolve(rawCwd);
    let lstat;
    try {
      lstat = fs.lstatSync(resolvedCwd);
    } catch {
      throw { code: -32602, message: `Directory does not exist: ${rawCwd}` };
    }
    if (lstat.isSymbolicLink()) {
      throw { code: -32602, message: "Symlink directory targets are rejected; specify the canonical allowlisted directory" };
    }
    let realCwd;
    try {
      realCwd = fs.realpathSync(resolvedCwd);
    } catch {
      throw { code: -32602, message: `Unable to canonicalize directory: ${rawCwd}` };
    }
    const matched = allowed.find((entry) => entry.realPath === realCwd);
    if (!matched) {
      throw { code: -32602, message: `Directory is not in the explicit Repomix allowlist: ${realCwd}` };
    }
    if (rawSessionId && rawSessionId !== matched.id) {
      throw { code: -32602, message: `sessionId ${rawSessionId} does not match allowlisted directory ${matched.id}` };
    }
    return matched;
  }

  if (!rawSessionId) {
    throw { code: -32602, message: "sessionId or cwd is required" };
  }

  const matched = allowed.find((entry) => entry.id === rawSessionId);
  if (!matched) {
    throw { code: -32602, message: `Unknown or unselected Repomix directory sessionId: ${rawSessionId}` };
  }
  return matched;
}

function collectIgnorePatterns() {
  const seen = new Set();
  const patterns = [];
  const add = (pattern) => {
    const clean = String(pattern || "").trim();
    if (!clean || clean.includes("\0") || /[\r\n]/.test(clean) || clean.startsWith("-")) {
      return;
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      patterns.push(clean);
    }
  };
  for (const p of DEFAULT_SENSITIVE_IGNORE_PATTERNS) add(p);
  const extraRaw = (process.env.REPOMIX_EXTRA_IGNORE || "").trim();
  if (extraRaw) {
    for (const part of extraRaw.split(",")) add(part);
  }
  return patterns;
}

function globToRegExp(glob) {
  let out = "^";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out, "i");
}

function matchesAnyPattern(relPosixPath, baseName, compiledPatterns) {
  for (const { hasSlash, re } of compiledPatterns) {
    if (hasSlash) {
      if (re.test(relPosixPath)) return true;
    } else if (re.test(baseName) || re.test(relPosixPath)) {
      return true;
    }
  }
  return false;
}

function compilePatterns(patterns) {
  return patterns.map((raw) => ({
    raw,
    hasSlash: raw.includes("/"),
    re: globToRegExp(raw),
  }));
}

function preflightDirectory(rootRealPath, { maxFileBytes, ignorePatterns }) {
  const sensitiveCompiled = compilePatterns(DEFAULT_SENSITIVE_IGNORE_PATTERNS);
  const allIgnoreCompiled = compilePatterns(ignorePatterns);
  const excludedSensitiveFiles = [];
  const symlinkEscapes = [];
  const oversizedFiles = [];
  let excludedByIgnoreCount = 0;
  let includedFiles = 0;
  let totalBytes = 0;
  let scannedFiles = 0;

  function walk(currentDir, relPrefix) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (scannedFiles >= MAX_PREFLIGHT_FILES) return;
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isSymbolicLink()) {
        try {
          const targetReal = fs.realpathSync(fullPath);
          if (!isContainedOrEqual(rootRealPath, targetReal)) {
            symlinkEscapes.push(relPosix);
          }
        } catch {
          symlinkEscapes.push(relPosix);
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (PREFLIGHT_SKIP_DIRS.has(entry.name)) continue;
        if (matchesAnyPattern(relPosix, entry.name, allIgnoreCompiled)) {
          excludedByIgnoreCount += 1;
          continue;
        }
        walk(fullPath, relPosix);
        continue;
      }

      if (!entry.isFile()) continue;
      scannedFiles += 1;

      if (matchesAnyPattern(relPosix, entry.name, sensitiveCompiled)) {
        excludedSensitiveFiles.push(relPosix);
        excludedByIgnoreCount += 1;
        continue;
      }
      if (matchesAnyPattern(relPosix, entry.name, allIgnoreCompiled)) {
        excludedByIgnoreCount += 1;
        continue;
      }

      let size = 0;
      try {
        size = fs.statSync(fullPath).size;
      } catch {
        continue;
      }
      includedFiles += 1;
      totalBytes += size;
      if (size > maxFileBytes) {
        oversizedFiles.push({ path: relPosix, size });
      }
    }
  }

  walk(rootRealPath, "");
  return {
    includedFiles,
    totalBytes,
    excludedSensitiveFiles,
    excludedByIgnoreCount,
    symlinkEscapes,
    oversizedFiles,
  };
}

export function detectLegacyRepopackFiles(rootRealPath) {
  const found = [];
  for (const name of LEGACY_REPOPACK_FILES) {
    try {
      fs.lstatSync(path.join(rootRealPath, name));
      found.push(name);
    } catch {
      // not present
    }
  }
  return found;
}

export function buildIsolatedRepomixConfig({
  outputPath,
  ignorePatterns,
  tokenBudget,
  maxFileBytes,
  topFilesLen = DEFAULT_TOP_FILES_LEN,
}) {
  if (typeof outputPath !== "string" || !outputPath.trim() || /[\0\r\n]/.test(outputPath)) {
    throw new Error("Repomix isolated config requires a valid temporary outputPath");
  }
  return {
    input: {
      maxFileSize: maxFileBytes,
      processors: [],
    },
    output: {
      filePath: outputPath,
      style: "plain",
      files: false,
      copyToClipboard: false,
      topFilesLength: topFilesLen,
      tokenCountTree: true,
      tokenBudget,
      git: {
        includeDiffs: false,
        includeLogs: false,
      },
    },
    ignore: {
      useGitignore: true,
      useDotIgnore: true,
      useDefaultPatterns: true,
      customPatterns: [...ignorePatterns],
    },
    security: {
      enableSecurityCheck: true,
    },
  };
}

export function buildRepomixArgs({
  outputPath,
  configPath,
  ignorePatterns,
  tokenBudget,
  topFilesLen = DEFAULT_TOP_FILES_LEN,
}) {
  if (typeof outputPath !== "string" || !outputPath.trim() || /[\0\r\n]/.test(outputPath)) {
    throw new Error("Repomix preview requires a valid temporary outputPath");
  }
  if (typeof configPath !== "string" || !configPath.trim() || /[\0\r\n]/.test(configPath)) {
    throw new Error("Repomix preview requires a valid temporary configPath");
  }
  const args = [
    "-o",
    outputPath,
    "--config",
    configPath,
    "--style",
    "plain",
    "--no-files",
    "--token-count-tree",
    "--top-files-len",
    String(topFilesLen),
    "--token-budget",
    String(tokenBudget),
    "--ignore",
    ignorePatterns.join(","),
    ".",
  ];
  for (const forbidden of FORBIDDEN_CLI_FLAGS) {
    if (args.includes(forbidden)) {
      throw new Error(`Forbidden Repomix CLI flag detected: ${forbidden}`);
    }
  }
  if (args.includes("--stdout")) {
    throw new Error("Repomix preview must not pass --stdout");
  }
  if (!args.includes("--no-files")) {
    throw new Error("Repomix preview must always include --no-files");
  }
  return args;
}

const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(input) {
  return String(input || "").replace(ANSI_CSI_RE, "");
}

export function sanitizeTempPaths(text, { tempDir, outputPath, configPath }) {
  let out = String(text || "");
  if (!out) return "";
  const deduped = new Map();
  const addVariants = (rawPath, token) => {
    if (typeof rawPath !== "string" || !rawPath) return;
    const candidates = new Set([rawPath]);
    try {
      const real = fs.realpathSync(rawPath);
      if (real) candidates.add(real);
    } catch {
      // path may not exist yet or already be removed
    }
    for (const c of [...candidates]) {
      const posix = c.replace(/\\/g, "/");
      if (posix !== c) candidates.add(posix);
    }
    for (const c of candidates) {
      if (!deduped.has(c)) deduped.set(c, token);
    }
  };
  addVariants(outputPath, "[temporary-output]");
  addVariants(configPath, "[isolated-config]");
  addVariants(tempDir, "[temporary-dir]");
  if (tempDir) {
    try {
      const realTempDir = fs.realpathSync(tempDir);
      if (realTempDir !== tempDir) {
        if (outputPath) addVariants(path.join(realTempDir, path.basename(outputPath)), "[temporary-output]");
        if (configPath) addVariants(path.join(realTempDir, path.basename(configPath)), "[isolated-config]");
      }
    } catch {
      // ignore
    }
  }
  for (const [needle, token] of [...deduped.entries()].sort((a, b) => b[0].length - a[0].length)) {
    out = out.split(needle).join(token);
  }
  return out;
}

const SUMMARY_LINE_PREFIX_RE =
  /^[ \t]*(?:Total[ \t]+Tokens|Total[ \t]+token[ \t]+count|Token[ \t]+count)[ \t]*:[ \t]*(.*)$/i;
const SUMMARY_VALUE_RE =
  /^(0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)(?:[ \t]+tokens?)?[ \t]*$/i;

export function parseTotalTokens(stdoutText) {
  const lines = stripAnsi(stdoutText).split(/\r?\n/);
  const matchedValues = [];
  let hasMalformedSummary = false;

  for (const line of lines) {
    const lineMatch = SUMMARY_LINE_PREFIX_RE.exec(line);
    if (!lineMatch) continue;
    const valueMatch = SUMMARY_VALUE_RE.exec(lineMatch[1]);
    if (!valueMatch) {
      hasMalformedSummary = true;
      continue;
    }
    const n = Number(valueMatch[1].replace(/,/g, ""));
    if (!Number.isSafeInteger(n) || n < 0) {
      hasMalformedSummary = true;
      continue;
    }
    matchedValues.push(n);
  }

  if (hasMalformedSummary) {
    return { status: "invalid", tokens: null, values: [] };
  }
  if (matchedValues.length === 0) {
    return { status: "missing", tokens: null, values: [] };
  }
  const uniqueValues = [...new Set(matchedValues)];
  if (uniqueValues.length > 1) {
    return { status: "conflicting", tokens: null, values: uniqueValues };
  }
  return { status: "ok", tokens: uniqueValues[0], values: uniqueValues };
}

export function evaluateTokenBudget({ stdout, stdoutTruncated, tokenBudget, maxStdoutBytes }) {
  if (stdoutTruncated) {
    return {
      status: "unverified",
      tokens: null,
      reason: `Token budget unverified: preview stdout truncated at REPOMIX_MAX_STDOUT_BYTES=${maxStdoutBytes} (budget=${tokenBudget})`,
    };
  }
  const parsed = parseTotalTokens(stdout);
  if (parsed.status === "missing") {
    return {
      status: "unverified",
      tokens: null,
      reason: `Token budget unverified: Repomix output missing parseable total token count (budget=${tokenBudget})`,
    };
  }
  if (parsed.status === "invalid") {
    return {
      status: "unverified",
      tokens: null,
      reason: `Token budget unverified: Repomix output contains malformed total token summary (budget=${tokenBudget})`,
    };
  }
  if (parsed.status === "conflicting") {
    return {
      status: "unverified",
      tokens: null,
      reason: `Token budget unverified: Repomix output contains conflicting total token counts (${parsed.values.join(", ")}; budget=${tokenBudget})`,
    };
  }
  if (parsed.tokens > tokenBudget) {
    return {
      status: "exceeded",
      tokens: parsed.tokens,
      reason: `Token budget exceeded: ${parsed.tokens} tokens > REPOMIX_TOKEN_BUDGET=${tokenBudget}`,
    };
  }
  return {
    status: "verified",
    tokens: parsed.tokens,
    reason: null,
  };
}

export function classifyRepomixExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the preview or run 'repomix --version' in a terminal to check your installation.",
    };
  }
  const text = String(stderrText || "");
  if (
    /\b(secretlint|security\s+check|suspicious\s+files?|potential\s+secrets?|sensitive\s+information)\b/i.test(
      text,
    )
  ) {
    return {
      category: "security check failure",
      hint: "Remove or ignore sensitive files, then run 'repomix' locally to inspect diagnostics.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and directory permissions, then run 'repomix' locally to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Repomix CLI is installed properly or update REPOMIX_BINARY.",
    };
  }
  if (/\b(unknown\s+option|invalid\s+(?:option|argument|config)|repomix\.config)\b/i.test(text)) {
    return {
      category: "configuration or argument error",
      hint: "Verify your Repomix CLI version (v1.19.0+) and local configuration.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'repomix' in a terminal to inspect local diagnostics.",
  };
}

export function formatRepomixExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyRepomixExitDiagnostics(code, signal, stderrText);
  return new Error(`Repomix preview ${status} (${category}). ${hint}`);
}

function formatRepomixSpawnError(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch Repomix CLI (permission error: ${code}). Ensure the binary is executable or update REPOMIX_BINARY.`,
    );
  }
  if (code === "ENOENT") {
    return new Error(
      "Failed to launch Repomix CLI (missing binary or dependency: ENOENT). Verify that Repomix CLI is installed properly or update REPOMIX_BINARY.",
    );
  }
  if (code === "ENOEXEC") {
    return new Error(
      "Failed to launch Repomix CLI (invalid executable: ENOEXEC). Verify that REPOMIX_BINARY points to a runnable executable.",
    );
  }
  return new Error(
    `Failed to launch Repomix CLI (spawn error${code ? `: ${code}` : ""}). Verify that Repomix CLI is installed and REPOMIX_BINARY points to a valid executable.`,
  );
}

function classifyRepomixProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `Repomix CLI version probe timed out after ${timeoutMs}ms (probe timeout). Run 'repomix --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Repomix CLI version probe failed (permission error: ${code}). Ensure the binary is executable or update REPOMIX_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Repomix CLI version probe failed (missing binary or dependency: ENOENT). Verify that Repomix CLI is installed properly or update REPOMIX_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Repomix CLI version probe failed (invalid executable: ENOEXEC). Verify that REPOMIX_BINARY points to a runnable executable.";
  }
  return `Repomix CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Repomix CLI is installed and REPOMIX_BINARY points to a valid executable.`;
}

function buildDiscoverSessions(directories) {
  return directories.map((entry) => ({
    id: entry.id,
    cwd: entry.realPath,
    title: `Repomix: ${entry.name}`,
    model: null,
    last_activity_at_ms: entry.mtimeMs,
    resumable: false,
    status: { type: "idle" },
  }));
}

export function discoverWithDiagnostics() {
  const { directories, diagnostic } = inspectAllowlist();
  return {
    sessions: buildDiscoverSessions(directories),
    allowlist: diagnostic,
  };
}

function discoverEntries() {
  return discoverWithDiagnostics().sessions;
}

export { parsePositiveInt, isContainedOrEqual, resolveTargetDirectory, collectIgnorePatterns, preflightDirectory, formatRepomixSpawnError, classifyRepomixProbeSpawnError, discoverEntries };
