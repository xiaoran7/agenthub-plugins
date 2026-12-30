import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-ccusage-tool";
const PLUGIN_VERSION = "1.0.2";

const PROBE_TIMEOUT_MS = 2500;
const HISTORY_TIMEOUT_MS = 4500;
const MAX_STDOUT_BYTES = 256 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const MAX_ROWS = 20;

const REPORT_VIEWS = Object.freeze([
  Object.freeze({
    id: "ccusage_daily_7d",
    title: "Daily Usage (Last 7 Days)",
    subcommand: "daily",
    last: 7,
    dataKeys: ["daily", "days"],
    periodKeys: ["period", "date", "day"],
  }),
  Object.freeze({
    id: "ccusage_weekly_4w",
    title: "Weekly Usage (Last 4 Weeks)",
    subcommand: "weekly",
    last: 4,
    dataKeys: ["weekly", "weeks"],
    periodKeys: ["period", "week", "weekStart", "date"],
  }),
  Object.freeze({
    id: "ccusage_monthly_3m",
    title: "Monthly Usage (Last 3 Months)",
    subcommand: "monthly",
    last: 3,
    dataKeys: ["monthly", "months"],
    periodKeys: ["period", "month", "date"],
  }),
  Object.freeze({
    id: "ccusage_sessions_10",
    title: "Recent Sessions (Last 10)",
    subcommand: "session",
    last: null,
    maxRows: 10,
    dataKeys: ["sessions", "session"],
    periodKeys: ["lastActivity", "last_activity", "date"],
    isSessionView: true,
  }),
]);

const REPORT_VIEWS_BY_ID = new Map(REPORT_VIEWS.map((view) => [view.id, view]));

const activeProcesses = new Map();

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function buildChildEnv() {
  return {
    ...process.env,
    DO_NOT_TRACK: "1",
    CCUSAGE_TELEMETRY_DISABLED: "1",
    LOG_LEVEL: "0",
    NO_COLOR: "1",
  };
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

function discoverCcusageBinary() {
  const override = (process.env.CCUSAGE_BINARY || "").trim();
  if (override) {
    return isRegularFile(override) ? override : null;
  }
  const home = homeDir();
  const candidates = [
    path.join(home, ".local", "bin", "ccusage"),
    path.join(home, ".local", "bin", "ccusage.exe"),
    path.join(home, ".npm-global", "bin", "ccusage"),
    path.join(home, ".volta", "bin", "ccusage"),
    path.join(home, ".bun", "bin", "ccusage"),
    path.join(home, "AppData", "Roaming", "npm", "ccusage.cmd"),
  ];
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) return candidate;
  }
  const pathEnv = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `ccusage${ext}`);
      if (isRegularFile(full)) return full;
    }
  }
  return null;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeText(input) {
  let text = String(input ?? "");
  const homeCandidates = new Set(
    [process.env.HOME, process.env.USERPROFILE, os.homedir()]
      .filter((v) => typeof v === "string" && v.trim().length > 1)
      .map((v) => v.trim().replace(/[\\/]+$/, "")),
  );
  const sortedHomes = Array.from(homeCandidates).sort((a, b) => b.length - a.length);
  for (const dir of sortedHomes) {
    const variants = new Set([dir, dir.replace(/\\/g, "/"), dir.replace(/\//g, "\\")]);
    for (const variant of variants) {
      text = text.replace(
        new RegExp(`${escapeRegExp(variant)}(?:[\\\\/][^\\s"'` + "`" + `<>|,;)\\]]*)*`, "g"),
        "<redacted-home>",
      );
    }
  }
  // Redact absolute Unix paths (including custom roots like /data/...) and Windows drive paths (\ or /)
  text = text.replace(
    /(^|[\s"'`(=:,;\[])\/(?:[^\s"'`<>|,;)\]]+\/)+[^\s"'`<>|,;)\]]*/g,
    "$1<redacted-path>",
  );
  text = text.replace(/[A-Za-z]:[\\/](?:[^\s"'`<>|,;)\]]+[\\/]?)+/g, "<redacted-path>");
  // Redact common raw session identifiers (UUIDs and prefixed session tokens)
  text = text.replace(
    /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g,
    "<redacted-id>",
  );
  text = text.replace(/\b(?:sess|session)_[A-Za-z0-9_-]{6,}\b/g, "<redacted-id>");
  return text;
}

function classifySpawnFailure(spawnErrorCode) {
  switch (spawnErrorCode) {
    case "ENOENT":
      return "executable not found";
    case "EACCES":
    case "EPERM":
      return "permission denied";
    case "UNSAFE_ARGS":
      return "rejected unsafe command arguments";
    default:
      return "process launch failed";
  }
}

function classifyExitFailure(res) {
  const stderr = String(res.stderr || "");
  if (/unknown option|unknown argument|unrecognized option|invalid option|unknown command/i.test(stderr)) {
    return "unsupported CLI option or subcommand";
  }
  if (/permission denied|eacces|eperm/i.test(stderr)) {
    return "permission denied while reading local usage data";
  }
  if (/enoent|no such file|cannot find|not found/i.test(stderr)) {
    return "local usage data or executable not found";
  }
  if (/syntaxerror|invalid json|unexpected token|corrupt|parse/i.test(stderr)) {
    return "failed to parse local usage data";
  }
  if (res.signal) {
    return "terminated by signal";
  }
  return "command execution failed";
}

function killProcessCleanly(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const forceTimer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }, 500);
  forceTimer.unref();
  child.once("close", () => clearTimeout(forceTimer));
}

