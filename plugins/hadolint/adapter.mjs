import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_MAX_STDOUT_BYTES,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  STDERR_CAPTURE_LIMIT,
  buildHadolintArgs,
  classifyHadolintExitDiagnostics,
  classifyHadolintProbeSpawnError,
  discoverDockerfiles,
  discoverEntries,
  discoverHadolintBinary,
  formatEmptyDockerfilesReport,
  formatHadolintExitError,
  formatHadolintSpawnError,
  parseAndFormatHadolintOutput,
  parseHadolintVersion,
  parsePositiveInt,
  redactSecrets,
  resolveSpawnSpec,
  resolveTargetScan,
} from "./support.mjs";

export {
  DEFAULT_MAX_STDOUT_BYTES,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  FORBIDDEN_CLI_FLAGS,
  MAX_DISCOVERY_DEPTH,
  MAX_DOCKERFILE_BYTES,
  MAX_DOCKERFILE_FILES,
  MAX_RENDERED_FINDINGS,
  MAX_TIMEOUT_MS,
  buildHadolintArgs,
  classifyHadolintExitDiagnostics,
  discoverDockerfiles,
  discoverEntries,
  discoverHadolintBinary,
  directoryScanIds,
  formatEmptyDockerfilesReport,
  formatHadolintExitError,
  isDockerfileName,
  loadAllowlistedDirectories,
  parseAndFormatHadolintOutput,
  parseHadolintVersion,
  redactSecrets,
  resolveSpawnSpec,
  resolveTargetScan,
  stripAnsi,
} from "./support.mjs";

const PLUGIN_NAME = "agenthub-hadolint-tool";
const PLUGIN_VERSION = "1.0.0";
const MISSING_CLI_GUIDANCE =
  "hadolint CLI not found in HADOLINT_BINARY, ~/.local/bin, or PATH. Install via Homebrew (brew install hadolint), Scoop (scoop install hadolint), or GitHub Releases (https://github.com/hadolint/hadolint/releases).";

const activeProcesses = new Map();

export function buildSanitizedChildEnv(baseEnv = process.env) {
  const childEnv = { ...baseEnv, NO_COLOR: "1" };
  for (const key of Object.keys(childEnv)) {
    if (key.toUpperCase().startsWith("HADOLINT_")) {
      delete childEnv[key];
    }
  }
  return childEnv;
}

function stopScan(child) {
  if (!child?.pid) return;
  try {
    if (process.platform !== "win32") {
      process.kill(-child.pid, "SIGKILL");
    } else if (child.exitCode === null && child.signalCode === null) {
      const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 500,
      });
      if (result.status !== 0) child.kill("SIGKILL");
    }
  } catch {}
}

function cancelActiveProcess(sessionId) {
  const key = String(sessionId || "").trim();
  if (!key) return false;
  const record = activeProcesses.get(key);
  if (!record) return false;
  record.cancelled = true;
  stopScan(record.child);
  return true;
}

function cancelAllActiveProcesses() {
  for (const record of activeProcesses.values()) {
    record.cancelled = true;
    stopScan(record.child);
  }
  activeProcesses.clear();
}

function runHadolintScan(binary, target, args, { maxStdoutBytes, timeoutMs }) {
  const spawnSpec = resolveSpawnSpec(binary, args);
  const childEnv = buildSanitizedChildEnv();

  cancelActiveProcess(target.id);

  return new Promise((resolve, reject) => {
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: target.realPath,
      env: childEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      ...spawnSpec.options,
    });

    const record = {
      child,
      cancelled: false,
      timedOut: false,
    };
    activeProcesses.set(target.id, record);

    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stdoutTruncated = false;
    let stderrBuf = "";
    let stderrBytes = 0;
    let settled = false;

    const cleanupActive = () => {
      if (activeProcesses.get(target.id) === record) {
        activeProcesses.delete(target.id);
      }
    };

    const timer = setTimeout(() => {
      record.timedOut = true;
      stopScan(child);
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk) => {
      if (stdoutTruncated) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maxStdoutBytes - stdoutBytes;
      if (buf.length > remaining) {
        stdoutChunks.push(buf.subarray(0, remaining));
        stdoutBytes += remaining;
        stdoutTruncated = true;
        stopScan(child);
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
      cleanupActive();
      reject(formatHadolintSpawnError(err));
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupActive();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      if (record.cancelled) {
        resolve({ cancelled: true, stdout: "", stdoutBytes: 0, stdoutTruncated: false });
        return;
      }
      if (record.timedOut) {
        reject(new Error(`Hadolint scan timed out after ${timeoutMs}ms`));
        return;
      }
      const isValidExit = code === 0 && !signal;
      if (!isValidExit && !stdoutTruncated) {
        reject(formatHadolintExitError(code, signal, stderrBuf));
        return;
      }
      resolve({ cancelled: false, stdout, stdoutBytes, stdoutTruncated });
    });
  });
}

