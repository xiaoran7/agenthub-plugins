import fs from "node:fs/promises";
import {
  calcCacheHitRatio,
  calcCostSplit,
  compileOverridePrices,
  normalizeUsageModelName,
  priceForModel,
  resolveEffectiveModel,
  toNonNegativeInt,
} from "./pricing.mjs";

export {
  calcCacheHitRatio,
  calcCostSplit,
  compileOverridePrices,
  normalizeUsageModelName,
  priceForModel,
  resolveEffectiveModel,
};

export const QUOTA_UNKNOWN = "unknown";
export const CROSS_SOURCE_WINDOW_MS = 15_000;
export const RETRY_WINDOW_MS = 600_000;
export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const HOST_PLUGIN_USAGE_SCHEMA_VERSION = 1;
export const SAFE_ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,47}$/;
export const MAX_META_FIELD_LEN = 256;
export const MAX_CWD_FIELD_LEN = 1024;
export const FORBIDDEN_VALUE_SUBSTRINGS = Object.freeze([
  "bearer ",
  "sk-",
  "ghp_",
  "gho_",
  "github_pat_",
  "xoxb-",
  "xoxp-",
  "-----begin ",
  "api_key=",
  "apikey=",
  "authorization:",
  "cookie:",
  "password=",
  "secret=",
  "access_token=",
  "refresh_token=",
]);

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F-\u009F]/;

const HOST_MAGPIE_PLUGIN_ID = "magpie";

export const ALLOWED_USAGE_FIELDS = Object.freeze(
  new Set([
    "rejected", "handed_on", "t", "agent", "status", "err_type", "err",
    "served", "model", "req", "in", "input", "out", "output",
    "cache_read", "cache_write", "ms", "ttft_ms", "session", "native_session",
    "provider", "account", "account_id",
  ]),
);

export const ALLOWED_QUOTA_FIELDS = Object.freeze(
  new Set([
    "account", "account_id", "provider", "plan", "tier", "status",
    "remaining", "limit", "used", "reset_at", "window_seconds", "unit",
    "updated_at", "degraded", "reason",
  ]),
);

export const ALLOWED_QUOTA_SUMMARY_FIELDS = Object.freeze(
  new Set([...ALLOWED_QUOTA_FIELDS, "utilization"]),
);

const PLACEHOLDER_SESSIONS = new Set(["gateway", "unknown", "session-unknown"]);

export const ALLOWED_SOURCE_ERROR_SUMMARIES = Object.freeze({
  ENOENT: "usage source not found",
  EACCES: "usage source permission denied",
  EPERM: "usage source permission denied",
  EISDIR: "usage source is a directory",
  ENOTDIR: "usage source path is invalid",
  ECONNREFUSED: "usage source connection refused",
  ECONNRESET: "usage source connection reset",
  ETIMEDOUT: "usage source timed out",
  EHOSTUNREACH: "usage source host unreachable",
  ENETUNREACH: "usage source network unreachable",
  ENOTFOUND: "usage source host not found",
  EAI_AGAIN: "usage source lookup failed",
  INVALID_SOURCE: "unsupported read-only usage source",
  INVALID_JSON: "usage source returned invalid JSON",
  HTTP_UNAUTHORIZED: "usage source authentication rejected",
  HTTP_FORBIDDEN: "usage source access forbidden",
  REDIRECT_REJECTED: "usage source redirect rejected",
  RESPONSE_TOO_LARGE: "usage source response too large",
  SOURCE_UNAVAILABLE: "usage source unavailable",
});

const FORBIDDEN_FIELD_NAMES = new Set([
  "prompt", "prompts", "system_prompt", "user_prompt", "messages", "message", "content",
  "secret", "secrets", "token", "tokens_raw", "access_token", "refresh_token", "id_token",
  "auth_token", "bearer", "api_key", "apikey", "authorization", "auth", "cookie", "cookies",
  "password", "passwd", "credential", "credentials", "headers", "raw_headers",
  "request_headers", "response_headers", "raw_body", "request_body", "response_body",
  "body", "private_key", "client_secret",
]);

const FORBIDDEN_KEY_PATTERN =
  /(?:^|_|-)(?:prompt|secret|password|passwd|credential|cookie|authorization|bearer|apikey|api_key|access_token|refresh_token|id_token|auth_token|private_key|client_secret|raw_headers|request_headers|response_headers|raw_body|request_body|response_body)(?:$|_|-)/i;

