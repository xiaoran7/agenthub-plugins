import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-repomix-tool";
const PLUGIN_VERSION = "1.0.0";

export const DEFAULT_TOKEN_BUDGET = 128_000;
export const DEFAULT_MAX_FILE_BYTES = 1_048_576;
export const DEFAULT_MAX_STDOUT_BYTES = 262_144;
export const MAX_TIMEOUT_MS = 5_000;
export const DEFAULT_TIMEOUT_MS = 4_500;
export const DEFAULT_TOP_FILES_LEN = 10;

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

const PREFLIGHT_SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_PREFLIGHT_FILES = 10_000;
const STDERR_CAPTURE_LIMIT = 4_096;
const DEFAULT_PROBE_TIMEOUT_MS = 2_500;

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
    for (const arg of args) {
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
    /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
    /(\b(?:api[_-]?key|secret|token|password|passwd|private[_-]?key)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
  ];
  for (const re of patterns) {
    text = text.replace(re, (match, prefix) => (prefix ? `${prefix}[REDACTED]` : "[REDACTED]"));
  }
  return text;
}

function isRemoteOrFlagInput(value) {
  if (typeof value !== "string") return true;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\0")) return true;
  if (trimmed.startsWith("-")) return true;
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

function parseRawAllowlistEntries() {
  if (process.env.REPOMIX_ALLOWED_DIRS !== undefined) {
    const raw = process.env.REPOMIX_ALLOWED_DIRS.trim();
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
    if (!trimmed || isRemoteOrFlagInput(trimmed) || hasPathTraversal(trimmed)) {
      continue;
    }
    const resolved = path.resolve(trimmed);
    let realPath;
    try {
      realPath = fs.realpathSync(resolved);
      const stat = fs.statSync(realPath);
      if (!stat.isDirectory()) continue;
      if (seen.has(realPath)) continue;
      seen.add(realPath);
      out.push({
        id: directorySessionId(realPath),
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

function resolveTargetDirectory(params) {
  if (params?.remote !== undefined || params?.url !== undefined) {
    throw { code: -32602, message: "Remote repositories are not allowed; only local allowlisted directories are supported" };
  }

  const rawSessionId = typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
  const rawCwd = typeof params?.cwd === "string" ? params.cwd.trim() : "";

  if (rawSessionId && (isRemoteOrFlagInput(rawSessionId) || hasPathTraversal(rawSessionId))) {
    throw { code: -32602, message: "Invalid sessionId: remote URLs, flags, and path traversal are rejected" };
  }
  if (rawCwd && (isRemoteOrFlagInput(rawCwd) || hasPathTraversal(rawCwd))) {
    throw { code: -32602, message: "Invalid cwd: remote URLs, flags, and path traversal are rejected" };
  }

  const allowed = loadAllowlistedDirectories();
  if (allowed.length === 0) {
    throw {
      code: -32602,
      message: "No local directories are allowlisted. Configure REPOMIX_ALLOWED_DIRS or ~/.agenthub/repomix-dirs.json.",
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

export function buildRepomixArgs({ ignorePatterns, tokenBudget, topFilesLen = DEFAULT_TOP_FILES_LEN }) {
  const args = [
    "--stdout",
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
  if (!args.includes("--no-files")) {
    throw new Error("Repomix preview must always include --no-files");
  }
  return args;
}

const SUMMARY_LINE_PREFIX_RE =
  /^[ \t]*(?:Total[ \t]+Tokens|Total[ \t]+token[ \t]+count|Token[ \t]+count)[ \t]*:[ \t]*(.*)$/i;
const SUMMARY_VALUE_RE =
  /^(0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)(?:[ \t]+tokens?)?[ \t]*$/i;

function parseTotalTokens(stdoutText) {
  const lines = String(stdoutText || "").split(/\r?\n/);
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

function runRepomixLocal(binary, targetDir, args, { maxStdoutBytes, timeoutMs }) {
  const spawnSpec = resolveSpawnSpec(binary, args);
  return new Promise((resolve, reject) => {
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: targetDir,
      stdio: ["ignore", "pipe", "pipe"],
      ...spawnSpec.options,
    });

    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stdoutTruncated = false;
    let stderrBuf = "";
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const killChild = () => {
      if (child.killed || child.exitCode !== null) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      const forceTimer = setTimeout(() => {
        if (!child.killed && child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, 250);
      forceTimer.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) return;
      if (stdoutBytes >= maxStdoutBytes) {
        stdoutTruncated = true;
        killChild();
        return;
      }
      const remaining = maxStdoutBytes - stdoutBytes;
      if (buf.length > remaining) {
        stdoutChunks.push(buf.subarray(0, remaining));
        stdoutBytes += remaining;
        stdoutTruncated = true;
        killChild();
      } else {
        stdoutChunks.push(buf);
        stdoutBytes += buf.length;
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderrBytes >= STDERR_CAPTURE_LIMIT) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      const remaining = STDERR_CAPTURE_LIMIT - stderrBytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      stderrBuf += slice.toString("utf8");
      stderrBytes += slice.length;
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(formatRepomixSpawnError(err));
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      if (timedOut) {
        reject(new Error(`Repomix preview timed out after ${timeoutMs}ms`));
        return;
      }
      if ((code !== 0 || signal) && !stdoutTruncated) {
        reject(formatRepomixExitError(code, signal, stderrBuf));
        return;
      }
      resolve({ stdout, stdoutBytes, stdoutTruncated });
    });
  });
}

function discoverEntries() {
  return loadAllowlistedDirectories().map((entry) => ({
    id: entry.id,
    cwd: entry.realPath,
    title: `Repomix: ${entry.name}`,
    model: null,
    last_activity_at_ms: entry.mtimeMs,
    resumable: false,
    status: { type: "idle" },
  }));
}

async function runHistoryPreview(params) {
  const target = resolveTargetDirectory(params);
  const tokenBudget = parsePositiveInt(process.env.REPOMIX_TOKEN_BUDGET, DEFAULT_TOKEN_BUDGET);
  const maxFileBytes = parsePositiveInt(process.env.REPOMIX_MAX_FILE_BYTES, DEFAULT_MAX_FILE_BYTES);
  const maxStdoutBytes = parsePositiveInt(
    process.env.REPOMIX_MAX_STDOUT_BYTES,
    DEFAULT_MAX_STDOUT_BYTES,
    DEFAULT_MAX_STDOUT_BYTES,
  );
  const timeoutMs = parsePositiveInt(process.env.REPOMIX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const ignorePatterns = collectIgnorePatterns();

  const preflight = preflightDirectory(target.realPath, { maxFileBytes, ignorePatterns });
  if (preflight.oversizedFiles.length > 0) {
    const sample = preflight.oversizedFiles
      .slice(0, 5)
      .map((f) => `${f.path} (${f.size} bytes)`)
      .join(", ");
    throw {
      code: -32000,
      message: `File size budget exceeded (REPOMIX_MAX_FILE_BYTES=${maxFileBytes}): ${sample}`,
    };
  }

  const binary = discoverRepomixBinary();
  if (!binary) {
    throw {
      code: -32000,
      message: "repomix CLI not found in REPOMIX_BINARY, ~/.local/bin, or PATH. Install with: npm install -g repomix",
    };
  }

  const cliArgs = buildRepomixArgs({
    ignorePatterns,
    tokenBudget,
    topFilesLen: DEFAULT_TOP_FILES_LEN,
  });

  const outcome = await runRepomixLocal(binary, target.realPath, cliArgs, {
    maxStdoutBytes,
    timeoutMs,
  });

  const budgetCheck = evaluateTokenBudget({
    stdout: outcome.stdout,
    stdoutTruncated: outcome.stdoutTruncated,
    tokenBudget,
    maxStdoutBytes,
  });
  if (budgetCheck.status !== "verified") {
    throw {
      code: -32000,
      message: budgetCheck.reason,
    };
  }

  const summaryLines = [
    `Repomix Read-Only Context Preview`,
    `Directory: ${target.realPath}`,
    `Mode: local --no-files --token-count-tree (Secretlint enabled)`,
    `Scanned Files: ${preflight.includedFiles} included (${preflight.totalBytes} bytes)`,
    `Token Budget: ${budgetCheck.tokens} / ${tokenBudget} (OK)`,
    `Max File Bytes: ${maxFileBytes}`,
    `Ignore Patterns: ${ignorePatterns.join(", ")}`,
    `Excluded Sensitive Files (${preflight.excludedSensitiveFiles.length}): ${
      preflight.excludedSensitiveFiles.length > 0 ? preflight.excludedSensitiveFiles.slice(0, 20).join(", ") : "none"
    }`,
  ];
  if (preflight.symlinkEscapes.length > 0) {
    summaryLines.push(
      `Blocked Symlink Escapes (${preflight.symlinkEscapes.length}): ${preflight.symlinkEscapes.slice(0, 10).join(", ")}`,
    );
  }

  const previewText = outcome.stdout.trim() || "(empty repomix preview output)";

  return [
    {
      id: "repomix_summary",
      type: "agentMessage",
      text: summaryLines.join("\n"),
    },
    {
      id: "repomix_preview",
      type: "agentMessage",
      text: previewText,
    },
  ];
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

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: "1.0",
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: false },
          capabilities: {
            discover: true,
            launch: false,
            resume: false,
            models: false,
            history: true,
            approvals: false,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const binary = discoverRepomixBinary();
        if (!binary) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error: "repomix CLI not found in REPOMIX_BINARY, ~/.local/bin, or PATH. Install with: npm install -g repomix",
          });
          break;
        }
        let version = null;
        let probeError = null;
        let available = false;
        let probeSpec;
        try {
          probeSpec = resolveSpawnSpec(binary, ["--version"]);
        } catch {
          probeError =
            "Repomix CLI version probe failed (invalid executable specification). Verify REPOMIX_BINARY points to a valid executable.";
        }
        if (probeSpec) {
          const out = spawnSync(probeSpec.command, probeSpec.args, {
            encoding: "utf8",
            timeout: DEFAULT_PROBE_TIMEOUT_MS,
            maxBuffer: 1024 * 1024,
            ...probeSpec.options,
          });
          if (out.error) {
            probeError = classifyRepomixProbeSpawnError(out.error, DEFAULT_PROBE_TIMEOUT_MS);
          } else if (out.signal) {
            const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
            const { category, hint } = classifyRepomixExitDiagnostics(out.status, out.signal, stderrText);
            probeError = `Repomix CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`;
          } else if (out.status !== 0) {
            const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
            const { category, hint } = classifyRepomixExitDiagnostics(out.status, null, stderrText);
            probeError = `Repomix CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`;
          } else {
            version = (out.stdout || "").trim().slice(0, 80) || null;
            available = true;
          }
        }
        sendResult(id, {
          available,
          binary_path: binary,
          version,
          error: probeError,
        });
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: discoverEntries() });
        break;
      }
      case "agenthub/history": {
        const items = await runHistoryPreview(params || {});
        sendResult(id, { items });
        break;
      }
      case "agenthub/models":
      case "session/new":
      case "session/load":
      case "session/prompt":
      case "session/cancel": {
        sendError(id, -32601, "Method not supported by read-only tool plugin");
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    if (err && typeof err === "object" && typeof err.code === "number" && typeof err.message === "string") {
      sendError(id, err.code, redactSecrets(err.message));
      return;
    }
    sendError(id, -32000, redactSecrets(err instanceof Error ? err.message : String(err)));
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
    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });
}
