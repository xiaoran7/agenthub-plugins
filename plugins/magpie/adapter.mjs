import fs from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_TIMEOUT_MS,
  MAX_MAX_BODY_BYTES,
  MAX_TIMEOUT_MS,
  MIN_MAX_BODY_BYTES,
  MIN_TIMEOUT_MS,
  createReadOnlyHttpClient,
  isLoopbackHost,
  isPrivateOrTailnetHost,
  isSecureOrPrivateGatewayUrl,
  parseHttpUrl,
  stripIpv6Brackets,
} from "./http-client.mjs";

export {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_TIMEOUT_MS,
  createReadOnlyHttpClient,
  isLoopbackHost,
  isPrivateOrTailnetHost,
  isSecureOrPrivateGatewayUrl,
};

const PLUGIN_NAME = "agenthub-magpie-acp";
const PLUGIN_VERSION = "1.0.0";

export const CAPABILITIES = Object.freeze({
  discover: false,
  launch: false,
  resume: false,
  models: true,
  history: false,
  approvals: false,
});

const SESSION_LIFECYCLE_METHODS = new Set([
  "session/new",
  "session/load",
  "session/prompt",
]);

const NON_CHAT_MODEL_PATTERNS = [
  "image",
  "dall-e",
  "audio",
  "tts",
  "asr",
  "embed",
  "rerank",
  "whisper",
  "moderation",
  "diffusion",
];

function parseBooleanFlag(raw, defaultValue = true) {
  if (raw === undefined || raw === null) return defaultValue;
  const normalized = String(raw).trim().toLowerCase();
  if (!normalized) return defaultValue;
  if (["0", "false", "no", "off", "disabled"].includes(normalized)) return false;
  if (["1", "true", "yes", "on", "enabled"].includes(normalized)) return true;
  return defaultValue;
}

function parseClampedInteger(raw, fallback, min, max) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function joinEndpointPath(baseUrl, suffix) {
  const clean = baseUrl.replace(/\/+$/, "");
  if (suffix === "/v1/models" && clean.endsWith("/v1")) {
    return `${clean}/models`;
  }
  return `${clean}${suffix}`;
}

export function loadMagpieConfig(env = process.env) {
  const enabled = parseBooleanFlag(env.MAGPIE_ENABLED, true);
  const rawBaseUrl = String(env.MAGPIE_BASE_URL || env.MAGPIE_ENDPOINT || "").trim();
  const parsedBase = parseHttpUrl(rawBaseUrl);
  const baseUrl = parsedBase ? rawBaseUrl.replace(/\/+$/, "") : "";

  const rawHealthUrl = String(env.MAGPIE_HEALTH_URL || "").trim();
  const healthUrl = rawHealthUrl || (baseUrl ? joinEndpointPath(baseUrl, "/health") : "");

  const rawModelsUrl = String(env.MAGPIE_MODELS_URL || "").trim();
  const modelsUrl = rawModelsUrl || (baseUrl ? joinEndpointPath(baseUrl, "/v1/models") : "");

  const rawCredentialOrigin = String(env.MAGPIE_CREDENTIAL_ORIGIN || "").trim();
  const hasCredentialOrigin = rawCredentialOrigin.length > 0;
  const parsedCredOrigin = hasCredentialOrigin ? parseHttpUrl(rawCredentialOrigin) : null;
  const credentialOriginInvalid = hasCredentialOrigin && !parsedCredOrigin;
  const credentialOrigin = hasCredentialOrigin
    ? parsedCredOrigin
      ? parsedCredOrigin.origin
      : ""
    : parsedBase
      ? parsedBase.origin
      : "";
  const configError = credentialOriginInvalid
    ? "Invalid MAGPIE_CREDENTIAL_ORIGIN: must be a valid http:// or https:// origin"
    : null;

  const authToken = String(env.MAGPIE_API_KEY || env.MAGPIE_AUTH_TOKEN || "").trim();
  const timeoutMs = parseClampedInteger(
    env.MAGPIE_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
    MIN_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  );
  const maxBodyBytes = parseClampedInteger(
    env.MAGPIE_MAX_BODY_BYTES,
    DEFAULT_MAX_BODY_BYTES,
    MIN_MAX_BODY_BYTES,
    MAX_MAX_BODY_BYTES,
  );
  const routeId = String(env.MAGPIE_ROUTE_ID || "magpie-data-plane").trim() || "magpie-data-plane";
  const providerName = String(env.MAGPIE_PROVIDER_NAME || "magpie").trim() || "magpie";

  return {
    enabled,
    configured: Boolean(baseUrl || rawHealthUrl || rawModelsUrl),
    configError,
    baseUrl,
    baseOrigin: parsedBase ? parsedBase.origin : null,
    healthUrl,
    modelsUrl,
    credentialOrigin,
    authToken,
    timeoutMs,
    maxBodyBytes,
    routeId,
    providerName,
  };
}