function cancelActiveProcess(sessionId) {
  const key = String(sessionId || "");
  const record = activeProcesses.get(key);
  if (!record) return false;
  record.cancelled = true;
  killProcessCleanly(record.child);
  return true;
}

function cancelAllActiveProcesses() {
  for (const record of activeProcesses.values()) {
    record.cancelled = true;
    killProcessCleanly(record.child);
  }
  activeProcesses.clear();
}

function runCcusageCommand(bin, args, { sessionId = null, timeoutMs = HISTORY_TIMEOUT_MS, maxStdoutBytes = MAX_STDOUT_BYTES } = {}) {
  return new Promise((resolve) => {
    let spec;
    try {
      spec = resolveSpawnSpec(bin, args);
    } catch {
      resolve({
        code: null,
        signal: null,
        stdout: "",
        stderr: "",
        truncated: false,
        timedOut: false,
        cancelled: false,
        spawnError: "UNSAFE_ARGS",
      });
      return;
    }

    if (sessionId) {
      cancelActiveProcess(sessionId);
    }

    const child = spawn(spec.command, spec.args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: buildChildEnv(),
      ...spec.options,
    });

    const record = {
      child,
      cancelled: false,
      timedOut: false,
      truncated: false,
    };

    if (sessionId) {
      activeProcesses.set(sessionId, record);
    }

    const stdoutChunks = [];
    let stdoutBytes = 0;
    const stderrChunks = [];
    let stderrBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      record.timedOut = true;
      killProcessCleanly(child);
    }, timeoutMs);
    timer.unref();

    const finish = (code, signal, spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sessionId && activeProcesses.get(sessionId) === record) {
        activeProcesses.delete(sessionId);
      }
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        truncated: record.truncated,
        timedOut: record.timedOut,
        cancelled: record.cancelled,
        spawnError,
      });
    };

    child.stdout.on("data", (chunk) => {
      if (record.truncated) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBytes + buf.length > maxStdoutBytes) {
        const remaining = maxStdoutBytes - stdoutBytes;
        if (remaining > 0) {
          stdoutChunks.push(buf.subarray(0, remaining));
          stdoutBytes += remaining;
        }
        record.truncated = true;
        killProcessCleanly(child);
        return;
      }
      stdoutChunks.push(buf);
      stdoutBytes += buf.length;
    });

    child.stderr.on("data", (chunk) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      if (buf.length > remaining) {
        stderrChunks.push(buf.subarray(0, remaining));
        stderrBytes += remaining;
      } else {
        stderrChunks.push(buf);
        stderrBytes += buf.length;
      }
    });

    child.on("error", (err) => {
      const code = err && typeof err === "object" && typeof err.code === "string" ? err.code : "SPAWN_ERROR";
      finish(null, null, code);
    });

    child.on("close", (code, signal) => {
      finish(code, signal, null);
    });
  });
}

