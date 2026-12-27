import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  SESSION_PREFIX,
  HARD_MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  SIGKILL_GRACE_MS,
  activeChildren,
  resolveTimeoutMs,
  resolveSpawnSpec,
  discoverInspectorBinary,
  buildIsolatedEnv,
  reapProcessTreeSync,
  reapProcessTree,
  reapAllActiveChildren,
  discoverSessions,
  parseJsonFromStdout,
  formatInspectionItems,
  validateHistoryParams,
  extractInitializeResult,
  extractToolsListResult,
  buildSanitizedSubprocessFailure,
  buildInspectionErrorResult,
} from "./support.mjs";
export { resolveSpawnSpec, discoverInspectorBinary } from "./support.mjs";


const PLUGIN_NAME = "agenthub-mcp-inspector-tool";
const PLUGIN_VERSION = "1.0.0";
const UPSTREAM_PACKAGE = "@modelcontextprotocol/inspector";
const UPSTREAM_VERSION = "2.21.0";
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

const REJECTED_METHODS = new Set([
  "thread/start",
  "thread/resume",
  "session/new",
  "session/load",
  "session/prompt",
  "session/cancel",
  "tools/call",
]);

function runSubprocess(bin, args, { timeoutMs, cwd, env } = {}) {
  const effectiveTimeout = resolveTimeoutMs(timeoutMs);
  const sigtermAt = Math.max(50, Math.min(effectiveTimeout, HARD_MAX_TIMEOUT_MS - SIGKILL_GRACE_MS - 50));

  return new Promise((resolve) => {
    let spec;
    try {
      spec = resolveSpawnSpec(bin, args);
    } catch (err) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        error: err instanceof Error ? err.message : String(err),
        errorCode: err && typeof err === "object" && "code" in err ? String(err.code) : null,
      });
      return;
    }

    const spawnOpts = {
      ...spec.options,
      cwd: cwd || undefined,
      env: env || buildIsolatedEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    };

    let child;
    try {
      child = spawn(spec.command, spec.args, spawnOpts);
    } catch (err) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        error: err instanceof Error ? err.message : String(err),
        errorCode: err && typeof err === "object" && "code" in err ? String(err.code) : null,
      });
      return;
    }

    activeChildren.add(child);

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let hardTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (hardTimer) clearTimeout(hardTimer);
      activeChildren.delete(child);
      resolve(result);
    };

    if (child.stdout) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (stdout.length < MAX_OUTPUT_BYTES) {
          stdout += chunk.slice(0, MAX_OUTPUT_BYTES - stdout.length);
        }
      });
    }

    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        if (stderr.length < MAX_OUTPUT_BYTES) {
          stderr += chunk.slice(0, MAX_OUTPUT_BYTES - stderr.length);
        }
      });
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      reapProcessTree(child);
      hardTimer = setTimeout(() => {
        reapProcessTreeSync(child);
        finish({
          exitCode: null,
          signal: "SIGKILL",
          stdout,
          stderr,
          timedOut: true,
          error: `Subprocess timed out after ${sigtermAt}ms`,
          errorCode: null,
        });
      }, SIGKILL_GRACE_MS + 150);
    }, sigtermAt);

    child.on("error", (err) => {
      reapProcessTreeSync(child);
      finish({
        exitCode: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        error: err instanceof Error ? err.message : String(err),
        errorCode: err && typeof err === "object" && "code" in err ? String(err.code) : null,
      });
    });

    child.on("close", (code, signal) => {
      if (timedOut) {
        reapProcessTreeSync(child);
      }
      finish({
        exitCode: code,
        signal,
        stdout,
        stderr,
        timedOut,
        error: timedOut ? `Subprocess timed out after ${sigtermAt}ms` : null,
        errorCode: null,
      });
    });
  });
}

