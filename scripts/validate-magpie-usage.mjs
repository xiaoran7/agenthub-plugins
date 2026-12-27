import assert from "node:assert/strict";
import fs from "node:fs";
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

  console.log("PASS: magpie standalone usage module & 8-rule synthetic parity suite");
}
