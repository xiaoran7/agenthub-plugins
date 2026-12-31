import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-ccs-acp";
const PLUGIN_VERSION = "1.0.2";
const SESSION_PREFIX = "ccs_";
const PROFILE_SEPARATOR = "__";
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_PROMPT_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 2000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function resolveTimeoutMs(envName, fallbackMs) {
  const raw = (process.env[envName] || "").trim();
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackMs;
  const floored = Math.floor(parsed);
  if (floored <= 0) return fallbackMs;
  return Math.min(floored, MAX_TIMEOUT_MS);
}

function formatDuration(ms) {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const BUILTIN_CLIPROXY_PROFILES = new Set([
  "gemini",
  "codex",
  "agy",
  "qwen",
  "iflow",
  "kiro",
  "ghcp",
  "copilot",
  "antigravity",
]);

const ALLOWED_ACCOUNT_META_KEYS = new Set([
  "type",
  "created",
  "last_used",
  "context_mode",
  "bare",
  "label",
]);

function homeDir() {
  if (process.platform === "win32") {
    return process.env.USERPROFILE || process.env.HOME || os.homedir();
  }
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

function discoverCcsHome() {
  const ccsDir = (process.env.CCS_DIR || "").trim();
  if (ccsDir) return ccsDir;
  const ccsHome = (process.env.CCS_HOME || "").trim();
  if (ccsHome) return path.join(ccsHome, ".ccs");
  return path.join(homeDir(), ".ccs");
}

export function isValidProfileName(profile) {
  if (typeof profile !== "string" || !profile) return false;
  if (profile === "." || profile === ".." || profile.includes("\0")) return false;
  if (profile.includes(PROFILE_SEPARATOR)) return false;
  return PROFILE_NAME_RE.test(profile);
}

export function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (nativeId === "." || nativeId === ".." || nativeId.includes("\0")) return false;
  return NATIVE_SESSION_ID_RE.test(nativeId);
}

export function formatCompositeSessionId(profile, nativeId) {
  if (!isValidProfileName(profile)) {
    throw new Error(`Invalid CCS profile name: ${String(profile)}`);
  }
  if (!isValidNativeSessionId(nativeId)) {
    throw new Error(`Invalid native sessionId: ${String(nativeId)}`);
  }
  return `${SESSION_PREFIX}${profile}${PROFILE_SEPARATOR}${nativeId}`;
}

export function parseCompositeSessionId(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.startsWith(SESSION_PREFIX)) {
    return null;
  }
  const rest = sessionId.slice(SESSION_PREFIX.length);
  const sepIdx = rest.indexOf(PROFILE_SEPARATOR);
  if (sepIdx <= 0) return null;
  const profile = rest.slice(0, sepIdx);
  const nativeId = rest.slice(sepIdx + PROFILE_SEPARATOR.length);
  if (!isValidProfileName(profile) || !isValidNativeSessionId(nativeId)) {
    return null;
  }
  return { profile, nativeId, sessionId };
}

