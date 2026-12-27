const COMPILED_OVERRIDE_PRICES = Symbol("magpie.compiledOverridePrices");

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isCompiledOverridePrices(value) {
  return value instanceof Map && value[COMPILED_OVERRIDE_PRICES] === true;
}

function hasModelSegment(model, seg) {
  return model.split(/[^a-z0-9]+/i).some((part) => part === seg);
}

function flatPrice(input, output, cacheRead, cacheWrite) {
  return {
    input,
    output,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    tier: null,
  };
}

function tieredPrice(input, output, cacheRead, cacheWrite, above, tIn, tOut, tCr, tCw) {
  return {
    input,
    output,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    tier: {
      above,
      input: tIn,
      output: tOut,
      cache_read: tCr,
      cache_write: tCw,
    },
  };
}

export function toNonNegativeInt(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

/**
 * Strips proxy/routing prefixes (`cloud/`, `models/`) and `[1m]`/`[1M]` tags
 * matching `usage_ledger/types.rs:L353-L362`.
 */
export function normalizeUsageModelName(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim();
  if (s.startsWith("cloud/")) {
    s = s.slice("cloud/".length);
  }
  if (s.startsWith("models/")) {
    s = s.slice("models/".length);
  }
  while (s.endsWith("[1m]") || s.endsWith("[1M]")) {
    s = s.slice(0, -4);
  }
  return s.trim();
}

/**
 * Resolves the effective model name in `served -> model -> req` priority order
 * and applies `normalizeUsageModelName`.
 */
export function resolveEffectiveModel(row) {
  if (!row || typeof row !== "object") return "";
  const candidates = [row.served, row.model, row.req];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return normalizeUsageModelName(candidate);
    }
  }
  return "";
}

function bareModelKey(raw) {
  const norm = normalizeUsageModelName(raw).toLowerCase();
  const idx = norm.lastIndexOf("/");
  return (idx >= 0 ? norm.slice(idx + 1) : norm).trim();
}

export function compileOverridePrices(modelPrices) {
  if (isCompiledOverridePrices(modelPrices)) return modelPrices;
  if (!isPlainObject(modelPrices)) return null;

  const normalizedMap = new Map();
  for (const [k, v] of Object.entries(modelPrices)) {
    if (!isPlainObject(v)) continue;
    if (typeof v.input !== "number" || !Number.isFinite(v.input)) continue;
    if (typeof v.output !== "number" || !Number.isFinite(v.output)) continue;
    const cacheRead =
      typeof v.cache_read === "number" && Number.isFinite(v.cache_read) ? v.cache_read : 0.0;
    const cacheWrite =
      typeof v.cache_write === "number" && Number.isFinite(v.cache_write) ? v.cache_write : 0.0;
    let tier = null;
    const firstTier = Array.isArray(v.tiers) ? v.tiers[0] : v.tier;
    if (
      isPlainObject(firstTier) &&
      typeof firstTier.above === "number" &&
      Number.isFinite(firstTier.above)
    ) {
      tier = {
        above: Math.max(0, Math.trunc(firstTier.above)),
        input:
          typeof firstTier.input === "number" && Number.isFinite(firstTier.input)
            ? firstTier.input
            : v.input,
        output:
          typeof firstTier.output === "number" && Number.isFinite(firstTier.output)
            ? firstTier.output
            : v.output,
        cache_read:
          typeof firstTier.cache_read === "number" && Number.isFinite(firstTier.cache_read)
            ? firstTier.cache_read
            : cacheRead,
        cache_write:
          typeof firstTier.cache_write === "number" && Number.isFinite(firstTier.cache_write)
            ? firstTier.cache_write
            : cacheWrite,
      };
    }
    const mp = {
      input: v.input,
      output: v.output,
      cache_read: cacheRead,
      cache_write: cacheWrite,
      tier,
    };
    const keyNorm = k.trim().toLowerCase();
    normalizedMap.set(keyNorm, mp);
    if (keyNorm.startsWith("*/")) {
      normalizedMap.set(keyNorm.slice(2), mp);
    }
  }

  if (normalizedMap.size === 0) return null;
  normalizedMap[COMPILED_OVERRIDE_PRICES] = true;
  return normalizedMap;
}

function lookupOverridePrice(modelName, modelPrices) {
  const normalizedMap = isCompiledOverridePrices(modelPrices)
    ? modelPrices
    : compileOverridePrices(modelPrices);
  if (!normalizedMap) return null;
  const full = normalizeUsageModelName(modelName).toLowerCase();
  const bare = bareModelKey(modelName);
  return normalizedMap.get(full) ?? normalizedMap.get(bare) ?? null;
}

/**
 * Authoritative per-model pricing aligned with `usage_ledger/types.rs:L546-L740`.
 * All rates are USD per 1M tokens. Preserves zero-rate `cache_write` where applicable.
 */
