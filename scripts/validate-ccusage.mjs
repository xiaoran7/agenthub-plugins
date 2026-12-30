import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { startAdapterSession } from "./adapter-rpc-client.mjs";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter }) {
  // 4. ccusage read-only utility plugin fake-CLI tests
  const ccEntry = registry.plugins.find((p) => p.id === "ccusage");
  assert.ok(ccEntry, "registry.json must contain ccusage plugin");
  assert.equal(ccEntry.category, "tool");
  assert.equal(ccEntry.session_prefix, "ccusage_");
  assert.deepEqual(ccEntry.capabilities, {
    discover: true,
    launch: false,
    resume: false,
    models: false,
    history: true,
    approvals: false,
  });

  const ccFakeDir = path.join(tmpHome, "fake-ccusage");
  fs.mkdirSync(ccFakeDir, { recursive: true });
  const ccLogPath = path.join(ccFakeDir, "invocations.jsonl");
  const ccPidPath = path.join(ccFakeDir, "slow.pid");
  const ccScriptPath = path.join(ccFakeDir, "fake-ccusage.mjs");
  fs.writeFileSync(
    ccScriptPath,
    `import fs from "node:fs";
const args = process.argv.slice(2);
const mode = process.env.FAKE_CCUSAGE_MODE || "ok";
const logPath = process.env.FAKE_CCUSAGE_LOG;
if (logPath) {
  fs.appendFileSync(logPath, JSON.stringify({
    args,
    env: {
      DO_NOT_TRACK: process.env.DO_NOT_TRACK,
      CCUSAGE_TELEMETRY_DISABLED: process.env.CCUSAGE_TELEMETRY_DISABLED,
      LOG_LEVEL: process.env.LOG_LEVEL,
      NO_COLOR: process.env.NO_COLOR,
    },
  }) + "\\n");
}
if (args.includes("--version")) {
  if (mode === "probe_exit_2") {
    process.stdout.write("stdout-secret-leak " + process.env.HOME + "/probe-stdout-secret\\n");
    process.stderr.write(
      "stderr-secret-leak " +
        process.env.HOME +
        "/probe-stderr-secret/config.json /data/probe-secret/file.log 550e8400-e29b-41d4-a716-446655440000\\n",
    );
    process.exit(2);
  } else if (mode === "probe_hang") {
    if (process.env.FAKE_CCUSAGE_PID) {
      fs.writeFileSync(process.env.FAKE_CCUSAGE_PID, String(process.pid));
    }
    process.stdout.write("hang-stdout-leak " + process.env.HOME + "/probe-hang-secret\\n");
    process.stderr.write("hang-stderr-leak /data/probe-hang-dir/err.log\\n");
    setTimeout(() => {
      process.stdout.write("20.1.4\\n");
      process.exit(0);
    }, 15000);
  } else {
    process.stdout.write("20.1.4\\n");
    process.exit(0);
  }
} else if (mode === "empty") {
  process.stdout.end(JSON.stringify({ daily: [], totals: { totalTokens: 0, totalCost: 0 } }));
} else if (mode === "large") {
  const big = "x".repeat(320 * 1024);
  process.stdout.end(JSON.stringify({ daily: [{ date: "2026-12-26", note: big }] }));
} else if (mode === "malformed") {
  process.stdout.end("{ not valid json [[[");
} else if (mode === "drift") {
  process.stdout.end(JSON.stringify({ unexpectedSchema: { foo: "bar" } }));
} else if (mode === "row_drift_no_metrics") {
  process.stdout.end(JSON.stringify({ daily: [{ unexpected: "new-schema" }] }));
} else if (mode === "row_drift_null_cost_only") {
  process.stdout.end(JSON.stringify({ daily: [{ period: "2026-12-26", totalCost: null }] }));
} else if (mode === "missing_pricing_all") {
  process.stdout.end(JSON.stringify({
    data: [
      { period: "2026-12-26", inputTokens: 1000, outputTokens: 200, totalTokens: 1200, totalCost: null, modelsUsed: ["custom-local-model"] },
      { period: "2026-12-25", inputTokens: 500, outputTokens: 300, totalTokens: 800, modelsUsed: ["unknown-model"] },
    ],
    totals: { inputTokens: 1500, outputTokens: 500, totalTokens: 2000, totalCost: null },
  }));
} else if (mode === "missing_pricing_mixed") {
  process.stdout.end(JSON.stringify({
    data: [
      { period: "2026-12-26", inputTokens: 1000, outputTokens: 200, totalTokens: 1200, totalCost: 0.05, modelsUsed: ["claude-sonnet-4"] },
      { period: "2026-12-25", inputTokens: 500, outputTokens: 300, totalTokens: 800, totalCost: null, modelsUsed: ["custom-local-model"] },
    ],
    totals: { inputTokens: 1500, outputTokens: 500, totalTokens: 2000, totalCost: null },
  }));
} else if (mode === "v20_1_5_unpriced_all") {
  process.stdout.end(JSON.stringify({
    data: [
      {
        period: "2026-12-26",
        inputTokens: 1000,
        outputTokens: 200,
        totalTokens: 1200,
        totalCost: 0.0,
        modelsUsed: ["custom-local-model"],
        modelBreakdowns: [
          { modelName: "custom-local-model", inputTokens: 1000, outputTokens: 200, cost: 0.0, missingPricing: true },
        ],
      },
      {
        period: "2026-12-25",
        inputTokens: 500,
        outputTokens: 300,
        totalTokens: 800,
        totalCost: 0.0,
        modelsUsed: ["fallback-unpriced-model"],
      },
    ],
    totals: {
      inputTokens: 1500,
      outputTokens: 500,
      totalTokens: 2000,
      totalCost: 0.0,
      unpricedModels: ["custom-local-model", "fallback-unpriced-model"],
    },
  }));
} else if (mode === "v20_1_5_partial_single_row") {
  process.stdout.end(JSON.stringify({
    data: [
      {
        period: "2026-12-26",
        inputTokens: 1000,
        outputTokens: 200,
        totalTokens: 1200,
        totalCost: 0.0125,
        modelsUsed: ["claude-sonnet-4", "custom-local-model"],
        modelBreakdowns: [
          { modelName: "claude-sonnet-4", inputTokens: 600, outputTokens: 100, cost: 0.0125 },
          { modelName: "custom-local-model", inputTokens: 400, outputTokens: 100, cost: 0.0, missingPricing: true },
        ],
      },
    ],
    totals: {
      inputTokens: 1000,
      outputTokens: 200,
      totalTokens: 1200,
      totalCost: 0.0125,
      unpricedModels: ["custom-local-model"],
    },
  }));
} else if (mode === "v20_1_5_single_model_mixed_known_cost") {
  process.stdout.end(JSON.stringify({
    data: [
      {
        period: "2026-12-26",
        inputTokens: 1000,
        outputTokens: 200,
        totalTokens: 1200,
        totalCost: 0.5,
        modelsUsed: ["model-x"],
        modelBreakdowns: [
          { modelName: "model-x", inputTokens: 1000, outputTokens: 200, cost: 0.5, missingPricing: true },
        ],
      },
      {
        period: "2026-12-25",
        inputTokens: 400,
        outputTokens: 100,
        totalTokens: 500,
        totalCost: 0.0,
        modelsUsed: ["model-x"],
        modelBreakdowns: [
          { modelName: "model-x", inputTokens: 400, outputTokens: 100, cost: 0.0, missingPricing: true },
        ],
      },
    ],
    totals: {
      inputTokens: 1400,
      outputTokens: 300,
      totalTokens: 1700,
      totalCost: 0.5,
      unpricedModels: ["model-x"],
    },
  }));
} else if (mode === "v20_1_5_single_model_known_cost_only") {
  process.stdout.end(JSON.stringify({
    data: [
      {
        period: "2026-12-26",
        inputTokens: 1000,
        outputTokens: 200,
        totalTokens: 1200,
        totalCost: 0.5,
        modelsUsed: ["model-x"],
        modelBreakdowns: [
          { modelName: "model-x", inputTokens: 1000, outputTokens: 200, cost: 0.5, missingPricing: true },
        ],
      },
    ],
    totals: {
      inputTokens: 1000,
      outputTokens: 200,
      totalTokens: 1200,
      totalCost: 0.5,
      unpricedModels: ["model-x"],
    },
  }));
} else if (mode === "v20_1_5_estimated") {
  process.stdout.end(JSON.stringify({
    data: [
      {
        period: "2026-12-26",
        inputTokens: 600,
        outputTokens: 150,
        totalTokens: 750,
        totalCost: 0.0042,
        modelsUsed: ["claude-opus-4-2026"],
        modelBreakdowns: [
          { modelName: "claude-opus-4-2026", inputTokens: 600, outputTokens: 150, cost: 0.0042, estimatedPricing: true },
        ],
      },
    ],
    totals: {
      inputTokens: 600,
      outputTokens: 150,
      totalTokens: 750,
      totalCost: 0.0042,
      estimatedModels: ["claude-opus-4-2026"],
    },
  }));
} else if (mode === "v20_1_5_missing_and_estimated") {
  process.stdout.end(JSON.stringify({
    data: [
      {
        period: "2026-12-26",
        inputTokens: 1200,
        outputTokens: 300,
        totalTokens: 1500,
        totalCost: 0.0125,
        modelsUsed: ["custom-local-model", "claude-opus-4-2026"],
        modelBreakdowns: [
          { modelName: "custom-local-model", inputTokens: 500, outputTokens: 100, cost: 0.0, missingPricing: true },
          { modelName: "claude-opus-4-2026", inputTokens: 700, outputTokens: 200, cost: 0.0125, estimatedPricing: true },
        ],
      },
    ],
    totals: {
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
      totalCost: 0.0125,
      unpricedModels: ["custom-local-model"],
      estimatedModels: ["claude-opus-4-2026"],
    },
  }));
} else if (mode === "v20_1_5_zero_cost_control") {
  process.stdout.end(JSON.stringify({
    data: [
      {
        period: "2026-12-26",
        inputTokens: 400,
        outputTokens: 100,
        totalTokens: 500,
        totalCost: 0.0,
        modelsUsed: ["free-tier-model"],
        modelBreakdowns: [
          { modelName: "free-tier-model", inputTokens: 400, outputTokens: 100, cost: 0.0 },
        ],
      },
    ],
    totals: { inputTokens: 400, outputTokens: 100, totalTokens: 500, totalCost: 0.0 },
  }));
} else if (mode === "v20_1_5_dedup_and_redaction") {
  const unpricedHomeModel = process.env.HOME + "/models/secret-local.gguf";
  const unpricedPathModel = "/Users/alice/models/550e8400-e29b-41d4-a716-446655440000.gguf";
  const estimatedUuidModel = "est-550e8400-e29b-41d4-a716-446655440000";
  const unpricedDupRow = {
    period: "2026-12-26",
    inputTokens: 500,
    outputTokens: 100,
    totalTokens: 600,
    totalCost: 0.0,
    modelsUsed: ["same-model"],
    modelBreakdowns: [{ modelName: "same-model", cost: 0.0, missingPricing: true }],
  };
  process.stdout.end(JSON.stringify({
    data: [
      {
        period: "2026-12-26",
        inputTokens: 500,
        outputTokens: 100,
        totalTokens: 600,
        totalCost: 0.0,
        modelsUsed: ["same-model"],
        modelBreakdowns: [{ modelName: "same-model", cost: 0.0 }],
      },
      unpricedDupRow,
      { ...unpricedDupRow, modelBreakdowns: [{ ...unpricedDupRow.modelBreakdowns[0] }] },
      {
        period: "2026-12-26",
        inputTokens: 500,
        outputTokens: 100,
        totalTokens: 600,
        totalCost: 0.0,
        modelsUsed: ["same-model"],
        modelBreakdowns: [{ modelName: "same-model", cost: 0.0, estimatedPricing: true }],
      },
      {
        period: "2026-12-25",
        inputTokens: 300,
        outputTokens: 100,
        totalTokens: 400,
        totalCost: 0.01,
        modelsUsed: [unpricedHomeModel, unpricedPathModel, estimatedUuidModel],
        modelBreakdowns: [
          { modelName: unpricedHomeModel, cost: 0.0, missingPricing: true },
          { modelName: unpricedPathModel, cost: 0.0, missingPricing: true },
          { modelName: estimatedUuidModel, cost: 0.01, estimatedPricing: true },
        ],
      },
    ],
    totals: {
      inputTokens: 9999,
      outputTokens: 9999,
      totalTokens: 19998,
      totalCost: 99.99,
      unpricedModels: ["decoy-totals-unpriced"],
      estimatedModels: ["decoy-totals-estimated"],
    },
  }));
} else if (mode === "v20_1_5_bounded_sessions") {
  const rows = [];
  for (let i = 1; i <= 10; i++) {
    const day = String(15 + i).padStart(2, "0");
    rows.push({
      period: "raw_secret_v20_bounded_" + i,
      metadata: { lastActivity: "2026-12-" + day + "T10:00:00Z" },
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      totalCost: 0.01,
      modelsUsed: ["claude-sonnet-4"],
      modelBreakdowns: [{ modelName: "claude-sonnet-4", cost: 0.01 }],
    });
  }
  rows.push({
    period: "raw_secret_v20_bounded_oldest",
    metadata: { lastActivity: "2026-12-01T10:00:00Z" },
    inputTokens: 200,
    outputTokens: 100,
    totalTokens: 300,
    totalCost: 0.005,
    modelsUsed: ["excluded-old-unpriced-model", "excluded-old-estimated-model"],
    modelBreakdowns: [
      { modelName: "excluded-old-unpriced-model", cost: 0.0, missingPricing: true },
      { modelName: "excluded-old-estimated-model", cost: 0.005, estimatedPricing: true },
    ],
  });
  process.stdout.end(JSON.stringify({
    data: rows,
    totals: {
      inputTokens: 1200,
      outputTokens: 600,
      totalTokens: 1800,
      totalCost: 0.105,
      unpricedModels: ["excluded-old-unpriced-model"],
      estimatedModels: ["excluded-old-estimated-model"],
    },
  }));
} else if (mode === "duplicate_daily") {
  process.stdout.end(JSON.stringify({
    data: [
      { period: "2026-12-26", inputTokens: 1000, outputTokens: 250, totalTokens: 1250, totalCost: 0.05, modelsUsed: ["claude-sonnet-4"] },
      { period: "2026-12-26", inputTokens: 1000, outputTokens: 250, totalTokens: 1250, totalCost: 0.05, modelsUsed: ["claude-sonnet-4"] },
      { period: "2026-12-25", inputTokens: 500, outputTokens: 100, totalTokens: 600, totalCost: 0.02, modelsUsed: ["gpt-5"] },
    ],
    totals: { inputTokens: 2500, outputTokens: 600, totalTokens: 3100, totalCost: 0.12 },
  }));
} else if (mode === "similar_rows") {
  const shared = { date: "2026-12-26", inputTokens: 100, cacheReadTokens: 10, projectPath: "private-alpha" };
  process.stdout.end(JSON.stringify({
    data: [
      shared,
      { ...shared, cacheReadTokens: 0, cacheCreationTokens: 10 },
      { ...shared, projectPath: "private-beta" },
      { inputTokens: 5 },
      { inputTokens: 5 },
    ],
  }));
} else if (mode === "duplicate_session") {
  process.stdout.end(JSON.stringify({
    data: [
      { period: "raw_secret_dup_session_abc", metadata: { lastActivity: "2026-12-26T12:00:00Z" }, inputTokens: 800, outputTokens: 200, totalTokens: 1000, totalCost: 0.04, modelsUsed: ["claude-sonnet-4"] },
      { period: "raw_secret_dup_session_abc", metadata: { lastActivity: "2026-12-26T12:00:00Z" }, inputTokens: 800, outputTokens: 200, totalTokens: 1000, totalCost: 0.04, modelsUsed: ["claude-sonnet-4"] },
      { period: "raw_secret_other_session_xyz", metadata: { lastActivity: "2026-12-26T12:00:00Z" }, inputTokens: 800, outputTokens: 200, totalTokens: 1000, totalCost: 0.04, modelsUsed: ["claude-sonnet-4"] },
    ],
    totals: { inputTokens: 2400, outputTokens: 600, totalTokens: 3000, totalCost: 0.12 },
  }));
} else if (mode === "duplicate_session_bounded") {
  const rows = [];
  for (let i = 1; i <= 11; i++) {
    const day = String(10 + i).padStart(2, "0");
    rows.push({
      period: "raw_secret_bounded_sess_" + i,
      metadata: { lastActivity: "2026-12-" + day + "T10:00:00Z" },
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      totalCost: 0.01,
      modelsUsed: ["claude-sonnet-4"],
    });
  }
  // Append 2 exact duplicates of the newest session (day 21)
  rows.push({ ...rows[10], metadata: { ...rows[10].metadata } });
  rows.push({ ...rows[10], metadata: { ...rows[10].metadata } });
  process.stdout.end(JSON.stringify({
    data: rows,
    totals: { inputTokens: 9999, outputTokens: 9999, totalTokens: 19998, totalCost: 99.99 },
  }));
} else if (mode === "timezone_sessions") {
  process.stdout.end(JSON.stringify({
    data: [
      { period: "raw_secret_tz_tokyo", metadata: { lastActivity: "2026-12-26T00:30:00+09:00" }, inputTokens: 100, outputTokens: 50, totalTokens: 150, totalCost: 0.01, modelsUsed: ["claude-sonnet-4"] },
      { period: "raw_secret_tz_la", metadata: { lastActivity: "2026-12-25T08:00:00-08:00" }, inputTokens: 200, outputTokens: 100, totalTokens: 300, totalCost: 0.02, modelsUsed: ["gpt-5"] },
    ],
    totals: { inputTokens: 300, outputTokens: 150, totalTokens: 450, totalCost: 0.03 },
  }));
} else if (mode === "non_disclosure") {
  process.stdout.end(JSON.stringify({
    prompt: "TOP_SECRET_PROMPT_LEAK",
    messages: [{ role: "user", content: "TOP_SECRET_MESSAGE_LEAK" }],
    transcript: "TOP_SECRET_TRANSCRIPT_LEAK",
    content: "TOP_SECRET_CONTENT_LEAK",
    data: [
      {
        period: "2026-12-26",
        inputTokens: 400,
        outputTokens: 100,
        totalTokens: 500,
        totalCost: 0.015,
        modelsUsed: ["claude-sonnet-4"],
        prompt: "ROW_SECRET_PROMPT_LEAK",
        messages: [{ role: "assistant", content: "ROW_SECRET_MESSAGE_LEAK" }],
        transcript: "ROW_SECRET_TRANSCRIPT_LEAK",
        content: "ROW_SECRET_CONTENT_LEAK",
        metadata: {
          prompt: "META_SECRET_PROMPT_LEAK",
          transcript: "META_SECRET_TRANSCRIPT_LEAK",
        },
      },
    ],
    totals: { inputTokens: 400, outputTokens: 100, totalTokens: 500, totalCost: 0.015 },
  }));
} else if (mode === "row_valid_zero") {
  process.stdout.end(JSON.stringify({
    daily: [
      { period: "2026-12-26", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, totalCost: 0 },
    ],
    totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, totalCost: 0 },
  }));
} else if (mode === "row_mixed_drift") {
  process.stdout.end(JSON.stringify({
    daily: [
      { period: "2026-12-26", inputTokens: 1200, outputTokens: 300, totalTokens: 1500, totalCost: 0.0425 },
      { unexpected: "new-schema" },
    ],
  }));
} else if (mode === "exit_error") {
  process.stderr.write(
    [
      "failed reading " + process.env.HOME + "/secret-home-dir/usage-ledger.jsonl",
      "also checked /data/secret-data-dir/session-dump.json",
      "and C:/secret-win-dir/nested/report.log",
      "for raw_secret_session_err_12345 550e8400-e29b-41d4-a716-446655440000 sess_secretToken999",
    ].join("\\n") + "\\n",
  );
  process.exit(1);
} else if (mode === "exit_error_unknown_opt") {
  process.stderr.write(
    "error: unknown option '--bad' while loading " + process.env.HOME + "/opt-secret/config.json\\n",
  );
  process.exit(1);
} else if (mode === "slow") {
  if (process.env.FAKE_CCUSAGE_PID) {
    fs.writeFileSync(process.env.FAKE_CCUSAGE_PID, String(process.pid));
  }
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ daily: [] }));
    process.exit(0);
  }, 15000);
} else {
  const sub = args[0];
  if (sub === "session" && args.includes("--last")) {
    process.stderr.write("error: unknown option '--last' for command 'session'\\n");
    process.exit(1);
  }
  if (mode === "v20_unified") {
    if (sub === "daily") {
      process.stdout.write(JSON.stringify({
        data: [
          { period: "2026-12-26", inputTokens: 1200, outputTokens: 300, cacheReadTokens: 100, cacheCreationTokens: 50, totalTokens: 1650, totalCost: 0.0425, modelsUsed: ["claude-sonnet-4"] },
        ],
        totals: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 100, cacheCreationTokens: 50, totalTokens: 1650, totalCost: 0.0425 },
      }));
    } else if (sub === "weekly") {
      process.stdout.write(JSON.stringify({
        data: [
          { period: "2026-W52", inputTokens: 5000, outputTokens: 1500, cacheReadTokens: 400, cacheCreationTokens: 100, totalTokens: 7000, totalCost: 0.185, modelsUsed: ["gpt-5"] },
        ],
        totals: { inputTokens: 5000, outputTokens: 1500, cacheReadTokens: 400, cacheCreationTokens: 100, totalTokens: 7000, totalCost: 0.185 },
      }));
    } else if (sub === "monthly") {
      process.stdout.write(JSON.stringify({
        data: [
          { period: "2026-12", inputTokens: 20000, outputTokens: 8000, cacheReadTokens: 2000, cacheCreationTokens: 500, totalTokens: 30500, totalCost: 1.25, modelsUsed: ["gemini-2.5-pro"] },
        ],
        totals: { inputTokens: 20000, outputTokens: 8000, cacheReadTokens: 2000, cacheCreationTokens: 500, totalTokens: 30500, totalCost: 1.25 },
      }));
    } else if (sub === "session") {
      // Returned in default cost-descending order; adapter must sort by metadata.lastActivity desc and cap at 10.
      const rows = [
        { period: "raw_secret_session_oldest_high_cost", metadata: { lastActivity: "2026-12-01T08:00:00Z", projectPath: "/Users/alice/secret-oldest" }, inputTokens: 9000, outputTokens: 3000, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 12000, totalCost: 9.99, modelsUsed: ["claude-opus-4"] },
        { period: "raw_secret_session_second_oldest", metadata: { lastActivity: "2026-12-02T09:00:00Z", projectPath: "/Users/alice/secret-second-oldest" }, inputTokens: 8000, outputTokens: 2000, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 10000, totalCost: 8.5, modelsUsed: ["claude-opus-4"] },
        { period: "raw_secret_session_mid_05", metadata: { lastActivity: "2026-12-15T10:00:00Z", projectPath: "/Users/alice/secret-p5" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 3.1, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_06", metadata: { lastActivity: "2026-12-16T10:00:00Z", projectPath: "/Users/alice/secret-p6" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 2.9, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_07", metadata: { lastActivity: "2026-12-17T10:00:00Z", projectPath: "/Users/alice/secret-p7" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 2.5, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_08", metadata: { lastActivity: "2026-12-18T10:00:00Z", projectPath: "/Users/alice/secret-p8" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 2.2, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_09", metadata: { lastActivity: "2026-12-19T10:00:00Z", projectPath: "/Users/alice/secret-p9" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 1.9, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_10", metadata: { lastActivity: "2026-12-20T10:00:00Z", projectPath: "/Users/alice/secret-p10" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 1.6, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_11", metadata: { lastActivity: "2026-12-21T10:00:00Z", projectPath: "/Users/alice/secret-p11" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 1.3, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_mid_12", metadata: { lastActivity: "2026-12-22T10:00:00Z", projectPath: "/Users/alice/secret-p12" }, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 600, totalCost: 1.0, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_second_newest", metadata: { lastActivity: "2026-12-25T12:00:00Z", projectPath: "/Users/alice/secret-second-newest" }, inputTokens: 700, outputTokens: 200, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 900, totalCost: 0.4, modelsUsed: ["claude-sonnet-4"] },
        { period: "raw_secret_session_newest_low_cost", metadata: { lastActivity: "2026-12-26T15:30:00Z", projectPath: "/Users/alice/secret-project" }, inputTokens: 900, outputTokens: 200, cacheReadTokens: 50, cacheCreationTokens: 0, totalTokens: 1150, totalCost: 0.05, modelsUsed: ["claude-sonnet-4", "550e8400-e29b-41d4-a716-446655440000"] },
      ];
      process.stdout.write(JSON.stringify({
        data: rows,
        totals: { inputTokens: 22600, outputTokens: 6200, cacheReadTokens: 50, cacheCreationTokens: 0, totalTokens: 28850, totalCost: 35.44 },
      }));
    } else {
      process.stderr.write("unknown subcommand " + process.env.HOME + "/secret\\n");
      process.exit(1);
    }
  } else if (sub === "daily") {
    process.stdout.write(JSON.stringify({
      daily: [
        { date: "2026-12-26", inputTokens: 1200, outputTokens: 300, cacheReadTokens: 100, cacheCreationTokens: 50, totalTokens: 1650, totalCost: 0.0425, modelsUsed: ["claude-sonnet-4"] },
      ],
      totals: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 100, cacheCreationTokens: 50, totalTokens: 1650, totalCost: 0.0425 },
    }));
  } else if (sub === "weekly") {
    process.stdout.write(JSON.stringify({
      weekly: [
        { week: "2026-W52", inputTokens: 5000, outputTokens: 1500, cacheReadTokens: 400, cacheCreationTokens: 100, totalTokens: 7000, totalCost: 0.185, modelsUsed: ["gpt-5"] },
      ],
      totals: { inputTokens: 5000, outputTokens: 1500, cacheReadTokens: 400, cacheCreationTokens: 100, totalTokens: 7000, totalCost: 0.185 },
    }));
  } else if (sub === "monthly") {
    process.stdout.write(JSON.stringify({
      monthly: [
        { month: "2026-12", inputTokens: 20000, outputTokens: 8000, cacheReadTokens: 2000, cacheCreationTokens: 500, totalTokens: 30500, totalCost: 1.25, modelsUsed: ["gemini-2.5-pro"] },
      ],
      totals: { inputTokens: 20000, outputTokens: 8000, cacheReadTokens: 2000, cacheCreationTokens: 500, totalTokens: 30500, totalCost: 1.25 },
    }));
  } else if (sub === "session") {
    process.stdout.write(JSON.stringify({
      sessions: [
        {
          sessionId: "raw_secret_session_987654321",
          projectPath: "/Users/alice/secret-project",
          lastActivity: "2026-12-26T10:00:00Z",
          inputTokens: 900,
          outputTokens: 200,
          cacheReadTokens: 50,
          cacheCreationTokens: 0,
          totalTokens: 1150,
          totalCost: 0.021,
          modelsUsed: ["claude-sonnet-4", "550e8400-e29b-41d4-a716-446655440000"],
        },
      ],
      totals: { inputTokens: 900, outputTokens: 200, cacheReadTokens: 50, cacheCreationTokens: 0, totalTokens: 1150, totalCost: 0.021 },
    }));
  } else {
    process.stderr.write("unknown subcommand " + process.env.HOME + "/secret\\n");
    process.exit(1);
  }
}
`,
  );

  const ccFakeBin =
    process.platform === "win32"
      ? path.join(ccFakeDir, "ccusage.cmd")
      : path.join(ccFakeDir, "ccusage");
  if (process.platform === "win32") {
    fs.writeFileSync(ccFakeBin, `@echo off\r\n"${process.execPath}" "${ccScriptPath}" %*\r\n`);
  } else {
    fs.writeFileSync(ccFakeBin, `#!/bin/sh\nexec "${process.execPath}" "${ccScriptPath}" "$@"\n`);
    fs.chmodSync(ccFakeBin, 0o755);
  }

  // 4a. Discover must NOT spawn ccusage
  const [ccInit, ccDisc] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_LOG: ccLogPath },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(ccInit.protocolVersion, "1.0");
  assert.equal(ccInit.capabilities.launch, false);
  assert.equal(ccInit.capabilities.resume, false);
  assert.equal(ccInit.capabilities.discover, true);
  assert.equal(ccInit.capabilities.history, true);
  assert.deepEqual(
    ccDisc.sessions.map((s) => s.id),
    ["ccusage_daily_7d", "ccusage_weekly_4w", "ccusage_monthly_3m", "ccusage_sessions_10"],
  );
  for (const view of ccDisc.sessions) {
    assert.equal(view.resumable, false, `Expected resumable=false for ${view.id}`);
  }
  assert.equal(fs.existsSync(ccLogPath), false, "agenthub/discover must not spawn ccusage");

  // 4b. Probe + daily/weekly/monthly/session JSON success + env/flag + redaction + invalid sessionId
  const [ccProbe, ccDaily, ccWeekly, ccMonthly, ccSessions, ccInvalidHist] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_LOG: ccLogPath },
    [
      ["agenthub/probe", {}],
      ["agenthub/history", { sessionId: "ccusage_daily_7d" }],
      ["agenthub/history", { sessionId: "ccusage_weekly_4w" }],
      ["agenthub/history", { sessionId: "ccusage_monthly_3m" }],
      ["agenthub/history", { sessionId: "ccusage_sessions_10" }],
      ["agenthub/history", { sessionId: "ccusage_../etc/passwd" }],
    ],
  );
  assert.equal(ccProbe.available, true);
  assert.equal(ccProbe.binary_path, ccFakeBin);
  assert.equal(ccProbe.version, "20.1.4");
  assert.equal(ccProbe.error, null);
  assert.match(ccDaily.items[0].text, /2026-12-26/);
  assert.match(ccDaily.items[0].text, /1,650/);
  assert.match(ccWeekly.items[0].text, /2026-W52/);
  assert.match(ccMonthly.items[0].text, /2026-12/);
  assert.match(ccSessions.items[0].text, /Session #1/);
  assert.ok(!ccSessions.items[0].text.includes("raw_secret_session_987654321"));
  assert.ok(!ccSessions.items[0].text.includes("/Users/alice/secret-project"));
  assert.ok(!ccSessions.items[0].text.includes("550e8400-e29b-41d4-a716-446655440000"));
  assert.ok(!ccSessions.items[0].text.includes(tmpHome));
  assert.deepEqual(ccInvalidHist.items, []);

  const invocations = fs
    .readFileSync(ccLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(invocations.length, 5); // probe + 4 valid views (invalid sessionId must not invoke CLI)
  for (const inv of invocations) {
    assert.equal(inv.env.DO_NOT_TRACK, "1");
    assert.equal(inv.env.CCUSAGE_TELEMETRY_DISABLED, "1");
    assert.equal(inv.env.LOG_LEVEL, "0");
    assert.equal(inv.env.NO_COLOR, "1");
  }
  assert.deepEqual(invocations[1].args, ["daily", "--last", "7", "--json", "--offline"]);
  assert.deepEqual(invocations[2].args, ["weekly", "--last", "4", "--json", "--offline"]);
  assert.deepEqual(invocations[3].args, ["monthly", "--last", "3", "--json", "--offline"]);
  assert.deepEqual(invocations[4].args, ["session", "--json", "--offline"]);

  // 4b2. ccusage v20.1.4 unified JSON contract (period + metadata.lastActivity) & session recent-activity sort/cap
  const [ccV20Daily, ccV20Weekly, ccV20Monthly, ccV20Sessions] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CCUSAGE_BINARY: ccFakeBin,
      FAKE_CCUSAGE_MODE: "v20_unified",
    },
    [
      ["agenthub/history", { sessionId: "ccusage_daily_7d" }],
      ["agenthub/history", { sessionId: "ccusage_weekly_4w" }],
      ["agenthub/history", { sessionId: "ccusage_monthly_3m" }],
      ["agenthub/history", { sessionId: "ccusage_sessions_10" }],
    ],
  );
  assert.match(ccV20Daily.items[0].text, /\| 2026-12-26 \|/);
  assert.ok(!ccV20Daily.items[0].text.includes("Row #1"), "Unified daily row must display period, not Row #1");
  assert.match(ccV20Weekly.items[0].text, /\| 2026-W52 \|/);
  assert.ok(!ccV20Weekly.items[0].text.includes("Row #1"), "Unified weekly row must display period, not Row #1");
  assert.match(ccV20Monthly.items[0].text, /\| 2026-12 \|/);
  assert.ok(!ccV20Monthly.items[0].text.includes("Row #1"), "Unified monthly row must display period, not Row #1");

  const v20SessText = ccV20Sessions.items[0].text;
  assert.match(v20SessText, /\| Session #1 \| 2026-12-26T15:30:00Z \|/);
  assert.match(v20SessText, /\| Session #2 \| 2026-12-25T12:00:00Z \|/);
  assert.match(v20SessText, /\| Session #10 \| 2026-12-15T10:00:00Z \|/);
  assert.ok(!v20SessText.includes("Session #11"), "Recent Sessions must be capped at 10 rows");
  assert.ok(!v20SessText.includes("2026-12-01T08:00:00Z"), "Oldest high-cost session must be excluded after recent-activity sort/cap");
  assert.ok(!v20SessText.includes("2026-12-02T09:00:00Z"), "Second-oldest session must be excluded after recent-activity sort/cap");
  assert.match(v20SessText, /Showing 10 of 12 rows/);
  assert.match(
    v20SessText,
    /\*\*Totals \(shown rows\)\*\*: 6,850 tokens \(in: 5,600, out: 1,200, cache: 50\) · \*\*Cost\*\*: \$16\.95/,
    "Recent Sessions (>10 rows with payload.totals) must aggregate Totals from the 10 shown rows",
  );
  assert.ok(
    !v20SessText.includes("28,850") && !v20SessText.includes("$35.44"),
    "Recent Sessions must not display full-history payload.totals when capped to 10 rows",
  );
  assert.ok(!v20SessText.includes("raw_secret_session_"), "Session IDs must remain anonymous");
  assert.ok(!v20SessText.includes("/Users/alice/secret"), "Session project paths must not leak");
  assert.ok(!v20SessText.includes("550e8400-e29b-41d4-a716-446655440000"), "UUIDs must be redacted");

  // 4c. Empty data, large output truncation, malformed JSON, schema drift
  const [ccEmpty] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "empty" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  assert.match(ccEmpty.items[0].text, /No local usage records/i);

  const [ccLarge] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "large" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  assert.match(ccLarge.items[0].text, /256 KiB|truncated/i);

  const [ccMalformed] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "malformed" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  assert.match(ccMalformed.items[0].text, /malformed JSON/i);

  const [ccDrift] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "drift" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  assert.match(ccDrift.items[0].text, /schema drift|Unexpected/i);

  // 4c1. Row-level schema drift regressions: no-metric rows, valid zero-usage rows, and mixed rows
  const [ccRowNoMetrics] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "row_drift_no_metrics" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const rowNoMetricsText = ccRowNoMetrics.items[0].text;
  assert.match(rowNoMetricsText, /schema drift/i, "Rows lacking parseable usage metrics must report schema drift");
  assert.match(rowNoMetricsText, /1 of 1 row\(s\) missing recognizable usage metrics/);
  assert.ok(!rowNoMetricsText.includes("Row #1"), "Drifted row must not render as Row #1");
  assert.ok(!rowNoMetricsText.includes("$0.0000"), "Drifted row must not render fake $0.0000 usage");

  const [ccRowValidZero] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "row_valid_zero" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const rowValidZeroText = ccRowValidZero.items[0].text;
  assert.ok(!/schema drift/i.test(rowValidZeroText), "Legitimate zero-usage row must not trigger schema drift");
  assert.match(rowValidZeroText, /\| 2026-12-26 \| 0 \| 0 \| 0 \| 0 \| \$0\.0000 \| - \|/);
  assert.match(
    rowValidZeroText,
    /\*\*Totals\*\*: 0 tokens \(in: 0, out: 0, cache: 0\) · \*\*Cost\*\*: \$0\.0000/,
  );

  const [ccRowMixed] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "row_mixed_drift" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const rowMixedText = ccRowMixed.items[0].text;
  assert.match(rowMixedText, /schema drift/i, "Mixed valid and no-metric rows must report schema drift");
  assert.match(rowMixedText, /1 of 2 row\(s\) missing recognizable usage metrics/);
  assert.ok(!rowMixedText.includes("Row #2"), "Mixed drifted row must not render as Row #2");
  assert.ok(!rowMixedText.includes("$0.0000"), "Mixed drifted row must not render fake $0.0000 usage");

  // 4c2. Non-zero exit failure branch must only return exit status + controlled category (never raw stderr/paths/IDs)
  const [ccExitErr] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "exit_error" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const exitErrText = ccExitErr.items[0].text;
  assert.match(exitErrText, /exited with status 1 \(command execution failed\)/);
  for (const forbidden of [
    tmpHome,
    "secret-home-dir",
    "usage-ledger.jsonl",
    "/data",
    "secret-data-dir",
    "session-dump.json",
    "C:/",
    "secret-win-dir",
    "report.log",
    "raw_secret_session_err_12345",
    "550e8400-e29b-41d4-a716-446655440000",
    "sess_secretToken999",
  ]) {
    assert.ok(
      !exitErrText.includes(forbidden),
      `Non-zero exit message must not leak "${forbidden}": ${exitErrText}`,
    );
  }

  const [ccExitOptErr] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CCUSAGE_BINARY: ccFakeBin,
      FAKE_CCUSAGE_MODE: "exit_error_unknown_opt",
    },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const exitOptText = ccExitOptErr.items[0].text;
  assert.match(exitOptText, /exited with status 1 \(unsupported CLI option or subcommand\)/);
  for (const forbidden of [tmpHome, "opt-secret", "config.json", "--bad"]) {
    assert.ok(
      !exitOptText.includes(forbidden),
      `Classified exit message must not leak "${forbidden}": ${exitOptText}`,
    );
  }

  // 4d. Missing binary, probe failure modes (exit 2 & hang timeout), & read-only method rejection
  const [ccProbeExit2] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "probe_exit_2" },
    [["agenthub/probe", {}]],
  );
  assert.equal(ccProbeExit2.available, false);
  assert.equal(ccProbeExit2.binary_path, null);
  assert.equal(ccProbeExit2.version, null);
  assert.match(ccProbeExit2.error || "", /exited with status 2 \(command execution failed\)/);
  for (const forbidden of [
    tmpHome,
    "stdout-secret-leak",
    "probe-stdout-secret",
    "stderr-secret-leak",
    "probe-stderr-secret",
    "config.json",
    "/data/probe-secret",
    "550e8400-e29b-41d4-a716-446655440000",
  ]) {
    assert.ok(
      !(ccProbeExit2.error || "").includes(forbidden),
      `Probe exit-2 error must not echo raw output "${forbidden}": ${ccProbeExit2.error}`,
    );
  }

  const probeHangPidPath = path.join(ccFakeDir, "probe-hang.pid");
  const probeHangStartMs = Date.now();
  const [ccProbeHang] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CCUSAGE_BINARY: ccFakeBin,
      FAKE_CCUSAGE_MODE: "probe_hang",
      FAKE_CCUSAGE_PID: probeHangPidPath,
    },
    [["agenthub/probe", {}]],
  );
  const probeHangElapsedMs = Date.now() - probeHangStartMs;
  assert.ok(probeHangElapsedMs < 5000, `Expected hanging probe to time out promptly, took ${probeHangElapsedMs}ms`);
  assert.equal(ccProbeHang.available, false);
  assert.equal(ccProbeHang.binary_path, null);
  assert.equal(ccProbeHang.version, null);
  assert.match(ccProbeHang.error || "", /timed out after 2500 ms/);
  for (const forbidden of [tmpHome, "hang-stdout-leak", "probe-hang-secret", "hang-stderr-leak", "/data/probe-hang-dir"]) {
    assert.ok(
      !(ccProbeHang.error || "").includes(forbidden),
      `Probe timeout error must not echo raw output "${forbidden}": ${ccProbeHang.error}`,
    );
  }
  if (fs.existsSync(probeHangPidPath)) {
    const hangPid = Number(fs.readFileSync(probeHangPidPath, "utf8").trim());
    let hangAlive = false;
    try {
      process.kill(hangPid, 0);
      hangAlive = true;
    } catch {
      hangAlive = false;
    }
    assert.equal(hangAlive, false, `Expected timed-out probe process ${hangPid} to exit`);
  }

  const ccMissingResps = await callAdapterRaw(
    path.join(rootDir, "plugins/ccusage"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CCUSAGE_BINARY: path.join(tmpHome, "does-not-exist-ccusage"),
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/history", { sessionId: "ccusage_daily_7d" }],
      ["session/new", { cwd: tmpHome }],
      ["session/load", { sessionId: "ccusage_daily_7d", cwd: tmpHome }],
      ["session/prompt", { sessionId: "ccusage_daily_7d", prompt: [{ text: "hi" }] }],
    ],
  );
  assert.equal(ccMissingResps[0].result?.available, false);
  assert.equal(ccMissingResps[0].result?.binary_path, null);
  assert.match(ccMissingResps[0].result?.error || "", /npm install -g ccusage/);
  assert.match(ccMissingResps[0].result?.error || "", /CCUSAGE_BINARY/);
  assert.match(ccMissingResps[1].result?.items?.[0]?.text || "", /not installed|could not be found/i);
  for (const idx of [2, 3, 4]) {
    assert.ok(ccMissingResps[idx].error, `Expected JSON-RPC error for read-only request index ${idx}`);
    assert.match(ccMissingResps[idx].error.message, /read-only/i);
  }

  // 4e. session/cancel on slow fake CLI
  {
    const ccPluginDir = path.join(rootDir, "plugins/ccusage");
    const ccSession = startAdapterSession(
      ccPluginDir,
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CCUSAGE_BINARY: ccFakeBin,
        FAKE_CCUSAGE_MODE: "slow",
        FAKE_CCUSAGE_PID: ccPidPath,
      },
      { args: ["adapter.mjs"] },
    );
    try {
      const startMs = Date.now();
      const histPromise = ccSession.rpcRaw("agenthub/history", { sessionId: "ccusage_daily_7d" });
      // Wait until the slow fake CLI has started (PID file written), then send session/cancel notification
      const waitDeadline = Date.now() + 2000;
      while (!fs.existsSync(ccPidPath) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(fs.existsSync(ccPidPath), "Expected slow fake CLI to write PID file before cancel");
      const slowPid = Number(fs.readFileSync(ccPidPath, "utf8").trim());
      assert.ok(Number.isInteger(slowPid) && slowPid > 0, "Expected valid slow fake CLI PID");
      ccSession.notify("session/cancel", { sessionId: "ccusage_daily_7d" });
      const cancelResp = await histPromise;
      const elapsedMs = Date.now() - startMs;
      assert.ok(elapsedMs < 3500, `Expected session/cancel to resolve promptly, took ${elapsedMs}ms`);
      assert.match(cancelResp.result?.items?.[0]?.text || "", /cancelled/i);
      let stillAlive = false;
      try {
        process.kill(slowPid, 0);
        stillAlive = true;
      } catch {
        stillAlive = false;
      }
      assert.equal(stillAlive, false, `Expected cancelled slow fake CLI process ${slowPid} to exit`);
    } finally {
      ccSession.close();
    }
  }
  // 4f. Missing-pricing, duplicate-record, timezone-boundary, and non-disclosure regressions
  const [ccNullCostOnly] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "row_drift_null_cost_only" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  assert.match(
    ccNullCostOnly.items[0].text,
    /schema drift/i,
    "Row with only totalCost: null and no token fields must still trigger schema-drift rejection",
  );

  const [ccMissingAll] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "missing_pricing_all" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const missingAllText = ccMissingAll.items[0].text;
  assert.match(missingAllText, /\| 2026-12-26 \| 1,000 \| 200 \| 0 \| 1,200 \| N\/A \| custom-local-model \|/);
  assert.match(missingAllText, /\| 2026-12-25 \| 500 \| 300 \| 0 \| 800 \| N\/A \| unknown-model \|/);
  assert.match(
    missingAllText,
    /\*\*Totals\*\*: 2,000 tokens \(in: 1,500, out: 500, cache: 0\) · \*\*Cost\*\*: N\/A/,
  );
  assert.ok(!missingAllText.includes("$0.0000"), "All-unpriced report must never render $0.0000");

  const [ccMissingMixed] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "missing_pricing_mixed" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const missingMixedText = ccMissingMixed.items[0].text;
  assert.match(missingMixedText, /\| 2026-12-26 \| 1,000 \| 200 \| 0 \| 1,200 \| \$0\.0500 \| claude-sonnet-4 \|/);
  assert.match(missingMixedText, /\| 2026-12-25 \| 500 \| 300 \| 0 \| 800 \| N\/A \| custom-local-model \|/);
  assert.match(
    missingMixedText,
    /\*\*Totals\*\*: 2,000 tokens \(in: 1,500, out: 500, cache: 0\) · \*\*Cost\*\*: \$0\.0500 \(partial, 1 unpriced row\)/,
  );

  // 4f2. ccusage v20.1.5 missingPricing & estimatedPricing flags
  const [ccV20UnpricedAll] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "v20_1_5_unpriced_all" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const v20UnpricedAllText = ccV20UnpricedAll.items[0].text;
  assert.match(v20UnpricedAllText, /\| 2026-12-26 \| 1,000 \| 200 \| 0 \| 1,200 \| N\/A \| custom-local-model \|/);
  assert.match(v20UnpricedAllText, /\| 2026-12-25 \| 500 \| 300 \| 0 \| 800 \| N\/A \| fallback-unpriced-model \|/);
  assert.match(
    v20UnpricedAllText,
    /\*\*Totals\*\*: 2,000 tokens \(in: 1,500, out: 500, cache: 0\) · \*\*Cost\*\*: N\/A/,
  );
  assert.match(v20UnpricedAllText, /_Unpriced models: custom-local-model, fallback-unpriced-model\._/);
  assert.ok(!v20UnpricedAllText.includes("$0.0000"), "ccusage v20.1.5 wholly unpriced rows must never render $0.0000");

  const [ccV20Partial] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "v20_1_5_partial_single_row" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const v20PartialText = ccV20Partial.items[0].text;
  assert.match(
    v20PartialText,
    /\| 2026-12-26 \| 1,000 \| 200 \| 0 \| 1,200 \| \$0\.0125 \(partial\) \| claude-sonnet-4, custom-local-model \|/,
  );
  assert.match(
    v20PartialText,
    /\*\*Totals\*\*: 1,200 tokens \(in: 1,000, out: 200, cache: 0\) · \*\*Cost\*\*: \$0\.0125 \(partial\)/,
  );
  assert.match(v20PartialText, /_Unpriced models: custom-local-model\._/);

  const [ccV20SingleModelKnownOnly] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "v20_1_5_single_model_known_cost_only" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const v20SingleModelKnownOnlyText = ccV20SingleModelKnownOnly.items[0].text;
  assert.match(
    v20SingleModelKnownOnlyText,
    /\| 2026-12-26 \| 1,000 \| 200 \| 0 \| 1,200 \| \$0\.5000 \(partial\) \| model-x \|/,
    "Single-model row with missingPricing: true and positive known cost must preserve cost as (partial)",
  );
  assert.match(
    v20SingleModelKnownOnlyText,
    /\*\*Totals\*\*: 1,200 tokens \(in: 1,000, out: 200, cache: 0\) · \*\*Cost\*\*: \$0\.5000 \(partial\)/,
    "Single-model totals with positive known cost and missingPricing: true must preserve known cost",
  );
  assert.match(v20SingleModelKnownOnlyText, /_Unpriced models: model-x\._/);
  assert.ok(
    !v20SingleModelKnownOnlyText.includes("N/A"),
    "Single-model row with positive known cost must not be downgraded to N/A",
  );

  const [ccV20SingleModelMixed] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "v20_1_5_single_model_mixed_known_cost" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const v20SingleModelMixedText = ccV20SingleModelMixed.items[0].text;
  assert.match(
    v20SingleModelMixedText,
    /\| 2026-12-26 \| 1,000 \| 200 \| 0 \| 1,200 \| \$0\.5000 \(partial\) \| model-x \|/,
  );
  assert.match(
    v20SingleModelMixedText,
    /\| 2026-12-25 \| 400 \| 100 \| 0 \| 500 \| N\/A \| model-x \|/,
  );
  assert.match(
    v20SingleModelMixedText,
    /\*\*Totals\*\*: 1,700 tokens \(in: 1,400, out: 300, cache: 0\) · \*\*Cost\*\*: \$0\.5000 \(partial, 1 unpriced row, 1 partial row\)/,
  );
  assert.match(v20SingleModelMixedText, /_Unpriced models: model-x\._/);

  const [ccV20Estimated] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "v20_1_5_estimated" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const v20EstimatedText = ccV20Estimated.items[0].text;
  assert.match(
    v20EstimatedText,
    /\| 2026-12-26 \| 600 \| 150 \| 0 \| 750 \| \$0\.0042 \(estimated\) \| claude-opus-4-2026 \|/,
  );
  assert.match(
    v20EstimatedText,
    /\*\*Totals\*\*: 750 tokens \(in: 600, out: 150, cache: 0\) · \*\*Cost\*\*: \$0\.0042 \(estimated\)/,
  );
  assert.match(v20EstimatedText, /_Estimated pricing models: claude-opus-4-2026\._/);

  const [ccV20Combined] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "v20_1_5_missing_and_estimated" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const v20CombinedText = ccV20Combined.items[0].text;
  assert.match(
    v20CombinedText,
    /\| 2026-12-26 \| 1,200 \| 300 \| 0 \| 1,500 \| \$0\.0125 \(partial, estimated\) \| custom-local-model, claude-opus-4-2026 \|/,
  );
  assert.match(
    v20CombinedText,
    /\*\*Totals\*\*: 1,500 tokens \(in: 1,200, out: 300, cache: 0\) · \*\*Cost\*\*: \$0\.0125 \(partial, estimated\)/,
  );
  assert.match(v20CombinedText, /_Unpriced models: custom-local-model\._/);
  assert.match(v20CombinedText, /_Estimated pricing models: claude-opus-4-2026\._/);

  const [ccV20ZeroControl] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "v20_1_5_zero_cost_control" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const v20ZeroControlText = ccV20ZeroControl.items[0].text;
  assert.match(v20ZeroControlText, /\| 2026-12-26 \| 400 \| 100 \| 0 \| 500 \| \$0\.0000 \| free-tier-model \|/);
  assert.match(
    v20ZeroControlText,
    /\*\*Totals\*\*: 500 tokens \(in: 400, out: 100, cache: 0\) · \*\*Cost\*\*: \$0\.0000$/,
    "Legitimate zero-cost control must keep plain $0.0000 without partial/estimated footnotes",
  );
  assert.ok(!v20ZeroControlText.includes("N/A"), "Legitimate zero-cost control must not render N/A");
  assert.ok(!v20ZeroControlText.includes("(partial)"), "Legitimate zero-cost control must not render (partial)");
  assert.ok(!v20ZeroControlText.includes("(estimated)"), "Legitimate zero-cost control must not render (estimated)");

  const [ccV20DedupRedact] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "v20_1_5_dedup_and_redaction" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const v20DedupRedactText = ccV20DedupRedact.items[0].text;
  assert.match(v20DedupRedactText, /\| 2026-12-26 \| 500 \| 100 \| 0 \| 600 \| \$0\.0000 \| same-model \|/);
  assert.match(v20DedupRedactText, /\| 2026-12-26 \| 500 \| 100 \| 0 \| 600 \| N\/A \| same-model \|/);
  assert.match(v20DedupRedactText, /\| 2026-12-26 \| 500 \| 100 \| 0 \| 600 \| \$0\.0000 \(estimated\) \| same-model \|/);
  assert.equal(
    (v20DedupRedactText.match(/\| 2026-12-26 \|/g) || []).length,
    3,
    "Priced, unpriced, and estimated rows with identical tokens must not collapse together, while exact unpriced duplicate must collapse",
  );
  assert.match(v20DedupRedactText, /\| 2026-12-25 \| 300 \| 100 \| 0 \| 400 \| \$0\.0100 \(partial, estimated\) \|/);
  assert.match(
    v20DedupRedactText,
    /\*\*Totals\*\*: 2,200 tokens \(in: 1,800, out: 400, cache: 0\) · \*\*Cost\*\*: \$0\.0100 \(partial, 1 unpriced row, 1 partial row, estimated\)/,
  );
  assert.match(v20DedupRedactText, /_Deduplicated 1 duplicate row\(s\)\._/);
  assert.match(v20DedupRedactText, /_Unpriced models: .*<redacted-path>.*<redacted-home>.*same-model\._|_Unpriced models: .*<redacted-home>.*<redacted-path>.*same-model\._/);
  assert.match(v20DedupRedactText, /_Estimated pricing models: est-<redacted-id>, same-model\._/);
  for (const forbidden of [
    tmpHome,
    "secret-local.gguf",
    "/Users/alice/models",
    "550e8400-e29b-41d4-a716-446655440000",
    "decoy-totals-unpriced",
    "decoy-totals-estimated",
    "$99.99",
  ]) {
    assert.ok(
      !v20DedupRedactText.includes(forbidden),
      `Deduplicated/redacted v20.1.5 report must not leak "${forbidden}": ${v20DedupRedactText}`,
    );
  }

  const [ccV20Bounded] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "v20_1_5_bounded_sessions" },
    [["agenthub/history", { sessionId: "ccusage_sessions_10" }]],
  );
  const v20BoundedText = ccV20Bounded.items[0].text;
  assert.match(
    v20BoundedText,
    /\*\*Totals \(shown rows\)\*\*: 1,500 tokens \(in: 1,000, out: 500, cache: 0\) · \*\*Cost\*\*: \$0\.1000\n/,
  );
  assert.match(v20BoundedText, /_Showing 10 of 11 rows \(output bounded\)\._/);
  assert.ok(!v20BoundedText.includes("excluded-old-unpriced-model"), "Bounded sessions must derive unpriced models from shown rows only");
  assert.ok(!v20BoundedText.includes("excluded-old-estimated-model"), "Bounded sessions must derive estimated models from shown rows only");

  const [ccDupDaily] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "duplicate_daily" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const dupDailyText = ccDupDaily.items[0].text;
  assert.equal(
    (dupDailyText.match(/\| 2026-12-26 \|/g) || []).length,
    1,
    "Identical daily rows must collapse to a single row",
  );
  assert.match(
    dupDailyText,
    /\*\*Totals\*\*: 1,850 tokens \(in: 1,500, out: 350, cache: 0\) · \*\*Cost\*\*: \$0\.0700/,
  );
  assert.ok(!dupDailyText.includes("3,100") && !dupDailyText.includes("$0.1200"), "Deduplicated totals must not use inflated payload.totals");
  assert.match(dupDailyText, /_Deduplicated 1 duplicate row\(s\)\._/);

  const [similar] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "similar_rows" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  assert.match(similar.items[0].text, /340 tokens \(in: 310, out: 0, cache: 30\)/);
  assert.doesNotMatch(similar.items[0].text, /Deduplicated|private-alpha|private-beta/);

  const [ccDupSession] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "duplicate_session" },
    [["agenthub/history", { sessionId: "ccusage_sessions_10" }]],
  );
  const dupSessText = ccDupSession.items[0].text;
  assert.match(dupSessText, /\| Session #1 \| 2026-12-26T12:00:00Z \|/);
  assert.match(dupSessText, /\| Session #2 \| 2026-12-26T12:00:00Z \|/);
  assert.ok(!dupSessText.includes("Session #3"), "Exact duplicate session row must collapse while distinct session ID stays");
  assert.match(
    dupSessText,
    /\*\*Totals\*\*: 2,000 tokens \(in: 1,600, out: 400, cache: 0\) · \*\*Cost\*\*: \$0\.0800/,
  );
  assert.match(dupSessText, /_Deduplicated 1 duplicate row\(s\)\._/);
  assert.ok(!dupSessText.includes("raw_secret_dup_session_abc"), "Deduplicated raw session ID must not leak");
  assert.ok(!dupSessText.includes("raw_secret_other_session_xyz"), "Distinct raw session ID must not leak");

  const [ccDupBounded] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "duplicate_session_bounded" },
    [["agenthub/history", { sessionId: "ccusage_sessions_10" }]],
  );
  const dupBoundedText = ccDupBounded.items[0].text;
  assert.match(
    dupBoundedText,
    /\*\*Totals \(shown rows\)\*\*: 1,500 tokens \(in: 1,000, out: 500, cache: 0\) · \*\*Cost\*\*: \$0\.1000/,
  );
  assert.match(dupBoundedText, /_Showing 10 of 11 rows \(output bounded\)\._/);
  assert.match(dupBoundedText, /_Deduplicated 2 duplicate row\(s\)\._/);
  assert.ok(!dupBoundedText.includes("raw_secret_bounded_sess_"), "Bounded session IDs must not leak");

  // Timezone-boundary sorting (+09:00 vs -08:00 across midnight rollover)
  const [ccTzSort] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "timezone_sessions" },
    [["agenthub/history", { sessionId: "ccusage_sessions_10" }]],
  );
  const tzSortText = ccTzSort.items[0].text;
  assert.match(tzSortText, /\| Session #1 \| 2026-12-25T08:00:00-08:00 \| 200 \| 100 \| 0 \| 300 \| \$0\.0200 \| gpt-5 \|/);
  assert.match(tzSortText, /\| Session #2 \| 2026-12-26T00:30:00\+09:00 \| 100 \| 50 \| 0 \| 150 \| \$0\.0100 \| claude-sonnet-4 \|/);
  assert.ok(!tzSortText.includes("raw_secret_tz_"), "Timezone session IDs must not leak");

  // Valid vs invalid CCUSAGE_TIMEZONE CLI pass-through
  const tzLogPath = path.join(ccFakeDir, "tz-invocations.jsonl");
  await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CCUSAGE_BINARY: ccFakeBin,
      FAKE_CCUSAGE_LOG: tzLogPath,
      CCUSAGE_TIMEZONE: "Asia/Shanghai",
    },
    [
      ["agenthub/history", { sessionId: "ccusage_daily_7d" }],
      ["agenthub/history", { sessionId: "ccusage_sessions_10" }],
    ],
  );
  for (const unsafeTz of ["--help", "-UTC", "Asia/Shanghai;rm -rf /", "UTC$(id)", "A".repeat(65)]) {
    await callAdapter(
      path.join(rootDir, "plugins/ccusage"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CCUSAGE_BINARY: ccFakeBin,
        FAKE_CCUSAGE_LOG: tzLogPath,
        CCUSAGE_TIMEZONE: unsafeTz,
      },
      [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
    );
  }
  const tzInvocations = fs
    .readFileSync(tzLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(tzInvocations.length, 7);
  assert.deepEqual(tzInvocations[0].args, ["daily", "--last", "7", "--timezone", "Asia/Shanghai", "--json", "--offline"]);
  assert.deepEqual(tzInvocations[1].args, ["session", "--timezone", "Asia/Shanghai", "--json", "--offline"]);
  for (let i = 2; i < tzInvocations.length; i++) {
    assert.deepEqual(
      tzInvocations[i].args,
      ["daily", "--last", "7", "--json", "--offline"],
      `Unsafe CCUSAGE_TIMEZONE at index ${i} must be ignored`,
    );
  }

  // Raw transcript / prompt non-disclosure
  const [ccNonDisclosure] = await callAdapter(
    path.join(rootDir, "plugins/ccusage"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CCUSAGE_BINARY: ccFakeBin, FAKE_CCUSAGE_MODE: "non_disclosure" },
    [["agenthub/history", { sessionId: "ccusage_daily_7d" }]],
  );
  const nonDisclosureText = ccNonDisclosure.items[0].text;
  assert.match(nonDisclosureText, /\| 2026-12-26 \| 400 \| 100 \| 0 \| 500 \| \$0\.0150 \| claude-sonnet-4 \|/);
  for (const secret of [
    "TOP_SECRET_PROMPT_LEAK",
    "TOP_SECRET_MESSAGE_LEAK",
    "TOP_SECRET_TRANSCRIPT_LEAK",
    "TOP_SECRET_CONTENT_LEAK",
    "ROW_SECRET_PROMPT_LEAK",
    "ROW_SECRET_MESSAGE_LEAK",
    "ROW_SECRET_TRANSCRIPT_LEAK",
    "ROW_SECRET_CONTENT_LEAK",
    "META_SECRET_PROMPT_LEAK",
    "META_SECRET_TRANSCRIPT_LEAK",
  ]) {
    assert.ok(
      !nonDisclosureText.includes(secret),
      `Rendered Markdown must never disclose raw field "${secret}"`,
    );
  }

  console.log("PASS: ccusage read-only utility plugin fixture test");
}