function parseNpmCmdTarget(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, "utf8").slice(0, 8192);
    const patterns = [
      /"(?:%dp0%|%~dp0%?)[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%_basedir%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /(?:%dp0%|%~dp0%?)[\\/]?([^\s"\r\n]+\.(?:mjs|cjs|js))/i,
      /%_basedir%[\\/]?([^\s"\r\n]+\.(?:mjs|cjs|js))/i,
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
    if (unsafe.test(String(bin))) {
      throw new Error("Unsafe shell metacharacter in Windows command path");
    }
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

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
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

const MISSING_CCS_BINARY_ERROR =
  "ccs CLI not found in PATH or ~/.local/bin. Install kaitranntt/ccs externally (e.g. npm i -g @kaitranntt/ccs) or set CCS_BINARY to its executable path.";

function inspectCcsBinary() {
  if (process.env.CCS_BINARY !== undefined) {
    const override = String(process.env.CCS_BINARY || "").trim();
    if (!override) {
      return {
        binary: null,
        error: MISSING_CCS_BINARY_ERROR,
      };
    }
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error: `CCS_BINARY points to a path that does not exist: ${override}. Update or unset CCS_BINARY to use default CCS CLI discovery.`,
        };
      }
      if (!fs.statSync(override).isFile()) {
        return {
          binary: null,
          error: `CCS_BINARY must point to a file, not a directory: ${override}. Update or unset CCS_BINARY to use default CCS CLI discovery.`,
        };
      }
      if (process.platform !== "win32") {
        try {
          fs.accessSync(override, fs.constants.X_OK);
        } catch (err) {
          const code = err && typeof err === "object" && err.code ? err.code : "EACCES";
          return {
            binary: null,
            error: `CCS_BINARY is not executable (permission error: ${code}): ${override}. Ensure the binary is executable (for example, chmod +x) or update CCS_BINARY.`,
          };
        }
      }
      return { binary: override, error: null };
    } catch (err) {
      return {
        binary: null,
        error: `CCS_BINARY cannot be accessed (${override}): ${err instanceof Error ? err.message : String(err)}. Update or unset CCS_BINARY and try again.`,
      };
    }
  }

  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `ccs${ext}`);
      if (isExecutableFile(full)) return { binary: full, error: null };
    }
  }

  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "ccs"),
    path.join(home, ".local", "bin", "ccs.exe"),
    path.join(home, ".local", "bin", "ccs.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "ccs.cmd"),
  ];
  for (const c of candidates) {
    if (isExecutableFile(c)) return { binary: c, error: null };
  }

  return {
    binary: null,
    error: MISSING_CCS_BINARY_ERROR,
  };
}

function stripYamlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseYamlKeyValue(trimmed) {
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0) return null;
  const rawKey = trimmed.slice(0, colonIdx).trim();
  const key = unquoteYamlScalar(rawKey);
  if (typeof key !== "string" || !key) return null;
  const rest = trimmed.slice(colonIdx + 1).trim();
  return { key, rest };
}

/**
 * Minimal, zero-dependency, non-secret reader for ~/.ccs/config.yaml.
 * Extracts only profile names, profile classifications (accounts, profiles/settings,
 * cliproxy.variants), default profile name, and allowlisted non-secret metadata fields.
 */
function readCcsConfigYaml(filePath) {
  const result = {
    defaultProfile: null,
    accounts: new Map(),
    settingsProfiles: new Set(),
    cliproxyProfiles: new Set(),
  };
  if (!isRegularFile(filePath)) return result;

  let content = "";
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return result;
  }

  let topSection = null;
  let topIndent = 0;
  let subSection = null;
  let subIndent = 0;
  let currentEntry = null;
  let currentEntryIndent = 0;

  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const cleaned = stripYamlComment(rawLine);
    const trimmed = cleaned.trim();
    if (!trimmed) continue;

    const indent = cleaned.length - cleaned.trimStart().length;

    if (indent === 0) {
      topSection = null;
      subSection = null;
      currentEntry = null;
      const kv = parseYamlKeyValue(trimmed);
      if (!kv) continue;
      if (kv.key === "default") {
        const val = unquoteYamlScalar(kv.rest);
        if (typeof val === "string" && isValidProfileName(val)) {
          result.defaultProfile = val;
        }
      } else if (kv.key === "accounts" || kv.key === "profiles" || kv.key === "cliproxy") {
        if (kv.rest !== "{}" && kv.rest !== "[]") {
          topSection = kv.key;
          topIndent = indent;
        }
      }
      continue;
    }

    if (!topSection || indent <= topIndent) {
      continue;
    }

    if (topSection === "accounts") {
      if (currentEntry && indent > currentEntryIndent) {
        const kv = parseYamlKeyValue(trimmed);
        if (kv && ALLOWED_ACCOUNT_META_KEYS.has(kv.key) && kv.rest !== "") {
          const val = unquoteYamlScalar(kv.rest);
          if (val !== null) {
            currentEntry.meta[kv.key] = val;
          }
        }
        continue;
      }
      const kv = parseYamlKeyValue(trimmed);
      if (!kv) continue;
      currentEntry = null;
      if (isValidProfileName(kv.key)) {
        const entry = { name: kv.key, meta: {} };
        result.accounts.set(kv.key, entry);
        if (kv.rest === "" || kv.rest === null) {
          currentEntry = entry;
          currentEntryIndent = indent;
        }
      }
      continue;
    }

    if (topSection === "profiles") {
      if (currentEntry && indent > currentEntryIndent) {
        const kv = parseYamlKeyValue(trimmed);
        if (kv && kv.key === "type" && kv.rest !== "") {
          const val = String(unquoteYamlScalar(kv.rest) || "").toLowerCase();
          if (val === "cliproxy") {
            result.settingsProfiles.delete(currentEntry.name);
            result.cliproxyProfiles.add(currentEntry.name);
          }
        }
        continue;
      }
      const kv = parseYamlKeyValue(trimmed);
      if (!kv) continue;
      currentEntry = null;
      if (isValidProfileName(kv.key)) {
        result.settingsProfiles.add(kv.key);
        currentEntry = { name: kv.key };
        currentEntryIndent = indent;
      }
      continue;
    }

    if (topSection === "cliproxy") {
      if (subSection === "variants" && indent > subIndent) {
        if (currentEntry && indent > currentEntryIndent) {
          continue;
        }
        const kv = parseYamlKeyValue(trimmed);
        if (!kv) continue;
        currentEntry = null;
        if (isValidProfileName(kv.key)) {
          result.cliproxyProfiles.add(kv.key);
          currentEntry = { name: kv.key };
          currentEntryIndent = indent;
        }
        continue;
      }
      subSection = null;
      currentEntry = null;
      const kv = parseYamlKeyValue(trimmed);
      if (kv && kv.key === "variants" && kv.rest !== "{}" && kv.rest !== "[]") {
        subSection = "variants";
        subIndent = indent;
      }
    }
  }

  return result;
}