export class SanitizationError extends Error {
  constructor(message, forbiddenFields = []) {
    super(message);
    this.name = "SanitizationError";
    this.code = "UNSANITIZED_INPUT";
    this.forbiddenFields = forbiddenFields;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isForbiddenFieldName(key) {
  const lower = String(key).trim().toLowerCase();
  return FORBIDDEN_FIELD_NAMES.has(lower) || FORBIDDEN_KEY_PATTERN.test(lower);
}

function findForbiddenFields(value, prefix = "", depth = 0, seen = new Set()) {
  if (depth > 8 || value === null || typeof value !== "object" || seen.has(value)) {
    return [];
  }
  seen.add(value);
  const hits = [];
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      hits.push(...findForbiddenFields(value[i], `${prefix}[${i}]`, depth + 1, seen));
    }
    return hits;
  }
  for (const [key, nested] of Object.entries(value)) {
    const fieldPath = prefix ? `${prefix}.${key}` : key;
    if (isForbiddenFieldName(key)) {
      hits.push(fieldPath);
    } else if (nested !== null && typeof nested === "object") {
      hits.push(...findForbiddenFields(nested, fieldPath, depth + 1, seen));
    }
  }
  return hits;
}

export function assertSanitizedPayload(payload, label = "payload") {
  if (!isPlainObject(payload)) {
    throw new SanitizationError(`Expected sanitized object for ${label}`, []);
  }
  const forbidden = findForbiddenFields(payload);
  if (forbidden.length > 0) {
    throw new SanitizationError(
      `Rejected unsanitized ${label} containing forbidden field(s): ${forbidden.join(", ")}`,
      forbidden,
    );
  }
  return payload;
}

