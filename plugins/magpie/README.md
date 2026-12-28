# Magpie Gateway Plugin (`plugins/magpie`)

Official zero-dependency read-only ACP gateway plugin for Magpie (`schema_version: 1`, `category: "gateway"`).

## 1. Merged v1 Contract & Strict Runtime Boundary

This plugin strictly adheres to the merged AgentHub Runner v1 contract on `xiaoran7/agenthub` `main`:

- **Manifest (`plugin.json`)**: Declares ONLY the exact six v1 boolean keys in `capabilities`:
  - `discover: false`
  - `launch: false`
  - `resume: false`
  - `models: true`
  - `history: false`
  - `approvals: false`
  - Unknown capability keys are forbidden because AgentHub Runner's `PluginCapabilities` enforces `#[serde(deny_unknown_fields)]` (`crates/runner/src/plugins/types.rs`) and `scripts/registry-contract.mjs` validates the same six-key v1 schema.
- **ACP RPC Surface (`adapter.mjs`)**: `createRpcHandlers` registers ONLY:
  - `initialize`
  - `agenthub/probe`
  - `agenthub/models`
  - Session lifecycle methods (`session/new`, `session/load`, `session/prompt`) and all unknown methods return JSON-RPC `-32601`.
  - No speculative usage or quota RPC handler is wired in `adapter.mjs`.

## 2. Standalone Contract-Independent Usage Modules

The usage/quota data-plane modules live alongside `adapter.mjs` with zero third-party dependencies (Node 24+ built-ins only) and remain unwired from `adapter.mjs` until upstream A1 and A5 merge:

- `plugins/magpie/pricing.mjs`: Model normalization (`served -> model -> req`, stripping `cloud/`, `models/`, `[1m]`), tiered `cost_split` pricing, zero-rate `cache_write` preservation, and per-batch override price compilation.
- `plugins/magpie/usage.mjs`:
  - Strict allowlist sanitization (`sanitizeUsageRow`, `sanitizeQuotaPayload`, `assertSanitizedPayload`) rejecting raw prompts, headers, credentials, and secrets.
  - `markRetries(records, options)` pairs the latest failure with the next success for the same account, agent and real session within 10 minutes. Shared placeholders such as `gateway` cannot establish a retry. Summaries and daily buckets distinguish failed, recovered and retried calls. Duplicate successful gateway records are collapsed by default; separate failed attempts remain countable.
  - Local timezone day-rollover bucketing, multi-account isolation, explicit `unknown` quota states, and fail-soft degraded-state classification (`ALLOWED_SOURCE_ERROR_SUMMARIES`).
- `plugins/magpie/http-client.mjs`: Strictly read-only HTTP/HTTPS JSON client enforcing GET-only requests, HTTPS or loopback/private-LAN/Tailnet URL checks, 3xx redirect rejection, bounded timeouts, response byte caps, fail-closed HTTP 401/403 handling, and origin-scoped credential stripping.
- `plugins/magpie/http-usage-source.mjs`: Contract-independent read-only HTTP usage and quota reader (`createReadOnlyHttpUsageReader`, `readMagpieHttpUsageSource`) composing `createReadOnlyHttpClient` with `readMagpieUsageSource` so every fetched HTTP payload passes all transport guards, allowlist sanitization, and degraded-state error mapping without leaking raw error text or secrets.
  - Set `credentialOrigin` alongside `authToken`. Per-read overrides cannot redirect the configured token to a different origin; supply a separate token explicitly for another origin. The reader omits free-form quota reasons and usage error messages.

## 3. Upstream A1 & A5 Merge Gates (Out of Scope Until Merged Upstream)

Final host-to-plugin usage wiring in `adapter.mjs` and `plugin.json` is intentionally gated on four upstream prerequisites in `xiaoran7/agenthub`:

| Gate | Upstream Owner & Location | Current Status on `agenthub` `main` | Required Before Wiring `adapter.mjs` |
| --- | --- | --- | --- |
| **1. Host Capability Key** | **A1** — `crates/runner/src/plugins/types.rs` (`PluginCapabilities`) & `scripts/registry-contract.mjs` | Fixed 6 boolean keys with `#[serde(deny_unknown_fields)]` | Merge the exact capability key in Runner and `registry-contract.mjs` before adding it to `plugins/magpie/plugin.json`. |
| **2. ACP Extension Method Name** | **A1** — `packages/remote-core/src/acp.ts` (`ACP_EXTENSION_METHODS`) | Only `probe`, `discover`, `history`, `models`, `approval` | Merge the canonical `agenthub/*` usage/quota RPC method name in `acp.ts`. |
| **3. Request & Response Schema** | **A1 / A5** — Runner ACP contract & usage ledger types | Not yet defined on `main` | Freeze exact request params (account, period, timezone, cursor/window) and response envelope (records, summaries, quota, degraded state). |
| **4. `MagpieUsageSource::Plugin` Host Caller** | **A5** — `crates/runner/src/usage_ledger/collector_magpie.rs` & `crates/runner/src/plugins/runtime.rs` | `MagpieUsageSource::Plugin` disables built-in scanning; `runtime.rs` has no usage RPC caller | Merge the host-to-plugin ingestion caller in Runner so live plugin usage collection can be exercised end-to-end. |

## 4. Final Cutover Parity Checklist (Post-A1/A5 Follow-Up PR)

Once all four upstream gates above merge into `xiaoran7/agenthub`, the final cutover PR in `xiaoran7/agenthub-plugins` should:

- [ ] Add the merged capability key to `scripts/registry-contract.mjs` and `plugins/magpie/plugin.json` (and update `CAPABILITIES` in `plugins/magpie/adapter.mjs`).
- [ ] Register ONLY the merged ACP usage RPC method in `createRpcHandlers` (`plugins/magpie/adapter.mjs`), delegating to `readMagpieHttpUsageSource` / `readMagpieUsageSource` and `aggregateMagpieUsage`.
- [ ] Verify exact A5 parity against `SYNTHETIC_MAGPIE_USAGE_CORPUS` (`calls=12`, `failed_calls=2`, `recovered_calls=1`, `retried_calls=1`, `input=3000`, `output=700`, `cache_read=500`, `cache_write=100`).
- [ ] Verify all security invariants remain intact: read-only GET-only data plane, no redirects, bounded timeout & response size, origin-scoped credential stripping, fail-closed 401/403, allowlist sanitization, and zero secret/error-text leakage.
- [ ] Run full repository CI checks (`check-syntax`, `check-hygiene`, `check-plugin-manifests`, `validate-plugins`, `build-registry --check`).