/**
 * Non-secret reader for ~/.ccs/profiles.json.
 * Extracts only profile names, type, default name, and allowlisted non-secret metadata fields.
 */
function readCcsProfilesJson(filePath) {
  const result = {
    defaultProfile: null,
    accounts: new Map(),
    settingsProfiles: new Set(),
    cliproxyProfiles: new Set(),
  };
  if (!isRegularFile(filePath)) return result;

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== "object") return result;

  if (typeof parsed.default === "string" && isValidProfileName(parsed.default)) {
    result.defaultProfile = parsed.default;
  }

  const profilesObj = parsed.profiles;
  if (profilesObj && typeof profilesObj === "object" && !Array.isArray(profilesObj)) {
    for (const [name, rawEntry] of Object.entries(profilesObj)) {
      if (!isValidProfileName(name)) continue;
      const entryObj = rawEntry && typeof rawEntry === "object" ? rawEntry : {};
      const declaredType = typeof entryObj.type === "string" ? entryObj.type.trim().toLowerCase() : "account";
      if (declaredType === "settings" || declaredType === "api") {
        result.settingsProfiles.add(name);
        continue;
      }
      if (declaredType === "cliproxy") {
        result.cliproxyProfiles.add(name);
        continue;
      }
      const meta = {};
      for (const key of ALLOWED_ACCOUNT_META_KEYS) {
        if (entryObj[key] !== undefined && entryObj[key] !== null) {
          const val = entryObj[key];
          if (typeof val === "string" || typeof val === "boolean" || typeof val === "number") {
            meta[key] = val;
          }
        }
      }
      result.accounts.set(name, { name, meta });
    }
  }

  return result;
}