function readNumber(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) return val;
    if (typeof val === "string" && val.trim() !== "") {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function formatInt(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "0";
  return Math.round(n).toLocaleString("en-US");
}

function formatCost(n) {
  if (!Number.isFinite(n)) return "N/A";
  return `$${n.toFixed(n >= 10 ? 2 : 4)}`;
}

function extractModelName(item) {
  if (typeof item === "string") return item.trim();
  if (item && typeof item === "object") {
    return String(item.modelName ?? item.model ?? item.id ?? "").trim();
  }
  return "";
}

function extractStringArray(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => extractModelName(item)).filter(Boolean);
}

function extractRawModels(row) {
  if (!row || typeof row !== "object") return [];
  const raw =
    row.modelsUsed ??
    row.models_used ??
    row.models ??
    row.modelBreakdowns ??
    row.model_breakdowns;
  if (Array.isArray(raw)) {
    return raw.map((item) => extractModelName(item)).filter(Boolean);
  }
  if (typeof row.model === "string" && row.model.trim()) {
    return [row.model.trim()];
  }
  return [];
}

function extractModels(row) {
  return extractRawModels(row).slice(0, 4);
}

function normalizeModelsForKey(row) {
  return Array.from(new Set(extractRawModels(row))).sort();
}

function readFirstNonEmptyString(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function extractRawSessionIdentifier(row) {
  if (!row || typeof row !== "object") return "";
  return (
    readFirstNonEmptyString(row, ["sessionId", "session_id", "id", "period"]) ??
    readFirstNonEmptyString(row.metadata, ["sessionId", "session_id", "id"]) ??
    ""
  );
}

function extractSessionActivity(row, view) {
  if (!row || typeof row !== "object") return null;
  const fromMetadata = readFirstNonEmptyString(row.metadata, view.periodKeys);
  if (fromMetadata) return fromMetadata;
  return readFirstNonEmptyString(row, view.periodKeys);
}

function parseActivityTimestamp(raw) {
  if (typeof raw !== "string" || !raw.trim()) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function sortSessionRowsByRecentActivity(rows, view) {
  return rows
    .map((row, index) => {
      const activity = extractSessionActivity(row, view);
      return {
        row,
        index,
        activity: activity || "",
        timestamp: parseActivityTimestamp(activity),
      };
    })
    .sort((a, b) => {
      if (a.timestamp !== b.timestamp) {
        return b.timestamp - a.timestamp;
      }
      if (a.activity !== b.activity) {
        return b.activity.localeCompare(a.activity);
      }
      return a.index - b.index;
    })
    .map((entry) => entry.row);
}

const TIMEZONE_PATTERN = /^[A-Za-z0-9_/+.-]{1,64}$/;

function resolveTimezone(env = process.env) {
  const raw = env?.CCUSAGE_TIMEZONE;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-")) return null;
  if (!TIMEZONE_PATTERN.test(trimmed)) return null;
  return trimmed;
}

function buildCommandArgs(view, env = process.env) {
  const args = [view.subcommand];
  if (typeof view.last === "number" && view.last > 0) {
    args.push("--last", String(view.last));
  }
  const timezone = resolveTimezone(env);
  if (timezone) {
    args.push("--timezone", timezone);
  }
  args.push("--json", "--offline");
  return args;
}

function extractRows(payload, view) {
  if (Array.isArray(payload)) {
    return { matched: true, rows: payload, totals: null };
  }
  if (!payload || typeof payload !== "object") {
    return { matched: false, rows: [], totals: null };
  }
  const totals = payload.totals && typeof payload.totals === "object" ? payload.totals : null;
  const candidateKeys = [...view.dataKeys, "data", "items", "entries", "rows"];
  for (const key of candidateKeys) {
    if (Array.isArray(payload[key])) {
      return { matched: true, rows: payload[key], totals };
    }
  }
  return { matched: false, rows: [], totals };
}

function parseUsageRow(row, totals = null) {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    return null;
  }
  const rawInput = readNumber(row, ["inputTokens", "input_tokens", "input"]);
  const rawOutput = readNumber(row, ["outputTokens", "output_tokens", "output"]);
  const rawCacheRead = readNumber(row, ["cacheReadTokens", "cache_read_tokens"]);
  const rawCacheCreate = readNumber(row, ["cacheCreationTokens", "cache_creation_tokens"]);
  const rawTotal = readNumber(row, ["totalTokens", "total_tokens"]);
  const rawCost = readNumber(row, ["totalCost", "total_cost", "costUSD", "cost"]);

  const hasUsageMetric =
    rawInput !== null ||
    rawOutput !== null ||
    rawCacheRead !== null ||
    rawCacheCreate !== null ||
    rawTotal !== null ||
    rawCost !== null;

  if (!hasUsageMetric) {
    return null;
  }

  const input = rawInput ?? 0;
  const output = rawOutput ?? 0;
  const cacheRead = rawCacheRead ?? 0;
  const cacheCreate = rawCacheCreate ?? 0;
  const cache = cacheRead + cacheCreate;
  const total = rawTotal ?? input + output + cache;

  const rawBreakdowns = Array.isArray(row.modelBreakdowns)
    ? row.modelBreakdowns
    : Array.isArray(row.model_breakdowns)
      ? row.model_breakdowns
      : null;
  const breakdowns = rawBreakdowns
    ? rawBreakdowns.filter((item) => item && typeof item === "object" && !Array.isArray(item))
    : [];

  const rowModels = normalizeModelsForKey(row);
  const totalsUnpricedSet = new Set(
    extractStringArray(totals?.unpricedModels ?? totals?.unpriced_models),
  );
  const totalsEstimatedSet = new Set(
    extractStringArray(totals?.estimatedModels ?? totals?.estimated_models),
  );

  const unpricedSet = new Set();
  const estimatedSet = new Set();
  let pricingStatus = "priced";
  let hasMissingPricing = false;
  let hasEstimatedPricing = false;

  if (breakdowns.length > 0) {
    let missingCount = 0;
    let pricedCount = 0;
    let estimatedCount = 0;
    for (const item of breakdowns) {
      const name = extractModelName(item);
      const isMissing = item.missingPricing === true || item.missing_pricing === true;
      const isEstimated = item.estimatedPricing === true || item.estimated_pricing === true;
      if (isMissing) {
        missingCount += 1;
        if (name) unpricedSet.add(name);
      } else {
        pricedCount += 1;
      }
      if (isEstimated) {
        estimatedCount += 1;
        if (name) estimatedSet.add(name);
      }
    }
    hasEstimatedPricing = estimatedCount > 0;
    if (rawCost === null || (missingCount > 0 && pricedCount === 0 && rawCost <= 0)) {
      pricingStatus = "unpriced";
      hasMissingPricing = true;
      if (unpricedSet.size === 0) {
        for (const model of rowModels) unpricedSet.add(model);
      }
    } else if (missingCount > 0) {
      pricingStatus = "partial";
      hasMissingPricing = true;
    } else if (hasEstimatedPricing) {
      pricingStatus = "estimated";
    }
  } else if (rawCost === null) {
    pricingStatus = "unpriced";
    hasMissingPricing = true;
    for (const model of rowModels) {
      unpricedSet.add(model);
      if (totalsEstimatedSet.has(model)) {
        estimatedSet.add(model);
        hasEstimatedPricing = true;
      }
    }
  } else {
    const matchedUnpriced = rowModels.filter((model) => totalsUnpricedSet.has(model));
    const matchedEstimated = rowModels.filter((model) => totalsEstimatedSet.has(model));
    for (const model of matchedUnpriced) unpricedSet.add(model);
    for (const model of matchedEstimated) estimatedSet.add(model);
    hasEstimatedPricing = matchedEstimated.length > 0;
    if (rawCost === 0 && rowModels.length > 0 && matchedUnpriced.length === rowModels.length) {
      pricingStatus = "unpriced";
      hasMissingPricing = true;
    } else if (matchedUnpriced.length > 0) {
      pricingStatus = "partial";
      hasMissingPricing = true;
    } else if (hasEstimatedPricing) {
      pricingStatus = "estimated";
    }
  }

  return {
    input,
    output,
    cache,
    cacheRead,
    cacheCreate,
    total,
    cost: rawCost,
    pricingStatus,
    hasMissingPricing,
    hasEstimatedPricing,
    unpricedModels: Array.from(unpricedSet).sort(),
    estimatedModels: Array.from(estimatedSet).sort(),
  };
}

function formatRowCost(parsed) {
  if (parsed.pricingStatus === "unpriced" || parsed.cost === null) {
    return "N/A";
  }
  const base = formatCost(parsed.cost);
  const qualifiers = [];
  if (parsed.pricingStatus === "partial" || parsed.hasMissingPricing) {
    qualifiers.push("partial");
  }
  if (parsed.hasEstimatedPricing) {
    qualifiers.push("estimated");
  }
  return qualifiers.length > 0 ? `${base} (${qualifiers.join(", ")})` : base;
}

function buildDeduplicationKey(row, parsed, view) {
  const identity = view.isSessionView
    ? extractRawSessionIdentifier(row)
    : readFirstNonEmptyString(row, view.periodKeys);
  if (!identity) return null;
  const projectKeys = ["projectPath", "project_path", "project"];
  return JSON.stringify([
    identity,
    view.isSessionView ? extractSessionActivity(row, view) : null,
    readFirstNonEmptyString(row, projectKeys) ?? readFirstNonEmptyString(row.metadata, projectKeys),
    parsed,
    normalizeModelsForKey(row),
  ]);
}

function deduplicateRows(rows, view, totals = null) {
  const seen = new Set();
  const uniqueRows = [];
  let duplicateCount = 0;

  for (const row of rows) {
    const parsed = parseUsageRow(row, totals);
    const key = buildDeduplicationKey(row, parsed, view);
    if (key !== null && seen.has(key)) {
      duplicateCount += 1;
      continue;
    }
    if (key !== null) seen.add(key);
    uniqueRows.push({ row, parsed });
  }

  return { rows: uniqueRows, duplicateCount };
}

function formatReportMarkdown(view, payload) {
  const { matched, rows, totals } = extractRows(payload, view);
  if (!matched) {
    const keys =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? Object.keys(payload).slice(0, 8).join(", ")
        : typeof payload;
    return sanitizeText(
      `## ${view.title}\n\nUnexpected \`ccusage\` JSON schema (schema drift). Top-level keys: ${keys || "(none)"}.`,
    );
  }

  if (rows.length === 0) {
    return sanitizeText(
      `## ${view.title}\n\nNo local usage records found for this report window.`,
    );
  }

  const invalidRows = rows.filter((row) => parseUsageRow(row) === null);
  if (invalidRows.length > 0) {
    const firstInvalid = invalidRows[0];
    const sampleKeys =
      firstInvalid && typeof firstInvalid === "object" && !Array.isArray(firstInvalid)
        ? Object.keys(firstInvalid).slice(0, 8).join(", ")
        : typeof firstInvalid;
    return sanitizeText(
      `## ${view.title}\n\nUnexpected \`ccusage\` JSON schema (schema drift): ${invalidRows.length} of ${rows.length} row(s) missing recognizable usage metrics. Sample row keys: ${sampleKeys || "(none)"}.`,
    );
  }

  const lines = [`## ${view.title}`, ""];
  const orderedRows = view.isSessionView ? sortSessionRowsByRecentActivity(rows, view) : rows;
  const { rows: uniqueRows, duplicateCount } = deduplicateRows(orderedRows, view, totals);
  const rowLimit = typeof view.maxRows === "number" && view.maxRows > 0 ? view.maxRows : MAX_ROWS;
  const boundedRows = uniqueRows.slice(0, rowLimit);

  if (view.isSessionView) {
    lines.push("| Session | Last Activity | Input | Output | Cache | Total Tokens | Cost | Models |");
    lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |");
  } else {
    lines.push("| Period | Input | Output | Cache | Total Tokens | Cost | Models |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | --- |");
  }

  let sumInput = 0;
  let sumOutput = 0;
  let sumCache = 0;
  let sumTotal = 0;
  let sumCost = 0;
  let pricedRowCount = 0;
  let unpricedRowCount = 0;
  let partialRowCount = 0;
  let estimatedRowCount = 0;
  const shownUnpricedModels = new Set();
  const shownEstimatedModels = new Set();

  boundedRows.forEach(({ row, parsed }, index) => {
    const { input, output, cache, total, cost, pricingStatus, hasEstimatedPricing } = parsed;
    const models = extractModels(row);
    const modelCell = models.length > 0 ? models.join(", ") : "-";
    const costCell = formatRowCost(parsed);

    sumInput += input;
    sumOutput += output;
    sumCache += cache;
    sumTotal += total;
    if (pricingStatus === "unpriced" || cost === null) {
      unpricedRowCount += 1;
    } else {
      sumCost += cost;
      pricedRowCount += 1;
      if (pricingStatus === "partial") {
        partialRowCount += 1;
      }
    }
    if (hasEstimatedPricing) {
      estimatedRowCount += 1;
    }
    for (const model of parsed.unpricedModels) {
      shownUnpricedModels.add(model);
    }
    for (const model of parsed.estimatedModels) {
      shownEstimatedModels.add(model);
    }

    if (view.isSessionView) {
      const rawActivity = extractSessionActivity(row, view);
      const activity = rawActivity ? rawActivity.slice(0, 32) : "-";
      // Never emit raw sessionId or projectPath to avoid leaking local identifiers/paths.
      lines.push(
        `| Session #${index + 1} | ${activity} | ${formatInt(input)} | ${formatInt(output)} | ${formatInt(cache)} | ${formatInt(total)} | ${costCell} | ${modelCell} |`,
      );
    } else {
      const rawPeriod = readFirstNonEmptyString(row, view.periodKeys);
      const period = rawPeriod ? rawPeriod.slice(0, 32) : `Row #${index + 1}`;
      lines.push(
        `| ${period} | ${formatInt(input)} | ${formatInt(output)} | ${formatInt(cache)} | ${formatInt(total)} | ${costCell} | ${modelCell} |`,
      );
    }
  });

  const isBounded = uniqueRows.length > rowLimit;
  const effectiveTotals = isBounded || duplicateCount > 0 ? null : totals;
  const totalInput = readNumber(effectiveTotals, ["inputTokens", "input_tokens"]) ?? sumInput;
  const totalOutput = readNumber(effectiveTotals, ["outputTokens", "output_tokens"]) ?? sumOutput;
  const totalsCacheRead = readNumber(effectiveTotals, ["cacheReadTokens", "cache_read_tokens"]);
  const totalsCacheCreate = readNumber(effectiveTotals, ["cacheCreationTokens", "cache_creation_tokens"]);
  const totalCache =
    totalsCacheRead !== null || totalsCacheCreate !== null
      ? (totalsCacheRead ?? 0) + (totalsCacheCreate ?? 0)
      : sumCache;
  const grandTotal = readNumber(effectiveTotals, ["totalTokens", "total_tokens"]) ?? sumTotal;

  const unpricedModelsForFootnote = effectiveTotals
    ? Array.from(
        new Set([
          ...extractStringArray(effectiveTotals.unpricedModels ?? effectiveTotals.unpriced_models),
          ...shownUnpricedModels,
        ]),
      ).sort()
    : Array.from(shownUnpricedModels).sort();

  const estimatedModelsForFootnote = effectiveTotals
    ? Array.from(
        new Set([
          ...extractStringArray(effectiveTotals.estimatedModels ?? effectiveTotals.estimated_models),
          ...shownEstimatedModels,
        ]),
      ).sort()
    : Array.from(shownEstimatedModels).sort();

  let formattedTotalsCost;
  if (pricedRowCount === 0) {
    formattedTotalsCost = "N/A";
  } else {
    const hasPartial =
      unpricedRowCount > 0 || partialRowCount > 0 || unpricedModelsForFootnote.length > 0;
    const hasEstimated = estimatedRowCount > 0 || estimatedModelsForFootnote.length > 0;
    const rawTotalsCost =
      unpricedRowCount > 0
        ? null
        : readNumber(effectiveTotals, ["totalCost", "total_cost", "costUSD", "cost"]);
    const baseTotalsCost = formatCost(rawTotalsCost ?? sumCost);
    const qualifiers = [];
    if (hasPartial) {
      if (unpricedRowCount > 0 && partialRowCount > 0) {
        const unpricedWord = unpricedRowCount === 1 ? "row" : "rows";
        const partialWord = partialRowCount === 1 ? "row" : "rows";
        qualifiers.push(
          `partial, ${unpricedRowCount} unpriced ${unpricedWord}, ${partialRowCount} partial ${partialWord}`,
        );
      } else if (unpricedRowCount > 0) {
        const rowWord = unpricedRowCount === 1 ? "row" : "rows";
        qualifiers.push(`partial, ${unpricedRowCount} unpriced ${rowWord}`);
      } else {
        qualifiers.push("partial");
      }
    }
    if (hasEstimated) {
      qualifiers.push("estimated");
    }
    formattedTotalsCost =
      qualifiers.length > 0 ? `${baseTotalsCost} (${qualifiers.join(", ")})` : baseTotalsCost;
  }

  lines.push("");
  const totalsLabel = isBounded ? "Totals (shown rows)" : "Totals";
  lines.push(
    `**${totalsLabel}**: ${formatInt(grandTotal)} tokens (in: ${formatInt(totalInput)}, out: ${formatInt(totalOutput)}, cache: ${formatInt(totalCache)}) · **Cost**: ${formattedTotalsCost}`,
  );

  if (unpricedModelsForFootnote.length > 0) {
    const sanitizedUnpriced = Array.from(
      new Set(unpricedModelsForFootnote.map((model) => sanitizeText(model))),
    );
    lines.push("");
    lines.push(`_Unpriced models: ${sanitizedUnpriced.join(", ")}._`);
  }

  if (estimatedModelsForFootnote.length > 0) {
    const sanitizedEstimated = Array.from(
      new Set(estimatedModelsForFootnote.map((model) => sanitizeText(model))),
    );
    lines.push("");
    lines.push(`_Estimated pricing models: ${sanitizedEstimated.join(", ")}._`);
  }

  if (isBounded) {
    lines.push("");
    lines.push(`_Showing ${rowLimit} of ${uniqueRows.length} rows (output bounded)._`);
  }

  if (duplicateCount > 0) {
    lines.push("");
    lines.push(`_Deduplicated ${duplicateCount} duplicate row(s)._`);
  }

  return sanitizeText(lines.join("\n"));
}

function makeAgentMessage(idSuffix, text) {
  return [
    {
      id: `ccusage_${idSuffix}`,
      type: "agentMessage",
      text: sanitizeText(text),
    },
  ];
}

function discoverViews() {
  const cwd = homeDir();
  return REPORT_VIEWS.map((view) => ({
    id: view.id,
    cwd,
    title: view.title,
    model: null,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    cache_read_tokens: 0,
    context_used_tokens: 0,
    context_window_tokens: 0,
    request_count: 0,
    last_activity_at_ms: 0,
    resumable: false,
    status: { type: "idle" },
  }));
}

async function handleProbe() {
  const bin = discoverCcusageBinary();
  if (!bin) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error:
        "ccusage CLI not found in CCUSAGE_BINARY, standard user paths, or PATH. Install with 'npm install -g ccusage' or set CCUSAGE_BINARY to its executable path.",
    };
  }
  const out = await runCcusageCommand(bin, ["--version"], {
    timeoutMs: PROBE_TIMEOUT_MS,
    maxStdoutBytes: 16 * 1024,
  });
  if (out.spawnError) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: `Failed to launch ccusage (${classifySpawnFailure(out.spawnError)})`,
    };
  }
  if (out.timedOut) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: `ccusage probe timed out after ${PROBE_TIMEOUT_MS} ms`,
    };
  }
  if (out.truncated) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: "ccusage probe output exceeded safety limit",
    };
  }
  if (out.code !== 0) {
    const statusLabel = out.code !== null && out.code !== undefined ? String(out.code) : "unknown";
    const category = classifyExitFailure(out);
    return {
      available: false,
      binary_path: null,
      version: null,
      error: `ccusage probe exited with status ${statusLabel} (${category})`,
    };
  }
  const firstLine = out.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const version = firstLine ? sanitizeText(firstLine).slice(0, 80) : null;
  return {
    available: true,
    binary_path: bin,
    version,
    error: null,
  };
}

