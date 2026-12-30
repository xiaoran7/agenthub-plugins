import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-grok-build-acp";
const PLUGIN_VERSION = "1.0.2";
const STDERR_CAPTURE_LIMIT = 4096;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_KILL_GRACE_MS = 500;

function resolveTimeoutMs(envName, fallbackMs) {
  const raw = (process.env[envName] || "").trim();
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallbackMs;
}

function formatDuration(ms) {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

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

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function discoverGrokHome() {
  const override = (process.env.GROK_HOME || "").trim();
  return override || path.join(homeDir(), ".grok");
}

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith("grok_") ? id : `grok_${id}`;
}

function toNativeId(id) {
  if (typeof id !== "string" || !id) return "";
  return id.startsWith("grok_") ? id.slice(5) : id;
}

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidNativeSessionId(nativeId) {
  if (typeof nativeId !== "string" || !nativeId) return false;
  if (nativeId === "." || nativeId === ".." || nativeId.includes("\0")) return false;
  return NATIVE_SESSION_ID_RE.test(nativeId);
}

function isContainedPath(parentDir, targetPath) {
  const prefix = parentDir.endsWith(path.sep) ? parentDir : `${parentDir}${path.sep}`;
  return targetPath.startsWith(prefix);
}

function resolveContainedSessionFile(sessionsDir, groupName, nativeId, fileName) {
  if (!isValidNativeSessionId(nativeId)) return null;
  const groupDir = path.resolve(sessionsDir, groupName);
  const candidate = path.resolve(groupDir, nativeId, fileName);
  if (!isContainedPath(groupDir, candidate)) return null;
  try {
    const realGroupDir = fs.realpathSync(groupDir);
    const realCandidate = fs.realpathSync(candidate);
    if (!isContainedPath(realGroupDir, realCandidate)) return null;
    if (!fs.statSync(realCandidate).isFile()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

function parseNpmCmdTarget(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, "utf8").slice(0, 8192);
    const patterns = [
      /"%dp0%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%~dp0%?[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%_basedir%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /%(?:dp0%|~dp0%?)[\\/]?([^\s"\r\n]+\.(?:mjs|cjs|js))/i,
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
    const quote = (value) => (!value || /[\s()]/.test(value) ? `"${value}"` : value);
    return {
      command: quote(bin),
      args: args.map(quote),
      options: { shell: true, windowsHide: true },
    };
  }
  return {
    command: bin,
    args,
    options: platform === "win32" ? { windowsHide: true } : {},
  };
}

function isExecutableFile(candidate, platform = process.platform) {
  try {
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function inspectGrokBinary() {
  const override = (process.env.GROK_BINARY || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error: `GROK_BINARY points to a path that does not exist: ${override}. Update or unset GROK_BINARY to use default Grok CLI discovery.`,
        };
      }
      if (!fs.statSync(override).isFile()) {
        return {
          binary: null,
          error: `GROK_BINARY must point to a file, not a directory: ${override}. Update or unset GROK_BINARY to use default Grok CLI discovery.`,
        };
      }
      if (process.platform !== "win32") {
        try {
          fs.accessSync(override, fs.constants.X_OK);
        } catch (err) {
          const code = err && typeof err === "object" && err.code ? err.code : "EACCES";
          return {
            binary: null,
            error: `GROK_BINARY is not executable (${override}): permission error (${code}). Ensure the binary is executable (for example, chmod +x) or update GROK_BINARY.`,
          };
        }
      }
      return { binary: override, error: null };
    } catch (err) {
      return {
        binary: null,
        error: `GROK_BINARY cannot be accessed (${override}): ${err instanceof Error ? err.message : String(err)}. Update or unset GROK_BINARY and try again.`,
      };
    }
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "grok"),
    path.join(home, ".local", "bin", "grok.exe"),
    path.join(home, ".local", "bin", "grok.cmd"),
    path.join(home, "AppData", "Roaming", "npm", "grok.cmd"),
  ];
  for (const c of candidates) {
    if (isExecutableFile(c)) return { binary: c, error: null };
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `grok${ext}`);
      if (isExecutableFile(full)) return { binary: full, error: null };
    }
  }
  return {
    binary: null,
    error: "Grok CLI was not found in PATH or ~/.local/bin. Install the Grok CLI or set GROK_BINARY to its executable path.",
  };
}

