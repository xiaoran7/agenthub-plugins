import {
  ALLOWED_NETWORK_ERROR_SUMMARIES,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_TIMEOUT_MS,
  MAX_MAX_BODY_BYTES,
  MAX_TIMEOUT_MS,
  MIN_MAX_BODY_BYTES,
  MIN_TIMEOUT_MS,
  createReadOnlyHttpClient,
  parseHttpUrl,
} from "./http-client.mjs";
import {
  ALLOWED_SOURCE_ERROR_SUMMARIES,
  assertSanitizedPayload,
  readMagpieUsageSource,
} from "./usage.mjs";

const HTTP_CLIENT_ERROR_CODE_MAP = Object.freeze({
  invalid_url: "INVALID_SOURCE",
  insecure_url: "INVALID_SOURCE",
  redirect_rejected: "REDIRECT_REJECTED",
  unauthorized: "HTTP_UNAUTHORIZED",
  forbidden: "HTTP_FORBIDDEN",
  response_too_large: "RESPONSE_TOO_LARGE",
  timeout: "ETIMEDOUT",
  invalid_json: "INVALID_JSON",
  http_error: "SOURCE_UNAVAILABLE",
  network_error: "SOURCE_UNAVAILABLE",
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clampInteger(value, fallback, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function makeSourceError(code) {
  const safeCode = Object.prototype.hasOwnProperty.call(ALLOWED_SOURCE_ERROR_SUMMARIES, code)
    ? code
    : "SOURCE_UNAVAILABLE";
  return Object.assign(new Error(ALLOWED_SOURCE_ERROR_SUMMARIES[safeCode]), {
    code: safeCode,
  });
}

function mapHttpFailureToSourceError(res) {
  if (
    res?.code === "network_error" &&
    typeof res?.networkCode === "string" &&
    Object.prototype.hasOwnProperty.call(ALLOWED_NETWORK_ERROR_SUMMARIES, res.networkCode)
  ) {
    return makeSourceError(res.networkCode);
  }
  const mappedCode = HTTP_CLIENT_ERROR_CODE_MAP[res?.code] ?? "SOURCE_UNAVAILABLE";
  return makeSourceError(mappedCode);
}

function resolveCredentialOrigin(rawCredentialOrigin) {
  if (rawCredentialOrigin === undefined || rawCredentialOrigin === null) {
    return { valid: true, origin: "" };
  }
  if (typeof rawCredentialOrigin !== "string") {
    return { valid: false, origin: "" };
  }
  const trimmed = rawCredentialOrigin.trim();
  if (trimmed.length === 0) {
    return { valid: true, origin: "" };
  }
  const parsed = parseHttpUrl(trimmed);
  if (!parsed || parsed.username || parsed.password) {
    return { valid: false, origin: "" };
  }
  return { valid: true, origin: parsed.origin };
}

function extractUsageEnvelope(data, sanitizationMode) {
  if (Array.isArray(data)) {
    return { rows: data, quota: null };
  }
  if (!isPlainObject(data)) {
    throw makeSourceError("INVALID_JSON");
  }
  if (sanitizationMode === "reject") {
    assertSanitizedPayload(data, "http usage payload");
  }
  const inlineQuota = isPlainObject(data.quota) ? data.quota : null;
  if (Array.isArray(data.rows)) {
    return { rows: data.rows, quota: inlineQuota };
  }
  if (Array.isArray(data.records)) {
    return { rows: data.records, quota: inlineQuota };
  }
  if (Array.isArray(data.data)) {
    return { rows: data.data, quota: inlineQuota };
  }
  if (typeof data.usageJsonl === "string") {
    return { usageJsonl: data.usageJsonl, quota: inlineQuota };
  }
  if (typeof data.usage_jsonl === "string") {
    return { usageJsonl: data.usage_jsonl, quota: inlineQuota };
  }
  if (Object.keys(data).length === 0) {
    return { rows: [], quota: null };
  }
  throw makeSourceError("INVALID_JSON");
}

function extractQuotaPayload(data, sanitizationMode) {
  if (data === null || data === undefined) return null;
  if (!isPlainObject(data)) {
    throw makeSourceError("INVALID_JSON");
  }
  if (sanitizationMode === "reject") {
    assertSanitizedPayload(data, "http quota payload");
  }
  if (isPlainObject(data.quota)) {
    return data.quota;
  }
  return Object.keys(data).length > 0 ? data : null;
}

/**
 * Creates a contract-independent, strictly read-only HTTP usage and quota
 * source reader composing `createReadOnlyHttpClient` with `readMagpieUsageSource`.
 *
 * Security & boundary guarantees:
 * - GET-only requests against HTTPS or private-LAN/loopback endpoints
 * - Zero redirect following, clamped timeouts, clamped response byte caps
 * - Fail-closed HTTP 401/403 and invalid explicit credentialOrigin handling
 * - Origin-scoped credential stripping via `http-client.mjs`
 * - Allowlist sanitization & fail-soft degraded responses via `usage.mjs`
 */
export function createReadOnlyHttpUsageReader(config = {}) {
  const defaultTimeoutMs = clampInteger(
    config.timeoutMs,
    DEFAULT_TIMEOUT_MS,
    MIN_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  );
  const defaultMaxBodyBytes = clampInteger(
    config.maxBodyBytes,
    DEFAULT_MAX_BODY_BYTES,
    MIN_MAX_BODY_BYTES,
    MAX_MAX_BODY_BYTES,
  );
  const defaultAuthToken = typeof config.authToken === "string" ? config.authToken.trim() : "";
  const defaultOrigin = resolveCredentialOrigin(config.credentialOrigin);
  const defaultUserAgent =
    typeof config.userAgent === "string" && config.userAgent.trim().length > 0
      ? config.userAgent.trim()
      : "agenthub-magpie-acp/1.0.0";

  const client = createReadOnlyHttpClient({
    timeoutMs: defaultTimeoutMs,
    maxBodyBytes: defaultMaxBodyBytes,
    userAgent: defaultUserAgent,
  });

  async function read(overrides = {}) {
    const usageUrl =
      typeof (overrides.usageUrl ?? config.usageUrl) === "string"
        ? (overrides.usageUrl ?? config.usageUrl).trim()
        : "";
    const quotaUrl =
      typeof (overrides.quotaUrl ?? config.quotaUrl) === "string"
        ? (overrides.quotaUrl ?? config.quotaUrl).trim()
        : "";
    const sanitizationMode = overrides.sanitizationMode ?? config.sanitizationMode ?? "reject";
    const account = overrides.account ?? config.account;
    const modelPrices = overrides.modelPrices ?? config.modelPrices ?? null;

    const credOrigin = overrides.credentialOrigin === undefined
      ? defaultOrigin
      : resolveCredentialOrigin(overrides.credentialOrigin);
    const authToken =
      overrides.authToken !== undefined
        ? typeof overrides.authToken === "string"
          ? overrides.authToken.trim()
          : ""
        : defaultAuthToken;
    const timeoutMs = clampInteger(
      overrides.timeoutMs,
      defaultTimeoutMs,
      MIN_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    );
    const maxBodyBytes = clampInteger(
      overrides.maxBodyBytes,
      defaultMaxBodyBytes,
      MIN_MAX_BODY_BYTES,
      MAX_MAX_BODY_BYTES,
    );

    let credentialsStripped = false;

    const result = await readMagpieUsageSource(
      async () => {
        if (!credOrigin.valid || (sanitizationMode !== "reject" && sanitizationMode !== "strip")) {
          throw makeSourceError("INVALID_SOURCE");
        }
        if (authToken && overrides.authToken === undefined && credOrigin.origin !== defaultOrigin.origin) {
          throw makeSourceError("INVALID_SOURCE");
        }
        if (!usageUrl && !quotaUrl) {
          throw makeSourceError("INVALID_SOURCE");
        }

        const reqOpts = {
          timeoutMs,
          maxBodyBytes,
          credentialOrigin: credOrigin.origin,
          authToken,
        };

        let envelope = { rows: [], quota: null };
        if (usageUrl) {
          const usageRes = await client.getJson(usageUrl, reqOpts);
          if (usageRes.credentialsStripped) credentialsStripped = true;
          if (!usageRes.ok) {
            throw mapHttpFailureToSourceError(usageRes);
          }
          envelope = extractUsageEnvelope(usageRes.data, sanitizationMode);
        }

        if (quotaUrl) {
          const quotaRes = await client.getJson(quotaUrl, reqOpts);
          if (quotaRes.credentialsStripped) credentialsStripped = true;
          if (!quotaRes.ok) {
            throw mapHttpFailureToSourceError(quotaRes);
          }
          envelope = {
            ...envelope,
            quota: extractQuotaPayload(quotaRes.data, sanitizationMode),
          };
        }

        return envelope;
      },
      { account, sanitizationMode, modelPrices },
    );

    return {
      ...result,
      quota: result.quota.reason && !result.degraded
        ? { ...result.quota, reason: null }
        : result.quota,
      credentials_stripped: credentialsStripped,
    };
  }

  return { read };
}

export async function readMagpieHttpUsageSource(config = {}, options = {}) {
  const reader = createReadOnlyHttpUsageReader(config);
  return reader.read(options);
}