export function priceForModel(modelName, modelPrices = null) {
  const override = lookupOverridePrice(modelName, modelPrices);
  if (override) return override;

  const norm = normalizeUsageModelName(modelName).toLowerCase();
  const slashIdx = norm.lastIndexOf("/");
  const m = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;

  if (m.includes("fable") || m.includes("mythos")) {
    if (m.includes("5-1") || m.includes("5.1")) return flatPrice(10.0, 50.0, 0.25, 12.5);
    return flatPrice(10.0, 50.0, 1.0, 12.5);
  }
  if (m.includes("opus")) {
    if (m.includes("5-5") || m.includes("5.5")) return flatPrice(4.0, 20.0, 0.2, 5.0);
    if (
      m.includes("opus-5") ||
      m.includes("opus-4-5") ||
      m.includes("opus-4.5") ||
      m.includes("opus-4-6") ||
      m.includes("opus-4.6") ||
      m.includes("opus-4-7") ||
      m.includes("opus-4.7") ||
      m.includes("opus-4-8") ||
      m.includes("opus-4.8")
    ) {
      return flatPrice(5.0, 25.0, 0.5, 6.25);
    }
    return flatPrice(15.0, 75.0, 1.5, 18.75);
  }
  if (m.includes("sonnet")) {
    if (m.includes("5-5") || m.includes("5.5")) return flatPrice(2.0, 10.0, 0.1, 2.5);
    if (m.includes("sonnet-5")) return flatPrice(2.0, 10.0, 0.2, 2.5);
    return flatPrice(3.0, 15.0, 0.3, 3.75);
  }
  if (m.includes("haiku")) {
    if (m.includes("5-5") || m.includes("5.5")) return flatPrice(0.1, 0.5, 0.01, 0.125);
    if (m.includes("4-5") || m.includes("4.5")) return flatPrice(1.0, 5.0, 0.1, 1.25);
    return flatPrice(0.8, 4.0, 0.08, 1.0);
  }
  if (m.includes("deepseek")) {
    if (m.includes("v4-pro") || m.includes("v4.pro")) return flatPrice(0.66, 1.98, 0.022, 0.0);
    if (hasModelSegment(m, "flash") || m.includes("v4")) return flatPrice(0.15, 0.6, 0.003, 0.0);
    if (m.includes("v3.1") || m.includes("v3-1")) return flatPrice(0.55, 1.67, 0.055, 0.0);
    if (m.includes("v3.2") || m.includes("v3-2")) return flatPrice(0.28, 0.42, 0.028, 0.0);
    return flatPrice(0.44, 1.32, 0.014, 0.0);
  }
  if (m.includes("gemini") || m.includes("argon") || m.includes("neon") || m.includes("hydrogen")) {
    if (m.includes("neon")) return flatPrice(3.0, 15.0, 0.15, 0.0);
    if (m.includes("hydrogen")) return flatPrice(1.5, 7.5, 0.075, 0.0);
    if (m.includes("argon") || m.includes("carbon")) return flatPrice(2.0, 10.0, 0.1, 0.0);
    if (m.includes("3.5-flash-lite") || m.includes("3-5-flash-lite")) {
      return flatPrice(0.3, 2.5, 0.03, 0.0);
    }
    if (m.includes("3.5-flash") || m.includes("3-5-flash")) return flatPrice(1.5, 9.0, 0.15, 0.0);
    if (m.includes("3.6-flash") || m.includes("3.7-flash") || m.includes("3.8-flash")) {
      return flatPrice(0.75, 3.75, 0.075, 0.0);
    }
    if (hasModelSegment(m, "flash") || hasModelSegment(m, "lite")) {
      return flatPrice(0.25, 1.5, 0.025, 0.0);
    }
    return flatPrice(2.0, 12.0, 0.2, 0.0);
  }
  if (m.includes("astra")) {
    if (m.includes("gpt-6-astra") || m.includes("gpt-6.0-astra")) {
      return tieredPrice(10.0, 50.0, 1.0, 12.5, 272_000, 20.0, 75.0, 2.0, 25.0);
    }
    return tieredPrice(8.0, 40.0, 0.4, 10.0, 272_000, 16.0, 60.0, 0.8, 20.0);
  }
  if (m.includes("gpt-6.2-sol") || m.includes("gpt-6.1-sol") || m.includes("codex-business")) {
    return tieredPrice(2.0, 10.0, 0.1, 2.5, 272_000, 4.0, 15.0, 0.2, 5.0);
  }
  if (m.includes("gpt-6-sol") || m.includes("gpt-6.0-sol")) {
    return tieredPrice(2.0, 10.0, 0.2, 2.5, 272_000, 4.0, 15.0, 0.4, 5.0);
  }
  if (m.includes("terra")) return tieredPrice(1.0, 5.0, 0.05, 1.25, 272_000, 2.0, 7.5, 0.1, 2.5);
  if (m.includes("luna")) return tieredPrice(0.1, 0.5, 0.01, 0.125, 272_000, 0.2, 0.75, 0.02, 0.25);
  if (m.includes("gpt-5.6-sol")) return flatPrice(4.0, 20.0, 0.4, 5.0);
  if (m.includes("gpt-5-nano")) return flatPrice(0.05, 0.4, 0.005, 0.0);
  if (m.includes("gpt-5-mini")) return flatPrice(0.25, 2.0, 0.025, 0.0);
  if (m.includes("codex-mini")) return flatPrice(0.75, 3.0, 0.025, 0.0);
  if (m.includes("gpt-6")) return tieredPrice(2.0, 10.0, 0.1, 2.5, 272_000, 4.0, 15.0, 0.2, 5.0);
  if (m.includes("gpt-5") || m.includes("codex")) return flatPrice(1.25, 10.0, 0.125, 0.0);
  if (m.includes("gpt-4.1-nano")) return flatPrice(0.1, 0.4, 0.025, 0.0);
  if (m.includes("gpt-4.1-mini")) return flatPrice(0.4, 1.6, 0.1, 0.0);
  if (m.includes("gpt-4.1")) return flatPrice(2.0, 8.0, 0.5, 0.0);
  if (m.includes("gpt-4o-mini")) return flatPrice(0.15, 0.6, 0.075, 0.0);
  if (
    m.includes("gpt-4") ||
    m.startsWith("o1") ||
    m.startsWith("o3") ||
    m.startsWith("o4") ||
    m.includes("grok")
  ) {
    return flatPrice(2.5, 10.0, 0.25, 0.0);
  }
  if (m.includes("kimi")) {
    if (m.includes("k3.1-pro-highspeed") || m.includes("k3-1-pro-highspeed")) {
      return flatPrice(4.0, 20.0, 0.2, 4.0);
    }
    if (m.includes("k3.1") || m.includes("k3-1")) return flatPrice(2.0, 10.0, 0.2, 2.0);
    if (m.includes("k3")) return flatPrice(3.0, 15.0, 0.3, 3.0);
    return flatPrice(0.55, 2.2, 0.1, 0.0);
  }
  if (m.includes("glm")) {
    if (m.includes("flashx")) return flatPrice(0.37, 1.25, 0.075, 0.0);
    if (hasModelSegment(m, "flash")) return flatPrice(0.15, 0.5, 0.03, 0.0);
    if (m.includes("5.1") || m.includes("5.2") || m.includes("5.3")) {
      return flatPrice(1.4, 4.4, 0.26, 0.0);
    }
    if (m.includes("5-turbo") || m.includes("5v-turbo")) return flatPrice(1.2, 4.0, 0.24, 0.0);
    if (m.includes("glm-5")) return flatPrice(1.0, 3.2, 0.2, 0.0);
    return flatPrice(0.6, 2.2, 0.11, 0.0);
  }
  if (m.includes("minimax")) {
    if (hasModelSegment(m, "flash")) return flatPrice(0.15, 0.6, 0.015, 0.0);
    return flatPrice(0.5, 2.0, 0.05, 0.0);
  }
  if (m.includes("qwen")) {
    if (hasModelSegment(m, "flash") || hasModelSegment(m, "lite")) {
      return flatPrice(0.25, 1.25, 0.025, 0.0);
    }
    return flatPrice(0.5, 2.0, 0.05, 0.0);
  }
  if (
    hasModelSegment(m, "flash") ||
    hasModelSegment(m, "mini") ||
    hasModelSegment(m, "nano") ||
    hasModelSegment(m, "lite")
  ) {
    return flatPrice(0.25, 1.25, 0.025, 0.0);
  }
  return flatPrice(3.0, 15.0, 0.3, 0.0);
}

