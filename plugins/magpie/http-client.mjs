import http from "node:http";
import https from "node:https";
import net from "node:net";

export const DEFAULT_TIMEOUT_MS = 1800;
export const MIN_TIMEOUT_MS = 50;
export const MAX_TIMEOUT_MS = 15_000;

export const DEFAULT_MAX_BODY_BYTES = 512 * 1024;
export const MIN_MAX_BODY_BYTES = 1024;
export const MAX_MAX_BODY_BYTES = 4 * 1024 * 1024;

export const ALLOWED_NETWORK_ERROR_SUMMARIES = Object.freeze({
  ECONNREFUSED: "Gateway connection refused",
  ECONNRESET: "Gateway connection reset",
  EHOSTUNREACH: "Gateway host unreachable",
  ENETUNREACH: "Gateway network unreachable",
  ENOTFOUND: "Gateway host not found",
  EAI_AGAIN: "Gateway host lookup failed",
});

const DEFAULT_NETWORK_ERROR_SUMMARY = "Gateway network request failed";

function extractAllowlistedNetworkCode(err, depth = 0) {
  if (!err || typeof err !== "object" || depth > 4) return null;
  if (
    typeof err.code === "string" &&
    Object.prototype.hasOwnProperty.call(ALLOWED_NETWORK_ERROR_SUMMARIES, err.code)
  ) {
    return err.code;
  }
  if (Array.isArray(err.errors)) {
    for (const child of err.errors) {
      const childCode = extractAllowlistedNetworkCode(child, depth + 1);
      if (childCode) return childCode;
    }
  }
  if (err.cause && typeof err.cause === "object") {
    const causeCode = extractAllowlistedNetworkCode(err.cause, depth + 1);
    if (causeCode) return causeCode;
  }
  return null;
}

export function classifyNetworkError(err) {
  const networkCode = extractAllowlistedNetworkCode(err);
  return {
    networkCode,
    error: networkCode
      ? ALLOWED_NETWORK_ERROR_SUMMARIES[networkCode]
      : DEFAULT_NETWORK_ERROR_SUMMARY,
  };
}

export function parseHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  return parsed;
}

export function stripIpv6Brackets(host) {
  return String(host || "").trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
}

function isIpv4Loopback(ip) {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  return parts.length === 4 && parts[0] === 127;
}

function isIpv4PrivateOrTailnet(ip) {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isLoopbackHost(host) {
  const lower = stripIpv6Brackets(host);
  if (!lower) return false;
  if (lower === "localhost" || lower.endsWith(".localhost")) return true;
  const ipVersion = net.isIP(lower);
  if (ipVersion === 4) return isIpv4Loopback(lower);
  if (ipVersion === 6) {
    if (lower === "::1") return true;
    const mapped = lower.startsWith("::ffff:") ? lower.slice(7) : null;
    if (mapped && net.isIP(mapped) === 4) return isIpv4Loopback(mapped);
  }
  return false;
}

export function isPrivateOrTailnetHost(host) {
  const lower = stripIpv6Brackets(host);
  if (!lower) return false;
  const ipVersion = net.isIP(lower);
  if (ipVersion === 4) return isIpv4PrivateOrTailnet(lower);
  if (ipVersion === 6) {
    if (/^(fc|fd)[0-9a-f]{2}:/i.test(lower)) return true;
    if (/^fe[89ab][0-9a-f]:/i.test(lower)) return true;
    const mapped = lower.startsWith("::ffff:") ? lower.slice(7) : null;
    if (mapped && net.isIP(mapped) === 4) return isIpv4PrivateOrTailnet(mapped);
    return false;
  }
  return (
    lower.endsWith(".ts.net") ||
    lower.endsWith(".local") ||
    (!lower.includes(".") && !lower.includes(":"))
  );
}

/**
 * Requires `https://` for public WAN hosts so credentials are never transmitted
 * in cleartext over public networks; `http://` is permitted only for loopback,
 * RFC1918 private LAN, link-local, or Tailnet (`100.64.0.0/10` / `.ts.net`) hosts.
 */
export function isSecureOrPrivateGatewayUrl(rawUrl) {
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    return isLoopbackHost(parsed.hostname) || isPrivateOrTailnetHost(parsed.hostname);
  }
  return false;
}

/**
 * Creates a strictly read-only HTTP JSON client using built-in Node HTTP/HTTPS APIs.
 * Enforces:
 * - GET-only requests against secure (HTTPS) or private/loopback endpoints
 * - Zero redirect following (rejects all HTTP 3xx)
 * - Strict wall-clock & socket request timeout
 * - Immediate fail-closed on HTTP 401/403 without caching
 * - Strict response size cap (Content-Length + streaming byte counter)
 * - Automatic credential stripping across origin boundaries
 */