function loadProfileCatalog() {
  const ccsHome = discoverCcsHome();
  const yamlData = readCcsConfigYaml(path.join(ccsHome, "config.yaml"));
  const jsonData = readCcsProfilesJson(path.join(ccsHome, "profiles.json"));

  const defaultProfile = yamlData.defaultProfile || jsonData.defaultProfile || null;
  const settingsProfiles = new Set([
    ...yamlData.settingsProfiles,
    ...jsonData.settingsProfiles,
  ]);
  const cliproxyProfiles = new Set([
    ...BUILTIN_CLIPROXY_PROFILES,
    ...yamlData.cliproxyProfiles,
    ...jsonData.cliproxyProfiles,
  ]);

  const accountsMap = new Map();
  for (const [name, entry] of jsonData.accounts.entries()) {
    if (settingsProfiles.has(name) || cliproxyProfiles.has(name)) continue;
    accountsMap.set(name, {
      name,
      type: "account",
      is_default: defaultProfile === name,
      created: typeof entry.meta.created === "string" ? entry.meta.created : null,
      last_used: typeof entry.meta.last_used === "string" ? entry.meta.last_used : null,
      context_mode: typeof entry.meta.context_mode === "string" ? entry.meta.context_mode : null,
      source: "profiles.json",
    });
  }
  for (const [name, entry] of yamlData.accounts.entries()) {
    if (settingsProfiles.has(name) || cliproxyProfiles.has(name)) continue;
    const prev = accountsMap.get(name);
    accountsMap.set(name, {
      name,
      type: "account",
      is_default: defaultProfile === name,
      created: typeof entry.meta.created === "string" ? entry.meta.created : (prev?.created ?? null),
      last_used: typeof entry.meta.last_used === "string" ? entry.meta.last_used : (prev?.last_used ?? null),
      context_mode:
        typeof entry.meta.context_mode === "string" ? entry.meta.context_mode : (prev?.context_mode ?? null),
      source: prev ? "config.yaml+profiles.json" : "config.yaml",
    });
  }

  const accounts = Array.from(accountsMap.values()).sort((a, b) => a.name.localeCompare(b.name));
  return {
    ccsHome,
    defaultProfile,
    accounts,
    accountsMap,
    settingsProfiles,
    cliproxyProfiles,
  };
}