async function runHistoryScan(params) {
  const target = resolveTargetScan(params);
  const maxStdoutBytes = parsePositiveInt(
    process.env.HADOLINT_MAX_STDOUT_BYTES,
    DEFAULT_MAX_STDOUT_BYTES,
    DEFAULT_MAX_STDOUT_BYTES,
  );
  const timeoutMs = parsePositiveInt(
    process.env.HADOLINT_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  );

  const binary = discoverHadolintBinary();
  if (!binary) {
    throw {
      code: -32000,
      message: MISSING_CLI_GUIDANCE,
    };
  }

  const preflight = discoverDockerfiles(target.realPath);
  if (preflight.files.length === 0) {
    return formatEmptyDockerfilesReport({
      mode: target.mode,
      targetName: target.name,
      skippedOversized: preflight.skippedOversized,
      skippedByDepth: preflight.skippedByDepth,
    });
  }

  const cliArgs = buildHadolintArgs(target.mode, preflight.files);
  const outcome = await runHadolintScan(binary, target, cliArgs, {
    maxStdoutBytes,
    timeoutMs,
  });

  if (outcome.cancelled) {
    const modeLabel = target.mode === "warnings" ? "warnings & errors only" : "all rules (DL* & SC*)";
    return [
      {
        id: "hadolint_cancelled",
        type: "agentMessage",
        text: redactSecrets(
          `Hadolint Read-Only Dockerfile Analysis (${modeLabel})\nWorkspace: ${target.name}\nStatus: cancelled by session/cancel`,
        ),
      },
    ];
  }

  const formatted = parseAndFormatHadolintOutput({
    stdout: outcome.stdout,
    stdoutTruncated: outcome.stdoutTruncated,
    mode: target.mode,
    targetName: target.name,
    scannedFilesCount: preflight.files.length,
    skippedOversized: preflight.skippedOversized,
    skippedByDepth: preflight.skippedByDepth,
    truncatedByFileCap: preflight.truncatedByFileCap,
    maxStdoutBytes,
  });
  return formatted.items;
}

function handleProbe() {
  const binary = discoverHadolintBinary();
  if (!binary) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: MISSING_CLI_GUIDANCE,
    };
  }
  let version = null;
  let probeError = null;
  let available = false;
  let probeSpec;
  try {
    probeSpec = resolveSpawnSpec(binary, ["--version"]);
  } catch {
    probeError =
      "Hadolint CLI version probe failed (invalid executable specification). Verify HADOLINT_BINARY points to a valid executable.";
  }
  if (probeSpec) {
    const out = spawnSync(probeSpec.command, probeSpec.args, {
      encoding: "utf8",
      env: buildSanitizedChildEnv(),
      timeout: DEFAULT_PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
      ...probeSpec.options,
    });
    if (out.error) {
      probeError = classifyHadolintProbeSpawnError(out.error, DEFAULT_PROBE_TIMEOUT_MS);
    } else if (out.signal) {
      const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
      const { category, hint } = classifyHadolintExitDiagnostics(out.status, out.signal, stderrText);
      probeError = `Hadolint CLI version probe terminated by signal ${out.signal} (${category}). ${hint}`;
    } else if (out.status !== 0) {
      const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
      const { category, hint } = classifyHadolintExitDiagnostics(out.status, null, stderrText);
      probeError = `Hadolint CLI version probe exited with code ${out.status ?? "unknown"} (${category}). ${hint}`;
    } else {
      version = parseHadolintVersion(out.stdout);
      available = true;
    }
  }
  return {
    available,
    binary_path: available ? binary : null,
    version,
    error: probeError ? redactSecrets(probeError) : null,
  };
}

function writeOut(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  writeOut({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  writeOut({ jsonrpc: "2.0", id, error: { code, message: redactSecrets(message) } });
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
        sendResult(id, handleProbe());
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: discoverEntries() });
        break;
      }
      case "agenthub/history": {
        const items = await runHistoryScan(params || {});
        sendResult(id, { items });
        break;
      }
      case "session/cancel": {
        const cancelled = cancelActiveProcess(String(params?.sessionId || ""));
        sendResult(id, { cancelled });
        break;
      }
      case "agenthub/models":
      case "session/new":
      case "session/load":
      case "session/prompt": {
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
    if (msg.method === "session/cancel" && msg.id === undefined) {
      cancelActiveProcess(String(msg.params?.sessionId || ""));
      return;
    }
    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  rl.on("close", () => {
    cancelAllActiveProcesses();
    process.exit(0);
  });
}