export function createReadOnlyHttpClient(defaults = {}) {
  const defaultTimeoutMs = defaults.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const defaultMaxBodyBytes = defaults.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const defaultCredentialOrigin = defaults.credentialOrigin || "";
  const defaultAuthToken = defaults.authToken || "";
  const userAgent = defaults.userAgent || "agenthub-magpie-acp/1.0.0";

  function getJson(targetUrlString, options = {}) {
    return new Promise((resolve) => {
      const parsed = parseHttpUrl(targetUrlString);
      if (!parsed) {
        resolve({
          ok: false,
          code: "invalid_url",
          status: null,
          error: "Invalid or unsupported gateway URL",
          credentialsStripped: false,
          data: null,
        });
        return;
      }

      if (!isSecureOrPrivateGatewayUrl(parsed.href)) {
        resolve({
          ok: false,
          code: "insecure_url",
          status: null,
          error: "Cleartext HTTP is only allowed for loopback, private LAN, or Tailnet hosts",
          credentialsStripped: false,
          data: null,
        });
        return;
      }

      const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
      const maxBodyBytes = options.maxBodyBytes ?? defaultMaxBodyBytes;
      const credentialOrigin = options.credentialOrigin ?? defaultCredentialOrigin;
      const authToken = options.authToken ?? defaultAuthToken;

      const headers = {
        Accept: "application/json",
        "Accept-Encoding": "identity",
        "User-Agent": userAgent,
      };

      let credentialsStripped = false;
      if (authToken) {
        if (credentialOrigin && parsed.origin === credentialOrigin) {
          headers.Authorization = `Bearer ${authToken}`;
          headers["x-api-key"] = authToken;
        } else {
          credentialsStripped = true;
        }
      }

      const transport = parsed.protocol === "https:" ? https : http;
      let settled = false;
      let req = null;
      let timer = null;

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(outcome);
      };

      req = transport.request(
        {
          protocol: parsed.protocol,
          hostname: stripIpv6Brackets(parsed.hostname),
          port: parsed.port || undefined,
          path: `${parsed.pathname}${parsed.search}`,
          method: "GET",
          headers,
        },
        (res) => {
          const status = res.statusCode ?? 0;

          if (status >= 300 && status < 400) {
            res.destroy();
            req.destroy();
            finish({
              ok: false,
              code: "redirect_rejected",
              status,
              error: `HTTP ${status} redirect rejected (redirects are disabled)`,
              credentialsStripped,
              data: null,
            });
            return;
          }

          if (status === 401 || status === 403) {
            res.destroy();
            req.destroy();
            finish({
              ok: false,
              code: status === 401 ? "unauthorized" : "forbidden",
              status,
              error: `Gateway authentication rejected with HTTP ${status}`,
              credentialsStripped,
              data: null,
            });
            return;
          }

          const contentLengthHeader = res.headers["content-length"];
          if (contentLengthHeader !== undefined) {
            const declaredLength = Number.parseInt(String(contentLengthHeader), 10);
            if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
              res.destroy();
              req.destroy();
              finish({
                ok: false,
                code: "response_too_large",
                status,
                error: `Response Content-Length ${declaredLength} exceeds cap of ${maxBodyBytes} bytes`,
                credentialsStripped,
                data: null,
              });
              return;
            }
          }

          const chunks = [];
          let totalBytes = 0;

          res.on("data", (chunk) => {
            if (settled) return;
            totalBytes += chunk.length;
            if (totalBytes > maxBodyBytes) {
              res.destroy();
              req.destroy();
              finish({
                ok: false,
                code: "response_too_large",
                status,
                error: `Response body exceeded cap of ${maxBodyBytes} bytes`,
                credentialsStripped,
                data: null,
              });
              return;
            }
            chunks.push(chunk);
          });

          res.on("end", () => {
            if (settled) return;
            const rawText = Buffer.concat(chunks, totalBytes).toString("utf8");
            if (status < 200 || status >= 300) {
              finish({
                ok: false,
                code: "http_error",
                status,
                error: `Gateway returned HTTP ${status}`,
                credentialsStripped,
                data: null,
              });
              return;
            }
            if (!rawText.trim()) {
              finish({
                ok: true,
                code: "ok",
                status,
                error: null,
                credentialsStripped,
                data: {},
              });
              return;
            }
            try {
              const parsedJson = JSON.parse(rawText);
              finish({
                ok: true,
                code: "ok",
                status,
                error: null,
                credentialsStripped,
                data: parsedJson,
              });
            } catch {
              finish({
                ok: false,
                code: "invalid_json",
                status,
                error: "Gateway returned invalid JSON payload",
                credentialsStripped,
                data: null,
              });
            }
          });

          res.on("error", (err) => {
            const { networkCode, error } = classifyNetworkError(err);
            finish({
              ok: false,
              code: "network_error",
              networkCode,
              status,
              error,
              credentialsStripped,
              data: null,
            });
          });

          res.on("close", () => {
            if (settled || res.complete) return;
            finish({
              ok: false,
              code: "network_error",
              networkCode: "ECONNRESET",
              status,
              error: ALLOWED_NETWORK_ERROR_SUMMARIES.ECONNRESET,
              credentialsStripped,
              data: null,
            });
          });
        },
      );

      timer = setTimeout(() => {
        if (req) req.destroy();
        finish({
          ok: false,
          code: "timeout",
          status: null,
          error: `Gateway request timed out after ${timeoutMs}ms`,
          credentialsStripped,
          data: null,
        });
      }, timeoutMs);

      req.on("error", (err) => {
        const { networkCode, error } = classifyNetworkError(err);
        finish({
          ok: false,
          code: "network_error",
          networkCode,
          status: null,
          error,
          credentialsStripped,
          data: null,
        });
      });

      req.end();
    });
  }

  return { getJson };
}