async function loadHistory(sessionId) {
  const view = REPORT_VIEWS_BY_ID.get(String(sessionId || ""));
  if (!view) {
    return [];
  }

  const bin = discoverCcusageBinary();
  if (!bin) {
    return makeAgentMessage(
      `${view.id}_missing`,
      `## ${view.title}\n\n\`ccusage\` CLI is not installed or could not be found. Install \`ccusage\` or set \`CCUSAGE_BINARY\` to inspect local usage reports.`,
    );
  }

  const args = buildCommandArgs(view);
  const res = await runCcusageCommand(bin, args, {
    sessionId: view.id,
    timeoutMs: HISTORY_TIMEOUT_MS,
    maxStdoutBytes: MAX_STDOUT_BYTES,
  });

  if (res.cancelled) {
    return makeAgentMessage(
      `${view.id}_cancelled`,
      `## ${view.title}\n\nReport load was cancelled.`,
    );
  }

  if (res.timedOut) {
    return makeAgentMessage(
      `${view.id}_timeout`,
      `## ${view.title}\n\n\`ccusage\` timed out after ${HISTORY_TIMEOUT_MS} ms while generating this report.`,
    );
  }

  if (res.truncated) {
    return makeAgentMessage(
      `${view.id}_truncated`,
      `## ${view.title}\n\n\`ccusage\` output exceeded the ${Math.round(MAX_STDOUT_BYTES / 1024)} KiB safety limit and was truncated to keep AgentHub responsive.`,
    );
  }

  if (res.spawnError) {
    const category = classifySpawnFailure(res.spawnError);
    return makeAgentMessage(
      `${view.id}_error`,
      `## ${view.title}\n\nFailed to launch \`ccusage\` (${category}).`,
    );
  }

  if (res.code !== 0) {
    const statusLabel = res.code !== null && res.code !== undefined ? String(res.code) : "unknown";
    const category = classifyExitFailure(res);
    return makeAgentMessage(
      `${view.id}_exit`,
      `## ${view.title}\n\n\`ccusage\` exited with status ${statusLabel} (${category}).`,
    );
  }

  const trimmed = res.stdout.trim();
  if (!trimmed) {
    return makeAgentMessage(
      `${view.id}_empty`,
      `## ${view.title}\n\nNo local usage records found for this report window.`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return makeAgentMessage(
      `${view.id}_malformed`,
      `## ${view.title}\n\n\`ccusage\` returned malformed JSON output that could not be parsed.`,
    );
  }

  return makeAgentMessage(view.id, formatReportMarkdown(view, parsed));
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
        sendResult(id, await handleProbe());
        break;
      }
      case "agenthub/discover": {
        sendResult(id, { sessions: discoverViews() });
        break;
      }
      case "agenthub/models": {
        sendResult(id, { models: [] });
        break;
      }
      case "agenthub/history": {
        const items = await loadHistory(String(params.sessionId || ""));
        sendResult(id, { items });
        break;
      }
      case "session/cancel": {
        const cancelled = cancelActiveProcess(String(params.sessionId || ""));
        sendResult(id, { cancelled });
        break;
      }
      case "session/new":
      case "session/load":
      case "session/prompt": {
        sendError(
          id,
          -32000,
          `ccusage is a read-only utility plugin and does not support ${method}`,
        );
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    sendError(id, -32000, sanitizeText(err instanceof Error ? err.message : String(err)));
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