function sanitizeByAllowlist(raw, allowlist, label, options = {}) {
  const mode = options.mode ?? "reject";
  if (!isPlainObject(raw)) {
    if (mode === "strip") return null;
    throw new SanitizationError(`${label} must be a JSON object`, []);
  }
  if (mode === "reject") {
    assertSanitizedPayload(raw, label);
  }
  const clean = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!allowlist.has(key) || isForbiddenFieldName(key)) continue;
    if (value !== null && typeof value === "object") {
      if (mode === "reject") {
        throw new SanitizationError(`Nested object not allowed for sanitized field "${key}"`, [key]);
      }
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

export function sanitizeUsageRow(raw, options = {}) {
  return sanitizeByAllowlist(raw, ALLOWED_USAGE_FIELDS, "usage row", options);
}

export function sanitizeQuotaPayload(raw, options = {}) {
  if (raw === null || raw === undefined) return null;
  return sanitizeByAllowlist(raw, ALLOWED_QUOTA_FIELDS, "quota payload", options);
}

export function normalizeAccountId(raw) {
  if (typeof raw !== "string") return "default";
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : "default";
}

export function normalizeAgentId(raw) {
  const lower = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  switch (lower) {
    case "claude":
    case "claude_code":
    case "claude-code":
      return "claude_code";
    case "claude-desktop":
    case "claude_desktop":
      return "claude_desktop";
    case "codex":
      return "codex";
    case "gemini":
    case "gemini-cli":
    case "gemini_cli":
      return "gemini_cli";
    case "agy":
    case "antigravity":
      return "antigravity";
    case "grok":
    case "grok_build":
      return "grok_build";
    case "zcode":
    case "opencode":
      return "zcode";
    default:
      return "claude_code";
  }
}

function parseTimestampMs(rawT) {
  if (typeof rawT === "number" && Number.isFinite(rawT)) return Math.trunc(rawT);
  if (typeof rawT === "string" && rawT.trim().length > 0) {
    const parsed = Date.parse(rawT.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function resolveSafeErrorCode(clean) {
  if (typeof clean.err_type === "string" && SAFE_ERROR_CODE_PATTERN.test(clean.err_type)) {
    return clean.err_type;
  }
  if (typeof clean.err === "string" && SAFE_ERROR_CODE_PATTERN.test(clean.err)) {
    return clean.err;
  }
  return "http_error";
}

export function parseUsageRow(raw, options = {}) {
  const sanitizationMode = options.sanitizationMode ?? "reject";
  const modelPrices = options.modelPrices ?? null;
  const defaultAccount = normalizeAccountId(options.account);

  const clean = sanitizeUsageRow(raw, { mode: sanitizationMode });
  if (!clean || clean.rejected === true || clean.handed_on === true) return null;

  const t = parseTimestampMs(clean.t);
  if (t === null) return null;

  const agent = normalizeAgentId(clean.agent);
  const status =
    typeof clean.status === "number" && Number.isFinite(clean.status)
      ? Math.trunc(clean.status)
      : 200;
  const errCandidate = nonEmptyString(clean.err_type) ?? nonEmptyString(clean.err);
  const failed = status >= 400 || errCandidate !== null;

  const normalizedModel = resolveEffectiveModel(clean);
  if (normalizedModel.length === 0 && !failed) return null;

  const input = toNonNegativeInt(clean.in ?? clean.input ?? 0);
  const output = toNonNegativeInt(clean.out ?? clean.output ?? 0);
  const cacheRead = toNonNegativeInt(clean.cache_read ?? 0);
  const cacheWrite = toNonNegativeInt(clean.cache_write ?? 0);
  if (!failed && input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null;

  const durationMs =
    typeof clean.ms === "number" && Number.isFinite(clean.ms) && clean.ms > 0
      ? Math.trunc(clean.ms)
      : null;
  const ttftMs =
    typeof clean.ttft_ms === "number" && Number.isFinite(clean.ttft_ms) && clean.ttft_ms > 0
      ? Math.trunc(clean.ttft_ms)
      : null;
  const asked = durationMs !== null ? Math.max(0, t - durationMs) : t;
  const session =
    (typeof clean.session === "string" && clean.session.length > 0 ? clean.session : null) ??
    (typeof clean.native_session === "string" && clean.native_session.length > 0
      ? clean.native_session
      : "gateway");

  const rawProvider = nonEmptyString(clean.provider);
  const provider =
    rawProvider && rawProvider !== "session-unknown" ? rawProvider : QUOTA_UNKNOWN;

  const account = normalizeAccountId(clean.account_id ?? clean.account ?? defaultAccount);
  const error = failed ? resolveSafeErrorCode(clean) : null;
  const cost = failed
    ? 0.0
    : calcCostSplit(normalizedModel, input, output, cacheRead, cacheWrite, modelPrices);

  return {
    t,
    asked,
    account,
    agent,
    provider,
    model: failed ? "" : normalizedModel,
    session,
    input,
    output,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    duration_ms: durationMs,
    ttft_ms: ttftMs,
    error,
    cost,
    retried: false,
    recovered: false,
    cache_hit_ratio: calcCacheHitRatio({ input, cache_read: cacheRead, cache_write: cacheWrite }),
  };
}

export function parseUsageJsonl(text, options = {}) {
  if (typeof text !== "string" || text.length === 0) return [];
  const baseOptions = options && typeof options === "object" ? options : {};
  const rowOptions = {
    ...baseOptions,
    modelPrices: compileOverridePrices(baseOptions.modelPrices ?? null),
  };
  const records = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const record = parseUsageRow(parsed, rowOptions);
    if (record !== null) records.push(record);
  }
  return records;
}

function assertSafeHostText(value, maxBytes, field) {
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new SanitizationError(
      `Host plugin usage record field "${field}" exceeds maximum length of ${maxBytes} UTF-8 bytes`,
      [field],
    );
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new SanitizationError(
      `Host plugin usage record field "${field}" contains forbidden control characters`,
      [field],
    );
  }
  const lower = value.toLowerCase();
  if (FORBIDDEN_VALUE_SUBSTRINGS.some((pattern) => lower.includes(pattern))) {
    throw new SanitizationError(
      `Host plugin usage record field "${field}" contains a forbidden secret substring`,
      [field],
    );
  }
}

export function toHostPluginUsageRecord(record) {
  assertSanitizedPayload(record, "host plugin usage record");

  const t = parseTimestampMs(record.t);
  if (t === null) {
    throw new TypeError("host plugin usage record requires a valid timestamp 't'");
  }
  if (t <= 0) {
    throw new RangeError("host plugin usage record requires a positive timestamp 't' (> 0)");
  }

  const durationMs =
    typeof record.duration_ms === "number" &&
    Number.isFinite(record.duration_ms) &&
    record.duration_ms > 0
      ? Math.trunc(record.duration_ms)
      : null;
  const ttftMs =
    typeof record.ttft_ms === "number" && Number.isFinite(record.ttft_ms) && record.ttft_ms > 0
      ? Math.trunc(record.ttft_ms)
      : null;

  let asked;
  if (record.asked !== null && record.asked !== undefined) {
    const explicitAsked = parseTimestampMs(record.asked);
    if (explicitAsked === null || explicitAsked < 0 || explicitAsked > t) {
      throw new RangeError("host plugin usage record requires 0 <= asked <= t");
    }
    asked = explicitAsked;
  } else {
    asked = durationMs !== null ? Math.max(0, t - durationMs) : t;
  }

  if (typeof record.account === "string") {
    assertSafeHostText(record.account, MAX_META_FIELD_LEN, "account");
  }
  if (typeof record.agent === "string") {
    assertSafeHostText(record.agent, MAX_META_FIELD_LEN, "agent");
  }
  if (typeof record.agent !== "string" || record.agent.trim().length === 0) {
    throw new RangeError("host plugin usage record requires a non-empty 'agent'");
  }
  if (typeof record.provider === "string") {
    assertSafeHostText(record.provider, MAX_META_FIELD_LEN, "provider");
  }
  if (typeof record.model === "string") {
    assertSafeHostText(record.model, MAX_META_FIELD_LEN, "model");
  }
  if (typeof record.session === "string") {
    assertSafeHostText(record.session, MAX_META_FIELD_LEN, "session");
  }
  if (typeof record.cwd === "string") {
    assertSafeHostText(record.cwd, MAX_CWD_FIELD_LEN, "cwd");
  }

  const rawProvider = nonEmptyString(record.provider);
  const provider =
    rawProvider && rawProvider !== "session-unknown" ? rawProvider : QUOTA_UNKNOWN;

  const rawError = nonEmptyString(record.error);
  const error =
    rawError === null
      ? null
      : typeof record.error === "string" && SAFE_ERROR_CODE_PATTERN.test(record.error)
        ? record.error
        : "http_error";
  if (error !== null) {
    assertSafeHostText(error, MAX_META_FIELD_LEN, "error");
  }

  const model = typeof record.model === "string" ? record.model : "";
  const input = toNonNegativeInt(record.input ?? 0);
  const output = toNonNegativeInt(record.output ?? 0);
  const cacheRead = toNonNegativeInt(record.cache_read ?? 0);
  const cacheWrite = toNonNegativeInt(record.cache_write ?? 0);

  if (error === null) {
    if (normalizeUsageModelName(model).length === 0) {
      throw new RangeError(
        "host plugin usage record requires a non-empty 'model' on non-error records",
      );
    }
    if (input + output + cacheRead + cacheWrite === 0) {
      throw new RangeError(
        "host plugin usage record requires non-zero token counts on non-error records",
      );
    }
  }

  const cost =
    record.cost === null || record.cost === undefined ? null : finiteNonNegative(record.cost);
  const cacheHitRatio =
    typeof record.cache_hit_ratio === "number" &&
    Number.isFinite(record.cache_hit_ratio) &&
    record.cache_hit_ratio >= 0 &&
    record.cache_hit_ratio <= 1
      ? record.cache_hit_ratio
      : null;

  const hostRecord = {
    t,
    asked,
    account: normalizeAccountId(record.account),
    agent: normalizeAgentId(record.agent),
    provider,
    model,
    session: nonEmptyString(record.session) ?? "gateway",
    input,
    output,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    duration_ms: durationMs,
    ttft_ms: ttftMs,
    error,
    cost,
    cache_hit_ratio: cacheHitRatio,
  };

  const cwd = nonEmptyString(record.cwd);
  if (cwd !== null) {
    hostRecord.cwd = cwd;
  }

  return hostRecord;
}

export function buildSanitizedPluginUsageBatch(records, options = {}) {
  if (!Array.isArray(records)) {
    throw new TypeError("buildSanitizedPluginUsageBatch expects an array of usage records");
  }
  if (options !== undefined && !isPlainObject(options)) {
    throw new TypeError("buildSanitizedPluginUsageBatch options must be a plain object");
  }
  const rawPluginId =
    options.plugin_id !== undefined
      ? options.plugin_id
      : options.pluginId !== undefined
        ? options.pluginId
        : HOST_MAGPIE_PLUGIN_ID;
  if (rawPluginId !== HOST_MAGPIE_PLUGIN_ID) {
    throw new RangeError(`Unsupported Magpie usage plugin_id: expected "${HOST_MAGPIE_PLUGIN_ID}"`);
  }

  return {
    schema_version: HOST_PLUGIN_USAGE_SCHEMA_VERSION,
    plugin_id: HOST_MAGPIE_PLUGIN_ID,
    records: records.map((record) => toHostPluginUsageRecord(record)),
  };
}

function buildQuotaSummary(rawQuota, allowlist, options = {}) {
  const defaultAccount = normalizeAccountId(options.account);
  const sanitizationMode = options.sanitizationMode ?? "reject";
  const allowPrecomputedUtilization = Boolean(options.allowPrecomputedUtilization);
  const clean =
    rawQuota === null || rawQuota === undefined
      ? null
      : sanitizeByAllowlist(rawQuota, allowlist, "quota payload", { mode: sanitizationMode });
  const degraded = Boolean(options.degraded || clean?.degraded);
  const reason = nonEmptyString(options.reason ?? clean?.reason);
  const account = normalizeAccountId(clean?.account_id ?? clean?.account ?? defaultAccount);

  if (degraded || clean === null) {
    return {
      account,
      provider: QUOTA_UNKNOWN,
      plan: QUOTA_UNKNOWN,
      status: degraded ? "degraded" : QUOTA_UNKNOWN,
      degraded,
      reason,
      limit: QUOTA_UNKNOWN,
      used: QUOTA_UNKNOWN,
      remaining: QUOTA_UNKNOWN,
      utilization: QUOTA_UNKNOWN,
      reset_at: QUOTA_UNKNOWN,
      window_seconds: QUOTA_UNKNOWN,
      unit: QUOTA_UNKNOWN,
    };
  }

  const limitNum = finiteNonNegative(clean.limit);
  let usedNum = finiteNonNegative(clean.used);
  let remainingNum = finiteNonNegative(clean.remaining);
  if (limitNum !== null && usedNum !== null && remainingNum === null) {
    remainingNum = Math.max(0, limitNum - usedNum);
  } else if (limitNum !== null && remainingNum !== null && usedNum === null) {
    usedNum = Math.max(0, limitNum - remainingNum);
  }

  const computedUtil =
    limitNum !== null && limitNum > 0 && usedNum !== null ? usedNum / limitNum : QUOTA_UNKNOWN;
  const utilization = allowPrecomputedUtilization
    ? (finiteNonNegative(clean.utilization) ?? computedUtil)
    : computedUtil;
  const knownCoreCount = [limitNum, usedNum, remainingNum].filter((v) => v !== null).length;
  const fallbackStatus = allowPrecomputedUtilization
    ? QUOTA_UNKNOWN
    : knownCoreCount === 3
      ? "ok"
      : knownCoreCount > 0
        ? "partial"
        : QUOTA_UNKNOWN;

  return {
    account,
    provider: nonEmptyString(clean.provider) ?? QUOTA_UNKNOWN,
    plan: nonEmptyString(clean.plan ?? clean.tier) ?? QUOTA_UNKNOWN,
    status: nonEmptyString(clean.status) ?? fallbackStatus,
    degraded: false,
    reason,
    limit: limitNum ?? QUOTA_UNKNOWN,
    used: usedNum ?? QUOTA_UNKNOWN,
    remaining: remainingNum ?? QUOTA_UNKNOWN,
    utilization,
    reset_at: nonEmptyString(clean.reset_at) ?? QUOTA_UNKNOWN,
    window_seconds: finiteNonNegative(clean.window_seconds) ?? QUOTA_UNKNOWN,
    unit: nonEmptyString(clean.unit) ?? QUOTA_UNKNOWN,
  };
}

export function summarizeQuotaState(rawQuota, options = {}) {
  return buildQuotaSummary(rawQuota, ALLOWED_QUOTA_FIELDS, options);
}

export function dedupeExactRecords(records) {
  if (!Array.isArray(records)) return [];
  const seen = new Set();
  const out = [];
  for (const r of records) {
    if (!r || typeof r !== "object") continue;
    const key = `${normalizeAccountId(r.account)}\0${r.t}\0${r.agent}\0${r.input}\0${r.output}\0${r.cache_read}\0${r.cache_write}\0${normalizeRealSession(r.session)}\0${r.error ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(r);
    }
  }
  return out;
}

function normalizeRealSession(session) {
  if (typeof session !== "string") return "";
  const trimmed = session.trim();
  if (trimmed.length === 0 || PLACEHOLDER_SESSIONS.has(trimmed.toLowerCase())) return "";
  return trimmed;
}

export function dedupeCrossSourceRecords(localRecords, gatewayRecords, options = {}) {
  const windowMs =
    typeof options.windowMs === "number" && Number.isFinite(options.windowMs) && options.windowMs >= 0
      ? options.windowMs
      : CROSS_SOURCE_WINDOW_MS;
  const dedupeSurvivors = options.dedupeSurvivors ?? true;

  const merged = Array.isArray(localRecords) ? [...localRecords] : [];
  if (!Array.isArray(gatewayRecords) || gatewayRecords.length === 0) return merged;

  const index = new Map();
  const keyOf = (r) =>
    `${normalizeAccountId(r.account)}\0${r.agent}\0${r.input}\0${r.output}\0${r.cache_read}\0${r.error ?? ""}`;

  for (const local of merged) {
    const key = keyOf(local);
    const bucket = index.get(key);
    const entry = { session: normalizeRealSession(local.session), t: local.t };
    if (bucket) bucket.push(entry);
    else index.set(key, [entry]);
  }

  for (const gw of gatewayRecords) {
    const key = keyOf(gw);
    const entries = index.get(key);
    const gwSession = normalizeRealSession(gw.session);
    const matched =
      entries !== undefined &&
      entries.some(
        (entry) =>
          (gwSession.length > 0 && entry.session === gwSession) ||
          Math.abs(entry.t - gw.t) <= windowMs,
      );
    if (!matched) {
      if (dedupeSurvivors && !gw.error) {
        const entry = { session: gwSession, t: gw.t };
        if (entries) entries.push(entry);
        else index.set(key, [entry]);
      }
      merged.push(gw);
    }
  }
  return merged;
}

export function markRetries(records, options = {}) {
  if (!Array.isArray(records) || records.length === 0) return [];
  const retryWindowMs =
    typeof options.retryWindowMs === "number" &&
    Number.isFinite(options.retryWindowMs) &&
    options.retryWindowMs >= 0
      ? options.retryWindowMs
      : RETRY_WINDOW_MS;

  const out = records.map((r) =>
    r && typeof r === "object" ? { ...r, retried: false, recovered: false } : r,
  );
  const order = [];
  for (let i = 0; i < out.length; i += 1) {
    const rec = out[i];
    if (rec && typeof rec === "object" && typeof rec.t === "number" && Number.isFinite(rec.t)) {
      order.push(i);
    }
  }
  order.sort((a, b) => out[a].t - out[b].t);

  const lastFailure = new Map();
  for (const i of order) {
    const rec = out[i];
    const session = normalizeRealSession(rec.session);
    if (!session) continue;
    const sessionKey = `${normalizeAccountId(rec.account)}\0${rec.agent}\0${session}`;
    if (rec.error) {
      lastFailure.set(sessionKey, i);
      continue;
    }
    const failedAt = lastFailure.get(sessionKey);
    if (failedAt !== undefined) {
      lastFailure.delete(sessionKey);
      const gap = rec.t - out[failedAt].t;
      if (gap >= 0 && gap <= retryWindowMs) {
        out[failedAt].recovered = true;
        rec.retried = true;
      }
    }
  }

  return out;
}

export function periodSinceMs(period, nowMs, tzOffsetMinutes = 0) {
  if (period === "all" || period === null || period === undefined) return Number.NEGATIVE_INFINITY;
  const offsetMs = Math.trunc(tzOffsetMinutes) * 60_000;
  const localDayIndex = Math.floor((nowMs + offsetMs) / DAY_MS);
  if (period === "today") return localDayIndex * DAY_MS - offsetMs;

  let days = null;
  if (period === "7d") days = 7;
  else if (period === "30d") days = 30;
  else if (typeof period === "object" && typeof period.days === "number" && period.days > 0) {
    days = Math.trunc(period.days);
  } else if (typeof period === "string" && /^\d+d$/.test(period)) {
    days = Number.parseInt(period.slice(0, -1), 10);
  }
  if (days === null || days <= 0) return Number.NEGATIVE_INFINITY;
  return (localDayIndex - days + 1) * DAY_MS - offsetMs;
}

export function bucketStartMs(tMs, bucket = "day", tzOffsetMinutes = 0) {
  const offsetMs = Math.trunc(tzOffsetMinutes) * 60_000;
  const local = tMs + offsetMs;
  if (bucket === "hour") return Math.floor(local / HOUR_MS) * HOUR_MS - offsetMs;
  if (bucket === "week") {
    const dayIndex = Math.floor(local / DAY_MS);
    const mondayIndex = dayIndex - ((((dayIndex + 3) % 7) + 7) % 7);
    return mondayIndex * DAY_MS - offsetMs;
  }
  return Math.floor(local / DAY_MS) * DAY_MS - offsetMs;
}

export function localDayKey(tMs, tzOffsetMinutes = 0) {
  const d = new Date(tMs + Math.trunc(tzOffsetMinutes) * 60_000);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function bucketRecordsByLocalDay(records, options = {}) {
  const tzOffsetMinutes = options.tzOffsetMinutes ?? 0;
  const period = options.period ?? "all";
  const nowMs = options.nowMs ?? Date.now();
  const sinceMs = periodSinceMs(period, nowMs, tzOffsetMinutes);

  const buckets = new Map();
  for (const r of records) {
    if (!r || typeof r.t !== "number" || r.t < sinceMs) continue;
    const day = localDayKey(r.t, tzOffsetMinutes);
    let agg = buckets.get(day);
    if (!agg) {
      agg = {
        day,
        start_ms: bucketStartMs(r.t, "day", tzOffsetMinutes),
        calls: 0,
        failed_calls: 0,
        recovered_calls: 0,
        retried_calls: 0,
        input: 0,
        output: 0,
        cache_read: 0,
        cache_write: 0,
        tokens: 0,
        cost: 0,
        cache_hit_ratio: null,
      };
      buckets.set(day, agg);
    }
    agg.calls += 1;
    if (r.error && !r.recovered) agg.failed_calls += 1;
    if (r.recovered) agg.recovered_calls += 1;
    if (r.retried) agg.retried_calls += 1;
    agg.input += r.input;
    agg.output += r.output;
    agg.cache_read += r.cache_read;
    agg.cache_write += r.cache_write;
    agg.tokens += r.input + r.output + r.cache_read + r.cache_write;
    agg.cost += r.cost;
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.start_ms - b.start_ms)
    .map((agg) => ({ ...agg, cache_hit_ratio: calcCacheHitRatio(agg) }));
}

function classifySourceError(err) {
  const rawCode =
    err && typeof err === "object" && typeof err.code === "string"
      ? err.code.trim().toUpperCase()
      : "";
  if (Object.prototype.hasOwnProperty.call(ALLOWED_SOURCE_ERROR_SUMMARIES, rawCode)) {
    return { errorCode: rawCode, reason: ALLOWED_SOURCE_ERROR_SUMMARIES[rawCode] };
  }
  if (err instanceof SyntaxError) {
    return { errorCode: "INVALID_JSON", reason: ALLOWED_SOURCE_ERROR_SUMMARIES.INVALID_JSON };
  }
  return {
    errorCode: "SOURCE_UNAVAILABLE",
    reason: ALLOWED_SOURCE_ERROR_SUMMARIES.SOURCE_UNAVAILABLE,
  };
}

function normalizeQuotaEntry(rawQuota, options = {}) {
  const isPreSummarized =
    typeof rawQuota.status === "string" &&
    Object.prototype.hasOwnProperty.call(rawQuota, "utilization") &&
    Object.prototype.hasOwnProperty.call(rawQuota, "degraded");
  return buildQuotaSummary(
    rawQuota,
    isPreSummarized ? ALLOWED_QUOTA_SUMMARY_FIELDS : ALLOWED_QUOTA_FIELDS,
    {
      sanitizationMode: options.sanitizationMode ?? "reject",
      allowPrecomputedUtilization: isPreSummarized,
    },
  );
}

export async function readMagpieUsageSource(source, options = {}) {
  const account = normalizeAccountId(options.account);
  const sanitizationMode = options.sanitizationMode ?? "reject";
  const modelPrices = options.modelPrices ?? null;

  try {
    let usageText = "";
    let rawQuota = null;

    if (typeof source === "function") {
      const loaded = await source();
      if (typeof loaded === "string") {
        usageText = loaded;
      } else if (isPlainObject(loaded)) {
        if (Array.isArray(loaded.rows)) {
          const rowOptions = {
            account,
            sanitizationMode,
            modelPrices: compileOverridePrices(modelPrices),
          };
          const parsedRows = loaded.rows
            .map((row) => parseUsageRow(row, rowOptions))
            .filter((row) => row !== null);
          return {
            status: "ok",
            degraded: false,
            availability: "online",
            reason: null,
            error_code: null,
            account,
            records: parsedRows,
            quota: summarizeQuotaState(loaded.quota ?? null, { account, sanitizationMode }),
          };
        }
        if (typeof loaded.usageJsonl === "string") usageText = loaded.usageJsonl;
        rawQuota = loaded.quota ?? null;
      }
    } else if (isPlainObject(source)) {
      if (typeof source.usagePath === "string") {
        usageText = await fs.readFile(source.usagePath, "utf8");
      }
      if (typeof source.quotaPath === "string") {
        try {
          rawQuota = JSON.parse(await fs.readFile(source.quotaPath, "utf8"));
        } catch (quotaErr) {
          if (quotaErr?.code !== "ENOENT") throw quotaErr;
          rawQuota = null;
        }
      }
    } else if (typeof source === "string") {
      usageText = await fs.readFile(source, "utf8");
    } else {
      throw Object.assign(new Error("Unsupported read-only usage source"), {
        code: "INVALID_SOURCE",
      });
    }

    return {
      status: "ok",
      degraded: false,
      availability: "online",
      reason: null,
      error_code: null,
      account,
      records: parseUsageJsonl(usageText, { account, sanitizationMode, modelPrices }),
      quota: summarizeQuotaState(rawQuota, { account, sanitizationMode }),
    };
  } catch (err) {
    if (err instanceof SanitizationError) throw err;
    const { errorCode, reason } = classifySourceError(err);
    return {
      status: "degraded",
      degraded: true,
      availability: QUOTA_UNKNOWN,
      reason,
      error_code: errorCode,
      account,
      records: [],
      quota: summarizeQuotaState(null, { account, degraded: true, reason }),
    };
  }
}

export function aggregateMagpieUsage(input = {}, options = {}) {
  const tzOffsetMinutes = options.tzOffsetMinutes ?? 0;
  const period = options.period ?? "all";
  const nowMs = options.nowMs ?? Date.now();
  const windowMs = options.windowMs ?? CROSS_SOURCE_WINDOW_MS;
  const dedupeSurvivors = options.dedupeSurvivors ?? true;
  const retryWindowMs = options.retryWindowMs ?? RETRY_WINDOW_MS;
  const sinceMs = periodSinceMs(period, nowMs, tzOffsetMinutes);

  const localByAccount = new Map();
  const gatewayByAccount = new Map();
  const quotaByAccount = new Map();
  const accountIds = new Set();

  const pushTo = (map, record) => {
    const account = normalizeAccountId(record.account);
    accountIds.add(account);
    const list = map.get(account);
    const copy = { ...record, account };
    if (list) list.push(copy);
    else map.set(account, [copy]);
  };

  for (const r of input.localRecords ?? []) pushTo(localByAccount, r);
  for (const r of input.gatewayRecords ?? input.records ?? []) pushTo(gatewayByAccount, r);
  const sanitizationMode = options.sanitizationMode ?? "reject";
  for (const q of input.quotas ?? []) {
    if (!q || typeof q !== "object") continue;
    const summary = normalizeQuotaEntry(q, { sanitizationMode });
    accountIds.add(summary.account);
    quotaByAccount.set(summary.account, summary);
  }

  const accounts = Object.create(null);
  for (const accountId of Array.from(accountIds).sort()) {
    const crossDeduped = dedupeCrossSourceRecords(
      localByAccount.get(accountId) ?? [],
      gatewayByAccount.get(accountId) ?? [],
      { windowMs, dedupeSurvivors },
    );
    const exactDeduped = dedupeExactRecords(crossDeduped);
    const retryMarked = markRetries(exactDeduped, { retryWindowMs });
    const filteredRecords = retryMarked
      .filter((r) => r.t >= sinceMs)
      .sort((a, b) => b.t - a.t);

    let inputTokens = 0;
    let outputTokens = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let cost = 0;
    let failedCalls = 0;
    let recoveredCalls = 0;
    let retriedCalls = 0;
    const byModel = Object.create(null);

    for (const r of filteredRecords) {
      inputTokens += r.input;
      outputTokens += r.output;
      cacheRead += r.cache_read;
      cacheWrite += r.cache_write;
      cost += r.cost;
      if (r.error && !r.recovered) failedCalls += 1;
      if (r.recovered) recoveredCalls += 1;
      if (r.retried) retriedCalls += 1;

      const modelKey = r.model || QUOTA_UNKNOWN;
      if (!byModel[modelKey]) {
        byModel[modelKey] = {
          calls: 0,
          input: 0,
          output: 0,
          cache_read: 0,
          cache_write: 0,
          tokens: 0,
          cost: 0,
          cache_hit_ratio: null,
        };
      }
      const mAgg = byModel[modelKey];
      mAgg.calls += 1;
      mAgg.input += r.input;
      mAgg.output += r.output;
      mAgg.cache_read += r.cache_read;
      mAgg.cache_write += r.cache_write;
      mAgg.tokens += r.input + r.output + r.cache_read + r.cache_write;
      mAgg.cost += r.cost;
    }

    for (const mAgg of Object.values(byModel)) {
      mAgg.cache_hit_ratio = calcCacheHitRatio(mAgg);
    }

    accounts[accountId] = {
      account: accountId,
      calls: filteredRecords.length,
      failed_calls: failedCalls,
      recovered_calls: recoveredCalls,
      retried_calls: retriedCalls,
      input: inputTokens,
      output: outputTokens,
      cache_read: cacheRead,
      cache_write: cacheWrite,
      tokens: inputTokens + outputTokens + cacheRead + cacheWrite,
      cost,
      cache_hit_ratio: calcCacheHitRatio({
        input: inputTokens,
        cache_read: cacheRead,
        cache_write: cacheWrite,
      }),
      by_model: byModel,
      daily_buckets: bucketRecordsByLocalDay(filteredRecords, { tzOffsetMinutes, period, nowMs }),
      quota: quotaByAccount.get(accountId) ?? summarizeQuotaState(null, { account: accountId }),
      records: filteredRecords,
    };
  }

  return {
    status: "ok",
    degraded: false,
    tz_offset_minutes: tzOffsetMinutes,
    period,
    accounts,
  };
}