export function buildRouteMetadata(config, endpointUrl = null) {
  const parsed = parseHttpUrl(endpointUrl || config.baseUrl);
  const host = parsed ? stripIpv6Brackets(parsed.hostname) : null;
  return {
    route_id: config.routeId,
    provider: config.providerName,
    origin: parsed ? parsed.origin : config.baseOrigin,
    endpoint: parsed ? `${parsed.origin}${parsed.pathname}` : null,
    protocol: parsed ? parsed.protocol.replace(/:$/, "") : null,
    locality: host
      ? isLoopbackHost(host)
        ? "loopback"
        : isPrivateOrTailnetHost(host)
          ? "private"
          : "public"
      : null,
    read_only: true,
    enabled: config.enabled,
    configured: config.configured,
  };
}

function formatContextTokens(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return "128K";
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return Number.isInteger(millions) ? `${millions}M` : `${millions.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

function inferContextWindow(idLower) {
  if (idLower.includes("1m") || idLower.includes("gemini-2.5") || idLower.includes("gemini-3")) {
    return 1_000_000;
  }
  if (idLower.includes("claude") || idLower.includes("opus") || idLower.includes("sonnet")) {
    return 200_000;
  }
  if (idLower.includes("gpt-5") || idLower.includes("gpt-6") || idLower.includes("o3") || idLower.includes("o4")) {
    return 200_000;
  }
  return 128_000;
}

function inferCapabilityTier(idLower, supportsReasoning, contextLength) {
  if (idLower.includes("haiku") || idLower.includes("flash") || idLower.includes("mini")) {
    return "fast";
  }
  if (
    idLower.includes("opus") ||
    idLower.includes("o1") ||
    idLower.includes("o3") ||
    idLower.includes("gpt-5") ||
    idLower.includes("gpt-6")
  ) {
    return "flagship";
  }
  if (
    idLower.includes("sonnet") ||
    idLower.includes("4o") ||
    idLower.includes("pro") ||
    supportsReasoning ||
    contextLength >= 200_000
  ) {
    return "standard";
  }
  return "standard";
}

function tierSortRank(tier) {
  if (tier === "flagship") return 0;
  if (tier === "standard") return 1;
  if (tier === "fast") return 2;
  return 3;
}

function parsePositiveInt(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return null;
}

export function parseModelsPayload(payload, routeMetadata, providerName = "magpie") {
  const items = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : [];

  const out = [];
  const seen = new Set();

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || item.name || "").trim();
    if (!id) continue;

    const idLower = id.toLowerCase();
    if (NON_CHAT_MODEL_PATTERNS.some((pattern) => idLower.includes(pattern))) {
      continue;
    }
    if (seen.has(idLower)) continue;
    seen.add(idLower);

    const displayName =
      String(item.displayName || item.display_name || item.label || "").trim() || id;

    const explicitContext =
      parsePositiveInt(item.context_length) ??
      parsePositiveInt(item.context_window) ??
      parsePositiveInt(item.max_context_tokens);
    const contextLength = explicitContext ?? inferContextWindow(idLower);
    const contextWindowStr = formatContextTokens(contextLength);

    const maxOutputTokens =
      parsePositiveInt(item.max_output_tokens) ??
      parsePositiveInt(item.output) ??
      parsePositiveInt(item.max_tokens);

    const explicitVision =
      typeof item.supports_vision === "boolean"
        ? item.supports_vision
        : typeof item.capabilities?.vision === "boolean"
          ? item.capabilities.vision
          : null;
    const supportsVision =
      explicitVision ??
      (idLower.includes("vision") ||
        idLower.includes("4o") ||
        idLower.includes("gpt-5") ||
        idLower.includes("gpt-6") ||
        idLower.includes("codex") ||
        idLower.includes("o3") ||
        idLower.includes("o4") ||
        idLower.includes("gemini") ||
        idLower.includes("claude") ||
        idLower.includes("vl"));

    const explicitReasoning =
      typeof item.supports_reasoning === "boolean"
        ? item.supports_reasoning
        : typeof item.capabilities?.reasoning === "boolean"
          ? item.capabilities.reasoning
          : null;
    const supportsReasoning =
      explicitReasoning ??
      (idLower.includes("reasoning") ||
        idLower.includes("thinking") ||
        idLower.includes("gpt-5") ||
        idLower.includes("gpt-6") ||
        idLower.includes("codex") ||
        idLower.includes("o1") ||
        idLower.includes("o3") ||
        idLower.includes("o4") ||
        idLower.includes("r1") ||
        idLower.includes("high") ||
        idLower.includes("opus") ||
        idLower.includes("sonnet") ||
        idLower.includes("gemini-3") ||
        idLower.includes("gemini-4"));

    const explicitTools =
      typeof item.supports_tools === "boolean"
        ? item.supports_tools
        : typeof item.capabilities?.tools === "boolean"
          ? item.capabilities.tools
          : true;

    const inputModalities = Array.isArray(item.input_modalities)
      ? item.input_modalities.filter((m) => typeof m === "string" && m.trim())
      : supportsVision
        ? ["text", "image"]
        : ["text"];
    const outputModalities = Array.isArray(item.output_modalities)
      ? item.output_modalities.filter((m) => typeof m === "string" && m.trim())
      : ["text"];

    const tier =
      typeof item.tier === "string" && item.tier.trim()
        ? item.tier.trim().toLowerCase()
        : inferCapabilityTier(idLower, supportsReasoning, contextLength);

    out.push({
      id,
      name: id,
      display_name: displayName,
      tier,
      context_length: contextLength,
      context_window_str: contextWindowStr,
      max_output_tokens: maxOutputTokens,
      input_modalities: inputModalities,
      output_modalities: outputModalities,
      supports_reasoning: supportsReasoning,
      supports_tools: explicitTools,
      supports_vision: supportsVision,
      upstream_provider:
        String(item.owned_by || item.upstream_provider || providerName).trim() || providerName,
      route: routeMetadata,
    });
  }

  out.sort((a, b) => {
    const rankDiff = tierSortRank(a.tier) - tierSortRank(b.tier);
    if (rankDiff !== 0) return rankDiff;
    return a.id.localeCompare(b.id);
  });

  return out;
}

/**
 * Builds the ACP JSON-RPC dispatch table for the read-only Magpie gateway plugin.
 * Structured as an extensible handler map so future additive wiring of merged A1
 * authorized read-only MCP capability listing and P3 usage requires zero rewrite
 * of the underlying HTTP security client.
 */
export function createRpcHandlers(config, client) {
  async function handleInitialize(params) {
    return {
      protocolVersion: params?.protocolVersion || "1.0",
      serverInfo: {
        name: PLUGIN_NAME,
        version: PLUGIN_VERSION,
      },
      capabilities: { ...CAPABILITIES },
    };
  }

  async function handleProbe() {
    const route = buildRouteMetadata(config, config.healthUrl || config.baseUrl);
    if (!config.enabled) {
      return {
        available: false,
        binary_path: null,
        version: PLUGIN_VERSION,
        error: "Magpie gateway plugin is disabled",
        code: "disabled",
        route,
      };
    }
    if (config.configError) {
      return {
        available: false,
        binary_path: null,
        version: PLUGIN_VERSION,
        error: config.configError,
        code: "invalid_config",
        route,
      };
    }
    if (!config.configured || !config.healthUrl) {
      return {
        available: false,
        binary_path: null,
        version: PLUGIN_VERSION,
        error:
          "Magpie gateway endpoint is not configured. Set MAGPIE_BASE_URL or MAGPIE_ENDPOINT to a valid gateway URL.",
        code: "not_configured",
        route,
      };
    }

    const res = await client.getJson(config.healthUrl);
    if (res.ok) {
      const upstreamVersion =
        typeof res.data?.version === "string" && res.data.version.trim()
          ? res.data.version.trim().slice(0, 80)
          : PLUGIN_VERSION;
      return {
        available: true,
        binary_path: null,
        version: upstreamVersion,
        error: null,
        status: res.status,
        route,
      };
    }

    return {
      available: false,
      binary_path: null,
      version: PLUGIN_VERSION,
      error: res.error,
      code: res.code,
      status: res.status,
      route,
    };
  }

  async function handleModels() {
    const route = buildRouteMetadata(config, config.modelsUrl || config.baseUrl);
    if (!config.enabled) {
      return {
        models: [],
        error: "Magpie gateway plugin is disabled",
        code: "disabled",
        route,
      };
    }
    if (config.configError) {
      return {
        models: [],
        error: config.configError,
        code: "invalid_config",
        route,
      };
    }
    if (!config.configured || !config.modelsUrl) {
      return {
        models: [],
        error:
          "Magpie gateway endpoint is not configured. Set MAGPIE_BASE_URL or MAGPIE_ENDPOINT to a valid gateway URL.",
        code: "not_configured",
        route,
      };
    }

    const res = await client.getJson(config.modelsUrl);
    if (!res.ok) {
      return {
        models: [],
        error: res.error,
        code: res.code,
        status: res.status,
        route,
      };
    }

    const models = parseModelsPayload(res.data, route, config.providerName);
    return {
      models,
      route,
    };
  }

  return new Map([
    ["initialize", handleInitialize],
    ["agenthub/probe", handleProbe],
    ["agenthub/models", handleModels],
  ]);
}

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  sendJson({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendJson({ jsonrpc: "2.0", id, error: { code, message } });
}

export async function dispatchRequest(msg, handlers) {
  const { id, method, params } = msg;
  if (SESSION_LIFECYCLE_METHODS.has(method)) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not supported by read-only gateway plugin: ${method}`,
      },
    };
  }
  const handler = handlers.get(method);
  if (!handler) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    };
  }
  try {
    const result = await handler(params || {});
    return { jsonrpc: "2.0", id, result };
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32000,
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const config = loadMagpieConfig(process.env);
  const client = createReadOnlyHttpClient({
    timeoutMs: config.timeoutMs,
    maxBodyBytes: config.maxBodyBytes,
    credentialOrigin: config.credentialOrigin,
    authToken: config.authToken,
    userAgent: `${PLUGIN_NAME}/${PLUGIN_VERSION}`,
  });
  const handlers = createRpcHandlers(config, client);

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
      void dispatchRequest(msg, handlers).then((resp) => {
        if (resp.error) {
          sendError(resp.id, resp.error.code, resp.error.message);
        } else {
          sendResult(resp.id, resp.result);
        }
      });
    }
  });
}