function discoverGrokBinary() {
  return inspectGrokBinary().binary;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function parseTimeMs(str) {
  if (!str) return 0;
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? ms : 0;
}

function discoverSessions() {
  const grokHome = discoverGrokHome();
  const sessionsDir = path.join(grokHome, "sessions");
  if (!fs.existsSync(sessionsDir) || !fs.statSync(sessionsDir).isDirectory()) return [];

  const activeSet = new Set();
  const activeArr = readJsonSafe(path.join(grokHome, "active_sessions.json"));
  if (Array.isArray(activeArr)) {
    for (const item of activeArr) {
      if (item?.session_id) activeSet.add(String(item.session_id));
    }
  }

  const hasBinary = Boolean(discoverGrokBinary());
  const out = [];
  for (const group of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    const groupDir = path.join(sessionsDir, group.name);
    let groupCwd = "";
    const cwdMarker = path.join(groupDir, ".cwd");
    if (fs.existsSync(cwdMarker)) {
      try {
        groupCwd = fs.readFileSync(cwdMarker, "utf8").trim();
      } catch {
        // ignore
      }
    }
    for (const child of fs.readdirSync(groupDir, { withFileTypes: true })) {
      if (!child.isDirectory()) continue;
      const summaryPath = path.join(groupDir, child.name, "summary.json");
      const summary = readJsonSafe(summaryPath);
      if (!summary) continue;
      const rawId = String(summary.info?.id || child.name).trim();
      if (!rawId) continue;
      const cwd = String(summary.info?.cwd || groupCwd || ".").trim() || ".";
      const timeMs =
        parseTimeMs(summary.last_active_at) ||
        parseTimeMs(summary.updated_at) ||
        parseTimeMs(summary.created_at) ||
        Math.floor(fs.statSync(summaryPath).mtimeMs || 0);
      out.push({
        id: toPrefixedId(rawId),
        cwd,
        title: typeof summary.generated_title === "string" ? summary.generated_title.trim().slice(0, 160) : null,
        model: summary.current_model_id || null,
        last_activity_at_ms: timeMs,
        resumable: hasBinary,
        status: { type: activeSet.has(rawId) ? "running" : "idle" },
      });
    }
  }
  out.sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0));
  return out.slice(0, 200);
}