function assertSupportedAccountProfile(profile, catalog) {
  if (!isValidProfileName(profile)) {
    const err = new Error(
      `Invalid CCS profile name "${String(profile)}". Profile names must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ and cannot contain "__".`,
    );
    err.rpcCode = -32602;
    throw err;
  }

  if (catalog.settingsProfiles.has(profile)) {
    const err = new Error(
      `CCS profile "${profile}" is a "settings" profile, which is not supported by this adapter. ` +
        `In kaitranntt/ccs v8.11.1, settings profiles route -p/--prompt through DelegationHandler/ResultFormatter ` +
        `instead of raw stream-json and write ~/.ccs/delegation-sessions.json. ` +
        `Use a CCS "account" profile instead (create one externally with "ccs auth create <name>").`,
    );
    err.rpcCode = -32602;
    throw err;
  }

  if (catalog.cliproxyProfiles.has(profile)) {
    const err = new Error(
      `CCS profile "${profile}" is a "cliproxy" profile, which is not supported by this adapter. ` +
        `CLIProxy profiles require external proxy daemon lifecycle management. ` +
        `Use a CCS "account" profile instead (create one externally with "ccs auth create <name>").`,
    );
    err.rpcCode = -32602;
    throw err;
  }

  if (!catalog.accountsMap.has(profile)) {
    const available = catalog.accounts.map((p) => p.name);
    const hint = available.length > 0
      ? `Available account profiles: ${available.join(", ")}.`
      : `No CCS account profiles were found in ~/.ccs/config.yaml or ~/.ccs/profiles.json. Create one externally with "ccs auth create <name>".`;
    const err = new Error(`CCS account profile "${profile}" was not found. ${hint}`);
    err.rpcCode = -32602;
    throw err;
  }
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

function sendUpdate(sessionId, update) {
  writeOut({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

const sessionState = new Map();
const activeChildren = new Set();

function isChildRunning(child) {
  return Boolean(child) && child.exitCode === null && child.signalCode === null;
}

function terminateChild(child, { keepAlive = false } = {}) {
  if (!isChildRunning(child)) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let killTimer = null;
    let postKillTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (killTimer) clearTimeout(killTimer);
      if (postKillTimer) clearTimeout(postKillTimer);
      resolve();
    };
    child.once("exit", finish);
    child.once("close", finish);
    child.once("error", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    killTimer = setTimeout(() => {
      if (!isChildRunning(child)) {
        finish();
        return;
      }
      try {
        child.kill("SIGKILL");
      } catch {
        finish();
        return;
      }
      postKillTimer = setTimeout(finish, 250);
      if (!keepAlive) postKillTimer.unref();
    }, KILL_GRACE_MS);
    if (!keepAlive) killTimer.unref();
  });
}

function stopChild(child) {
  if (!isChildRunning(child) || child.killed) return;
  void terminateChild(child, { keepAlive: false });
}

let shutdownPromise = null;

function shutdownAllChildren() {
  if (shutdownPromise) return shutdownPromise;
  const targets = new Set();
  for (const st of sessionState.values()) {
    if (st?.child) {
      st.cancelled = true;
      if (isChildRunning(st.child)) {
        targets.add(st.child);
      }
    }
  }
  for (const child of activeChildren) {
    if (isChildRunning(child)) {
      targets.add(child);
    }
  }
  if (targets.size === 0) {
    shutdownPromise = Promise.resolve();
    return shutdownPromise;
  }
  shutdownPromise = Promise.all(
    Array.from(targets, (child) => terminateChild(child, { keepAlive: true })),
  ).then(() => {});
  return shutdownPromise;
}

function cancelSession(sessionId) {
  const parsed = parseCompositeSessionId(sessionId);
  if (!parsed) return { valid: false, cancelled: false };
  const st = sessionState.get(parsed.sessionId);
  if (!st?.child || st.child.killed) {
    return { valid: true, cancelled: false };
  }
  st.cancelled = true;
  stopChild(st.child);
  return { valid: true, cancelled: true };
}

function extractPromptText(promptParam) {
  if (typeof promptParam === "string") return promptParam;
  if (!Array.isArray(promptParam)) return "";
  return promptParam
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

const STDERR_CAPTURE_LIMIT = 4096;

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

function formatCcsSpawnError(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch CCS CLI (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update CCS_BINARY.`,
    );
  }
  if (code === "ENOENT") {
    return new Error(
      "Failed to launch CCS CLI (missing binary or dependency: ENOENT). Verify that CCS CLI is installed properly or update CCS_BINARY.",
    );
  }
  if (code === "ENOEXEC") {
    return new Error(
      "Failed to launch CCS CLI (invalid executable: ENOEXEC). Verify that CCS_BINARY points to a runnable executable.",
    );
  }
  return new Error(
    `Failed to launch CCS CLI (spawn error${code ? `: ${code}` : ""}). Verify that CCS CLI is installed and CCS_BINARY points to a valid executable.`,
  );
}

function classifyCcsExitDiagnostics(code, signal, diagnosticText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'ccs' in a terminal to check your installation.",
    };
  }
  const text = String(diagnosticText || "");
  if (
    /\b(unauthenticated|unauthorized|auth(?:entication|orization)?\s*(?:required|failed|error|expired)|invalid\s+api[\s_-]?key|api[\s_-]?key\s+(?:missing|invalid|required)|please\s+(?:sign\s*in|log\s*in|login|authenticate)|not\s+(?:logged|signed)\s+in|401)\b/i.test(
      text,
    )
  ) {
    return {
      category: "authentication error",
      hint: "Run 'ccs auth' in a terminal to verify your account profile authentication.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'ccs' in a terminal to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that CCS CLI is installed properly or update CCS_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'ccs' in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'ccs' in a terminal to inspect local diagnostics and check your installation or authentication.",
  };
}

function formatCcsExitError(code, signal, diagnosticText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyCcsExitDiagnostics(code, signal, diagnosticText);
  return new Error(`CCS CLI ${status} (${category}). ${hint}`);
}

function classifyCcsProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `CCS CLI version probe timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'ccs --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `CCS CLI version probe failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update CCS_BINARY.`;
  }
  if (code === "ENOENT") {
    return "CCS CLI version probe failed (missing binary or dependency: ENOENT). Verify that CCS CLI is installed properly or update CCS_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "CCS CLI version probe failed (invalid executable: ENOEXEC). Verify that CCS_BINARY points to a runnable executable.";
  }
  return `CCS CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that CCS CLI is installed and CCS_BINARY points to a valid executable.`;
}

function extractCcsVersion(stdout) {
  const text = String(stdout || "").slice(0, 4096);
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/.exec(text);
  return match ? match[1].slice(0, 64) : null;
}

function probeCcsBinary(binary) {
  const probeTimeoutMs = resolveTimeoutMs("CCS_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  let probeSpec;
  try {
    probeSpec = resolveSpawnSpec(binary, ["--version"]);
  } catch {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: "CCS CLI version probe failed (invalid executable specification). Verify CCS_BINARY points to a valid executable.",
    };
  }

  let tempCcsDir = null;
  let out;
  try {
    tempCcsDir = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-ccs-probe-"));
    const probeEnv = { ...process.env, CCS_DIR: tempCcsDir };
    delete probeEnv.CCS_NO_PRE_DISPATCH;
    out = spawnSync(probeSpec.command, probeSpec.args, {
      encoding: "utf8",
      timeout: probeTimeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
      env: probeEnv,
      ...probeSpec.options,
    });
  } catch (err) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: classifyCcsProbeSpawnError(err, probeTimeoutMs),
    };
  } finally {
    if (tempCcsDir) {
      try {
        fs.rmSync(tempCcsDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }

  if (out.error) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: classifyCcsProbeSpawnError(out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyCcsExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      binary_path: null,
      version: null,
      error: `CCS CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyCcsExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      binary_path: null,
      version: null,
      error: `CCS CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  return {
    available: true,
    binary_path: binary,
    version: extractCcsVersion(out.stdout),
    error: null,
  };
}

function runCcsPrompt(parsedSession, text) {
  const { sessionId, profile, nativeId } = parsedSession;
  const { binary, error: binaryError } = inspectCcsBinary();
  if (!binary) {
    const err = new Error(binaryError || MISSING_CCS_BINARY_ERROR);
    err.rpcCode = -32000;
    return Promise.reject(err);
  }
  const promptTimeoutMs = resolveTimeoutMs("CCS_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS);

  let st = sessionState.get(sessionId);
  if (st && st.profile !== profile) {
    const err = new Error(
      `Profile mismatch: session "${sessionId}" is bound to account profile "${st.profile}", cannot run under "${profile}".`,
    );
    err.rpcCode = -32602;
    return Promise.reject(err);
  }
  if (st?.child) {
    const err = new Error(`Session "${sessionId}" already has an active prompt in flight.`);
    err.rpcCode = -32000;
    return Promise.reject(err);
  }
  if (!st) {
    st = {
      sessionId,
      profile,
      nativeId,
      remoteSessionId: null,
      cwd: ".",
      isNew: false,
      child: null,
      cancelled: false,
    };
    sessionState.set(sessionId, st);
  }

  const args = st.isNew
    ? [profile, "-p", text, "--output-format", "stream-json", "--verbose"]
    : [
        profile,
        "--resume",
        st.remoteSessionId || nativeId,
        "-p",
        text,
        "--output-format",
        "stream-json",
        "--verbose",
      ];

  return new Promise((resolve, reject) => {
    let spawnSpec;
    try {
      spawnSpec = resolveSpawnSpec(binary, args);
    } catch (err) {
      reject(err);
      return;
    }

    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: st.cwd && fs.existsSync(st.cwd) ? st.cwd : undefined,
      env: { ...process.env, CCS_NO_PRE_DISPATCH: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      ...spawnSpec.options,
    });

    st.child = child;
    st.cancelled = false;
    activeChildren.add(child);
    const untrackChild = () => activeChildren.delete(child);
    child.once("exit", untrackChild);
    child.once("close", untrackChild);
    child.once("error", untrackChild);
    let settled = false;

    const stderrCollector = createStderrCollector();
    let lastResultError = "";
    let emittedAssistantText = false;

    child.stderr.on("data", (chunk) => {
      stderrCollector.append(chunk);
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (settled || st.cancelled) return;
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let val;
      try {
        val = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (typeof val.session_id === "string" && isValidNativeSessionId(val.session_id)) {
        st.remoteSessionId = val.session_id;
      }

      if (val.type === "assistant" && Array.isArray(val.message?.content)) {
        for (const block of val.message.content) {
          if (block?.type === "text" && typeof block.text === "string" && block.text) {
            emittedAssistantText = true;
            sendUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: block.text },
            });
          } else if (block?.type === "tool_use") {
            sendUpdate(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: String(block.id || "ccs_tool"),
              kind: "execute",
              title: String(block.name || "Tool"),
            });
          }
        }
      } else if (
        val.type === "content_block_delta" &&
        val.delta?.type === "text_delta" &&
        typeof val.delta.text === "string" &&
        val.delta.text
      ) {
        emittedAssistantText = true;
        sendUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: val.delta.text },
        });
      } else if (
        val.type === "stream_event" &&
        val.event?.type === "content_block_delta" &&
        val.event?.delta?.type === "text_delta" &&
        typeof val.event.delta.text === "string" &&
        val.event.delta.text
      ) {
        emittedAssistantText = true;
        sendUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: val.event.delta.text },
        });
      } else if (val.type === "text") {
        const chunk = typeof val.text === "string" ? val.text : (typeof val.data === "string" ? val.data : "");
        if (chunk) {
          emittedAssistantText = true;
          sendUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: chunk },
          });
        }
      } else if (val.type === "result") {
        if (val.is_error && typeof val.result === "string" && val.result.trim()) {
          lastResultError = val.result.trim();
        } else if (!emittedAssistantText && typeof val.result === "string" && val.result) {
          emittedAssistantText = true;
          sendUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: val.result },
          });
        }
      }
    });

    const cleanup = () => {
      clearTimeout(promptTimer);
      if (st.child === child) st.child = null;
    };

    const promptTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      stopChild(child);
      if (st.cancelled) {
        resolve({ stopReason: "cancelled" });
        return;
      }
      const err = new Error(
        `CCS CLI prompt timed out after ${formatDuration(promptTimeoutMs)}. Run 'ccs' in a terminal to verify your account profile authentication and CLI responsiveness.`,
      );
      err.rpcCode = -32000;
      reject(err);
    }, promptTimeoutMs);

    child.on("error", (err) => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(formatCcsSpawnError(err));
    });

    child.on("close", (code, signal) => {
      cleanup();
      if (settled) return;
      settled = true;
      if (st.cancelled) {
        resolve({ stopReason: "cancelled" });
      } else if (code === 0) {
        st.isNew = false;
        resolve({ stopReason: "end_turn" });
      } else {
        const diagnosticText = [lastResultError, stderrCollector.getText()].filter(Boolean).join("\n");
        reject(formatCcsExitError(code, signal, diagnosticText));
      }
    });
  });
}