/**
 * Exact tiered cost calculation matching `ModelPrice::cost_split` in
 * `usage_ledger/types.rs:L429-L448` and `L750-L758`.
 */
export function calcCostSplit(
  modelName,
  uncachedInput = 0,
  output = 0,
  cacheRead = 0,
  cacheWrite = 0,
  modelPrices = null,
) {
  const input = toNonNegativeInt(uncachedInput);
  const out = toNonNegativeInt(output);
  const cr = toNonNegativeInt(cacheRead);
  const cw = toNonNegativeInt(cacheWrite);

  const price = priceForModel(modelName, modelPrices);
  const totalPrompt = input + cr + cw;
  const rates = price.tier && totalPrompt > price.tier.above ? price.tier : price;

  return (
    (input * rates.input +
      out * rates.output +
      cr * rates.cache_read +
      cw * rates.cache_write) /
    1_000_000.0
  );
}

/**
 * Computes cache hit ratio: `cache_read / (input + cache_read + cache_write)`.
 * Returns `null` when total prompt tokens are 0 (avoiding fabricated 0% ratios).
 */
export function calcCacheHitRatio(tokens) {
  if (!tokens || typeof tokens !== "object") return null;
  const input = toNonNegativeInt(tokens.input ?? tokens.in ?? 0);
  const cacheRead = toNonNegativeInt(tokens.cache_read ?? 0);
  const cacheWrite = toNonNegativeInt(tokens.cache_write ?? 0);
  const totalPrompt = input + cacheRead + cacheWrite;
  if (totalPrompt <= 0) return null;
  return cacheRead / totalPrompt;
}