function findSessionCwd(nativeId) {
  if (!isValidNativeSessionId(nativeId)) return null;
  const grokHome = discoverGrokHome();
  const sessionsDir = path.join(grokHome, "sessions");
  if (!fs.existsSync(sessionsDir)) return null;
  for (const group of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    const summaryPath = resolveContainedSessionFile(sessionsDir, group.name, nativeId, "summary.json");
    const summary = summaryPath ? readJsonSafe(summaryPath) : null;
    if (summary?.info?.cwd) return String(summary.info.cwd);
    const cwdMarker = path.join(sessionsDir, group.name, ".cwd");
    if (fs.existsSync(cwdMarker)) {
      try {
        const val = fs.readFileSync(cwdMarker, "utf8").trim();
        if (val) return val;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

function findUpdatesFile(nativeId) {
  if (!isValidNativeSessionId(nativeId)) return null;
  const grokHome = discoverGrokHome();
  const sessionsDir = path.join(grokHome, "sessions");
  if (!fs.existsSync(sessionsDir)) return null;
  for (const group of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    const updates = resolveContainedSessionFile(sessionsDir, group.name, nativeId, "updates.jsonl");
    if (updates) return updates;
  }
  return null;
}

const HISTORY_TAIL_LINES = 600;
const TAIL_READ_CHUNK_BYTES = 64 * 1024;

export async function readTailLines(
  filePath,
  maxLines = HISTORY_TAIL_LINES,
  chunkSize = TAIL_READ_CHUNK_BYTES,
) {
  if (!Number.isFinite(maxLines) || maxLines <= 0) return [];
  const stepBytes = Math.max(
    1,
    Math.floor(Number.isFinite(chunkSize) ? chunkSize : TAIL_READ_CHUNK_BYTES),
  );
  const handle = await fsp.open(filePath, "r");
  try {
    const stat = await handle.stat();
    let position = stat.size;
    if (position <= 0) return [];

    const chunks = [];
    let completeNonEmptyLines = 0;
    let currentLineHasContent = false;

    while (position > 0 && completeNonEmptyLines < maxLines) {
      const readSize = Math.min(stepBytes, position);
      position -= readSize;
      const buf = Buffer.allocUnsafe(readSize);
      let chunkOffset = 0;
      while (chunkOffset < readSize) {
        const { bytesRead } = await handle.read(
          buf,
          chunkOffset,
          readSize - chunkOffset,
          position + chunkOffset,
        );
        if (bytesRead <= 0) break;
        chunkOffset += bytesRead;
      }
      if (chunkOffset === 0) break;
      if (chunkOffset < readSize && chunks.length > 0) break;

      const slice = chunkOffset === readSize ? buf : buf.subarray(0, chunkOffset);
      let cutOffset = 0;

      for (let i = chunkOffset - 1; i >= 0; i -= 1) {
        const byte = slice[i];
        if (byte === 0x0a) {
          if (currentLineHasContent) {
            completeNonEmptyLines += 1;
            currentLineHasContent = false;
            if (completeNonEmptyLines >= maxLines) {
              cutOffset = i + 1;
              break;
            }
          }
        } else if (byte !== 0x0d) {
          currentLineHasContent = true;
        }
      }

      if (cutOffset < chunkOffset) {
        chunks.push(cutOffset === 0 ? slice : slice.subarray(cutOffset));
      }
    }

    if (chunks.length === 0) return [];
    chunks.reverse();
    const tailText = Buffer.concat(chunks).toString("utf8");
    return tailText.split(/\r?\n/).filter(Boolean).slice(-maxLines);
  } finally {
    await handle.close();
  }
}

async function loadHistory(sessionId) {
  const nativeId = toNativeId(sessionId);
  const updatesPath = findUpdatesFile(nativeId);
  if (!updatesPath) return [];
  const lines = await readTailLines(updatesPath, HISTORY_TAIL_LINES);
  const items = [];
  let idx = 0;
  let assistantBuf = "";

  const flushAssistant = () => {
    const trimmed = assistantBuf.trim();
    if (trimmed) {
      idx += 1;
      items.push({ id: `grok_hist_${idx}`, type: "agentMessage", text: trimmed });
    }
    assistantBuf = "";
  };

  for (const line of lines) {
    let val;
    try {
      val = JSON.parse(line);
    } catch {
      continue;
    }
    const kind = val.type || val.role || "";
    if (kind === "user" || val.role === "user") {
      flushAssistant();
      const text = String(val.text || val.data || val.content || "").trim();
      if (text) {
        idx += 1;
        items.push({ id: `grok_hist_${idx}`, type: "userMessage", text });
      }
    } else if (kind === "text") {
      assistantBuf += String(val.data || val.text || "");
    } else if (kind === "end" || kind === "assistant") {
      const endText = String(val.text || val.data || val.content || "");
      if (endText && !assistantBuf) assistantBuf = endText;
      flushAssistant();
    } else if (kind === "tool_call") {
      flushAssistant();
      idx += 1;
      items.push({
        id: `grok_hist_${idx}`,
        type: "commandExecution",
        command: String(val.toolName || val.name || "tool"),
        output: "",
        status: "running",
      });
    } else if (kind === "tool_call_update") {
      flushAssistant();
      idx += 1;
      items.push({
        id: `grok_hist_${idx}`,
        type: "commandExecution",
        command: String(val.toolName || val.name || "tool"),
        output: typeof val.output === "string" ? val.output : "",
        status: String(val.status || "completed"),
      });
    }
  }
  flushAssistant();
  return items;
}

function listModels() {
  const grokHome = discoverGrokHome();
  const seen = new Set();
  const models = [];
  const add = (id) => {
    const clean = String(id || "").trim();
    if (!clean || seen.has(clean.toLowerCase())) return;
    seen.add(clean.toLowerCase());
    models.push({ id: clean, name: clean, display_name: clean, upstream_provider: "grok-config" });
  };
  for (const cfgName of ["config.json", "settings.json"]) {
    const val = readJsonSafe(path.join(grokHome, cfgName));
    if (!val || typeof val !== "object") continue;
    for (const k of ["model", "default_model", "current_model_id"]) add(val[k]);
    if (Array.isArray(val.models)) {
      for (const item of val.models) {
        add(typeof item === "string" ? item : item?.id);
      }
    }
  }
  return models;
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
    params: { sessionId: toPrefixedId(sessionId), update },
  });
}

const sessionState = new Map();
const activeChildren = new Set();
const activeTempFiles = new Set();

function unlinkTempFile(filePath) {
  if (!filePath) return;
  activeTempFiles.delete(filePath);
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

function isChildRunning(child) {
  return Boolean(child && child.exitCode === null && child.signalCode === null);
}

function forceKillChild(child) {
  if (!isChildRunning(child)) return;
  try {
    if (process.platform === "win32" && child.pid) {
      const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 2000,
      });
      if (result.status === 0) return;
    }
    child.kill("SIGKILL");
  } catch {
    // ignore
  }
}

function terminateChild(
  child,
  { graceMs = resolveTimeoutMs("GROK_KILL_GRACE_MS", DEFAULT_KILL_GRACE_MS), keepAlive = false } = {},
) {
  if (!isChildRunning(child)) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let killTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      resolve();
    };
    child.once("exit", finish);
    child.once("close", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    if (!isChildRunning(child)) {
      finish();
      return;
    }
    const delay = Math.max(0, Number.isFinite(graceMs) ? Math.floor(graceMs) : DEFAULT_KILL_GRACE_MS);
    if (delay === 0) {
      forceKillChild(child);
      finish();
      return;
    }
    killTimer = setTimeout(() => {
      forceKillChild(child);
      const postKill = setTimeout(finish, 100);
      if (!keepAlive) postKill.unref?.();
    }, delay);
    if (!keepAlive) killTimer.unref?.();
  });
}

