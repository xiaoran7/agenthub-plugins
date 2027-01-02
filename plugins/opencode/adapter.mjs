import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-opencode-acp";
const PLUGIN_VERSION = "1.0.1";
const SESSION_PREFIX = "opencode_";
const DEFAULT_METADATA_TIMEOUT_MS = 4500;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 500;
const STDERR_CAPTURE_LIMIT = 4096;

function resolveTimeoutMs(envName, fallbackMs) {
  const raw = (process.env[envName] || "").trim();
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : fallbackMs;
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

function getMetadataTimeoutMs() {
  const raw = Number(process.env.OPENCODE_METADATA_TIMEOUT_MS || DEFAULT_METADATA_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_METADATA_TIMEOUT_MS;
  return Math.max(500, Math.min(5000, Math.floor(raw)));
}

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`;
}

function toNativeId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
}

function parseNpmCmdTarget(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, "utf8").slice(0, 8192);
    const patterns = [
      /"%(?:dp0%|~dp0)[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%_basedir%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /%(?:dp0%|~dp0)[\\/]?([^\s"\r\n]+\.(?:mjs|cjs|js))/i,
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

function isExecutableFile(filePath) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return false;
    }
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function inspectOpencodeBinary() {
  const override = (process.env.OPENCODE_BINARY || "").trim();
  if (override) {
    try {
      if (!fs.existsSync(override)) {
        return {
          binary: null,
          error: `OPENCODE_BINARY points to a path that does not exist: ${override}. Update or unset OPENCODE_BINARY to use default OpenCode CLI discovery.`,
        };
      }
      if (!fs.statSync(override).isFile()) {
        return {
          binary: null,
          error: `OPENCODE_BINARY must point to a file, not a directory: ${override}. Update or unset OPENCODE_BINARY to use default OpenCode CLI discovery.`,
        };
      }
      return { binary: override, error: null };
    } catch (err) {
      return {
        binary: null,
        error: `OPENCODE_BINARY cannot be accessed (${override}): ${err instanceof Error ? err.message : String(err)}. Update or unset OPENCODE_BINARY and try again.`,
      };
    }
  }
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const candidates = [
    path.join(home, ".opencode", "bin", "opencode"),
    path.join(home, ".opencode", "bin", "opencode.exe"),
    path.join(home, ".local", "bin", "opencode"),
    path.join(home, ".local", "bin", "opencode.exe"),
    path.join(home, ".cargo", "bin", "opencode"),
    path.join(home, ".cargo", "bin", "opencode.exe"),
    path.join(home, ".bun", "bin", "opencode"),
    path.join(home, ".bun", "bin", "opencode.exe"),
    path.join(home, "AppData", "Roaming", "npm", "opencode.cmd"),
  ];
  for (const c of candidates) {
    if (isExecutableFile(c)) return { binary: c, error: null };
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `opencode${ext}`);
      if (isExecutableFile(full)) return { binary: full, error: null };
    }
  }
  return {
    binary: null,
    error: "OpenCode CLI was not found in OPENCODE_BINARY, PATH, or standard installation directories. Install OpenCode or set OPENCODE_BINARY to its executable path.",
  };
}

function discoverOpencodeBinary() {
  return inspectOpencodeBinary().binary;
}

function formatOpencodeSpawnError(bin, err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch OpenCode CLI (${bin}): permission denied (${code}). Ensure the binary is executable (for example, chmod +x) or update OPENCODE_BINARY.`,
    );
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Failed to launch OpenCode CLI (${bin}): ${detail}. Verify that OpenCode CLI is installed and OPENCODE_BINARY points to a valid executable.`,
  );
}

function classifyOpencodeExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'opencode' in a terminal to check your installation.",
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
      hint: "Run 'opencode' in a terminal to sign in or refresh your credentials.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'opencode' in a terminal to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that OpenCode CLI is installed properly or update OPENCODE_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'opencode' in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'opencode' in a terminal to inspect local diagnostics and check your installation or authentication.",
  };
}

function formatOpencodeExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyOpencodeExitDiagnostics(code, signal, stderrText);
  return new Error(`OpenCode CLI ACP process ${status} (${category}). ${hint}`);
}

function classifyOpencodeProbeSpawnError(err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `OpenCode CLI version probe timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'opencode --version' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `OpenCode CLI version probe failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update OPENCODE_BINARY.`;
  }
  if (code === "ENOENT") {
    return "OpenCode CLI version probe failed (missing binary or dependency: ENOENT). Verify that OpenCode CLI is installed properly or update OPENCODE_BINARY.";
  }
  if (code === "ENOEXEC") {
    return "OpenCode CLI version probe failed (invalid executable: ENOEXEC). Verify that OPENCODE_BINARY points to a runnable executable.";
  }
  return `OpenCode CLI version probe failed (spawn error${code ? `: ${code}` : ""}). Verify that OpenCode CLI is installed and OPENCODE_BINARY points to a valid executable.`;
}