function getRequestedProfile(params) {
  const raw = params?._meta?.profile ?? params?.profile;
  if (raw === undefined || raw === null || raw === "") return null;
  return String(raw).trim();
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: "1.0",
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: true },
          capabilities: {
            discover: true,
            launch: true,
            resume: true,
            models: false,
            history: false,
            approvals: false,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const { binary, error } = inspectCcsBinary();
        if (!binary) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error,
          });
          break;
        }
        sendResult(id, probeCcsBinary(binary));
        break;
      }
      case "agenthub/discover": {
        const catalog = loadProfileCatalog();
        sendResult(id, {
          sessions: [],
          profiles: catalog.accounts,
        });
        break;
      }
      case "session/new": {
        const catalog = loadProfileCatalog();
        let profile = getRequestedProfile(params);
        if (!profile) {
          if (catalog.defaultProfile && catalog.accountsMap.has(catalog.defaultProfile)) {
            profile = catalog.defaultProfile;
          } else if (catalog.accounts.length === 1) {
            profile = catalog.accounts[0].name;
          } else if (catalog.accounts.length === 0) {
            sendError(
              id,
              -32602,
              "No CCS account profiles found in ~/.ccs/config.yaml or ~/.ccs/profiles.json. Create one externally with \"ccs auth create <name>\".",
            );
            break;
          } else {
            sendError(
              id,
              -32602,
              `Multiple CCS account profiles found (${catalog.accounts.map((p) => p.name).join(", ")}). Specify _meta.profile to select one.`,
            );
            break;
          }
        }
        assertSupportedAccountProfile(profile, catalog);
        const nativeId = crypto.randomUUID();
        const sessionId = formatCompositeSessionId(profile, nativeId);
        const cwd = String(params?.cwd || ".");
        sessionState.set(sessionId, {
          sessionId,
          profile,
          nativeId,
          remoteSessionId: null,
          cwd,
          isNew: true,
          child: null,
          cancelled: false,
        });
        sendResult(id, { sessionId, profile, cwd });
        break;
      }
      case "session/load": {
        const parsed = parseCompositeSessionId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!parsed) {
          sendError(id, -32602, "Invalid sessionId: expected ccs_<profile>__<nativeId>");
          break;
        }
        const requestedProfile = getRequestedProfile(params);
        if (requestedProfile && requestedProfile !== parsed.profile) {
          sendError(
            id,
            -32602,
            `Profile mismatch: session "${parsed.sessionId}" is bound to account profile "${parsed.profile}", cannot resume under "${requestedProfile}".`,
          );
          break;
        }
        const catalog = loadProfileCatalog();
        assertSupportedAccountProfile(parsed.profile, catalog);
        const existing = sessionState.get(parsed.sessionId);
        if (existing && existing.profile !== parsed.profile) {
          sendError(
            id,
            -32602,
            `Profile mismatch: session "${parsed.sessionId}" is bound to account profile "${existing.profile}".`,
          );
          break;
        }
        const cwd = String(params?.cwd || existing?.cwd || ".");
        if (existing) {
          existing.cwd = cwd;
          if (!existing.child) {
            existing.isNew = false;
          }
        } else {
          sessionState.set(parsed.sessionId, {
            sessionId: parsed.sessionId,
            profile: parsed.profile,
            nativeId: parsed.nativeId,
            remoteSessionId: null,
            cwd,
            isNew: false,
            child: null,
            cancelled: false,
          });
        }
        sendResult(id, { sessionId: parsed.sessionId, profile: parsed.profile, cwd });
        break;
      }
      case "session/prompt": {
        const parsed = parseCompositeSessionId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!parsed) {
          sendError(id, -32602, "Invalid sessionId: expected ccs_<profile>__<nativeId>");
          break;
        }
        const requestedProfile = getRequestedProfile(params);
        if (requestedProfile && requestedProfile !== parsed.profile) {
          sendError(
            id,
            -32602,
            `Profile mismatch: session "${parsed.sessionId}" is bound to account profile "${parsed.profile}", cannot prompt under "${requestedProfile}".`,
          );
          break;
        }
        const catalog = loadProfileCatalog();
        assertSupportedAccountProfile(parsed.profile, catalog);
        const text = extractPromptText(params?.prompt);
        if (!text.trim()) {
          sendError(id, -32602, "Prompt text must not be empty");
          break;
        }
        const outcome = await runCcsPrompt(parsed, text);
        sendResult(id, outcome);
        break;
      }
      case "session/cancel": {
        const rawSessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
        const outcome = cancelSession(rawSessionId);
        if (!outcome.valid) {
          sendError(id, -32602, "Invalid sessionId: expected ccs_<profile>__<nativeId>");
          break;
        }
        sendResult(id, { cancelled: outcome.cancelled, stopReason: "cancelled" });
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const code = typeof err?.rpcCode === "number" ? err.rpcCode : -32000;
    sendError(id, code, err instanceof Error ? err.message : String(err));
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  let shuttingDown = false;
  const shutdownAndExit = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdownAllChildren().finally(() => {
      process.exit(exitCode);
    });
  };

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
    if (msg.method === "session/cancel" && msg.id === undefined) {
      cancelSession(typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "");
      return;
    }
    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });
  rl.on("close", () => {
    shutdownAndExit(0);
  });
  process.on("SIGTERM", () => {
    shutdownAndExit(0);
  });
  process.on("SIGINT", () => {
    shutdownAndExit(0);
  });
}
