import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_TOP_FILES_LEN,
  parsePositiveInt,
  isContainedOrEqual,
  resolveSpawnSpec,
  discoverRepomixBinary,
  redactSecrets,
  resolveTargetDirectory,
  collectIgnorePatterns,
  preflightDirectory,
  detectLegacyRepopackFiles,
  buildIsolatedRepomixConfig,
  buildRepomixArgs,
  sanitizeTempPaths,
  evaluateTokenBudget,
  classifyRepomixExitDiagnostics,
  formatRepomixExitError,
  formatRepomixSpawnError,
  classifyRepomixProbeSpawnError,
  inspectAllowlist,
  discoverWithDiagnostics,
} from "./support.mjs";
export { ALLOWLIST_SETUP_HINT, DEFAULT_TOP_FILES_LEN, DEFAULT_SENSITIVE_IGNORE_PATTERNS, FORBIDDEN_CLI_FLAGS, LEGACY_REPOPACK_FILES, resolveSpawnSpec, discoverRepomixBinary, redactSecrets, inspectAllowlist, loadAllowlistedDirectories, discoverEntries, discoverWithDiagnostics, detectLegacyRepopackFiles, buildIsolatedRepomixConfig, buildRepomixArgs, stripAnsi, sanitizeTempPaths, parseTotalTokens, evaluateTokenBudget, classifyRepomixExitDiagnostics, formatRepomixExitError } from "./support.mjs";


const PLUGIN_NAME = "agenthub-repomix-tool";
const PLUGIN_VERSION = "1.0.1";

export const DEFAULT_TOKEN_BUDGET = 128_000;
export const DEFAULT_MAX_FILE_BYTES = 1_048_576;
export const DEFAULT_MAX_STDOUT_BYTES = 262_144;
export const MAX_TIMEOUT_MS = 5_000;
export const DEFAULT_TIMEOUT_MS = 4_500;
const STDERR_CAPTURE_LIMIT = 4_096;
const DEFAULT_PROBE_TIMEOUT_MS = 2_500;

function runRepomixLocal(binary, targetDir, args, { maxStdoutBytes, timeoutMs, isolatedHome }) {
  const spawnSpec = resolveSpawnSpec(binary, args);
  const childEnv = {
    ...process.env,
    NO_COLOR: "1",
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    XDG_CONFIG_HOME: isolatedHome,
    APPDATA: isolatedHome,
    LOCALAPPDATA: isolatedHome,
  };
  return new Promise((resolve, reject) => {
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: targetDir,
      env: childEnv,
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
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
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

  const legacyRepopackFiles = detectLegacyRepopackFiles(target.realPath);
  if (legacyRepopackFiles.length > 0) {
    throw {
      code: -32000,
      message: `Legacy Repopack files detected in target directory (${legacyRepopackFiles.join(", ")}). Repomix may prompt interactively to migrate them; remove or migrate these legacy files manually before previewing.`,
    };
  }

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

  const tempRoot = fs.realpathSync(os.tmpdir());
  if (isContainedOrEqual(target.realPath, tempRoot)) {
    throw new Error("Temporary working directory must be outside the target directory");
  }
  const runTempDir = fs.mkdtempSync(path.join(tempRoot, "agenthub-repomix-"));
  let budgetCheck;
  let previewText;
  try {
    const outputPath = path.join(runTempDir, "repomix-output.txt");
    const configPath = path.join(runTempDir, "repomix.config.json");
    const isolatedConfig = buildIsolatedRepomixConfig({
      outputPath,
      ignorePatterns,
      tokenBudget,
      maxFileBytes,
      topFilesLen: DEFAULT_TOP_FILES_LEN,
    });
    fs.writeFileSync(configPath, JSON.stringify(isolatedConfig, null, 2) + "\n", "utf8");

    const cliArgs = buildRepomixArgs({
      outputPath,
      configPath,
      ignorePatterns,
      tokenBudget,
      topFilesLen: DEFAULT_TOP_FILES_LEN,
    });

    const outcome = await runRepomixLocal(binary, target.realPath, cliArgs, {
      maxStdoutBytes,
      timeoutMs,
      isolatedHome: runTempDir,
    });

    budgetCheck = evaluateTokenBudget({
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

    previewText =
      sanitizeTempPaths(outcome.stdout, { tempDir: runTempDir, outputPath, configPath }).trim() ||
      "(empty repomix preview output)";
  } finally {
    fs.rmSync(runTempDir, { recursive: true, force: true });
  }

  const summaryLines = [
    `Repomix Read-Only Context Preview`,
    `Directory: ${target.realPath}`,
    `Mode: local --no-files --token-count-tree (isolated config, Secretlint enabled)`,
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

  return [
    {
      id: "repomix_summary",
      type: "agentMessage",
      text: redactSecrets(summaryLines.join("\n")),
    },
    {
      id: "repomix_preview",
      type: "agentMessage",
      text: redactSecrets(previewText),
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
        const allowlist = inspectAllowlist().diagnostic;
        const binary = discoverRepomixBinary();
        if (!binary) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error: "repomix CLI not found in REPOMIX_BINARY, ~/.local/bin, or PATH. Install with: npm install -g repomix",
            allowlist,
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
            killSignal: "SIGKILL",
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
            const firstLine = (out.stdout || "").trim().split(/\r?\n/, 1)[0].trim();
            version = /^(?:repomix\s+)?v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?$/i.test(firstLine)
              ? firstLine.slice(0, 80)
              : null;
            available = true;
          }
        }
        sendResult(id, {
          available,
          binary_path: binary,
          version,
          error: probeError,
          allowlist,
        });
        break;
      }
      case "agenthub/discover": {
        sendResult(id, discoverWithDiagnostics());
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
