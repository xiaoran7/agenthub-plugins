import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

function assertClose(actual, expected, eps = 1e-9, message = "") {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${message ? `${message}: ` : ""}expected ${actual} to be within ${eps} of ${expected}`,
  );
}

export function validateMagpieIntegrationBoundary({ magpieDir, registry }) {
  const usageModulePath = path.join(magpieDir, "usage.mjs");
  const pricingModulePath = path.join(magpieDir, "pricing.mjs");
  const manifestPath = path.join(magpieDir, "plugin.json");

  assert.ok(fs.existsSync(usageModulePath), "Missing standalone plugins/magpie/usage.mjs");
  assert.ok(fs.existsSync(pricingModulePath), "Missing standalone plugins/magpie/pricing.mjs");

  const magpieEntry = registry.plugins.find((p) => p.id === "magpie");
  const hasManifest = fs.existsSync(manifestPath);

  if (!hasManifest) {
    assert.equal(
      magpieEntry,
      undefined,
      "registry.json must not declare a magpie entry when plugins/magpie/plugin.json is absent",
    );
    return { mode: "standalone", manifest: null, registryEntry: null };
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.id, "magpie", "plugins/magpie/plugin.json must declare id 'magpie'");
  assert.equal(
    manifest.category,
    "gateway",
    "plugins/magpie/plugin.json must declare category 'gateway'",
  );
  assert.equal(
    manifest.capabilities?.launch,
    false,
    "Magpie gateway plugin must declare capabilities.launch === false",
  );
  assert.equal(
    manifest.capabilities?.resume,
    false,
    "Magpie gateway plugin must declare capabilities.resume === false",
  );
  assert.equal(
    manifest.runtime?.protocol,
    "acp",
    "Magpie gateway plugin must use ACP stdio runtime protocol",
  );
  assert.ok(
    Array.isArray(manifest.runtime?.args) && manifest.runtime.args.length > 0,
    "Magpie gateway plugin runtime.args must declare an entrypoint script",
  );

  const entryScriptRel = manifest.runtime.args.find(
    (arg) => typeof arg === "string" && !arg.startsWith("-"),
  );
  assert.ok(entryScriptRel, "Magpie gateway plugin runtime.args must include an entrypoint path");
  assert.ok(
    fs.existsSync(path.join(magpieDir, entryScriptRel)),
    `Magpie gateway plugin entrypoint missing on disk: ${entryScriptRel}`,
  );

  assert.ok(
    magpieEntry,
    "registry.json must include 'magpie' entry when plugins/magpie/plugin.json is present",
  );
  assert.equal(magpieEntry.category, "gateway");
  assert.equal(magpieEntry.capabilities?.launch, false);
  assert.equal(magpieEntry.capabilities?.resume, false);

  const registeredPaths = new Set((magpieEntry.files ?? []).map((f) => f.path));
  for (const requiredFile of ["plugin.json", "usage.mjs", "pricing.mjs", entryScriptRel]) {
    assert.ok(
      registeredPaths.has(requiredFile),
      `registry.json magpie entry must include "${requiredFile}"`,
    );
  }

  return { mode: "integrated", manifest, registryEntry: magpieEntry };
}

export async function validateMagpieUsageParity({ rootDir, tmpHome, registry }) {
  const magpieDir = path.join(rootDir, "plugins", "magpie");
  const usageModulePath = path.join(magpieDir, "usage.mjs");

  // 0. Capability & registry consistency check (compatible with both standalone usage module and #40 gateway integration)
  validateMagpieIntegrationBoundary({ magpieDir, registry });

  // 0b. Synthetic integration check ensuring #40-style manifest/entrypoint/registry validation works once merged
  const syntheticIntegratedDir = path.join(tmpHome, "magpie-integrated-check");
  fs.mkdirSync(syntheticIntegratedDir, { recursive: true });
  fs.writeFileSync(path.join(syntheticIntegratedDir, "usage.mjs"), "export {};\n", "utf8");
  fs.writeFileSync(path.join(syntheticIntegratedDir, "pricing.mjs"), "export {};\n", "utf8");
  fs.writeFileSync(path.join(syntheticIntegratedDir, "adapter.mjs"), "export {};\n", "utf8");
  fs.writeFileSync(
    path.join(syntheticIntegratedDir, "plugin.json"),
    JSON.stringify({
      schema_version: 1,
      id: "magpie",
      category: "gateway",
      capabilities: {
        discover: false,
        launch: false,
        resume: false,
        models: true,
        history: false,
        approvals: false,
      },
      runtime: { protocol: "acp", command: "node", args: ["adapter.mjs"] },
    }),
    "utf8",
  );
  const integratedBoundary = validateMagpieIntegrationBoundary({
    magpieDir: syntheticIntegratedDir,
    registry: {
      plugins: [
        {
          id: "magpie",
          category: "gateway",
          capabilities: { launch: false, resume: false, models: true },
          files: [
            { path: "plugin.json" },
            { path: "adapter.mjs" },
            { path: "usage.mjs" },
            { path: "pricing.mjs" },
          ],
        },
      ],
    },
  });
  assert.equal(integratedBoundary.mode, "integrated");
  assert.throws(
    () =>
      validateMagpieIntegrationBoundary({
        magpieDir: syntheticIntegratedDir,
        registry: { plugins: [] },
      }),
    /registry\.json must include 'magpie' entry/,
  );

  const magpie = await import(pathToFileURL(usageModulePath).href);

  // 1. Sanitized-only input guard
  assert.throws(
    () =>
      magpie.sanitizeUsageRow({
        t: "2026-12-20T10:00:00Z",
        served: "claude-sonnet-4-6",
        in: 100,
        out: 50,
        prompt: "secret user prompt",
      }),
    (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes("prompt"),
    "Must reject usage row containing raw prompt",
  );
  assert.throws(
    () =>
      magpie.sanitizeUsageRow({
        t: "2026-12-20T10:00:00Z",
        served: "claude-sonnet-4-6",
        in: 100,
        out: 50,
        headers: { authorization: "Bearer sk-synthetic-test" },
      }),
    (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes("headers"),
    "Must reject usage row containing raw auth headers",
  );
  assert.throws(
    () =>
      magpie.sanitizeQuotaPayload({
        account: "acct_a",
        remaining: 100,
        access_token: "synthetic-token",
      }),
    (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes("access_token"),
    "Must reject quota payload containing access_token",
  );

  const strippedRow = magpie.sanitizeUsageRow(
    {
      t: "2026-12-20T10:00:00Z",
      served: "claude-sonnet-4-6",
      in: 120,
      out: 40,
      prompt: "must-be-stripped",
      api_key: "sk-must-be-stripped",
      extra_unapproved: "drop-me",
    },
    { mode: "strip" },
  );
  assert.deepEqual(Object.keys(strippedRow).sort(), ["in", "out", "served", "t"]);
  assert.equal("prompt" in strippedRow, false);
  assert.equal("api_key" in strippedRow, false);

  // 2. Row filtering (matching collector_magpie.rs:145-193)
  assert.equal(
    magpie.parseUsageRow({
      t: "2026-12-20T10:00:00Z",
      rejected: true,
      served: "claude-sonnet-4-6",
      in: 100,
      out: 20,
    }),
    null,
    "rejected rows must be filtered out",
  );
  assert.equal(
    magpie.parseUsageRow({
      t: "2026-12-20T10:00:00Z",
      handed_on: true,
      served: "claude-sonnet-4-6",
      in: 100,
      out: 20,
    }),
    null,
    "handed_on rows must be filtered out",
  );
  assert.equal(
    magpie.parseUsageRow({
      t: "2026-12-20T10:00:00Z",
      served: "claude-sonnet-4-6",
      in: 0,
      out: 0,
      cache_read: 0,
      cache_write: 0,
    }),
    null,
    "zero-token non-failed rows must be filtered out",
  );
  assert.equal(
    magpie.parseUsageRow({
      t: "2026-12-20T10:00:00Z",
      in: 50,
      out: 10,
    }),
    null,
    "non-failed rows with empty model must be filtered out",
  );

  const failedRow = magpie.parseUsageRow({
    t: "2026-12-20T10:00:05Z",
    agent: "gemini-cli",
    status: 429,
    err_type: "rate_limit",
    in: 0,
    out: 0,
  });
  assert.ok(failedRow, "failed zero-token rows must be preserved");
  assert.equal(failedRow.agent, "gemini_cli");
  assert.equal(failedRow.model, "");
  assert.equal(failedRow.error, "rate_limit");
  assert.equal(failedRow.cost, 0);
  assert.equal(failedRow.cache_hit_ratio, null);

  // 3. Model normalization (served -> model -> req precedence & prefix/tag stripping)
  assert.equal(
    magpie.normalizeUsageModelName("  cloud/models/claude-sonnet-4-6[1m]  "),
    "claude-sonnet-4-6",
  );
  assert.equal(
    magpie.normalizeUsageModelName("models/gemini-2.5-pro[1M]"),
    "gemini-2.5-pro",
  );
  assert.equal(
    magpie.resolveEffectiveModel({
      served: "cloud/claude-opus-4-6[1m]",
      model: "claude-sonnet-4-6",
      req: "claude-haiku-4-5",
    }),
    "claude-opus-4-6",
  );
  assert.equal(
    magpie.resolveEffectiveModel({
      served: "   ",
      model: "models/gpt-6.2-sol[1M]",
      req: "gpt-5",
    }),
    "gpt-6.2-sol",
  );
  assert.equal(
    magpie.resolveEffectiveModel({
      req: "cloud/models/deepseek-v4-pro[1m]",
    }),
    "deepseek-v4-pro",
  );

  // 4. Cache hit ratio & tiered cost_split pricing (long-context tier & zero-rate cache_write preservation)
  assertClose(
    magpie.calcCacheHitRatio({ input: 200, cache_read: 600, cache_write: 200 }),
    0.6,
    1e-9,
    "cache hit ratio",
  );
  assert.equal(
    magpie.calcCacheHitRatio({ input: 0, cache_read: 0, cache_write: 0 }),
    null,
    "zero prompt tokens should yield null cache hit ratio",
  );

  // Gemini preserves zero-rate cache_write (2.0 in, 12.0 out, 0.2 cr, 0.0 cw)
  const geminiCost = magpie.calcCostSplit("gemini-2.5-pro", 100_000, 50_000, 200_000, 500_000);
  assertClose(
    geminiCost,
    (100_000 * 2.0 + 50_000 * 12.0 + 200_000 * 0.2 + 500_000 * 0.0) / 1_000_000,
    1e-9,
    "zero-rate cache_write preservation for gemini",
  );

  // Claude Sonnet bills cache_write (3.0 in, 15.0 out, 0.3 cr, 3.75 cw)
  const sonnetCost = magpie.calcCostSplit("claude-sonnet-4-6", 100_000, 50_000, 200_000, 100_000);
  assertClose(
    sonnetCost,
    (100_000 * 3.0 + 50_000 * 15.0 + 200_000 * 0.3 + 100_000 * 3.75) / 1_000_000,
    1e-9,
    "sonnet cache_write cost_split",
  );

  // Long-context tier boundary on gpt-6-astra: threshold at 272_000 total prompt tokens
  // Base: (10, 50, 1.0, 12.5); Tier (>272_000): (20, 75, 2.0, 25.0)
  const astraAtThreshold = magpie.calcCostSplit("gpt-6-astra", 200_000, 10_000, 50_000, 22_000);
  assertClose(
    astraAtThreshold,
    (200_000 * 10.0 + 10_000 * 50.0 + 50_000 * 1.0 + 22_000 * 12.5) / 1_000_000,
    1e-9,
    "gpt-6-astra at exact 272_000 threshold uses base tier",
  );
  const astraAboveThreshold = magpie.calcCostSplit("gpt-6-astra", 200_001, 10_000, 50_000, 22_000);
  assertClose(
    astraAboveThreshold,
    (200_001 * 20.0 + 10_000 * 75.0 + 50_000 * 2.0 + 22_000 * 25.0) / 1_000_000,
    1e-9,
    "gpt-6-astra above 272_000 threshold switches to long-context tier",
  );

  // 4b. Override price compilation, precedence, invalid inputs, mutation & per-batch regression
  assert.equal(magpie.compileOverridePrices(null), null);
  assert.equal(magpie.compileOverridePrices(undefined), null);
  assert.equal(magpie.compileOverridePrices([]), null);
  assert.equal(magpie.compileOverridePrices({}), null);
  assert.equal(
    magpie.compileOverridePrices({
      bad_non_obj: "invalid",
      bad_nan: { input: Number.NaN, output: 1.0 },
      bad_inf: { input: 1.0, output: Number.POSITIVE_INFINITY },
    }),
    null,
    "tables with only invalid entries must compile to null",
  );

  const arbitraryMap = new Map([["claude-sonnet-4-6", { input: 999, output: 999 }]]);
  assert.equal(
    magpie.compileOverridePrices(arbitraryMap),
    null,
    "arbitrary Map must not be misidentified as a compiled override index",
  );
  assert.equal(
    magpie.priceForModel("claude-sonnet-4-6", arbitraryMap).input,
    3.0,
    "priceForModel must ignore arbitrary Map and fall back to built-in rates",
  );

  const overrideTable = {
    "provider-a/custom-model": {
      input: 1.25,
      output: 5.0,
      cache_read: 0.1,
      cache_write: 0.5,
    },
    "*/custom-model": {
      input: 2.5,
      output: 10.0,
      cache_read: 0.2,
      cache_write: 1.0,
    },
    "*/tiered-precedence": {
      input: 4.0,
      output: 12.0,
      cache_read: 0.4,
      cache_write: 2.0,
      tier: { above: 100, input: 99.0, output: 99.0 },
      tiers: [{ above: 1000, input: 8.0, output: 24.0, cache_read: 0.8 }],
    },
    "*/single-tier": {
      input: 1.0,
      output: 2.0,
      tier: { above: 500, input: 3.0, output: 6.0 },
    },
    "*/invalid-entry": {
      input: Number.NaN,
      output: 10.0,
    },
  };

  const compiledOverrides = magpie.compileOverridePrices(overrideTable);
  assert.ok(compiledOverrides !== null, "valid override table must compile");
  assert.equal(
    magpie.compileOverridePrices(compiledOverrides),
    compiledOverrides,
    "compileOverridePrices must return already-compiled index in O(1)",
  );

  // Full key precedes bare wildcard key; unmatched falls back to built-in
  for (const table of [overrideTable, compiledOverrides]) {
    const exactPrice = magpie.priceForModel("provider-a/custom-model", table);
    assert.equal(exactPrice.input, 1.25);
    assert.equal(exactPrice.output, 5.0);

    const wildcardPrice = magpie.priceForModel("provider-b/custom-model", table);
    assert.equal(wildcardPrice.input, 2.5);
    assert.equal(wildcardPrice.output, 10.0);

    const tieredPrice = magpie.priceForModel("acme/tiered-precedence", table);
    assert.equal(tieredPrice.tier.above, 1000, "tiers[0] must take precedence over tier");
    assert.equal(tieredPrice.tier.input, 8.0);
    assert.equal(tieredPrice.tier.cache_write, 2.0, "missing tier cache_write inherits base");

    const singleTierPrice = magpie.priceForModel("acme/single-tier", table);
    assert.equal(singleTierPrice.tier.above, 500);
    assert.equal(singleTierPrice.tier.input, 3.0);

    const invalidFallback = magpie.priceForModel("acme/invalid-entry", table);
    assert.equal(invalidFallback.input, 3.0, "invalid override entry must fall back to built-in");
  }

  const overrideRows = [
    {
      t: "2026-12-20T11:00:00Z",
      served: "provider-a/custom-model",
      in: 1_000_000,
      out: 500_000,
      cache_read: 0,
      cache_write: 0,
    },
    {
      t: "2026-12-20T11:00:01Z",
      served: "provider-b/custom-model",
      in: 1_000_000,
      out: 500_000,
      cache_read: 0,
      cache_write: 0,
    },
    {
      t: "2026-12-20T11:00:02Z",
      served: "acme/tiered-precedence",
      in: 1_500,
      out: 500,
      cache_read: 0,
      cache_write: 0,
    },
    {
      t: "2026-12-20T11:00:03Z",
      served: "claude-sonnet-4-6",
      in: 1_000_000,
      out: 0,
      cache_read: 0,
      cache_write: 0,
    },
  ];
  const overrideJsonl = overrideRows.map((r) => JSON.stringify(r)).join("\n");
  const expectedOverrideCosts = [
    (1_000_000 * 1.25 + 500_000 * 5.0) / 1_000_000,
    (1_000_000 * 2.5 + 500_000 * 10.0) / 1_000_000,
    (1_500 * 8.0 + 500 * 24.0) / 1_000_000,
    (1_000_000 * 3.0) / 1_000_000,
  ];

  const parsedJsonlRaw = magpie.parseUsageJsonl(overrideJsonl, { modelPrices: overrideTable });
  const parsedJsonlCompiled = magpie.parseUsageJsonl(overrideJsonl, {
    modelPrices: compiledOverrides,
  });
  const sourceRowsResult = await magpie.readMagpieUsageSource(
    async () => ({ rows: overrideRows }),
    { modelPrices: overrideTable },
  );
  const sourceJsonlResult = await magpie.readMagpieUsageSource(
    async () => ({ usageJsonl: overrideJsonl }),
    { modelPrices: overrideTable },
  );

  for (const [label, recs] of [
    ["parseUsageJsonl(raw)", parsedJsonlRaw],
    ["parseUsageJsonl(compiled)", parsedJsonlCompiled],
    ["readMagpieUsageSource(rows)", sourceRowsResult.records],
    ["readMagpieUsageSource(usageJsonl)", sourceJsonlResult.records],
  ]) {
    assert.equal(recs.length, expectedOverrideCosts.length, `${label} record count`);
    for (let i = 0; i < expectedOverrideCosts.length; i += 1) {
      assertClose(recs[i].cost, expectedOverrideCosts[i], 1e-9, `${label} row[${i}] cost`);
    }
  }

  // Mutating a plain modelPrices object between calls must reflect updated rates (no stale cache)
  const mutablePrices = { "*/mutable-model": { input: 2.0, output: 4.0 } };
  const mutableJsonl = JSON.stringify({
    t: "2026-12-20T11:10:00Z",
    served: "acme/mutable-model",
    in: 1_000_000,
    out: 0,
  });
  const beforeMutation = magpie.parseUsageJsonl(mutableJsonl, { modelPrices: mutablePrices });
  assertClose(beforeMutation[0].cost, 2.0, 1e-9, "cost before modelPrices mutation");
  mutablePrices["*/mutable-model"] = { input: 7.5, output: 4.0 };
  const afterMutation = magpie.parseUsageJsonl(mutableJsonl, { modelPrices: mutablePrices });
  assertClose(afterMutation[0].cost, 7.5, 1e-9, "cost after modelPrices mutation");

  // Regression check: each override key must be read once per batch, not once per row
  let getterReads = 0;
  const countedPrices = {};
  Object.defineProperty(countedPrices, "*/counted-model", {
    enumerable: true,
    get() {
      getterReads += 1;
      return { input: 5.0, output: 10.0 };
    },
  });
  const batchRows = Array.from({ length: 25 }, (_, i) => ({
    t: `2026-12-20T11:20:${String(i).padStart(2, "0")}Z`,
    served: "acme/counted-model",
    in: 1000,
    out: 500,
  }));
  const batchJsonl = batchRows.map((r) => JSON.stringify(r)).join("\n");

  const countedJsonlRecs = magpie.parseUsageJsonl(batchJsonl, { modelPrices: countedPrices });
  assert.equal(countedJsonlRecs.length, 25);
  assert.equal(
    getterReads,
    1,
    "parseUsageJsonl must read each override key once per batch (not once per row)",
  );

  getterReads = 0;
  const countedSourceRes = await magpie.readMagpieUsageSource(
    async () => ({ rows: batchRows }),
    { modelPrices: countedPrices },
  );
  assert.equal(countedSourceRes.records.length, 25);
  assert.equal(
    getterReads,
    1,
    "readMagpieUsageSource(rows) must read each override key once per batch (not once per row)",
  );

  // 5. Explicit unknown quota states (never fabricate zeros for missing fields)
  const missingQuota = magpie.summarizeQuotaState(null, { account: "acct_missing" });
  assert.equal(missingQuota.status, "unknown");
  assert.equal(missingQuota.limit, "unknown");
  assert.equal(missingQuota.used, "unknown");
  assert.equal(missingQuota.remaining, "unknown");
  assert.equal(missingQuota.utilization, "unknown");
  assert.equal(missingQuota.reset_at, "unknown");

  const partialQuota = magpie.summarizeQuotaState({
    account: "acct_partial",
    provider: "anthropic",
    limit: 1000,
  });
  assert.equal(partialQuota.status, "partial");
  assert.equal(partialQuota.limit, 1000);
  assert.equal(partialQuota.used, "unknown");
  assert.equal(partialQuota.remaining, "unknown");
  assert.equal(partialQuota.utilization, "unknown");

  const fullQuota = magpie.summarizeQuotaState({
    account: "acct_full",
    provider: "anthropic",
    plan: "pro",
    limit: 1000,
    used: 250,
    reset_at: "2026-12-21T00:00:00Z",
    unit: "requests",
  });
  assert.equal(fullQuota.status, "ok");
  assert.equal(fullQuota.remaining, 750);
  assertClose(fullQuota.utilization, 0.25, 1e-9, "full quota utilization");

  // 6. Exact & cross-source deduplication (exact tuple & 15s / session matching)
  const baseRec = magpie.parseUsageRow({
    t: "2026-12-20T12:00:00.000Z",
    agent: "claude-code",
    served: "claude-sonnet-4-6",
    in: 1000,
    out: 200,
    cache_read: 500,
    cache_write: 100,
    session: "sess_local_1",
    account: "acct_dedup",
  });
  const exactDup = { ...baseRec };
  assert.equal(magpie.dedupeExactRecords([baseRec, exactDup]).length, 1);

  const gwWithin15s = magpie.parseUsageRow({
    t: "2026-12-20T12:00:15.000Z",
    agent: "claude",
    served: "claude-sonnet-4-6",
    in: 1000,
    out: 200,
    cache_read: 500,
    cache_write: 0,
    session: "gateway",
    account: "acct_dedup",
  });
  const gwBeyond15sDiffSession = magpie.parseUsageRow({
    t: "2026-12-20T12:00:15.001Z",
    agent: "claude",
    served: "claude-sonnet-4-6",
    in: 1000,
    out: 200,
    cache_read: 500,
    cache_write: 0,
    session: "sess_other",
    account: "acct_dedup",
  });
  const gwBeyond15sSameSession = magpie.parseUsageRow({
    t: "2026-12-20T12:05:00.000Z",
    agent: "claude",
    served: "claude-sonnet-4-6",
    in: 1000,
    out: 200,
    cache_read: 500,
    cache_write: 0,
    session: "sess_local_1",
    account: "acct_dedup",
  });

  const crossMerged = magpie.dedupeCrossSourceRecords(
    [baseRec],
    [gwWithin15s, gwBeyond15sDiffSession, gwBeyond15sSameSession],
  );
  assert.equal(
    crossMerged.length,
    2,
    "within-15s and same-session gateway rows must dedupe; >15s different-session must remain",
  );
  assert.deepEqual(
    crossMerged.map((r) => r.session),
    ["sess_local_1", "sess_other"],
  );

  // 6b. Cross-source index must not dedupe within a single source or treat placeholder "gateway" as a real session
  const failCodexA = magpie.parseUsageRow({
    t: "2026-12-20T15:59:30.000Z",
    agent: "codex",
    status: 503,
    account: "acct_fail_iso",
  });
  const failCodexB = magpie.parseUsageRow({
    t: "2026-12-20T16:00:30.000Z",
    agent: "codex",
    status: 503,
    account: "acct_fail_iso",
  });
  assert.equal(failCodexA.session, "gateway");
  assert.equal(failCodexB.session, "gateway");

  const aggFailLocalOnly = magpie.aggregateMagpieUsage(
    { localRecords: [failCodexA, failCodexB] },
    { tzOffsetMinutes: 480 },
  );
  const aggFailGatewayOnly = magpie.aggregateMagpieUsage(
    { gatewayRecords: [failCodexA, failCodexB] },
    { tzOffsetMinutes: 480 },
  );
  const aggFailCrossPlaceholder = magpie.aggregateMagpieUsage(
    { localRecords: [failCodexA], gatewayRecords: [failCodexB] },
    { tzOffsetMinutes: 480 },
  );
  const aggFailGatewayWithExactDup = magpie.aggregateMagpieUsage(
    { gatewayRecords: [failCodexA, { ...failCodexA }, failCodexB] },
    { tzOffsetMinutes: 480 },
  );

  for (const [label, result] of [
    ["localRecords only", aggFailLocalOnly],
    ["gatewayRecords only", aggFailGatewayOnly],
    ["local+gateway placeholder >15s", aggFailCrossPlaceholder],
    ["gatewayRecords with exact dup", aggFailGatewayWithExactDup],
  ]) {
    const acct = result.accounts.acct_fail_iso;
    assert.equal(acct.calls, 2, `${label}: calls must be 2`);
    assert.equal(acct.failed_calls, 2, `${label}: failed_calls must be 2`);
    assert.deepEqual(
      acct.daily_buckets.map((b) => [b.day, b.calls, b.failed_calls]),
      [
        ["2026-12-20", 1, 1],
        ["2026-12-21", 1, 1],
      ],
      `${label}: cross-day failed_calls must split across UTC+8 midnight`,
    );
  }

  // 7. Local timezone day-rollover bucketing (explicit tzOffsetMinutes)
  // 2026-12-20T22:30:00Z is:
  //   - 2026-12-21 06:30 in UTC+8 (+480)
  //   - 2026-12-20 14:30 in UTC-8 (-480)
  // 2026-12-20T15:30:00Z is:
  //   - 2026-12-20 23:30 in UTC+8 (+480)
  //   - 2026-12-20 07:30 in UTC-8 (-480)
  const tzRecEarly = magpie.parseUsageRow({
    t: "2026-12-20T15:30:00.000Z",
    served: "claude-sonnet-4-6",
    in: 100,
    out: 50,
    account: "acct_tz",
  });
  const tzRecLate = magpie.parseUsageRow({
    t: "2026-12-20T22:30:00.000Z",
    served: "claude-sonnet-4-6",
    in: 200,
    out: 100,
    account: "acct_tz",
  });

  const bucketsUtcPlus8 = magpie.bucketRecordsByLocalDay([tzRecEarly, tzRecLate], {
    tzOffsetMinutes: 480,
  });
  assert.deepEqual(
    bucketsUtcPlus8.map((b) => [b.day, b.calls, b.input]),
    [
      ["2026-12-20", 1, 100],
      ["2026-12-21", 1, 200],
    ],
    "UTC+8 must split 15:30Z and 22:30Z across local day rollover",
  );

  const bucketsUtcMinus8 = magpie.bucketRecordsByLocalDay([tzRecEarly, tzRecLate], {
    tzOffsetMinutes: -480,
  });
  assert.deepEqual(
    bucketsUtcMinus8.map((b) => [b.day, b.calls, b.input]),
    [["2026-12-20", 2, 300]],
    "UTC-8 must keep 15:30Z and 22:30Z on the same local day",
  );

  const todaySinceUtcPlus8 = magpie.periodSinceMs(
    "today",
    Date.parse("2026-12-20T22:30:00.000Z"),
    480,
  );
  assert.equal(
    todaySinceUtcPlus8,
    Date.parse("2026-12-20T16:00:00.000Z"),
    "today boundary for UTC+8 at 22:30Z is 2026-12-20T16:00:00Z (local midnight 2026-12-21 00:00+08:00)",
  );

  // 8. Offline degraded handling & multi-account isolation (with isolated temp directory fixtures)
  const missingPath = path.join(tmpHome, "nonexistent-magpie", "usage.jsonl");
  const missingSource = await magpie.readMagpieUsageSource(missingPath, {
    account: "acct_offline",
  });
  assert.equal(missingSource.status, "degraded");
  assert.equal(missingSource.degraded, true);
  assert.equal(missingSource.availability, "unknown");
  assert.equal(missingSource.error_code, "ENOENT");
  assert.equal(missingSource.reason, "usage source not found");
  assert.equal(missingSource.quota.reason, "usage source not found");
  assert.deepEqual(missingSource.records, []);
  assert.equal(missingSource.quota.status, "degraded");
  assert.equal(missingSource.quota.remaining, "unknown");
  const missingSerialized = JSON.stringify(missingSource);
  assert.equal(
    missingSerialized.includes(tmpHome) || missingSerialized.includes("nonexistent-magpie"),
    false,
    "degraded ENOENT output must not leak local filesystem paths",
  );

  const unreachableSource = await magpie.readMagpieUsageSource(
    async () => {
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4319"), {
        code: "ECONNREFUSED",
      });
    },
    { account: "acct_unreachable" },
  );
  assert.equal(unreachableSource.status, "degraded");
  assert.equal(unreachableSource.degraded, true);
  assert.equal(unreachableSource.availability, "unknown");
  assert.equal(unreachableSource.error_code, "ECONNREFUSED");
  assert.equal(unreachableSource.reason, "usage source connection refused");
  assert.equal(unreachableSource.quota.limit, "unknown");
  assert.equal(
    JSON.stringify(unreachableSource).includes("127.0.0.1:4319"),
    false,
    "degraded ECONNREFUSED output must not leak raw error message",
  );

  const privateMarker = "SYNTHETIC_PRIVATE_MARKER_DO_NOT_LEAK";
  const unknownCodeMarker = "UNKNOWN_CUSTOM_LEAK_CODE";
  const secretErrSource = await magpie.readMagpieUsageSource(
    async () => {
      throw Object.assign(new Error(`upstream failed: ${privateMarker} at /var/private/path`), {
        code: unknownCodeMarker,
      });
    },
    { account: "acct_secret_err" },
  );
  assert.equal(secretErrSource.status, "degraded");
  assert.equal(secretErrSource.degraded, true);
  assert.equal(secretErrSource.error_code, "SOURCE_UNAVAILABLE");
  assert.equal(secretErrSource.reason, "usage source unavailable");
  assert.equal(secretErrSource.quota.reason, "usage source unavailable");
  const secretErrSerialized = JSON.stringify(secretErrSource);
  assert.equal(
    secretErrSerialized.includes(privateMarker) ||
      secretErrSerialized.includes(unknownCodeMarker) ||
      secretErrSerialized.includes("/var/private/path"),
    false,
    "degraded unknown error output must redact raw message, paths, and unknown error codes",
  );

  // Multi-account isolation via synthetic temp JSONL fixtures
  const magpieTmpDir = path.join(tmpHome, "magpie-synthetic");
  fs.mkdirSync(magpieTmpDir, { recursive: true });
  const usageJsonlPath = path.join(magpieTmpDir, "usage.jsonl");
  fs.writeFileSync(
    usageJsonlPath,
    [
      JSON.stringify({
        t: "2026-12-20T14:00:00.000Z",
        agent: "claude_code",
        served: "cloud/claude-sonnet-4-6[1m]",
        in: 1000,
        out: 250,
        cache_read: 500,
        cache_write: 100,
        session: "shared_sess_id",
        account: "acct_alpha",
      }),
      JSON.stringify({
        t: "2026-12-20T14:00:00.000Z",
        agent: "claude_code",
        served: "cloud/claude-sonnet-4-6[1m]",
        in: 1000,
        out: 250,
        cache_read: 500,
        cache_write: 100,
        session: "shared_sess_id",
        account: "acct_beta",
      }),
      JSON.stringify({
        t: "2026-12-20T14:00:02.000Z",
        rejected: true,
        served: "claude-sonnet-4-6",
        in: 9999,
        out: 9999,
        account: "acct_alpha",
      }),
      "not-valid-json-line",
    ].join("\n") + "\n",
    "utf8",
  );

  const loadedFixture = await magpie.readMagpieUsageSource(usageJsonlPath);
  assert.equal(loadedFixture.status, "ok");
  assert.equal(loadedFixture.degraded, false);
  assert.equal(loadedFixture.records.length, 2);

  // Even when acct_alpha and acct_beta have identical timestamps, tokens, and session IDs,
  // deduplication and totals must stay strictly isolated per account.
  const agg = magpie.aggregateMagpieUsage(
    {
      localRecords: [loadedFixture.records[0]],
      gatewayRecords: loadedFixture.records,
      quotas: [
        { account: "acct_alpha", provider: "anthropic", limit: 500, used: 100 },
        { account: "acct_beta", provider: "anthropic" },
      ],
    },
    { tzOffsetMinutes: 0 },
  );

  assert.deepEqual(Object.keys(agg.accounts).sort(), ["acct_alpha", "acct_beta"]);
  assert.equal(agg.accounts.acct_alpha.calls, 1, "acct_alpha local+gateway duplicate must dedupe");
  assert.equal(agg.accounts.acct_beta.calls, 1, "acct_beta must not be deduped by acct_alpha");
  assert.equal(agg.accounts.acct_alpha.tokens, 1850);
  assert.equal(agg.accounts.acct_beta.tokens, 1850);
  assert.equal(agg.accounts.acct_alpha.quota.status, "ok");
  assert.equal(agg.accounts.acct_alpha.quota.remaining, 400);
  assert.equal(agg.accounts.acct_beta.quota.status, "unknown");
  assert.equal(agg.accounts.acct_beta.quota.remaining, "unknown");

  // 8b. Pre-summarized & raw quota sanitization in aggregateMagpieUsage (reject and strip modes)
  const taintedPreSummarizedQuota = {
    account: "sample",
    status: "ok",
    utilization: 0,
    degraded: false,
    token: "synthetic-pre-summary-secret",
    extra_unapproved: "should-not-pass",
  };
  assert.throws(
    () => magpie.aggregateMagpieUsage({ quotas: [taintedPreSummarizedQuota] }),
    (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes("token"),
    "aggregateMagpieUsage must reject tainted pre-summarized quota by default",
  );
  const strippedAggPre = magpie.aggregateMagpieUsage(
    { quotas: [taintedPreSummarizedQuota] },
    { sanitizationMode: "strip" },
  );
  assert.equal(strippedAggPre.accounts.sample.quota.status, "ok");
  assert.equal(strippedAggPre.accounts.sample.quota.utilization, 0);
  assert.equal(strippedAggPre.accounts.sample.quota.degraded, false);
  const strippedAggPreJson = JSON.stringify(strippedAggPre);
  assert.equal(
    strippedAggPreJson.includes("synthetic-pre-summary-secret") ||
      strippedAggPreJson.includes("extra_unapproved") ||
      strippedAggPreJson.includes("should-not-pass"),
    false,
    "strip mode must construct pre-summarized quota strictly from summary allowlist",
  );

  const taintedRawQuota = {
    account: "sample_raw",
    provider: "anthropic",
    limit: 100,
    used: 20,
    token: "synthetic-raw-quota-secret",
    extra_unapproved: "drop-raw-extra",
  };
  assert.throws(
    () => magpie.aggregateMagpieUsage({ quotas: [taintedRawQuota] }),
    (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes("token"),
    "aggregateMagpieUsage must reject tainted raw quota by default",
  );
  const strippedAggRaw = magpie.aggregateMagpieUsage(
    { quotas: [taintedRawQuota] },
    { sanitizationMode: "strip" },
  );
  assert.equal(strippedAggRaw.accounts.sample_raw.quota.status, "ok");
  assert.equal(strippedAggRaw.accounts.sample_raw.quota.remaining, 80);
  const strippedAggRawJson = JSON.stringify(strippedAggRaw);
  assert.equal(
    strippedAggRawJson.includes("synthetic-raw-quota-secret") ||
      strippedAggRawJson.includes("extra_unapproved"),
    false,
    "strip mode must drop forbidden and non-allowlisted fields from raw quota",
  );

  assert.throws(
    () =>
      magpie.summarizeQuotaState({
        account: "sample_degraded",
        degraded: true,
        token: "synthetic-degraded-secret",
      }),
    (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes("token"),
    "summarizeQuotaState must reject forbidden fields even when degraded is true",
  );

  // 9. A5 parity: RETRY_WINDOW_MS, markRetries, retry-aware failure accounting & survivor deduplication
  assert.equal(magpie.RETRY_WINDOW_MS, 600_000, "RETRY_WINDOW_MS must be 10 minutes (600_000 ms)");
  assert.equal(failedRow.retried, false, "parseUsageRow must initialize retried to false");
  assert.equal(failedRow.recovered, false, "parseUsageRow must initialize recovered to false");

  // 9a. Exact A5 parity on SYNTHETIC_MAGPIE_USAGE_CORPUS (matching agenthub magpie_parity_tests.rs)
  const SYNTHETIC_MAGPIE_USAGE_CORPUS = [
    '{"t":"2026-10-15T10:00:00.000Z","agent":"claude","status":200,"served":"cloud/claude-sonnet-5[1m]","model":"ignored-model","req":"ignored-req","in":1000,"out":200,"cache_read":500,"cache_write":100,"ms":1500,"ttft_ms":250,"session":"sess-claude-1","provider":"Anthropic"}',
    '{"t":"2026-10-15T10:00:00.000Z","agent":"claude_code","status":200,"served":"cloud/claude-sonnet-5[1m]","in":1000,"out":200,"cache_read":500,"cache_write":100,"ms":1500,"ttft_ms":250,"session":"sess-claude-1","provider":"Anthropic"}',
    '{"t":"2026-10-15T10:01:00.000Z","agent":"claude-desktop","status":200,"model":"models/claude-opus-4-6[1M]","in":400,"out":100,"cache_read":0,"cache_write":0,"ms":900,"native_session":"sess-desktop-1","provider":"session-unknown"}',
    '{"t":"2026-10-15T10:02:00.000Z","agent":"codex","status":200,"req":"gpt-5","in":300,"out":50,"ms":400,"ttft_ms":80}',
    '{"t":"2026-10-15T10:03:00.000Z","agent":"gemini-cli","status":200,"served":"gemini-3.5-flash","in":250,"out":75,"session":"sess-gemini-1"}',
    '{"t":"2026-10-15T10:04:00.000Z","agent":"agy","status":200,"served":"gemini-3.5-pro","in":200,"out":60,"session":"sess-agy-1"}',
    '{"t":"2026-10-15T10:05:00.000Z","agent":"grok","status":200,"served":"grok-4","in":150,"out":40,"session":"sess-grok-1"}',
    '{"t":"2026-10-15T10:06:00.000Z","agent":"opencode","status":200,"served":"glm-5","in":120,"out":30,"session":"sess-zcode-1"}',
    '{"t":"2026-10-15T10:07:00.000Z","agent":"unknown-client","status":200,"served":"claude-haiku-4-5","in":80,"out":20,"session":"sess-fallback-1"}',
    '{"t":"2026-10-15T10:08:00.000Z","agent":"claude-code","status":429,"err_type":"rate_limit","err":"too many requests","served":"claude-sonnet-5","in":0,"out":0,"session":"sess-retry-1"}',
    '{"t":"2026-10-15T10:08:05.000Z","agent":"claude-code","status":200,"served":"claude-sonnet-5","in":500,"out":125,"ms":1100,"ttft_ms":180,"session":"sess-retry-1"}',
    '{"t":"2026-10-15T10:09:00.000Z","agent":"codex","status":503,"err":"upstream_unavailable","in":0,"out":0,"session":"sess-err-1"}',
    '{"t":"2026-10-15T10:10:00.000Z","agent":"gemini","status":500,"session":"sess-err-2"}',
    '{"t":"2026-10-15T10:11:00.000Z","agent":"claude","status":200,"served":"claude-sonnet-5","in":999,"out":999,"rejected":true,"session":"sess-rejected"}',
    '{"t":"2026-10-15T10:12:00.000Z","agent":"claude","status":200,"served":"claude-sonnet-5","in":999,"out":999,"handed_on":true,"session":"sess-handed-on"}',
    "{not-valid-json}",
    "",
    '{"t":"not-a-timestamp","agent":"claude","status":200,"served":"claude-sonnet-5","in":100,"out":50}',
    '{"t":"2026-10-15T10:13:00.000Z","agent":"claude","status":200,"in":100,"out":50}',
    '{"t":"2026-10-15T10:14:00.000Z","agent":"claude","status":200,"served":"claude-sonnet-5","in":0,"out":0,"cache_read":0,"cache_write":0}',
  ].join("\n");

  const corpusParsed = magpie.parseUsageJsonl(SYNTHETIC_MAGPIE_USAGE_CORPUS);
  assert.equal(corpusParsed.length, 13, "corpus must yield 13 raw parsed records before dedupe");
  const corpusAgg = magpie.aggregateMagpieUsage({ gatewayRecords: corpusParsed }, { tzOffsetMinutes: 0 });
  const corpusAcct = corpusAgg.accounts.default;
  assert.equal(corpusAcct.calls, 12, "A5 parity: calls must be 12");
  assert.equal(corpusAcct.failed_calls, 2, "A5 parity: failed_calls must be 2 (excluding recovered)");
  assert.equal(corpusAcct.recovered_calls, 1, "A5 parity: recovered_calls must be 1");
  assert.equal(corpusAcct.retried_calls, 1, "A5 parity: retried_calls must be 1");
  assert.equal(corpusAcct.input, 3000, "A5 parity: input tokens must be 3000");
  assert.equal(corpusAcct.output, 700, "A5 parity: output tokens must be 700");
  assert.equal(corpusAcct.cache_read, 500, "A5 parity: cache_read tokens must be 500");
  assert.equal(corpusAcct.cache_write, 100, "A5 parity: cache_write tokens must be 100");
  assert.equal(corpusAcct.daily_buckets.length, 1);
  assert.equal(corpusAcct.daily_buckets[0].failed_calls, 2);
  assert.equal(corpusAcct.daily_buckets[0].recovered_calls, 1);
  assert.equal(corpusAcct.daily_buckets[0].retried_calls, 1);

  // 9b. Retry window boundary (<= 600_000 ms vs 600_001 ms) and non-mutation of caller inputs
  const boundaryFailIn = magpie.parseUsageRow({
    t: "2026-10-15T11:00:00.000Z",
    agent: "claude",
    status: 429,
    err_type: "rate_limit",
    session: "sess-win-ok",
  });
  const boundaryOkIn = magpie.parseUsageRow({
    t: "2026-10-15T11:10:00.000Z",
    agent: "claude",
    served: "claude-sonnet-4-6",
    in: 100,
    out: 20,
    session: "sess-win-ok",
  });
  const boundaryFailOut = magpie.parseUsageRow({
    t: "2026-10-15T11:00:00.000Z",
    agent: "claude",
    status: 429,
    err_type: "rate_limit",
    session: "sess-win-miss",
  });
  const boundaryOkOut = magpie.parseUsageRow({
    t: "2026-10-15T11:10:00.001Z",
    agent: "claude",
    served: "claude-sonnet-4-6",
    in: 100,
    out: 20,
    session: "sess-win-miss",
  });

  // Pass newest-first to verify oldest-first ordering inside markRetries
  const boundaryInput = [boundaryOkIn, boundaryFailIn, boundaryOkOut, boundaryFailOut];
  const boundaryMarked = magpie.markRetries(boundaryInput);
  assert.equal(boundaryFailIn.recovered, false, "markRetries must not mutate caller input failure");
  assert.equal(boundaryOkIn.retried, false, "markRetries must not mutate caller input success");
  assert.equal(boundaryMarked[0].retried, true, "exact 600_000ms gap must mark success retried");
  assert.equal(boundaryMarked[1].recovered, true, "exact 600_000ms gap must mark failure recovered");
  assert.equal(boundaryMarked[2].retried, false, "600_001ms gap must NOT mark success retried");
  assert.equal(boundaryMarked[3].recovered, false, "600_001ms gap must NOT mark failure recovered");

  // 9c. Multi-failure latest-only recovery
  const multiFail1 = magpie.parseUsageRow({
    t: "2026-10-15T12:00:00.000Z",
    agent: "claude",
    status: 503,
    err_type: "upstream_unavailable",
    session: "sess-multi",
  });
  const multiFail2 = magpie.parseUsageRow({
    t: "2026-10-15T12:00:10.000Z",
    agent: "claude",
    status: 429,
    err_type: "rate_limit",
    session: "sess-multi",
  });
  const multiSuccess = magpie.parseUsageRow({
    t: "2026-10-15T12:00:20.000Z",
    agent: "claude",
    served: "claude-sonnet-4-6",
    in: 200,
    out: 50,
    session: "sess-multi",
  });
  const multiMarked = magpie.markRetries([multiFail1, multiFail2, multiSuccess]);
  assert.equal(multiMarked[0].recovered, false, "earlier failure must remain unrecovered");
  assert.equal(multiMarked[1].recovered, true, "latest failure before success must recover");
  assert.equal(multiMarked[2].retried, true, "success after failures must be marked retried");
  const multiAgg = magpie.aggregateMagpieUsage({
    localRecords: [multiFail1, multiFail2, multiSuccess],
  });
  assert.equal(multiAgg.accounts.default.calls, 3);
  assert.equal(multiAgg.accounts.default.failed_calls, 1, "earlier failure stays unrecovered");
  assert.equal(multiAgg.accounts.default.recovered_calls, 1, "only latest failure recovers");
  assert.equal(multiAgg.accounts.default.retried_calls, 1);
  const gatewayAttempts = magpie.aggregateMagpieUsage({
    gatewayRecords: [multiFail1, { ...multiFail2, error: multiFail1.error }, multiSuccess],
  }).accounts.default;
  assert.equal(gatewayAttempts.calls, 3);
  assert.equal(gatewayAttempts.failed_calls, 1);
  assert.equal(gatewayAttempts.recovered_calls, 1);
  assert.equal(gatewayAttempts.records[1].recovered, true);
  for (const session of ["gateway", "unknown", "session-unknown", ""]) {
    const anonymous = magpie.markRetries([{ ...multiFail1, session }, { ...multiSuccess, session }]);
    assert.equal(anonymous[0].recovered, false);
    assert.equal(anonymous[1].retried, false);
  }
  const separateAgents = magpie.markRetries([multiFail1, { ...multiSuccess, agent: "codex" }]);
  assert.equal(separateAgents[0].recovered, false);
  const namedKeys = magpie.aggregateMagpieUsage({
    gatewayRecords: [{ ...multiSuccess, account: "__proto__", model: "constructor" }],
  });
  assert.equal(namedKeys.accounts.__proto__.by_model.constructor.calls, 1);

  // 9d. Cross-account retry isolation & period-boundary retry classification
  const crossAcctFail = magpie.parseUsageRow({
    t: "2026-10-15T13:00:00.000Z",
    agent: "claude",
    status: 429,
    err_type: "rate_limit",
    session: "shared-retry-sess",
    account: "acct_retry_a",
  });
  const crossAcctSuccess = magpie.parseUsageRow({
    t: "2026-10-15T13:00:05.000Z",
    agent: "claude",
    served: "claude-sonnet-4-6",
    in: 150,
    out: 30,
    session: "shared-retry-sess",
    account: "acct_retry_b",
  });
  const crossAcctAgg = magpie.aggregateMagpieUsage({
    gatewayRecords: [crossAcctFail, crossAcctSuccess],
  });
  assert.equal(crossAcctAgg.accounts.acct_retry_a.failed_calls, 1);
  assert.equal(crossAcctAgg.accounts.acct_retry_a.recovered_calls, 0);
  assert.equal(crossAcctAgg.accounts.acct_retry_b.retried_calls, 0);
  const directCrossMarked = magpie.markRetries([crossAcctFail, crossAcctSuccess]);
  assert.equal(directCrossMarked[0].recovered, false, "direct markRetries must isolate accounts");
  assert.equal(directCrossMarked[1].retried, false, "direct markRetries must isolate accounts");

  // Retry spanning a `today` period boundary (failure at 23:59:55Z, success at 00:00:05Z next day)
  const periodBoundaryFail = magpie.parseUsageRow({
    t: "2026-10-15T23:59:55.000Z",
    agent: "claude",
    status: 503,
    err_type: "upstream_unavailable",
    session: "sess-midnight",
    account: "acct_boundary",
  });
  const periodBoundaryOk = magpie.parseUsageRow({
    t: "2026-10-16T00:00:05.000Z",
    agent: "claude",
    served: "claude-sonnet-4-6",
    in: 120,
    out: 40,
    session: "sess-midnight",
    account: "acct_boundary",
  });
  const periodBoundaryAgg = magpie.aggregateMagpieUsage(
    { gatewayRecords: [periodBoundaryFail, periodBoundaryOk] },
    { period: "today", nowMs: Date.parse("2026-10-16T01:00:00.000Z"), tzOffsetMinutes: 0 },
  );
  assert.equal(periodBoundaryAgg.accounts.acct_boundary.calls, 1);
  assert.equal(periodBoundaryAgg.accounts.acct_boundary.failed_calls, 0);
  assert.equal(
    periodBoundaryAgg.accounts.acct_boundary.retried_calls,
    1,
    "markRetries must run before sinceMs period filtering",
  );

  // 9e. Gateway-only survivor deduplication (default dedupeSurvivors=true vs false)
  const gwSurv1 = magpie.parseUsageRow({
    t: "2026-10-15T14:00:00.000Z",
    agent: "claude",
    served: "claude-sonnet-4-6",
    in: 800,
    out: 150,
    cache_read: 200,
    session: "gateway",
    account: "acct_surv",
  });
  const gwSurv2Within15s = magpie.parseUsageRow({
    t: "2026-10-15T14:00:05.000Z",
    agent: "claude",
    served: "claude-sonnet-4-6",
    in: 800,
    out: 150,
    cache_read: 200,
    session: "gateway",
    account: "acct_surv",
  });
  const gwSurv3Distinct = magpie.parseUsageRow({
    t: "2026-10-15T14:01:00.000Z",
    agent: "claude",
    served: "claude-sonnet-4-6",
    in: 800,
    out: 150,
    cache_read: 200,
    session: "gateway",
    account: "acct_surv",
  });
  const gwRealSess1 = magpie.parseUsageRow({
    t: "2026-10-15T14:00:00.000Z",
    agent: "claude",
    served: "claude-sonnet-4-6",
    in: 900,
    out: 160,
    cache_read: 0,
    session: "sess-real-surv",
    account: "acct_surv",
  });
  const gwRealSess2Later = magpie.parseUsageRow({
    t: "2026-10-15T14:05:00.000Z",
    agent: "claude",
    served: "claude-sonnet-4-6",
    in: 900,
    out: 160,
    cache_read: 0,
    session: "sess-real-surv",
    account: "acct_surv",
  });

  const survDeduped = magpie.dedupeCrossSourceRecords(
    [],
    [gwSurv1, gwSurv2Within15s, gwSurv3Distinct, gwRealSess1, gwRealSess2Later],
  );
  assert.equal(
    survDeduped.length,
    3,
    "gateway-only survivor dedupe must suppress within-15s and same-real-session duplicates",
  );
  assert.deepEqual(
    survDeduped.map((r) => r.t),
    [gwSurv1.t, gwSurv3Distinct.t, gwRealSess1.t],
  );

  const survDisabled = magpie.dedupeCrossSourceRecords(
    [],
    [gwSurv1, gwSurv2Within15s],
    { dedupeSurvivors: false },
  );
  assert.equal(survDisabled.length, 2, "dedupeSurvivors: false must preserve duplicate gateway rows");

  // 10. Contract-gated v1 boundary & read-only HTTP usage source loopback fixture tests
  const httpUsageModulePath = path.join(magpieDir, "http-usage-source.mjs");
  const adapterModulePath = path.join(magpieDir, "adapter.mjs");
  const readmePath = path.join(magpieDir, "README.md");
  assert.ok(fs.existsSync(httpUsageModulePath), "Missing plugins/magpie/http-usage-source.mjs");
  assert.ok(fs.existsSync(readmePath), "Missing plugins/magpie/README.md readiness checklist");
  const magpieRegEntry = registry.plugins.find((p) => p.id === "magpie");
  assert.ok(
    (magpieRegEntry?.files ?? []).some((f) => f.path === "http-usage-source.mjs"),
    "registry.json magpie entry must include http-usage-source.mjs",
  );

  const adapterMod = await import(pathToFileURL(adapterModulePath).href);
  const rpcHandlers = adapterMod.createRpcHandlers(adapterMod.loadMagpieConfig({}));
  assert.deepEqual(
    Array.from(rpcHandlers.keys()).sort(),
    ["agenthub/models", "agenthub/probe", "initialize"],
    "adapter.mjs must remain strictly registered on initialize, agenthub/probe, and agenthub/models",
  );

  const httpUsage = await import(pathToFileURL(httpUsageModulePath).href);
  const syntheticSecret = "sk-synthetic-magpie-usage-token-999";
  const observedRequests = [];
  let redirectTargetHits = 0;

  const server = http.createServer((req, res) => {
    const urlPath = req.url || "/";
    observedRequests.push({
      method: req.method,
      url: urlPath,
      authorization: req.headers.authorization || null,
      apiKey: req.headers["x-api-key"] || null,
    });

    if (urlPath === "/v1/diagnostics") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        rows: [{ t: 123, status: 500, err: "private-canary from upstream" }],
        quota: { reason: "private-canary from quota" },
      }));
      return;
    }
    if (urlPath === "/v1/usage") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          rows: [
            {
              t: "2026-10-15T15:00:00.000Z",
              agent: "claude",
              served: "cloud/claude-sonnet-4-6[1m]",
              in: 500,
              out: 100,
              cache_read: 250,
              cache_write: 50,
              session: "sess-http-1",
            },
          ],
        }),
      );
      return;
    }

    if (urlPath === "/v1/quota") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          account: "acct_http",
          provider: "anthropic",
          plan: "pro",
          limit: 1000,
          used: 200,
          reset_at: "2026-10-16T00:00:00Z",
          unit: "requests",
        }),
      );
      return;
    }

    if (urlPath === "/v1/usage-tainted-row") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          rows: [
            {
              t: "2026-10-15T15:00:00.000Z",
              served: "claude-sonnet-4-6",
              in: 100,
              out: 20,
              prompt: "forbidden-raw-prompt",
            },
          ],
        }),
      );
      return;
    }

    if (urlPath === "/v1/usage-tainted-envelope") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          rows: [],
          authorization: "Bearer leaked-secret",
        }),
      );
      return;
    }

    if (urlPath === "/v1/quota-tainted") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          account: "acct_http",
          limit: 100,
          api_key: "leaked-quota-secret",
        }),
      );
      return;
    }

    if (urlPath === "/v1/unauth") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `denied for ${syntheticSecret}` }));
      return;
    }

    if (urlPath === "/v1/forbidden") {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `forbidden for ${syntheticSecret}` }));
      return;
    }

    if (urlPath === "/v1/redirect") {
      res.writeHead(302, { Location: "/v1/redirect-target" });
      res.end();
      return;
    }

    if (urlPath === "/v1/redirect-target") {
      redirectTargetHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ rows: [] }));
      return;
    }

    if (urlPath === "/v1/slow") {
      setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ rows: [] }));
        }
      }, 300);
      return;
    }

    if (urlPath === "/v1/oversized") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ rows: [{ t: "2026-10-15T15:00:00.000Z", pad: "x".repeat(4096) }] }));
      return;
    }

    if (urlPath === "/v1/drop-before-headers") {
      req.socket.destroy();
      return;
    }

    if (urlPath === "/v1/drop-mid-body") {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "1024" });
      res.write('{"rows":[');
      req.socket.destroy();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseOrigin = `http://127.0.0.1:${port}`;

  try {
    // 10a. Healthy JSON usage + quota fetch with matching credentialOrigin
    const healthyRes = await httpUsage.readMagpieHttpUsageSource({
      usageUrl: `${baseOrigin}/v1/usage`,
      quotaUrl: `${baseOrigin}/v1/quota`,
      credentialOrigin: baseOrigin,
      authToken: syntheticSecret,
      account: "acct_http",
    });
    assert.equal(healthyRes.status, "ok");
    assert.equal(healthyRes.degraded, false);
    assert.equal(healthyRes.availability, "online");
    assert.equal(healthyRes.credentials_stripped, false);
    assert.equal(healthyRes.records.length, 1);
    assert.equal(healthyRes.records[0].model, "claude-sonnet-4-6");
    assert.equal(healthyRes.records[0].input, 500);
    assert.equal(healthyRes.records[0].retried, false);
    assert.equal(healthyRes.records[0].recovered, false);
    assert.equal(healthyRes.quota.status, "ok");
    assert.equal(healthyRes.quota.remaining, 800);
    const diagnostics = await httpUsage.readMagpieHttpUsageSource({ usageUrl: `${baseOrigin}/v1/diagnostics` });
    assert.equal(diagnostics.status, "ok");
    assert.equal(diagnostics.records[0].error, "http_error");
    assert.ok(!JSON.stringify(diagnostics).includes("private-canary"));
    assert.equal(observedRequests[0].method, "GET");
    assert.equal(observedRequests[0].authorization, `Bearer ${syntheticSecret}`);
    assert.equal(observedRequests[0].apiKey, syntheticSecret);

    // 10b. Forbidden-field rejection on row, envelope, and quota
    await assert.rejects(
      () => httpUsage.readMagpieHttpUsageSource({ usageUrl: `${baseOrigin}/v1/usage-tainted-row` }),
      (err) =>
        err instanceof magpie.SanitizationError &&
        err.forbiddenFields.some((field) => field === "prompt" || field.endsWith(".prompt")),
      "HTTP usage reader must reject forbidden fields inside rows",
    );
    await assert.rejects(
      () =>
        httpUsage.readMagpieHttpUsageSource({
          usageUrl: `${baseOrigin}/v1/usage-tainted-envelope`,
        }),
      (err) =>
        err instanceof magpie.SanitizationError && err.forbiddenFields.includes("authorization"),
      "HTTP usage reader must reject forbidden fields on top-level envelope",
    );
    await assert.rejects(
      () =>
        httpUsage.readMagpieHttpUsageSource({
          usageUrl: `${baseOrigin}/v1/usage`,
          quotaUrl: `${baseOrigin}/v1/quota-tainted`,
        }),
      (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes("api_key"),
      "HTTP usage reader must reject forbidden fields inside quota payload",
    );

    // 10c. HTTP 401 & 403 fail-closed degradation with zero secret/URL leakage
    const unauthRes = await httpUsage.readMagpieHttpUsageSource({
      usageUrl: `${baseOrigin}/v1/unauth`,
      credentialOrigin: baseOrigin,
      authToken: syntheticSecret,
      account: "acct_unauth",
    });
    assert.equal(unauthRes.status, "degraded");
    assert.equal(unauthRes.degraded, true);
    assert.equal(unauthRes.availability, "unknown");
    assert.equal(unauthRes.error_code, "HTTP_UNAUTHORIZED");
    assert.equal(unauthRes.reason, magpie.ALLOWED_SOURCE_ERROR_SUMMARIES.HTTP_UNAUTHORIZED);
    assert.deepEqual(unauthRes.records, []);
    assert.equal(unauthRes.quota.status, "degraded");
    assert.equal(
      JSON.stringify(unauthRes).includes(syntheticSecret) ||
        JSON.stringify(unauthRes).includes(baseOrigin),
      false,
      "degraded 401 response must not leak token or URL",
    );

    const forbiddenRes = await httpUsage.readMagpieHttpUsageSource({
      usageUrl: `${baseOrigin}/v1/forbidden`,
      credentialOrigin: baseOrigin,
      authToken: syntheticSecret,
      account: "acct_forbidden",
    });
    assert.equal(forbiddenRes.status, "degraded");
    assert.equal(forbiddenRes.error_code, "HTTP_FORBIDDEN");
    assert.equal(forbiddenRes.reason, magpie.ALLOWED_SOURCE_ERROR_SUMMARIES.HTTP_FORBIDDEN);
    assert.equal(JSON.stringify(forbiddenRes).includes(syntheticSecret), false);

    // 10d. Timeout degradation
    const timeoutRes = await httpUsage.readMagpieHttpUsageSource({
      usageUrl: `${baseOrigin}/v1/slow`,
      timeoutMs: 60,
      account: "acct_timeout",
    });
    assert.equal(timeoutRes.status, "degraded");
    assert.equal(timeoutRes.error_code, "ETIMEDOUT");
    assert.equal(timeoutRes.reason, magpie.ALLOWED_SOURCE_ERROR_SUMMARIES.ETIMEDOUT);

    // 10e. Redirect rejection (must never follow redirect target)
    const redirectRes = await httpUsage.readMagpieHttpUsageSource({
      usageUrl: `${baseOrigin}/v1/redirect`,
      account: "acct_redirect",
    });
    assert.equal(redirectRes.status, "degraded");
    assert.equal(redirectRes.error_code, "REDIRECT_REJECTED");
    assert.equal(redirectRes.reason, magpie.ALLOWED_SOURCE_ERROR_SUMMARIES.REDIRECT_REJECTED);
    assert.equal(redirectTargetHits, 0, "HTTP usage reader must never follow 3xx redirects");

    // 10f. Response byte cap enforcement
    const oversizedRes = await httpUsage.readMagpieHttpUsageSource({
      usageUrl: `${baseOrigin}/v1/oversized`,
      maxBodyBytes: 1024,
      account: "acct_oversized",
    });
    assert.equal(oversizedRes.status, "degraded");
    assert.equal(oversizedRes.error_code, "RESPONSE_TOO_LARGE");

    // 10g. Cross-origin credential stripping & invalid explicit credentialOrigin fail-closed
    const beforeCrossCount = observedRequests.length;
    const crossOriginRes = await httpUsage.readMagpieHttpUsageSource({
      usageUrl: `${baseOrigin}/v1/usage`,
      credentialOrigin: "http://127.0.0.1:1",
      authToken: syntheticSecret,
      account: "acct_cross_origin",
    });
    assert.equal(crossOriginRes.status, "ok");
    assert.equal(crossOriginRes.credentials_stripped, true);
    const crossReq = observedRequests[beforeCrossCount];
    assert.equal(crossReq.authorization, null, "cross-origin request must strip Authorization");
    assert.equal(crossReq.apiKey, null, "cross-origin request must strip x-api-key");

    const beforeInvalidCredCount = observedRequests.length;
    const configured = httpUsage.createReadOnlyHttpUsageReader({
      usageUrl: `${baseOrigin}/v1/usage`,
      credentialOrigin: "http://127.0.0.1:1",
      authToken: "fixture".repeat(3),
    });
    const redirected = await configured.read({ credentialOrigin: baseOrigin });
    assert.equal(redirected.error_code, "INVALID_SOURCE");
    assert.equal(observedRequests.length, beforeInvalidCredCount);
    const invalidCredOriginRes = await httpUsage.readMagpieHttpUsageSource({
      usageUrl: `${baseOrigin}/v1/usage`,
      credentialOrigin: "not-a-valid-origin",
      authToken: syntheticSecret,
      account: "acct_invalid_cred",
    });
    assert.equal(invalidCredOriginRes.status, "degraded");
    assert.equal(invalidCredOriginRes.error_code, "INVALID_SOURCE");
    assert.equal(
      observedRequests.length,
      beforeInvalidCredCount,
      "invalid explicit credentialOrigin must fail closed before issuing any HTTP request",
    );

    // 10h. Cleartext public WAN URL rejected before network I/O
    const insecureRes = await httpUsage.readMagpieHttpUsageSource({
      usageUrl: "http://example.com/v1/usage",
      account: "acct_insecure",
    });
    assert.equal(insecureRes.status, "degraded");
    assert.equal(insecureRes.error_code, "INVALID_SOURCE");

    // 10i. Local fake-server disconnect degradation (closed port, pre-header destroy, mid-body destroy)
    const closedServer = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    await new Promise((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
    const closedPort = closedServer.address().port;
    const closedOrigin = `http://127.0.0.1:${closedPort}`;
    await new Promise((resolve) => closedServer.close(resolve));

    const assertSanitizedDegradedDisconnect = (res, expectedCode, forbiddenPort, label) => {
      assert.equal(res.status, "degraded", `${label}: expected degraded status`);
      assert.equal(res.degraded, true, `${label}: expected degraded=true`);
      assert.equal(res.availability, "unknown", `${label}: expected unknown availability`);
      assert.equal(res.error_code, expectedCode, `${label}: expected error_code=${expectedCode}`);
      assert.equal(
        res.reason,
        magpie.ALLOWED_SOURCE_ERROR_SUMMARIES[expectedCode],
        `${label}: expected allowlisted reason`,
      );
      assert.deepEqual(res.records, []);
      assert.equal(res.quota.status, "degraded");
      assert.equal(res.quota.reason, magpie.ALLOWED_SOURCE_ERROR_SUMMARIES[expectedCode]);
      const serialized = JSON.stringify(res);
      assert.equal(serialized.includes("127.0.0.1"), false, `${label}: must not leak loopback IP`);
      assert.equal(serialized.includes(String(forbiddenPort)), false, `${label}: must not leak port`);
      assert.equal(serialized.includes(syntheticSecret), false, `${label}: must not leak secret`);
    };

    const connRefusedRes = await httpUsage.readMagpieHttpUsageSource({
      usageUrl: `${closedOrigin}/v1/usage`,
      credentialOrigin: closedOrigin,
      authToken: syntheticSecret,
      account: "acct_connrefused",
    });
    assertSanitizedDegradedDisconnect(
      connRefusedRes,
      "ECONNREFUSED",
      closedPort,
      "closed-port usage",
    );

    const preHeaderDropRes = await httpUsage.readMagpieHttpUsageSource({
      usageUrl: `${baseOrigin}/v1/drop-before-headers`,
      credentialOrigin: baseOrigin,
      authToken: syntheticSecret,
      account: "acct_drop_pre_header",
    });
    assertSanitizedDegradedDisconnect(
      preHeaderDropRes,
      "ECONNRESET",
      port,
      "pre-header drop usage",
    );

    const midBodyDropRes = await httpUsage.readMagpieHttpUsageSource({
      usageUrl: `${baseOrigin}/v1/drop-mid-body`,
      credentialOrigin: baseOrigin,
      authToken: syntheticSecret,
      account: "acct_drop_mid_body",
    });
    assertSanitizedDegradedDisconnect(
      midBodyDropRes,
      "ECONNRESET",
      port,
      "mid-body drop usage",
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // 11. Safe error-slug fallback & A5 host plugin usage serializers
  assert.equal(magpie.HOST_PLUGIN_USAGE_SCHEMA_VERSION, 1);

  const errSlugRow = magpie.parseUsageRow({
    t: "2026-10-15T10:09:00.000Z",
    agent: "codex",
    status: 503,
    err: "upstream_unavailable",
    in: 0,
    out: 0,
    session: "sess-err-1",
  });
  assert.equal(errSlugRow.error, "upstream_unavailable", "safe slug clean.err must be preserved");
  assert.equal(errSlugRow.retried, false, "parseUsageRow must still emit retried: false");
  assert.equal(errSlugRow.recovered, false, "parseUsageRow must still emit recovered: false");

  const errTypePrecedenceRow = magpie.parseUsageRow({
    t: "2026-10-15T10:08:00.000Z",
    agent: "claude-code",
    status: 429,
    err_type: "rate_limit",
    err: "upstream_unavailable",
    in: 0,
    out: 0,
    session: "sess-err-precedence",
  });
  assert.equal(errTypePrecedenceRow.error, "rate_limit", "valid err_type must take precedence over err");

  const errFallbackFromBadErrType = magpie.parseUsageRow({
    t: "2026-10-15T10:08:30.000Z",
    agent: "claude-code",
    status: 503,
    err_type: "Invalid Error Type",
    err: "upstream_unavailable",
    in: 0,
    out: 0,
    session: "sess-err-fallback",
  });
  assert.equal(
    errFallbackFromBadErrType.error,
    "upstream_unavailable",
    "invalid err_type must fall back to safe slug err",
  );

  const maxLenSlug = "a".repeat(48);
  const maxLenSlugRow = magpie.parseUsageRow({
    t: "2026-10-15T10:09:05.000Z",
    agent: "codex",
    status: 503,
    err: maxLenSlug,
    in: 0,
    out: 0,
  });
  assert.equal(maxLenSlugRow.error, maxLenSlug, "48-char safe slug must be accepted");

  for (const unsafeErr of [
    "private-canary from upstream",
    "UPSTREAM_UNAVAILABLE",
    " rate_limit",
    "rate_limit ",
    "rate limit",
    "a".repeat(49),
    "1starts_with_digit",
    "has-hyphen",
  ]) {
    const unsafeRow = magpie.parseUsageRow({
      t: "2026-10-15T10:09:10.000Z",
      agent: "codex",
      status: 503,
      err: unsafeErr,
      in: 0,
      out: 0,
    });
    assert.equal(
      unsafeRow.error,
      "http_error",
      `unsafe err "${unsafeErr}" must normalize to "http_error"`,
    );
  }

  const allowedA5Fields = new Set([
    "t",
    "asked",
    "account",
    "agent",
    "provider",
    "model",
    "session",
    "cwd",
    "input",
    "output",
    "cache_read",
    "cache_write",
    "duration_ms",
    "ttft_ms",
    "error",
    "cost",
    "cache_hit_ratio",
  ]);

  const syntheticA5Jsonl = [
    '{"t":"2026-10-15T10:00:00.000Z","agent":"claude","status":200,"served":"cloud/claude-sonnet-5[1m]","model":"ignored-model","req":"ignored-req","in":1000,"out":200,"cache_read":500,"cache_write":100,"ms":1500,"ttft_ms":250,"session":"sess-claude-1","provider":"Anthropic"}',
    '{"t":"2026-10-15T10:00:00.000Z","agent":"claude_code","status":200,"served":"cloud/claude-sonnet-5[1m]","in":1000,"out":200,"cache_read":500,"cache_write":100,"ms":1500,"ttft_ms":250,"session":"sess-claude-1","provider":"Anthropic"}',
    '{"t":"2026-10-15T10:01:00.000Z","agent":"claude-desktop","status":200,"model":"models/claude-opus-4-6[1M]","in":400,"out":100,"cache_read":0,"cache_write":0,"ms":900,"native_session":"sess-desktop-1","provider":"session-unknown"}',
    '{"t":"2026-10-15T10:02:00.000Z","agent":"codex","status":200,"req":"gpt-5","in":300,"out":50,"ms":400,"ttft_ms":80}',
    '{"t":"2026-10-15T10:03:00.000Z","agent":"gemini-cli","status":200,"served":"gemini-3.5-flash","in":250,"out":75,"session":"sess-gemini-1"}',
    '{"t":"2026-10-15T10:04:00.000Z","agent":"agy","status":200,"served":"gemini-3.5-pro","in":200,"out":60,"session":"sess-agy-1"}',
    '{"t":"2026-10-15T10:05:00.000Z","agent":"grok","status":200,"served":"grok-4","in":150,"out":40,"session":"sess-grok-1"}',
    '{"t":"2026-10-15T10:06:00.000Z","agent":"opencode","status":200,"served":"glm-5","in":120,"out":30,"session":"sess-zcode-1"}',
    '{"t":"2026-10-15T10:07:00.000Z","agent":"unknown-client","status":200,"served":"claude-haiku-4-5","in":80,"out":20,"session":"sess-fallback-1"}',
    '{"t":"2026-10-15T10:08:00.000Z","agent":"claude-code","status":429,"err_type":"rate_limit","err":"too many requests","served":"claude-sonnet-5","in":0,"out":0,"session":"sess-retry-1"}',
    '{"t":"2026-10-15T10:08:05.000Z","agent":"claude-code","status":200,"served":"claude-sonnet-5","in":500,"out":125,"ms":1100,"ttft_ms":180,"session":"sess-retry-1"}',
    '{"t":"2026-10-15T10:09:00.000Z","agent":"codex","status":503,"err":"upstream_unavailable","in":0,"out":0,"session":"sess-err-1"}',
    '{"t":"2026-10-15T10:10:00.000Z","agent":"gemini","status":500,"session":"sess-err-2"}',
    '{"t":"2026-10-15T10:11:00.000Z","agent":"claude","status":200,"served":"claude-sonnet-5","in":999,"out":999,"rejected":true,"session":"sess-rejected"}',
    '{"t":"2026-10-15T10:12:00.000Z","agent":"claude","status":200,"served":"claude-sonnet-5","in":999,"out":999,"handed_on":true,"session":"sess-handed-on"}',
  ].join("\n");

  const parsedA5Rows = magpie.parseUsageJsonl(syntheticA5Jsonl);
  assert.equal(parsedA5Rows.length, 13, "synthetic A5 JSONL must parse 13 rows");
  assert.equal(parsedA5Rows[11].error, "upstream_unavailable");
  assert.equal(parsedA5Rows[12].error, "http_error");

  const a5Batch = magpie.buildSanitizedPluginUsageBatch(parsedA5Rows);
  assert.equal(a5Batch.schema_version, 1);
  assert.equal(a5Batch.plugin_id, "magpie");
  assert.equal(a5Batch.records.length, 13);
  for (const rec of a5Batch.records) {
    assert.equal("retried" in rec, false, "A5 record must omit internal retried key");
    assert.equal("recovered" in rec, false, "A5 record must omit internal recovered key");
    assert.equal("cwd" in rec, false, "A5 record must omit cwd when absent");
    for (const key of Object.keys(rec)) {
      assert.ok(allowedA5Fields.has(key), `unexpected key "${key}" in A5 host record`);
    }
  }
  assert.equal(a5Batch.records[11].error, "upstream_unavailable");
  assert.equal(a5Batch.records[12].error, "http_error");

  const hostRecWithCwd = magpie.toHostPluginUsageRecord({
    ...parsedA5Rows[0],
    cwd: "  /workspace/demo  ",
    retried: true,
    recovered: true,
    extra_internal_field: "drop-me",
  });
  assert.equal(hostRecWithCwd.cwd, "/workspace/demo");
  assert.equal("retried" in hostRecWithCwd, false);
  assert.equal("recovered" in hostRecWithCwd, false);
  assert.equal("extra_internal_field" in hostRecWithCwd, false);

  const hostRecEmptyCwd = magpie.toHostPluginUsageRecord({
    ...parsedA5Rows[0],
    cwd: "   ",
  });
  assert.equal("cwd" in hostRecEmptyCwd, false, "empty/whitespace cwd must be omitted");

  assert.throws(
    () => magpie.toHostPluginUsageRecord({ ...parsedA5Rows[0], prompt: "secret-prompt" }),
    (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes("prompt"),
    "toHostPluginUsageRecord must reject forbidden fields",
  );
  assert.throws(
    () => magpie.toHostPluginUsageRecord({ ...parsedA5Rows[0], api_key: "sk-secret" }),
    (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes("api_key"),
    "toHostPluginUsageRecord must reject api_key",
  );
  for (const invalidRec of [null, undefined, "not-an-object", 42, []]) {
    assert.throws(
      () => magpie.toHostPluginUsageRecord(invalidRec),
      (err) => err instanceof magpie.SanitizationError,
      `toHostPluginUsageRecord must reject non-object input: ${String(invalidRec)}`,
    );
  }

  for (const invalidRecords of [null, undefined, "not-an-array", {}, 123]) {
    assert.throws(
      () => magpie.buildSanitizedPluginUsageBatch(invalidRecords),
      TypeError,
      `buildSanitizedPluginUsageBatch must reject non-array records: ${String(invalidRecords)}`,
    );
  }
  for (const invalidPluginId of ["other", "", null, 123, "Magpie"]) {
    assert.throws(
      () => magpie.buildSanitizedPluginUsageBatch(parsedA5Rows, { plugin_id: invalidPluginId }),
      RangeError,
      `buildSanitizedPluginUsageBatch must reject invalid plugin_id: ${String(invalidPluginId)}`,
    );
  }
  assert.equal(
    magpie.buildSanitizedPluginUsageBatch(parsedA5Rows, { plugin_id: "magpie" }).plugin_id,
    "magpie",
  );

  // 11b. A5 value-level text sanitization and timestamp/agent/non-error invariants
  assert.equal(magpie.MAX_META_FIELD_LEN, 256);
  assert.equal(magpie.MAX_CWD_FIELD_LEN, 1024);
  assert.equal(magpie.FORBIDDEN_VALUE_SUBSTRINGS.length, 16);

  const validA5Base = { ...parsedA5Rows[0] };

  // Forbidden secret substrings in account, provider, session, cwd (and mixed case)
  const secretSamples = [
    ["account", "acct-Bearer token123"],
    ["provider", "prov-SK-synthetic999"],
    ["session", "sess-ghp_synthetic123"],
    ["cwd", "/workspace/gho_synthetic123"],
    ["account", "github_pat_synthetic"],
    ["provider", "xoxb-synthetic"],
    ["session", "xoxp-synthetic"],
    ["cwd", "/tmp/-----BEGIN PRIVATE KEY-----"],
    ["account", "api_key=synthetic"],
    ["provider", "APIKEY=synthetic"],
    ["session", "Authorization: synthetic"],
    ["cwd", "/tmp/cookie:synthetic"],
    ["account", "password=synthetic"],
    ["provider", "SECRET=synthetic"],
    ["session", "access_token=synthetic"],
    ["cwd", "/tmp/refresh_token=synthetic"],
    ["agent", "sk-agent"],
    ["model", "claude-secret=1"],
  ];
  for (const [field, value] of secretSamples) {
    assert.throws(
      () => magpie.toHostPluginUsageRecord({ ...validA5Base, [field]: value }),
      (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes(field),
      `toHostPluginUsageRecord must reject forbidden secret substring in ${field}: ${value}`,
    );
  }
  assert.throws(
    () => magpie.buildSanitizedPluginUsageBatch([validA5Base, { ...validA5Base, session: "sk-batch-leak" }]),
    (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes("session"),
    "buildSanitizedPluginUsageBatch must reject batch containing a forbidden secret substring",
  );

  // Raw HTTP error prose falls back safely to "http_error", while slug-shaped error matching forbidden substring is rejected
  const normalizedProseErrRec = magpie.toHostPluginUsageRecord({
    ...validA5Base,
    model: "",
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    error: "Upstream failed: Bearer sk-synthetic\n",
  });
  assert.equal(
    normalizedProseErrRec.error,
    "http_error",
    "raw HTTP error message with unsafe text must normalize safely to 'http_error'",
  );
  assert.throws(
    () =>
      magpie.toHostPluginUsageRecord({
        ...validA5Base,
        model: "",
        input: 0,
        output: 0,
        cache_read: 0,
        cache_write: 0,
        error: "ghp_rate_limit",
      }),
    (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes("error"),
    "slug-shaped error containing forbidden secret substring must be rejected after normalization",
  );

  // Control characters (\n, \r, \0, DEL, C1) in metadata fields and cwd
  for (const [field, value] of [
    ["account", "acct\nline2"],
    ["provider", "anthropic\r"],
    ["session", "sess\0null"],
    ["cwd", "/workspace/dir\nnext"],
    ["cwd", "/workspace/dir\r"],
    ["cwd", "/workspace/dir\0"],
    ["agent", "claude\u007f"],
    ["model", "claude-sonnet-5\u0085"],
  ]) {
    assert.throws(
      () => magpie.toHostPluginUsageRecord({ ...validA5Base, [field]: value }),
      (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes(field),
      `toHostPluginUsageRecord must reject control character in ${field}`,
    );
  }

  // UTF-8 byte length limits: 256 bytes for metadata, 1024 bytes for cwd (ASCII & multi-byte UTF-8)
  const exact256Ascii = "a".repeat(256);
  const over256Ascii = "a".repeat(257);
  // 85 * 3 = 255 UTF-8 bytes (accepted), 86 * 3 = 258 UTF-8 bytes with .length === 86 (rejected)
  const under256MultiByte = "中".repeat(85);
  const over256MultiByte = "中".repeat(86);
  assert.equal(magpie.toHostPluginUsageRecord({ ...validA5Base, session: exact256Ascii }).session, exact256Ascii);
  assert.equal(
    magpie.toHostPluginUsageRecord({ ...validA5Base, account: under256MultiByte }).account,
    under256MultiByte,
  );
  for (const [field, value] of [
    ["account", over256Ascii],
    ["provider", over256Ascii],
    ["model", over256Ascii],
    ["session", over256Ascii],
    ["agent", over256Ascii],
    ["account", over256MultiByte],
    ["session", over256MultiByte],
  ]) {
    assert.throws(
      () => magpie.toHostPluginUsageRecord({ ...validA5Base, [field]: value }),
      (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes(field),
      `toHostPluginUsageRecord must reject >256 UTF-8 byte value in ${field}`,
    );
  }

  const exact1024Cwd = "/" + "p".repeat(1023);
  const over1024Cwd = "/" + "p".repeat(1024);
  // "/" (1 byte) + 341 * 3 = 1024 UTF-8 bytes (accepted); 342 * 3 = 1026 UTF-8 bytes with .length === 342 (rejected)
  const exact1024MultiByteCwd = "/" + "文".repeat(341);
  const over1024MultiByteCwd = "文".repeat(342);
  assert.equal(magpie.toHostPluginUsageRecord({ ...validA5Base, cwd: exact1024Cwd }).cwd, exact1024Cwd);
  assert.equal(
    magpie.toHostPluginUsageRecord({ ...validA5Base, cwd: exact1024MultiByteCwd }).cwd,
    exact1024MultiByteCwd,
  );
  for (const badCwd of [over1024Cwd, over1024MultiByteCwd]) {
    assert.throws(
      () => magpie.toHostPluginUsageRecord({ ...validA5Base, cwd: badCwd }),
      (err) => err instanceof magpie.SanitizationError && err.forbiddenFields.includes("cwd"),
      "toHostPluginUsageRecord must reject >1024 UTF-8 byte cwd",
    );
  }

  // Timestamp invariants: t > 0 and 0 <= asked <= t
  for (const badT of [0, -1, -1000, "1970-01-01T00:00:00.000Z"]) {
    assert.throws(
      () => magpie.toHostPluginUsageRecord({ ...validA5Base, t: badT }),
      RangeError,
      `toHostPluginUsageRecord must reject non-positive t: ${String(badT)}`,
    );
  }
  for (const nonFiniteT of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, undefined]) {
    assert.throws(
      () => magpie.toHostPluginUsageRecord({ ...validA5Base, t: nonFiniteT }),
      TypeError,
      `toHostPluginUsageRecord must reject non-finite/missing t: ${String(nonFiniteT)}`,
    );
  }
  assert.throws(
    () => magpie.toHostPluginUsageRecord({ ...validA5Base, asked: validA5Base.t + 1 }),
    RangeError,
    "toHostPluginUsageRecord must reject asked > t",
  );
  assert.throws(
    () => magpie.toHostPluginUsageRecord({ ...validA5Base, asked: -1 }),
    RangeError,
    "toHostPluginUsageRecord must reject asked < 0",
  );
  assert.throws(
    () => magpie.toHostPluginUsageRecord({ ...validA5Base, asked: Number.NaN }),
    RangeError,
    "toHostPluginUsageRecord must reject non-finite explicit asked",
  );
  assert.equal(magpie.toHostPluginUsageRecord({ ...validA5Base, asked: 0 }).asked, 0);
  assert.equal(magpie.toHostPluginUsageRecord({ ...validA5Base, asked: validA5Base.t }).asked, validA5Base.t);

  // Agent invariant: non-empty trimmed agent required
  for (const badAgent of ["", "   ", null, undefined, 123]) {
    assert.throws(
      () => magpie.toHostPluginUsageRecord({ ...validA5Base, agent: badAgent }),
      RangeError,
      `toHostPluginUsageRecord must reject empty/missing agent: ${String(badAgent)}`,
    );
  }

  // Non-error invariants: non-empty model and non-zero tokens required
  for (const emptyModel of ["", "   ", null, undefined]) {
    assert.throws(
      () => magpie.toHostPluginUsageRecord({ ...validA5Base, model: emptyModel, error: null }),
      RangeError,
      `toHostPluginUsageRecord must reject non-error record with empty model: ${String(emptyModel)}`,
    );
  }
  assert.throws(
    () =>
      magpie.toHostPluginUsageRecord({
        ...validA5Base,
        input: 0,
        output: 0,
        cache_read: 0,
        cache_write: 0,
        error: null,
      }),
    RangeError,
    "toHostPluginUsageRecord must reject non-error record with all-zero tokens",
  );

  // Error records with empty model and/or zero tokens remain accepted
  const errEmptyModelZeroTokens = magpie.toHostPluginUsageRecord({
    ...validA5Base,
    model: "",
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    error: "rate_limit",
  });
  assert.equal(errEmptyModelZeroTokens.error, "rate_limit");
  assert.equal(errEmptyModelZeroTokens.model, "");
  assert.equal(errEmptyModelZeroTokens.input, 0);

  const errWithModelZeroTokens = magpie.toHostPluginUsageRecord({
    ...validA5Base,
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    error: "upstream_unavailable",
  });
  assert.equal(errWithModelZeroTokens.error, "upstream_unavailable");

  const errEmptyModelWithTokens = magpie.toHostPluginUsageRecord({
    ...validA5Base,
    model: "",
    error: "timeout",
  });
  assert.equal(errEmptyModelWithTokens.error, "timeout");
  assert.equal(errEmptyModelWithTokens.model, "");

  console.log("PASS: magpie standalone usage module, A5 parity & read-only HTTP usage reader suite");
}