async function inspectLocalServer(target, timeoutOverrideMs) {
  const bin = discoverInspectorBinary();
  if (!bin) {
    const errorMsg = `mcp-inspector CLI not found. Install ${UPSTREAM_PACKAGE}@${UPSTREAM_VERSION} or set MCP_INSPECTOR_BIN.`;
    return {
      items: [
        {
          id: `${SESSION_PREFIX}missing_cli`,
          type: "agentMessage",
          text: errorMsg,
        },
      ],
      inspection: {
        server: target.name,
        transport: "stdio",
        read_only: true,
        ok: false,
        available: false,
        timed_out: false,
        error: errorMsg,
        tools: [],
        schema_findings: [],
      },
    };
  }

  const totalBudgetMs = resolveTimeoutMs(timeoutOverrideMs);
  const startedAt = Date.now();
  const env = buildIsolatedEnv();
  const connectTimeoutMs = Math.min(totalBudgetMs, 3000);

  const buildCliArgs = (method, extraFlags = []) => [
    "--cli",
    "--format",
    "json",
    "--stored-auth-only",
    "--connect-timeout",
    String(connectTimeoutMs),
    "--method",
    method,
    ...extraFlags,
    "--",
    target.command,
    ...(target.args || []),
  ];

  const initRes = await runSubprocess(bin, buildCliArgs("initialize"), {
    timeoutMs: totalBudgetMs,
    cwd: target.cwd,
    env,
  });

  if (initRes.timedOut) {
    const diag = `Inspection of local stdio server "${target.name}" timed out after ${Date.now() - startedAt}ms (budget ${totalBudgetMs}ms); child process tree reaped.`;
    return {
      items: [
        {
          id: `${SESSION_PREFIX}timeout_${target.name}`,
          type: "agentMessage",
          text: diag,
        },
      ],
      inspection: {
        server: target.name,
        transport: "stdio",
        read_only: true,
        ok: false,
        stage: "initialize",
        timed_out: true,
        reaped: true,
        timeout_ms: totalBudgetMs,
        elapsed_ms: Date.now() - startedAt,
        exit_code: initRes.exitCode,
        error: diag,
        tools: [],
        schema_findings: [],
      },
    };
  }

  if (initRes.exitCode === 3) {
    const authErr = `Stored authentication required (--stored-auth-only exited with code 3) for "${target.name}".`;
    return {
      items: [
        {
          id: `${SESSION_PREFIX}auth_${target.name}`,
          type: "agentMessage",
          text: authErr,
        },
      ],
      inspection: {
        server: target.name,
        transport: "stdio",
        read_only: true,
        ok: false,
        stage: "initialize",
        timed_out: false,
        exit_code: 3,
        error: authErr,
        tools: [],
        schema_findings: [],
      },
    };
  }

  if (initRes.error || initRes.exitCode === null || initRes.exitCode !== 0) {
    return buildInspectionErrorResult(target, startedAt, {
      stage: "initialize",
      exitCode: initRes.exitCode,
      signal: initRes.signal,
      error: buildSanitizedSubprocessFailure("initialize", target.name, initRes),
    });
  }

  const initParsed = extractInitializeResult(parseJsonFromStdout(initRes.stdout));
  if (!initParsed) {
    return buildInspectionErrorResult(target, startedAt, {
      stage: "initialize",
      exitCode: initRes.exitCode,
      signal: initRes.signal,
      error: `MCP Inspector initialize returned invalid JSON structure for local stdio server "${target.name}".`,
    });
  }

  const elapsedAfterInit = Date.now() - startedAt;
  const remainingBudgetMs = Math.max(MIN_TIMEOUT_MS, totalBudgetMs - elapsedAfterInit);

  const toolsRes = await runSubprocess(bin, buildCliArgs("tools/list", ["--strict"]), {
    timeoutMs: remainingBudgetMs,
    cwd: target.cwd,
    env,
  });

  if (toolsRes.timedOut) {
    const diag = `tools/list --strict on local stdio server "${target.name}" timed out after ${Date.now() - startedAt}ms (budget ${totalBudgetMs}ms); child process tree reaped.`;
    return {
      items: [
        {
          id: `${SESSION_PREFIX}timeout_${target.name}`,
          type: "agentMessage",
          text: diag,
        },
      ],
      inspection: {
        server: target.name,
        transport: "stdio",
        read_only: true,
        ok: false,
        stage: "tools/list",
        timed_out: true,
        reaped: true,
        timeout_ms: totalBudgetMs,
        elapsed_ms: Date.now() - startedAt,
        exit_code: toolsRes.exitCode,
        error: diag,
        initialize: initParsed,
        tools: [],
        schema_findings: [],
      },
    };
  }

  if (toolsRes.exitCode === 3) {
    const authErr = `Stored authentication required (--stored-auth-only exited with code 3) for "${target.name}".`;
    return {
      items: [
        {
          id: `${SESSION_PREFIX}auth_${target.name}`,
          type: "agentMessage",
          text: authErr,
        },
      ],
      inspection: {
        server: target.name,
        transport: "stdio",
        read_only: true,
        ok: false,
        stage: "tools/list",
        timed_out: false,
        exit_code: 3,
        error: authErr,
        initialize: initParsed,
        tools: [],
        schema_findings: [],
      },
    };
  }

  if (
    toolsRes.error ||
    toolsRes.exitCode === null ||
    (toolsRes.exitCode !== 0 && toolsRes.exitCode !== 6)
  ) {
    return buildInspectionErrorResult(target, startedAt, {
      stage: "tools/list",
      exitCode: toolsRes.exitCode,
      signal: toolsRes.signal,
      error: buildSanitizedSubprocessFailure("tools/list", target.name, toolsRes),
      initialize: initParsed,
    });
  }

  const toolsResult = extractToolsListResult(parseJsonFromStdout(toolsRes.stdout));
  if (!toolsResult) {
    return buildInspectionErrorResult(target, startedAt, {
      stage: "tools/list",
      exitCode: toolsRes.exitCode,
      signal: toolsRes.signal,
      error: `MCP Inspector tools/list returned invalid JSON structure for local stdio server "${target.name}".`,
      initialize: initParsed,
    });
  }

  const { tools, schemaFindings } = toolsResult;
  const items = formatInspectionItems(
    target.name,
    initParsed,
    tools,
    schemaFindings,
    toolsRes.exitCode,
  );

  return {
    items,
    inspection: {
      server: target.name,
      transport: "stdio",
      read_only: true,
      ok: true,
      error: null,
      timed_out: false,
      reaped: false,
      elapsed_ms: Date.now() - startedAt,
      initialize: initParsed,
      tools,
      schema_findings: schemaFindings,
      strict_exit_code: toolsRes.exitCode,
    },
  };
}

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function sendResult(id, result) {
  sendJson({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendJson({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    if (REJECTED_METHODS.has(method)) {
      const code = method === "tools/call" ? -32602 : -32601;
      sendError(
        id,
        code,
        `mcp_inspector is a read-only utility tool plugin and does not support ${method}`,
      );
      return;
    }

    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: params.protocolVersion || "1.0",
          agentInfo: {
            name: PLUGIN_NAME,
            version: PLUGIN_VERSION,
          },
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
        const bin = discoverInspectorBinary();
        if (!bin) {
          sendResult(id, {
            available: false,
            binary_path: null,
            version: null,
            error: `mcp-inspector CLI not found. Install ${UPSTREAM_PACKAGE}@${UPSTREAM_VERSION} (npm i -g ${UPSTREAM_PACKAGE}) or set MCP_INSPECTOR_BIN.`,
          });
          break;
        }
        const probeRes = await runSubprocess(bin, ["--version"], {
          timeoutMs: Math.min(resolveTimeoutMs(), 2500),
        });
        if (probeRes.timedOut) {
          sendResult(id, {
            available: false,
            binary_path: bin,
            version: null,
            error: "mcp-inspector CLI probe timed out while checking --version.",
          });
          break;
        }
        if (probeRes.error || probeRes.exitCode === null) {
          const reason = probeRes.errorCode
            ? `mcp-inspector CLI failed to launch (${probeRes.errorCode}).`
            : probeRes.signal
              ? `mcp-inspector CLI terminated by signal ${probeRes.signal} during --version check.`
              : "mcp-inspector CLI failed to launch during --version check.";
          sendResult(id, {
            available: false,
            binary_path: bin,
            version: null,
            error: reason,
          });
          break;
        }
        if (probeRes.exitCode !== 0) {
          sendResult(id, {
            available: false,
            binary_path: bin,
            version: null,
            error: `mcp-inspector CLI --version exited with code ${probeRes.exitCode}.`,
          });
          break;
        }
        const version = probeRes.stdout.trim().slice(0, 80) || null;
        sendResult(id, {
          available: true,
          binary_path: bin,
          version,
          error: null,
        });
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: discoverSessions() });
        break;
      }
      case "agenthub/models": {
        sendResult(id, { models: [] });
        break;
      }
      case "agenthub/history": {
        const validated = validateHistoryParams(params);
        if (validated.error) {
          sendError(id, -32602, validated.error);
          break;
        }
        if (!validated.target) {
          sendResult(id, { items: [] });
          break;
        }
        const result = await inspectLocalServer(validated.target, params.timeoutMs);
        sendResult(id, result);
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
    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  rl.on("close", () => {
    reapAllActiveChildren();
    process.exit(0);
  });

  process.on("SIGTERM", () => {
    reapAllActiveChildren();
    process.exit(0);
  });

  process.on("SIGINT", () => {
    reapAllActiveChildren();
    process.exit(0);
  });

  process.on("exit", () => {
    reapAllActiveChildren();
  });
}