function formatGrokSpawnError(binary, err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES") {
    return new Error(
      `Failed to launch Grok CLI (${binary}): permission denied (EACCES). Ensure the binary is executable (for example, chmod +x) or update GROK_BINARY.`,
    );
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Failed to launch Grok CLI (${binary}): ${detail}. Verify that the Grok CLI is installed and GROK_BINARY points to a valid executable.`,
  );
}

function classifyGrokExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'grok' in a terminal to check your installation.",
    };
  }
  const text = String(stderrText || "");
  if (
    /\b(unauthenticated|unauthorized|auth(?:entication|orization)?\s*(?:required|failed|error|expired)|invalid\s+api[\s_-]?key|api[\s_-]?key\s+(?:missing|invalid|required)|please\s+(?:sign\s*in|log\s*in|login|authenticate)|not\s+(?:logged|signed)\s+in|401)\b/i.test(
      text,
    )
  ) {
    return {
      category: "authentication error",
      hint: "Run 'grok' in a terminal to sign in or verify your API key.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'grok' in a terminal to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Grok CLI is installed properly or update GROK_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'grok' in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'grok' in a terminal to inspect local diagnostics and check your installation or authentication.",
  };
}

function formatGrokExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyGrokExitDiagnostics(code, signal, stderrText);
  return new Error(`Grok CLI ${status} (${category}). ${hint}`);
}

function classifyGrokProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `Grok CLI version probe timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'grok --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Grok CLI version probe failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update GROK_BINARY.`;
  }
  if (code === "ENOENT") {
    return "Grok CLI version probe failed (missing binary or dependency: ENOENT). Verify that Grok CLI is installed properly or update GROK_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "Grok CLI version probe failed (invalid executable: ENOEXEC). Verify that GROK_BINARY points to a runnable executable.";
  }
  return `Grok CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that Grok CLI is installed and GROK_BINARY points to a valid executable.`;
}

