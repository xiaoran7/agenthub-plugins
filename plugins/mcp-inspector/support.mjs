import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SESSION_PREFIX = "mcpinsp_";

const DEFAULT_TIMEOUT_MS = 3000;
const HARD_MAX_TIMEOUT_MS = 3500;
const MIN_TIMEOUT_MS = 150;
const SIGKILL_GRACE_MS = 150;

const REMOTE_TRANSPORTS = new Set([
  "http",
  "https",
  "sse",
  "streamable-http",
  "streamablehttp",
  "ws",
  "wss",
]);

const ALLOWED_INSPECT_METHODS = new Set(["initialize", "tools/list"]);

const activeChildren = new Set();

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`;
}

function toNativeId(id) {
  if (!id) return "";
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id;
}

function isValidServerId(id) {
  if (typeof id !== "string") return false;
  if (id.length === 0 || id.length > 128) return false;
  if (id.startsWith("-") || id.includes("..") || id.includes("/") || id.includes("\\")) {
    return false;
  }
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id);
}

function isRemoteUrl(value) {
  if (typeof value !== "string") return false;
  return /^(?:https?|wss?):\/\//i.test(value.trim());
}

function resolveTimeoutMs(overrideMs) {
  const raw = overrideMs ?? process.env.MCP_INSPECTOR_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.max(MIN_TIMEOUT_MS, Math.min(HARD_MAX_TIMEOUT_MS, Math.floor(parsed)));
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

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function discoverInspectorBinary(env = process.env, platform = process.platform) {
  const override = String(env.MCP_INSPECTOR_BIN || "").trim();
  if (override) {
    return isRegularFile(override) ? override : null;
  }

  const names = ["mcp-inspector", "inspector"];
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const staticDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, "AppData", "Roaming", "npm"),
  ];
  const pathDirs = String(env.PATH || "")
    .split(path.delimiter)
    .filter(Boolean);
  const searchDirs = [...staticDirs, ...pathDirs];

  for (const name of names) {
    for (const dir of searchDirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, `${name}${ext}`);
        if (isRegularFile(candidate)) {
          return candidate;
        }
      }
    }
  }
  return null;
}

function buildIsolatedEnv() {
  const fallbackBase = path.join(os.tmpdir(), "agenthub-mcp-inspector-isolated");
  const storageDir =
    String(process.env.MCP_STORAGE_DIR || "").trim() || path.join(fallbackBase, "storage");
  const oauthStatePath =
    String(process.env.MCP_INSPECTOR_OAUTH_STATE_PATH || "").trim() ||
    path.join(fallbackBase, "oauth-state.json");
  return {
    ...process.env,
    MCP_STORAGE_DIR: storageDir,
    MCP_INSPECTOR_OAUTH_STATE_PATH: oauthStatePath,
  };
}

function reapProcessTreeSync(child, platform = process.platform) {
  if (!child || !child.pid) return;
  if (platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 1000,
      });
    } catch {
      // ignore
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

function reapProcessTree(child, platform = process.platform) {
  if (!child || !child.pid) return;
  if (platform === "win32") {
    reapProcessTreeSync(child, platform);
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
  const killTimer = setTimeout(() => {
    reapProcessTreeSync(child, platform);
  }, SIGKILL_GRACE_MS);
  if (typeof killTimer.unref === "function") {
    killTimer.unref();
  }
}

function reapAllActiveChildren() {
  for (const child of activeChildren) {
    reapProcessTreeSync(child);
  }
  activeChildren.clear();
}

function readJsonSafe(filePath) {
  if (!isRegularFile(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function resolveConfigFiles() {
  const files = [];
  const explicit = String(process.env.MCP_INSPECTOR_CONFIG || "").trim();
  if (explicit) {
    if (isRegularFile(explicit)) files.push(explicit);
    return files;
  }

  const storageDir = String(process.env.MCP_STORAGE_DIR || "").trim();
  if (storageDir) {
    for (const name of ["servers.json", "mcp.json", "config.json"]) {
      const candidate = path.join(storageDir, name);
      if (isRegularFile(candidate)) files.push(candidate);
    }
    return files;
  }

  const defaultConfigDir = path.join(homeDir(), ".config", "mcp-inspector");
  for (const name of ["servers.json", "mcp.json"]) {
    const candidate = path.join(defaultConfigDir, name);
    if (isRegularFile(candidate)) files.push(candidate);
  }
  return files;
}

function normalizeLocalStdioEntry(name, raw, configPath) {
  if (!raw || typeof raw !== "object") return null;
  if (!isValidServerId(name)) return null;

  const transport = String(raw.transport || raw.type || "stdio").trim().toLowerCase();
  if (REMOTE_TRANSPORTS.has(transport)) return null;
  if (
    raw.url !== undefined ||
    raw.serverUrl !== undefined ||
    raw.httpUrl !== undefined ||
    raw.sseUrl !== undefined
  ) {
    return null;
  }

  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (!command || isRemoteUrl(command)) return null;

  const args = Array.isArray(raw.args) ? raw.args.map((a) => String(a)) : [];
  const cwd =
    typeof raw.cwd === "string" && raw.cwd.trim()
      ? raw.cwd.trim()
      : path.dirname(configPath);
  const title =
    typeof raw.title === "string" && raw.title.trim()
      ? raw.title.trim()
      : `MCP Server: ${name}`;
  const mtimeMs = Math.floor(fs.statSync(configPath).mtimeMs || 0);

  return {
    name,
    command,
    args,
    cwd,
    title,
    mtimeMs,
    configPath,
  };
}

function loadLocalServerCatalog() {
  const catalog = new Map();
  for (const configPath of resolveConfigFiles()) {
    const data = readJsonSafe(configPath);
    if (!data || typeof data !== "object") continue;

    const serverMap =
      (data.mcpServers && typeof data.mcpServers === "object" && !Array.isArray(data.mcpServers)
        ? data.mcpServers
        : null) ||
      (data.servers && typeof data.servers === "object" && !Array.isArray(data.servers)
        ? data.servers
        : null);

    if (serverMap) {
      for (const [name, raw] of Object.entries(serverMap)) {
        const entry = normalizeLocalStdioEntry(name, raw, configPath);
        if (entry && !catalog.has(entry.name)) {
          catalog.set(entry.name, entry);
        }
      }
    }

    if (Array.isArray(data.servers)) {
      for (const raw of data.servers) {
        if (!raw || typeof raw !== "object") continue;
        const name = String(raw.name || raw.id || "").trim();
        const entry = normalizeLocalStdioEntry(name, raw, configPath);
        if (entry && !catalog.has(entry.name)) {
          catalog.set(entry.name, entry);
        }
      }
    }
  }
  return catalog;
}

function discoverSessions() {
  if (!discoverInspectorBinary()) {
    return [];
  }
  const catalog = loadLocalServerCatalog();
  return Array.from(catalog.values())
    .map((entry) => ({
      id: toPrefixedId(entry.name),
      cwd: entry.cwd,
      title: entry.title,
      model: null,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      cache_read_tokens: 0,
      context_used_tokens: 0,
      context_window_tokens: 0,
      request_count: 0,
      last_activity_at_ms: entry.mtimeMs,
      resumable: false,
      status: { type: "idle" },
      metadata: {
        category: "tool",
        transport: "stdio",
        server_name: entry.name,
        read_only: true,
      },
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function parseJsonFromStdout(stdout) {
  const trimmed = String(stdout || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fallback: try parsing the last JSON object line if extra log lines preceded it
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (!candidate.startsWith("{")) continue;
      try {
        return JSON.parse(candidate);
      } catch {
        // continue
      }
    }
    return null;
  }
}

function summarizeInputSchema(inputSchema) {
  if (!inputSchema || typeof inputSchema !== "object") {
    return "no inputSchema";
  }
  const props =
    inputSchema.properties && typeof inputSchema.properties === "object"
      ? Object.keys(inputSchema.properties)
      : [];
  const required = Array.isArray(inputSchema.required) ? inputSchema.required : [];
  const type = inputSchema.type || "object";
  if (props.length === 0) {
    return `type=${type}`;
  }
  const propSummary = props
    .map((p) => (required.includes(p) ? `${p}*` : p))
    .join(", ");
  return `type=${type} properties=[${propSummary}]`;
}

function formatInspectionItems(serverName, initData, tools, schemaFindings, strictExitCode) {
  const items = [];
  const serverInfo = initData?.serverInfo || {};
  const protoVersion = initData?.protocolVersion || "unknown";
  const serverLabel = serverInfo.name
    ? `${serverInfo.name}${serverInfo.version ? ` v${serverInfo.version}` : ""}`
    : serverName;

  items.push({
    id: `${SESSION_PREFIX}init_${serverName}`,
    type: "agentMessage",
    text: `MCP Inspector (read-only) initialized local stdio server "${serverLabel}" (protocol ${protoVersion}).`,
  });

  if (tools.length === 0) {
    items.push({
      id: `${SESSION_PREFIX}tools_${serverName}`,
      type: "agentMessage",
      text: "No tools reported by tools/list.",
    });
  } else {
    const lines = [`Discovered ${tools.length} tool(s):`];
    for (const tool of tools) {
      const name = String(tool?.name || "unnamed");
      const desc = tool?.description ? ` — ${String(tool.description).trim()}` : "";
      const schemaSummary = summarizeInputSchema(tool?.inputSchema);
      lines.push(`- ${name}${desc} (${schemaSummary})`);
    }
    items.push({
      id: `${SESSION_PREFIX}tools_${serverName}`,
      type: "agentMessage",
      text: lines.join("\n"),
    });
  }

  if (schemaFindings.length > 0 || strictExitCode === 6) {
    const lines = [
      `Strict schema check reported ${schemaFindings.length} finding(s) (exit code ${strictExitCode ?? 6}):`,
    ];
    for (const finding of schemaFindings) {
      if (typeof finding === "string") {
        lines.push(`- ${finding}`);
      } else {
        const toolName = finding?.tool || finding?.name || "schema";
        const code = finding?.code || finding?.rule || finding?.severity || "finding";
        const message = finding?.message || JSON.stringify(finding);
        lines.push(`- [${toolName}] (${code}): ${message}`);
      }
    }
    items.push({
      id: `${SESSION_PREFIX}strict_${serverName}`,
      type: "agentMessage",
      text: lines.join("\n"),
    });
  }

  return items;
}

function validateHistoryParams(params) {
  if (!params || typeof params !== "object") {
    return { error: "Invalid params object" };
  }

  if (params.method !== undefined) {
    const requestedMethod = String(params.method || "").trim();
    if (!ALLOWED_INSPECT_METHODS.has(requestedMethod)) {
      return {
        error: `Read-only MCP Inspector plugin rejects unsupported or mutating method: ${requestedMethod || "(empty)"}`,
      };
    }
  }

  const sessionId = String(params.sessionId || "").trim();
  if (
    isRemoteUrl(sessionId) ||
    isRemoteUrl(params.url) ||
    isRemoteUrl(params.serverUrl) ||
    isRemoteUrl(params.server?.url) ||
    isRemoteUrl(params.server?.command)
  ) {
    return {
      error: "Remote HTTP/SSE MCP targets are not permitted; only explicit local stdio servers are allowed",
    };
  }

  const transport = String(
    params.transport || params.server?.transport || params.server?.type || "stdio",
  )
    .trim()
    .toLowerCase();
  if (REMOTE_TRANSPORTS.has(transport)) {
    return {
      error: `Remote transport "${transport}" is not permitted; only local stdio targets are allowed`,
    };
  }

  if (params.server && typeof params.server === "object") {
    const cmd = String(params.server.command || "").trim();
    if (!cmd) {
      return { error: "Explicit local stdio server requires a non-empty command" };
    }
    const name = String(params.server.name || toNativeId(sessionId) || "local_stdio").trim();
    if (!isValidServerId(name)) {
      return { error: `Invalid local server identifier: ${name}` };
    }
    const args = Array.isArray(params.server.args)
      ? params.server.args.map((a) => String(a))
      : [];
    const cwd =
      typeof params.server.cwd === "string" && params.server.cwd.trim()
        ? params.server.cwd.trim()
        : typeof params.cwd === "string" && params.cwd.trim()
          ? params.cwd.trim()
          : undefined;
    return {
      target: { name, command: cmd, args, cwd },
    };
  }

  const nativeId = toNativeId(sessionId);
  if (!nativeId) {
    return { target: null };
  }
  if (!isValidServerId(nativeId)) {
    return { error: `Invalid MCP server sessionId: ${sessionId}` };
  }

  const catalog = loadLocalServerCatalog();
  const entry = catalog.get(nativeId) || null;
  return { target: entry };
}

function extractInitializeResult(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const candidate =
    parsed.result && typeof parsed.result === "object" && !Array.isArray(parsed.result)
      ? parsed.result
      : parsed;
  if (candidate.error && !candidate.protocolVersion && !candidate.serverInfo) {
    return null;
  }
  const hasProto =
    typeof candidate.protocolVersion === "string" && candidate.protocolVersion.trim().length > 0;
  const hasServerInfo =
    candidate.serverInfo !== null &&
    typeof candidate.serverInfo === "object" &&
    !Array.isArray(candidate.serverInfo);
  const hasCapabilities =
    candidate.capabilities !== null &&
    typeof candidate.capabilities === "object" &&
    !Array.isArray(candidate.capabilities);
  if (!hasProto && !hasServerInfo && !hasCapabilities) {
    return null;
  }
  return candidate;
}

function extractToolsListResult(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const candidate =
    parsed.result && typeof parsed.result === "object" && !Array.isArray(parsed.result)
      ? parsed.result
      : parsed;
  if (candidate.error && !Array.isArray(candidate.tools)) {
    return null;
  }
  if (!Array.isArray(candidate.tools)) {
    return null;
  }
  const schemaFindings = Array.isArray(candidate.schemaFindings)
    ? candidate.schemaFindings
    : Array.isArray(candidate.schema_findings)
      ? candidate.schema_findings
      : [];
  return {
    tools: candidate.tools,
    schemaFindings,
  };
}

function buildSanitizedSubprocessFailure(stage, serverName, res) {
  if (res.errorCode) {
    return `MCP Inspector ${stage} failed to launch for local stdio server "${serverName}" (${res.errorCode}).`;
  }
  if (res.error) {
    return `MCP Inspector ${stage} failed to launch for local stdio server "${serverName}".`;
  }
  if (res.signal) {
    return `MCP Inspector ${stage} terminated by signal ${res.signal} for local stdio server "${serverName}".`;
  }
  if (typeof res.exitCode === "number") {
    return `MCP Inspector ${stage} failed for local stdio server "${serverName}" (exit code ${res.exitCode}).`;
  }
  return `MCP Inspector ${stage} failed for local stdio server "${serverName}".`;
}

function buildInspectionErrorResult(target, startedAt, { stage, exitCode, signal, error, initialize }) {
  return {
    items: [
      {
        id: `${SESSION_PREFIX}error_${target.name}`,
        type: "agentMessage",
        text: error,
      },
    ],
    inspection: {
      server: target.name,
      transport: "stdio",
      read_only: true,
      ok: false,
      stage,
      timed_out: false,
      reaped: false,
      elapsed_ms: Date.now() - startedAt,
      exit_code: exitCode ?? null,
      signal: signal ?? null,
      error,
      ...(initialize !== undefined ? { initialize } : {}),
      tools: [],
      schema_findings: [],
    },
  };
}

export { SESSION_PREFIX, HARD_MAX_TIMEOUT_MS, MIN_TIMEOUT_MS, SIGKILL_GRACE_MS, activeChildren, resolveTimeoutMs, buildIsolatedEnv, reapProcessTreeSync, reapProcessTree, reapAllActiveChildren, discoverSessions, parseJsonFromStdout, formatInspectionItems, validateHistoryParams, extractInitializeResult, extractToolsListResult, buildSanitizedSubprocessFailure, buildInspectionErrorResult };