function extractOpencodeVersion(stdout) {
  const lines = String(stdout || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const prefixedMatch =
      /^(opencode\s+v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/i.exec(line);
    if (prefixedMatch) {
      return prefixedMatch[1].replace(/\s+/g, " ").slice(0, 80);
    }
    const bareMatch = /^(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/.exec(line);
    if (bareMatch) {
      return bareMatch[1].slice(0, 80);
    }
  }
  return null;
}

function probeOpencodeBinary(bin) {
  const probeTimeoutMs = resolveTimeoutMs("OPENCODE_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  let probeSpec;
  try {
    probeSpec = resolveSpawnSpec(bin, ["--version"]);
  } catch {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: "OpenCode CLI version probe failed (invalid executable specification). Verify OPENCODE_BINARY points to a valid executable.",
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
      binary_path: bin,
      version: null,
      error: classifyOpencodeProbeSpawnError(out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyOpencodeExitDiagnostics(out.status, out.signal, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `OpenCode CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyOpencodeExitDiagnostics(out.status, null, stderrText);
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: `OpenCode CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  return {
    available: true,
    binary_path: bin,
    version: extractOpencodeVersion(out.stdout),
    error: null,
  };
}

function resolveAbsoluteCwd(cwd) {
  const raw = typeof cwd === "string" && cwd.trim() ? cwd.trim() : process.cwd();
  return path.resolve(raw);
}

function parseTimestampMs(val) {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val > 0 && val < 1e12 ? Math.floor(val * 1000) : Math.floor(val);
  }
  if (typeof val === "string" && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num)) {
      return num > 0 && num < 1e12 ? Math.floor(num * 1000) : Math.floor(num);
    }
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === "string") return c;
        if (c && typeof c === "object") {
          if (typeof c.text === "string") return c.text;
          if (c.content && typeof c.content.text === "string") return c.content.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (content.content) return extractText(content.content);
  }
  return "";
}

function extractModelsFromConfigOptions(configOptions) {
  if (!Array.isArray(configOptions)) return [];
  const seen = new Set();
  const models = [];

  const addModel = (rawId, rawName) => {
    const id = String(rawId || "").trim();
    if (!id || seen.has(id.toLowerCase())) return;
    seen.add(id.toLowerCase());
    const display = String(rawName || id).trim() || id;
    models.push({
      id,
      name: display,
      display_name: display,
      upstream_provider: "opencode",
    });
  };

  const visitOptions = (opts) => {
    if (!Array.isArray(opts)) return;
    for (const item of opts) {
      if (typeof item === "string") {
        addModel(item, item);
      } else if (item && typeof item === "object") {
        if (Array.isArray(item.options)) {
          visitOptions(item.options);
        } else {
          const val = item.value ?? item.id ?? item.modelId;
          const label = item.name ?? item.label ?? val;
          if (val) addModel(val, label);
        }
      }
    }
  };

  for (const opt of configOptions) {
    if (!opt || typeof opt !== "object") continue;
    const cfgId = String(opt.configId ?? opt.id ?? "").trim();
    if (cfgId !== "model") continue;
    visitOptions(opt.options);
    if (models.length === 0 && typeof opt.currentValue === "string" && opt.currentValue.trim()) {
      addModel(opt.currentValue, opt.currentValue);
    }
  }
  return models;
}

function buildHistoryItemsFromUpdates(updates) {
  const items = [];
  const toolItems = new Map();
  let idx = 0;

  const appendTextItem = (type, text) => {
    if (!text) return;
    const prev = items[items.length - 1];
    if (prev && prev.type === type) {
      prev.text += text;
      return;
    }
    idx += 1;
    items.push({ id: `oc_hist_${idx}`, type, text });
  };

  for (const entry of updates) {
    const update = entry?.update && typeof entry.update === "object" ? entry.update : entry;
    if (!update || typeof update !== "object") continue;
    const kind = String(update.sessionUpdate || update.type || "");
    if (kind === "user_message_chunk") {
      appendTextItem("userMessage", extractText(update.content ?? update.text));
    } else if (kind === "agent_message_chunk") {
      appendTextItem("agentMessage", extractText(update.content ?? update.text));
    } else if (kind === "agent_thought_chunk") {
      appendTextItem("thinking", extractText(update.content ?? update.text));
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const toolId = String(update.toolCallId || update.id || "");
      const title = String(update.title || update.name || update.kind || "tool");
      const status = String(update.status || (kind === "tool_call" ? "running" : "completed"));
      const output = extractText(update.content ?? update.rawOutput ?? update.output);
      let existing = toolId ? toolItems.get(toolId) : null;
      if (!existing) {
        idx += 1;
        existing = {
          id: `oc_hist_${idx}`,
          type: "commandExecution",
          command: title,
          output: output || "",
          status,
        };
        items.push(existing);
        if (toolId) toolItems.set(toolId, existing);
      } else {
        if (update.title || update.name) existing.command = title;
        if (output) existing.output = existing.output ? `${existing.output}\n${output}` : output;
        if (update.status) existing.status = status;
      }
    }
  }

  return items.map((item) =>
    typeof item.text === "string" ? { ...item, text: item.text.trim() } : item,
  ).filter((item) => (typeof item.text === "string" ? item.text.length > 0 : true));
}

function normalizePermissionResult(result, options) {
  if (!result || typeof result !== "object") {
    return { outcome: { outcome: "cancelled" } };
  }
  const available = Array.isArray(options) ? options : [];
  const resolveOptionId = (rawId) => {
    const candidate = String(rawId || "").trim();
    if (!candidate) return null;
    if (available.some((o) => o && o.optionId === candidate)) return candidate;
    const lower = candidate.toLowerCase();
    const kindAliases = {
      once: "allow_once",
      allow_once: "once",
      always: "allow_always",
      allow_always: "always",
      reject: "reject_once",
      reject_once: "reject",
    };
    const matchByKind = available.find(
      (o) =>
        o &&
        (String(o.kind || "").toLowerCase() === lower ||
          String(o.kind || "").toLowerCase() === kindAliases[lower] ||
          String(o.optionId || "").toLowerCase() === kindAliases[lower]),
    );
    return matchByKind ? matchByKind.optionId : candidate;
  };

  if (result.outcome && typeof result.outcome === "object") {
    if (result.outcome.outcome === "selected" && result.outcome.optionId) {
      return {
        ...result,
        outcome: {
          ...result.outcome,
          optionId: resolveOptionId(result.outcome.optionId),
        },
      };
    }
    return result;
  }

  const rawDecision = result.optionId ?? result.decision;
  if (typeof rawDecision === "string" && rawDecision.trim()) {
    if (rawDecision.trim().toLowerCase() === "cancel" || rawDecision.trim().toLowerCase() === "cancelled") {
      return { outcome: { outcome: "cancelled" } };
    }
    return {
      outcome: {
        outcome: "selected",
        optionId: resolveOptionId(rawDecision),
      },
    };
  }

  return result;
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

let cachedConfigOptions = null;
const hostPermissions = new Map();
const historyBuffers = new Map();
const inFlightHistoryLoads = new Map();
const pendingPrompts = new Map();

function registerPromptTurn(nativeId) {
  const turn = { cancelled: false, dispatched: false };
  if (nativeId) {
    let turns = pendingPrompts.get(nativeId);
    if (!turns) {
      turns = new Set();
      pendingPrompts.set(nativeId, turns);
    }
    turns.add(turn);
  }
  return turn;
}

function unregisterPromptTurn(nativeId, turn) {
  if (!nativeId) return;
  const turns = pendingPrompts.get(nativeId);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    pendingPrompts.delete(nativeId);
  }
}

function cacheConfigOptions(res) {
  if (res && Array.isArray(res.configOptions) && res.configOptions.length > 0) {
    cachedConfigOptions = res.configOptions;
  }
}

function isChildRunning(targetProc) {
  return Boolean(targetProc && targetProc.exitCode === null && targetProc.signalCode === null);
}

function forceKillChild(targetProc) {
  if (!isChildRunning(targetProc)) return;
  try {
    if (process.platform === "win32" && targetProc.pid) {
      const result = spawnSync("taskkill", ["/PID", String(targetProc.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 2000,
      });
      if (result.status === 0) return;
    }
    targetProc.kill("SIGKILL");
  } catch {
    // ignore
  }
}

function terminateChild(
  targetProc,
  {
    graceMs = resolveTimeoutMs("OPENCODE_SHUTDOWN_GRACE_MS", DEFAULT_SHUTDOWN_GRACE_MS),
    keepAlive = false,
  } = {},
) {
  if (!isChildRunning(targetProc)) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let killTimer = null;
    let postKillTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (postKillTimer) {
        clearTimeout(postKillTimer);
        postKillTimer = null;
      }
      targetProc.removeListener("exit", finish);
      targetProc.removeListener("close", finish);
      resolve();
    };
    targetProc.once("exit", finish);
    targetProc.once("close", finish);
    try {
      targetProc.kill("SIGTERM");
    } catch {
      // ignore
    }
    if (!isChildRunning(targetProc)) {
      finish();
      return;
    }
    const delay = Math.max(0, Number.isFinite(graceMs) ? Math.floor(graceMs) : DEFAULT_SHUTDOWN_GRACE_MS);
    if (delay === 0) {
      forceKillChild(targetProc);
      postKillTimer = setTimeout(finish, 100);
      if (!keepAlive) postKillTimer.unref?.();
      return;
    }
    killTimer = setTimeout(() => {
      killTimer = null;
      forceKillChild(targetProc);
      postKillTimer = setTimeout(finish, 200);
      if (!keepAlive) postKillTimer.unref?.();
    }, delay);
    if (!keepAlive) killTimer.unref?.();
  });
}

function createAcpClient({ onSessionUpdate, onPermissionRequest, onReset } = {}) {
  let proc = null;
  let initialized = false;
  let initPromise = null;
  let nextId = 1;
  const pending = new Map();
  const activeProcs = new Set();

  function isAlive() {
    return Boolean(
      proc &&
        !proc.killed &&
        proc.exitCode === null &&
        proc.signalCode === null &&
        proc.stdin &&
        !proc.stdin.destroyed &&
        proc.stdin.writable,
    );
  }

  function failPendingForChild(targetProc, err) {
    const error = err instanceof Error ? err : new Error(String(err));
    for (const [reqId, p] of pending.entries()) {
      if (p.proc !== targetProc) continue;
      pending.delete(reqId);
      if (p.timer) clearTimeout(p.timer);
      p.reject(error);
    }
    if (proc === targetProc) {
      if (onReset) onReset();
      proc = null;
      initialized = false;
      initPromise = null;
    }
  }

  function ensureProcess() {
    if (isAlive()) {
      return proc;
    }
    const { binary: bin, error } = inspectOpencodeBinary();
    if (!bin) {
      throw new Error(error);
    }
    const spec = resolveSpawnSpec(bin, ["acp"]);
    proc = spawn(spec.command, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      ...spec.options,
    });
    initialized = false;
    initPromise = null;

    const currentProc = proc;
    activeProcs.add(currentProc);
    const removeProc = () => activeProcs.delete(currentProc);
    currentProc.once("exit", removeProc);
    currentProc.once("close", removeProc);
    const stderrCollector = createStderrCollector();
    if (currentProc.stderr) {
      currentProc.stderr.on("data", (chunk) => stderrCollector.append(chunk));
    }
    if (currentProc.stdin) {
      currentProc.stdin.on("error", () => {
        // Handled by process error/close listeners
      });
    }

    const rl = readline.createInterface({ input: currentProc.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (proc !== currentProc) return;
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (msg.id !== undefined && msg.method === undefined) {
        const p = pending.get(String(msg.id));
        if (p) {
          pending.delete(String(msg.id));
          if (p.timer) clearTimeout(p.timer);
          if (msg.error) {
            const err = new Error(
              msg.error.message ||
                "OpenCode CLI ACP returned an unspecified error. Check your OpenCode CLI configuration and try again.",
            );
            err.code = msg.error.code;
            p.reject(err);
          } else {
            p.resolve(msg.result ?? null);
          }
        }
        return;
      }

      if (msg.method === "session/update" && msg.params?.sessionId) {
        if (onSessionUpdate) onSessionUpdate(msg);
        return;
      }

      if (msg.method === "session/request_permission") {
        if (onPermissionRequest) {
          onPermissionRequest(msg);
        } else if (msg.id !== undefined && !currentProc.killed && currentProc.exitCode === null) {
          currentProc.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { outcome: { outcome: "cancelled" } },
            }) + "\n",
          );
        }
      }
    });

    let closed = false;
    currentProc.on("error", (err) => {
      if (closed) return;
      closed = true;
      failPendingForChild(currentProc, formatOpencodeSpawnError(bin, err));
    });

    currentProc.on("close", (code, signal) => {
      if (closed) return;
      closed = true;
      failPendingForChild(currentProc, formatOpencodeExitError(code, signal, stderrCollector.getText()));
    });

    return proc;
  }

  function request(method, params, timeoutMs = 0) {
    const p = ensureProcess();
    const id = nextId++;
    const effectiveTimeoutMs =
      timeoutMs > 0
        ? timeoutMs
        : method === "session/prompt"
          ? resolveTimeoutMs("OPENCODE_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
          : resolveTimeoutMs("OPENCODE_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.delete(String(id))) return;
        const timeoutErr = new Error(
          `OpenCode CLI request '${method}' timed out after ${formatDuration(effectiveTimeoutMs)}. Run 'opencode' in a terminal to verify your installation or authentication.`,
        );
        if (method === "session/prompt") {
          if (params?.sessionId && !p.killed) {
            try {
              p.stdin.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/cancel",
                  params: { sessionId: params.sessionId },
                }) + "\n",
              );
            } catch {
              // ignore
            }
          }
        } else {
          failPendingForChild(p, timeoutErr);
          void terminateChild(p);
        }
        reject(timeoutErr);
      }, effectiveTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      pending.set(String(id), { resolve, reject, timer, proc: p });
      try {
        p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        pending.delete(String(id));
        reject(
          new Error(
            `Failed to send '${method}' request to OpenCode CLI: ${err instanceof Error ? err.message : String(err)}. Retry or restart the session.`,
          ),
        );
      }
    });
  }

  async function ensureInit(timeoutMs = 0) {
    ensureProcess();
    if (initialized) return;
    if (!initPromise) {
      initPromise = request(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "AgentHub", version: "2.8.0" },
          clientCapabilities: {},
        },
        timeoutMs,
      )
        .then((res) => {
          cacheConfigOptions(res);
          initialized = true;
          return res;
        })
        .catch((err) => {
          initPromise = null;
          throw err;
        });
    }
    await initPromise;
  }

  function writeMessage(msg) {
    if (isAlive()) {
      try {
        proc.stdin.write(JSON.stringify(msg) + "\n");
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function kill(options = {}) {
    const targets = new Set(activeProcs);
    if (proc) {
      targets.add(proc);
      if (onReset) onReset();
      proc = null;
      initialized = false;
      initPromise = null;
    }
    if (targets.size === 0) return Promise.resolve();
    return Promise.all(Array.from(targets, (target) => terminateChild(target, options))).then(
      () => undefined,
    );
  }

  return { isAlive, ensureInit, request, writeMessage, kill };
}

const mainClient = createAcpClient({
  onReset() {
    hostPermissions.clear();
  },
  onSessionUpdate(msg) {
    const nativeId = toNativeId(String(msg.params.sessionId));
    msg.params.sessionId = toPrefixedId(nativeId);
    writeOut(msg);
  },
  onPermissionRequest(msg) {
    const hostReqId = `opencodeperm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const nativeSessionId = msg.params?.sessionId ? toNativeId(String(msg.params.sessionId)) : "";
    hostPermissions.set(hostReqId, {
      childReqId: msg.id,
      sessionId: nativeSessionId,
      options: Array.isArray(msg.params?.options) ? msg.params.options : [],
    });
    if (msg.params?.sessionId) {
      msg.params.sessionId = toPrefixedId(nativeSessionId);
    }
    writeOut({ ...msg, id: hostReqId });
  },
});

const historyClient = createAcpClient({
  onSessionUpdate(msg) {
    const nativeId = toNativeId(String(msg.params.sessionId));
    const buffer = historyBuffers.get(nativeId);
    if (buffer) {
      buffer.push(msg.params);
    }
  },
});

function childRequest(method, params, timeoutMs = 0) {
  return mainClient.request(method, params, timeoutMs);
}

async function ensureChildInit(timeoutMs = 0) {
  await mainClient.ensureInit(timeoutMs);
}

async function discoverSessions(params = {}) {
  if (!discoverOpencodeBinary()) return [];
  const deadline = Date.now() + getMetadataTimeoutMs();
  try {
    const initBudget = Math.max(250, deadline - Date.now());
    await ensureChildInit(initBudget);
    const listBudget = Math.max(250, deadline - Date.now());
    const reqParams = params.cwd ? { cwd: resolveAbsoluteCwd(params.cwd) } : {};
    const res = await childRequest("session/list", reqParams, listBudget);
    const rawSessions = Array.isArray(res?.sessions)
      ? res.sessions
      : Array.isArray(res)
        ? res
        : [];
    const sessions = [];
    for (const s of rawSessions) {
      if (!s || typeof s !== "object") continue;
      const rawId = String(s.sessionId || s.id || "").trim();
      if (!rawId) continue;
      sessions.push({
        id: toPrefixedId(rawId),
        cwd: String(s.cwd || s.directory || process.cwd()),
        title: typeof s.title === "string" && s.title.trim() ? s.title.trim() : null,
        model:
          typeof s.model === "string"
            ? s.model
            : typeof s.modelId === "string"
              ? s.modelId
              : null,
        last_activity_at_ms: parseTimestampMs(
          s.updatedAt ?? s.updated_at ?? s.last_activity_at_ms ?? s.createdAt ?? s.created_at,
        ),
        resumable: true,
        status: { type: "idle" },
      });
    }
    return sessions.sort((a, b) => (b.last_activity_at_ms || 0) - (a.last_activity_at_ms || 0));
  } catch {
    return [];
  }
}

async function loadHistory(sessionId, cwd) {
  const nativeId = toNativeId(String(sessionId || "").trim());
  if (!nativeId || !discoverOpencodeBinary()) return [];
  const existing = inFlightHistoryLoads.get(nativeId);
  if (existing) {
    return existing;
  }

  const deadline = Date.now() + getMetadataTimeoutMs();
  const updates = [];
  historyBuffers.set(nativeId, updates);

  const loadPromise = (async () => {
    try {
      const initBudget = Math.max(250, deadline - Date.now());
      await historyClient.ensureInit(initBudget);
      const loadBudget = Math.max(250, deadline - Date.now());
      const res = await historyClient.request(
        "session/load",
        {
          sessionId: nativeId,
          cwd: resolveAbsoluteCwd(cwd),
          mcpServers: [],
        },
        loadBudget,
      );
      cacheConfigOptions(res);
      return buildHistoryItemsFromUpdates(updates);
    } catch {
      return [];
    } finally {
      if (historyBuffers.get(nativeId) === updates) {
        historyBuffers.delete(nativeId);
      }
      if (inFlightHistoryLoads.get(nativeId) === loadPromise) {
        inFlightHistoryLoads.delete(nativeId);
      }
    }
  })();

  inFlightHistoryLoads.set(nativeId, loadPromise);
  return loadPromise;
}

async function listModels(params = {}) {
  if (cachedConfigOptions) {
    const cached = extractModelsFromConfigOptions(cachedConfigOptions);
    if (cached.length > 0) return cached;
  }
  if (!discoverOpencodeBinary()) return [];
  const deadline = Date.now() + getMetadataTimeoutMs();
  try {
    const initBudget = Math.max(250, deadline - Date.now());
    await ensureChildInit(initBudget);
    if (cachedConfigOptions) {
      const fromInit = extractModelsFromConfigOptions(cachedConfigOptions);
      if (fromInit.length > 0) return fromInit;
    }
    const newBudget = Math.max(250, deadline - Date.now());
    const res = await childRequest(
      "session/new",
      {
        cwd: resolveAbsoluteCwd(params.cwd),
        mcpServers: [],
      },
      newBudget,
    );
    cacheConfigOptions(res);
    return extractModelsFromConfigOptions(res?.configOptions);
  } catch {
    return [];
  }
}

function forwardCancel(params = {}) {
  const nativeId = toNativeId(String(params.sessionId || ""));
  let hasDispatched = false;
  let cancelledUndispatched = false;
  if (nativeId) {
    const turns = pendingPrompts.get(nativeId);
    if (turns) {
      for (const turn of turns) {
        if (!turn.dispatched) {
          turn.cancelled = true;
          cancelledUndispatched = true;
        } else {
          hasDispatched = true;
        }
      }
    }
    for (const [hostReqId, entry] of hostPermissions.entries()) {
      if (entry.sessionId !== nativeId) continue;
      hostPermissions.delete(hostReqId);
      mainClient.writeMessage({
        jsonrpc: "2.0",
        id: entry.childReqId,
        result: { outcome: { outcome: "cancelled" } },
      });
    }
  }
  if (mainClient.isAlive() && (hasDispatched || !cancelledUndispatched)) {
    const nextParams = {
      ...params,
      sessionId: nativeId,
    };
    mainClient.writeMessage({ jsonrpc: "2.0", method: "session/cancel", params: nextParams });
  }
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
            approvals: true,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const { binary: bin, error } = inspectOpencodeBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error,
          });
          break;
        }
        sendResult(id, probeOpencodeBinary(bin));
        break;
      }
      case "agenthub/discover": {
        const sessions = await discoverSessions(params);
        sendResult(id, { sessions });
        break;
      }
      case "agenthub/models": {
        const models = await listModels(params);
        sendResult(id, { models });
        break;
      }
      case "agenthub/history": {
        const items = await loadHistory(params.sessionId, params.cwd);
        sendResult(id, { items });
        break;
      }
      case "session/new": {
        await ensureChildInit();
        const nextParams = {
          ...params,
          cwd: resolveAbsoluteCwd(params.cwd),
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/new", nextParams);
        cacheConfigOptions(res);
        const sid = res?.sessionId ? toPrefixedId(String(res.sessionId)) : "";
        sendResult(id, { ...res, sessionId: sid });
        break;
      }
      case "session/load": {
        await ensureChildInit();
        const nativeId = toNativeId(String(params.sessionId || ""));
        const nextParams = {
          ...params,
          sessionId: nativeId,
          cwd: resolveAbsoluteCwd(params.cwd),
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        const res = await childRequest("session/load", nextParams);
        cacheConfigOptions(res);
        sendResult(id, { ...res, sessionId: toPrefixedId(nativeId) });
        break;
      }
      case "session/resume": {
        await ensureChildInit();
        const nativeId = toNativeId(String(params.sessionId || ""));
        const nextParams = {
          ...params,
          sessionId: nativeId,
          cwd: resolveAbsoluteCwd(params.cwd),
          mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        let res;
        try {
          res = await childRequest("session/resume", nextParams);
        } catch (err) {
          if (err?.code === -32601 || /method not found/i.test(String(err?.message || ""))) {
            res = await childRequest("session/load", nextParams);
          } else {
            throw err;
          }
        }
        cacheConfigOptions(res);
        sendResult(id, { ...res, sessionId: toPrefixedId(nativeId) });
        break;
      }
      case "session/prompt": {
        const nativeId = toNativeId(String(params.sessionId || ""));
        const promptTurn = registerPromptTurn(nativeId);
        try {
          await ensureChildInit();
          if (promptTurn.cancelled) {
            sendResult(id, { stopReason: "cancelled" });
            break;
          }
          const nextParams = {
            ...params,
            sessionId: nativeId,
          };
          promptTurn.dispatched = true;
          const res = await childRequest("session/prompt", nextParams);
          sendResult(id, res);
        } finally {
          unregisterPromptTurn(nativeId, promptTurn);
        }
        break;
      }
      case "session/cancel": {
        forwardCancel(params);
        sendResult(id, { cancelled: true });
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
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const entry = hostPermissions.get(String(msg.id));
      if (entry && mainClient.isAlive()) {
        hostPermissions.delete(String(msg.id));
        if (msg.error) {
          mainClient.writeMessage({ jsonrpc: "2.0", id: entry.childReqId, error: msg.error });
        } else {
          const normalized = normalizePermissionResult(msg.result, entry.options);
          mainClient.writeMessage({ jsonrpc: "2.0", id: entry.childReqId, result: normalized });
        }
      }
      return;
    }

    if (msg.method === "session/cancel" && msg.id === undefined) {
      forwardCancel(msg.params || {});
      return;
    }

    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  let shuttingDown = false;
  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void Promise.all([
      mainClient.kill({ keepAlive: true }),
      historyClient.kill({ keepAlive: true }),
    ]).finally(() => {
      process.exit(exitCode);
    });
  };

  rl.on("close", () => {
    shutdown(0);
  });
  process.on("SIGTERM", () => {
    shutdown(0);
  });
  process.on("SIGINT", () => {
    shutdown(0);
  });
}