function parseGrokVersion(stdout) {
  const firstLine = String(stdout || "").trim().split(/\r?\n/, 1)[0].trim();
  const match = firstLine.match(
    /^(?:grok(?:[- ](?:cli|build))?\s+)?(v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)(?:\s+\([a-f0-9]+\))?$/i,
  );
  return match ? match[1].slice(0, 80) : null;
}

function probeGrokBinary(binary) {
  const probeTimeoutMs = resolveTimeoutMs("GROK_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  let probeSpec;
  try {
    probeSpec = resolveSpawnSpec(binary, ["--version"]);
  } catch {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: "Grok CLI version probe failed (invalid executable specification). Verify GROK_BINARY points to a valid executable.",
    };
  }
  const out = spawnSync(probeSpec.command, probeSpec.args, {
    encoding: "utf8",
    timeout: probeTimeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
    ...probeSpec.options,
  });
  if (out.error) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: classifyGrokProbeSpawnError(out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyGrokExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      binary_path: null,
      version: null,
      error: `Grok CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyGrokExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      binary_path: null,
      version: null,
      error: `Grok CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  return {
    available: true,
    binary_path: binary,
    version: parseGrokVersion(out.stdout),
    error: null,
  };
}

function runGrokPrompt(nativeId, text, meta) {
  if (!isValidNativeSessionId(nativeId)) {
    return Promise.reject(new Error("Invalid sessionId"));
  }
  const { binary, error } = inspectGrokBinary();
  if (!binary) {
    return Promise.reject(new Error(error));
  }
  const st = sessionState.get(nativeId) || { cwd: ".", isNew: false };
  const tmpFile = path.join(os.tmpdir(), `agenthub_grok_prompt_${crypto.randomUUID()}.txt`);
  fs.writeFileSync(tmpFile, text, "utf8");
  activeTempFiles.add(tmpFile);
  st.tmpFile = tmpFile;
  const args = st.isNew
    ? ["--prompt-file", tmpFile, "--output-format", "streaming-json"]
    : ["--resume", nativeId, "--prompt-file", tmpFile, "--output-format", "streaming-json"];
  const model = meta?.model || st.model;
  if (model) args.push("--model", String(model));
  const promptTimeoutMs = resolveTimeoutMs("GROK_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS);

  return new Promise((resolve, reject) => {
    let spawnSpec;
    try {
      spawnSpec = resolveSpawnSpec(binary, args);
    } catch (err) {
      unlinkTempFile(tmpFile);
      if (st.tmpFile === tmpFile) st.tmpFile = null;
      reject(err);
      return;
    }
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: st.cwd && fs.existsSync(st.cwd) ? st.cwd : undefined,
      stdio: ["ignore", "pipe", "pipe"],
      ...spawnSpec.options,
    });
    activeChildren.add(child);
    const untrackChild = () => activeChildren.delete(child);
    child.once("exit", untrackChild);
    child.once("close", untrackChild);
    child.once("error", untrackChild);

    st.child = child;
    st.cancelled = false;
    sessionState.set(nativeId, st);

    const stderrCollector = createStderrCollector();
    if (child.stderr) {
      child.stderr.on("data", (chunk) => stderrCollector.append(chunk));
    }

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let val;
      try {
        val = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (val.type === "text" && typeof val.data === "string" && val.data) {
        sendUpdate(nativeId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: val.data },
        });
      } else if (val.type === "tool_call") {
        sendUpdate(nativeId, {
          sessionUpdate: "tool_call",
          toolCallId: String(val.id || "grok_tool"),
          kind: "execute",
          title: String(val.toolName || "Tool"),
        });
      } else if (val.type === "tool_call_update") {
        sendUpdate(nativeId, {
          sessionUpdate: "tool_call_update",
          toolCallId: String(val.id || "grok_tool"),
          status: String(val.status || "completed"),
        });
      }
    });

    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      unlinkTempFile(tmpFile);
      if (st.tmpFile === tmpFile) st.tmpFile = null;
      if (st.child === child) st.child = null;
    };

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateChild(child);
      reject(
        new Error(
          `Grok CLI prompt timed out after ${formatDuration(promptTimeoutMs)}. Run 'grok' in a terminal to complete sign-in or verify the CLI is responsive.`,
        ),
      );
    }, promptTimeoutMs);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(formatGrokSpawnError(binary, err));
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      st.isNew = false;
      if (st.cancelled) {
        resolve({ stopReason: "cancelled" });
      } else if (code === 0) {
        resolve({ stopReason: "end_turn" });
      } else {
        reject(formatGrokExitError(code, signal, stderrCollector.getText()));
      }
    });
  });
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
            models: true,
            history: true,
            approvals: false,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const { binary, error } = inspectGrokBinary();
        if (!binary) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error,
          });
          break;
        }
        sendResult(id, probeGrokBinary(binary));
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: discoverSessions() });
        break;
      }
      case "agenthub/models": {
        sendResult(id, { models: listModels() });
        break;
      }
      case "agenthub/history": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendResult(id, { items: [] });
          break;
        }
        sendResult(id, { items: await loadHistory(nativeId) });
        break;
      }
      case "session/new": {
        const nativeId = crypto.randomUUID();
        const cwd = String(params?.cwd || ".");
        sessionState.set(nativeId, {
          cwd,
          model: params?._meta?.model || null,
          isNew: true,
          child: null,
          cancelled: false,
        });
        sendResult(id, { sessionId: toPrefixedId(nativeId) });
        break;
      }
      case "session/load": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const cwd = String(params?.cwd || findSessionCwd(nativeId) || ".");
        sessionState.set(nativeId, { cwd, model: null, isNew: false, child: null, cancelled: false });
        sendResult(id, { sessionId: toPrefixedId(nativeId), cwd });
        break;
      }
      case "session/prompt": {
        const nativeId = toNativeId(typeof params?.sessionId === "string" ? params.sessionId : "");
        if (!isValidNativeSessionId(nativeId)) {
          sendError(id, -32602, "Invalid sessionId");
          break;
        }
        const text = (Array.isArray(params?.prompt) ? params.prompt : [])
          .map((p) => (typeof p?.text === "string" ? p.text : ""))
          .filter(Boolean)
          .join("\n");
        const outcome = await runGrokPrompt(nativeId, text, params?._meta || {});
        sendResult(id, outcome);
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    sendError(id, -32000, err instanceof Error ? err.message : String(err));
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let shutdownPromise = null;

  const reapAll = (keepAlive = true) => {
    if (!shutdownPromise) {
      for (const tmpFile of [...activeTempFiles]) {
        unlinkTempFile(tmpFile);
      }
      for (const st of sessionState.values()) {
        if (st.tmpFile) {
          unlinkTempFile(st.tmpFile);
          st.tmpFile = null;
        }
        if (isChildRunning(st.child)) {
          st.cancelled = true;
        }
      }
      const running = [...activeChildren].filter(isChildRunning);
      shutdownPromise =
        running.length === 0
          ? Promise.resolve()
          : Promise.all(running.map((child) => terminateChild(child, { keepAlive }))).finally(() => {
              for (const tmpFile of [...activeTempFiles]) {
                unlinkTempFile(tmpFile);
              }
            });
    }
    return shutdownPromise;
  };

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.method === "session/cancel") {
      const nativeId = toNativeId(typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "");
      if (!isValidNativeSessionId(nativeId)) {
        if (msg.id !== undefined) {
          sendError(msg.id, -32602, "Invalid sessionId");
        }
        return;
      }
      const st = sessionState.get(nativeId);
      if (isChildRunning(st?.child)) {
        st.cancelled = true;
        void terminateChild(st.child);
      }
      if (msg.id !== undefined) {
        sendResult(msg.id, { cancelled: true });
      }
      return;
    }
    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  rl.on("close", () => {
    void reapAll(true);
  });

  process.on("SIGTERM", () => {
    rl.close();
    void reapAll(true).finally(() => process.exit(0));
  });

  process.on("SIGINT", () => {
    rl.close();
    void reapAll(true).finally(() => process.exit(0));
  });
}
