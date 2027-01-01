# AgentHub Plugins

Official ACP (Agent Client Protocol) plugin registry and runtime adapters for [AgentHub](https://github.com/xiaoran7/agenthub) (`>= 2.8.0`).

Use these coding-agent adapters with AgentHub's workstation runner to discover local sessions, start or resume supported agents, and read session history. For setup, start with the [AgentHub README](https://github.com/xiaoran7/agenthub#readme). The [registry manifest](registry.json) identifies the supported adapters and exact file digests.

AgentHub core natively supports 5 first-party agents (`antigravity`, `codex`, `claude_desktop`, `claude_code`, `deepseek_harness`). All additional coding agents and CLI adapters live in this external repository and are downloaded, SHA-256 verified, and managed authoritatively by `agenthub-runner` on the user's workstation.

## Included Plugins

| Plugin ID | Name | Category | Session Prefix | Capabilities |
| --- | --- | --- | --- | --- |
| `copilot_cli` | [GitHub Copilot CLI](plugins/copilot-cli) | `agent` | `copilot_` | launch, approvals |
| `dsh_acp` | [DeepSeek Harness (DSH ACP)](plugins/dsh-acp) | `agent` | `dshacp_` | discover, launch, resume, models, approvals |
| `zcode` | [ZCode](plugins/zcode) | `agent` | `zcode_` | discover, launch, resume, models, history, approvals |
| `grok_build` | [xAI Grok Build](plugins/grok-build) | `agent` | `grok_` | discover, launch, resume, models, history |
| `gemini_cli` | [Google Gemini CLI](plugins/gemini-cli) | `agent` | `gemini_` | discover, launch, resume, models, history, approvals |
| `augment_code` | [Augment Code](plugins/augment-code) | `agent` | `augment_` | discover, launch, resume, models, history, approvals |
| `openclaw` | [OpenClaw](plugins/openclaw) | `agent` | `openclaw_` | discover, launch, resume, approvals |
| `qoder_cli` | [Qoder CLI](plugins/qoder-cli) | `agent` | `qoder_` | discover, launch, resume, history, approvals |
| `ccs` | [CCS (Claude Code Switch)](plugins/ccs) | `agent` | `ccs_` | discover, launch, resume |
| `magpie` | [Magpie Gateway](plugins/magpie) | `gateway` | — *(read-only gateway)* | models (read-only) |
| `opencode` | [OpenCode](plugins/opencode) | `agent` | `opencode_` | discover, launch, resume, models, history, approvals |
| `ccusage` | [ccusage](plugins/ccusage) | `tool` | `ccusage_` | discover, history |
| `pi_coding_agent` | [Pi Coding Agent](plugins/pi-coding-agent) | `agent` | `pi_agent_` | discover, launch, resume, models, history |
| `kimi_cli` | [Moonshot Kimi CLI](plugins/kimi-cli) | `agent` | `kimi_` | launch, resume, approvals |
| `jetbrains_junie` | [JetBrains Junie](plugins/jetbrains-junie) | `agent` | `junie_` | launch, models, approvals |
| `hermes_agent` | [Nous Hermes Agent](plugins/hermes-agent) | `agent` | `hermes_` | discover, launch, resume, models, history, approvals |
| `cursor_cli` | [Cursor CLI](plugins/cursor-cli) | `agent` | `cursor_` | launch, resume, approvals |
| `goose` | [Goose Agent](plugins/goose) | `agent` | `goose_` | discover, launch, resume, models, history, approvals |
| `repomix` | [Repomix Context Preview](plugins/repomix) | `tool` | `repomix_` | discover, history |
| `mistral_vibe` | [Mistral Vibe](plugins/mistral-vibe) | `agent` | `vibe_` | discover, launch, resume, models, history, approvals |
| `cline_cli` | [Cline CLI](plugins/cline-cli) | `agent` | `cline_` | discover, launch, resume, models, history, approvals |
| `openhands` | [OpenHands CLI](plugins/openhands) | `agent` | `openhands_` | discover, launch, resume, models, history, approvals |
| `mcp_inspector` | [MCP Inspector](plugins/mcp-inspector) | `tool` | `mcpinsp_` | discover, history |
| `cc_switch` | [CC Switch Desktop](plugins/cc-switch) | `tool` | `ccswitch_` | discover, history |
| `kiro_cli` | [Kiro CLI](plugins/kiro-cli) | `agent` | `kiro_` | discover, launch, resume, models, history, approvals |
| `factory_droid` | [Factory Droid](plugins/factory-droid) | `agent` | `droid_` | launch, resume, models, approvals |
| `qwen_code` | [Qwen Code](plugins/qwen-code) | `agent` | `qwen_` | discover, launch, resume, models, history, approvals |
| `fast_agent` | [Fast Agent](plugins/fast-agent) | `agent` | `fastagent_` | discover, launch, resume, history, approvals |
| `gitleaks` | [Gitleaks Secret Scanner](plugins/gitleaks) | `tool` | `gitleaks_` | discover, history |
| `scc` | [SCC Code Metrics](plugins/scc) | `tool` | `scc_` | discover, history |
| `shellcheck` | [ShellCheck Script Linter](plugins/shellcheck) | `tool` | `shellcheck_` | discover, history |
| `actionlint` | [actionlint Workflow Linter](plugins/actionlint) | `tool` | `actionlint_` | discover, history |
| `hadolint` | [Hadolint Dockerfile Linter](plugins/hadolint) | `tool` | `hadolint_` | discover, history |
| `ruff` | [Ruff Python Linter](plugins/ruff) | `tool` | `ruff_` | discover, history |

> **actionlint (`actionlint`)**: Read-only `category: "tool"` plugin targeting upstream [`rhysd/actionlint`](https://github.com/rhysd/actionlint) `v1.7.12` with full (`actionlint_all_*`) and security (`actionlint_security_*`) views over bounded `.github/workflows/*.yml|*.yaml` files, `-shellcheck "" -pyflakes ""` sub-linter isolation, `snippet` omission, and secret redaction. See [plugins/actionlint/README.md](plugins/actionlint/README.md).

### Pi Coding Agent (`pi_coding_agent`) Usage Notes

- **Upstream CLI**: Requires [earendil-works/pi](https://github.com/earendil-works/pi) (`pi` binary available on `PATH`, `~/.local/bin`, or `PI_BINARY`).
- **Live execution**: Runs persistent `pi --mode rpc` child processes with strict LF-only JSONL framing, v1.12.0 `prompt`/`agent_settled` retry and abort handling, and clean stdin-EOF shutdown.
- **Offline sessions & history**: Scans local JSONL v3 session trees under `~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<session-id>.jsonl` (respecting `PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR`) and reconstructs the active branch via `id`/`parentId` without spawning `pi`.
- **Models & approvals**: Lists models via RPC `get_available_models` (`--offline` / `PI_OFFLINE=1`) with local fallback to `~/.pi/agent/settings.json` and `models.json`. Declares `approvals: false` because built-in Pi tools execute without ACP permission prompts.

> **JetBrains Junie**: Targets upstream JetBrains Junie CLI `4327.12` (`26.12.2`) via standalone stdio ACP (`junie --acp true`) without requiring a running JetBrains IDE. See [plugins/jetbrains-junie/README.md](plugins/jetbrains-junie/README.md) for binary discovery, Windows shim handling, trust boundaries, and model listing details.

> `qwen_code` targets upstream [`QwenLM/qwen-code`](https://github.com/QwenLM/qwen-code) `v0.32.0` (`qwen --acp`) with strict `~/.qwen` history isolation.

### Magpie Gateway (`magpie`) Notes

- **Read-only capabilities**: `category: "gateway"` with `models: true` and all session capabilities (`discover`, `launch`, `resume`, `history`, `approvals`) set to `false`. Supports `initialize`, `agenthub/probe`, and `agenthub/models`, and explicitly rejects `session/new`, `session/load`, and `session/prompt` with JSON-RPC `-32601`.
- **Endpoints & transport**: configured via `MAGPIE_BASE_URL` / `MAGPIE_ENDPOINT` (defaulting health to `<base>/health` and models to `<base>/v1/models`) or explicit `MAGPIE_HEALTH_URL` / `MAGPIE_MODELS_URL`. Sends `GET`-only requests over `https://` (or `http://` only for loopback, RFC1918 private LAN, link-local, or Tailnet hosts), rejects HTTP `3xx` redirects, enforces request timeout (default `1800ms`) and response size cap (default `512 KiB`), and fails closed without caching on HTTP `401`/`403`.
- **Credential scoping**: `MAGPIE_API_KEY` / `MAGPIE_AUTH_TOKEN` is sent (`Authorization: Bearer ...` and `x-api-key`) only when the request origin matches `MAGPIE_CREDENTIAL_ORIGIN`. When `MAGPIE_CREDENTIAL_ORIGIN` is omitted or empty, it inherits the `MAGPIE_BASE_URL` origin; requests to any other origin strip credentials automatically.
- **Configuration error behavior**: when `MAGPIE_ENABLED=false` or no endpoint is configured, `agenthub/probe` and `agenthub/models` return `disabled` or `not_configured` with zero outbound HTTP requests. When `MAGPIE_CREDENTIAL_ORIGIN` is explicitly set to an invalid non-empty value, it never falls back to the base origin: credentials are suppressed (`credentialOrigin: ""`) and RPCs fail closed with `code: "invalid_config"` and zero outbound HTTP requests.

> **OpenCode (`opencode`)**: Connects to upstream [`anomalyco/opencode`](https://github.com/anomalyco/opencode) via its native `opencode acp` stdio server. Supports `OPENCODE_BINARY` path overrides, `opencode_cli` alias routing, integer ACP `protocolVersion: 1` translation, ACP-backed session discovery/history/models, and bidirectional `once`/`always`/`reject` permission approvals.

### `ccusage` Utility Plugin

The `ccusage` plugin (`plugins/ccusage`) wraps upstream [`ccusage/ccusage`](https://github.com/ccusage/ccusage) (`ccusage@20.1.5`, MIT) as a read-only `category: "tool"` plugin:

- **Capabilities**: `discover: true`, `history: true`, `launch: false`, `resume: false`, `models: false`, `approvals: false`. Interactive chat methods (`session/new`, `session/load`, `session/prompt`) are explicitly rejected.
- **Static bounded views**: `agenthub/discover` returns four read-only report views (`ccusage_daily_7d`, `ccusage_weekly_4w`, `ccusage_monthly_3m`, `ccusage_sessions_10`) with `resumable: false` without spawning `ccusage`.
- **Offline & privacy-safe execution**: `agenthub/history` runs `ccusage daily|weekly|monthly --last <N> --json --offline` for date-windowed views and `ccusage session --json --offline` (sorted by most recent activity in UTC and capped at 10 rows) for sessions, with `DO_NOT_TRACK=1`, `CCUSAGE_TELEMETRY_DISABLED=1`, `LOG_LEVEL=0`, and `NO_COLOR=1`, caps stdout at 256 KiB, enforces a 4.5s timeout, supports `session/cancel`, and redacts local home directories, file paths, and raw session IDs.
- **Pricing & deduplication**: Wholly unpriced rows (`totalCost: null`, omitted `totalCost`, or `totalCost: 0` with all `modelBreakdowns` marked `missingPricing: true` or all row models listed in `totals.unpricedModels`) render as `N/A`. Partially unpriced rows—including single-model rows with `missingPricing: true` that still carry a known positive cost—preserve the known cost with `(partial)` (e.g., `$0.0125 (partial)`), estimated-tier rows (`estimatedPricing: true` or `totals.estimatedModels`) render with `(estimated)` (e.g., `$0.0042 (estimated)`), rows with both render `(partial, estimated)`, and explicit zero-cost rows without missing-pricing markers remain `$0.0000`. Totals surface partial/estimated states and emit sanitized footnotes listing unpriced or estimated models (derived from shown rows when bounded or deduplicated). Before limiting the report, duplicate rows are matched by period or session, project, models, pricing state, and metrics (including separate cache reads and writes) so priced, unpriced, and estimated rows with identical token counts never collapse together. Rows without a period or session identifier are kept, and identifiers/project paths used for comparison are not printed.
- **Environment overrides**: Set `CCUSAGE_BINARY` to point directly to a `ccusage` executable or `.cmd` shim when it is not on `PATH` or standard user binary directories. Set optional `CCUSAGE_TIMEZONE` (validated against `^[A-Za-z0-9_/+.-]{1,64}$`, rejecting leading `-` or shell metacharacters) to pass `--timezone <tz>` to `ccusage@20.1.5`.

> Note: Upstream `OpenHands-CLI` (`1.16.0`) is no longer actively maintained; see [`plugins/openhands/README.md`](plugins/openhands/README.md) for usage details, path-mapping configuration, and verified vs. untested scope.

### DeepSeek Harness (`dsh_acp`) Setup & Capability Gaps

`dsh_acp` targets upstream `@deepseek-ai/dsh` (`dsh-v0.4.0-rc.1`) and runs in an isolated ACP profile so your default `dsh` profile remains untouched:

```bash
npm install -g @deepseek-ai/dsh@0.4.0-rc.1
# Adapter spawns:
dsh --profile agenthub-acp --from-default-profile acp
```

Optional environment overrides: `DSH_BINARY` (executable or Windows `.cmd` shim path), `DSH_PROFILE` (default `agenthub-acp`), `DSH_PATCH` (`--patch <path>`), and `DSH_HOME` (state directory isolation).

| Capability | AgentHub ACP Expectation | `@deepseek-ai/dsh` `dsh-v0.4.0-rc.1` | `dsh_acp` Plugin Bridge |
| --- | --- | --- | --- |
| Session resume | `session/load` | Omitted; provides `session/resume` | Translates `session/load` -> `session/resume` with active-session check and absolute `cwd` validation |
| Session discovery | `agenthub/discover` | Paginated `session/list` | Paginates `session/list` and prefixes IDs with `dshacp_` |
| Model / effort | `agenthub/models` + `_meta.model` / `_meta.effort` | `configOptions` + `session/set_config_option` | Lists models and translates `_meta.model` / `_meta.effort` to `session/set_config_option` |
| Tool approvals | Enriched `toolCall` (`title`, `kind`, `rawInput`) | Minimal `toolCall.toolCallId`, one-shot `allow-once` / `reject-once` | Caches `tool_call` metadata to enrich prompts; enforces fail-closed one-shot handling |
| History replay | `agenthub/history` | Not exposed in `dsh-v0.4.0-rc.1` | Honestly declares `history: false` (no synthetic history) |

## Plugin Manifest v1 (`plugin.json`)

Each plugin directory under `plugins/<dir>/` contains:

- `plugin.json`: declarative manifest (`schema_version: 1`, `id`, `name`, `display_name`, `version`, `category`, `description`, `author`, `license`, `min_runner_version`, `session_prefix`, `icon`, `runtime`, `capabilities`, `aliases`).
- `adapter.mjs`: zero-dependency Node.js (>= 22) ESM JSON-RPC 2.0 stdio adapter speaking ACP + optional `agenthub/*` metadata methods.
- `icon.svg` / `icon.png`: vector or raster brand icon.

## ACP + AgentHub Metadata Protocol

Every plugin adapter speaks line-delimited JSON-RPC 2.0 over stdin/stdout:

- **Standard ACP methods**:
  - `initialize`
  - `session/new` (`cwd`, `mcpServers`, optional `_meta: { model, permissionMode }`)
  - `session/load` (`sessionId`, `cwd`, `mcpServers`)
  - `session/prompt` (`sessionId`, `prompt`, optional `_meta`)
  - `session/cancel` (`sessionId`)
  - `session/update` notifications (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `usage_update`)
  - `session/request_permission` (bidirectional request)
- **Optional AgentHub extensions**:
  - `agenthub/probe` -> `{ available, binary_path?, version?, error? }`
  - `agenthub/discover` -> `{ sessions: [...] }`
  - `agenthub/models` -> `{ models: [...] }`
  - `agenthub/history` (`{ sessionId, cwd? }`) -> `{ items: [...] }`

## Registry Generation & Validation

For local validation, use Node.js 24 or newer (the ZCode adapter and validation fixtures use `node:sqlite`).

Use `scripts/adapter-rpc-client.mjs` for stdio fixtures. `rpcRaw` returns the JSON-RPC envelope; `rpc` returns the result or throws. Each request has a 15-second default deadline. Use `writeBatch` for a prompt and immediate cancellation, and call `close()` in `finally` to signal EOF. The helper is for tests only.

```bash
node scripts/check-syntax.mjs
node scripts/check-hygiene.mjs
node scripts/test-adapter-contract.mjs --dir examples/minimal-acp
node scripts/check-plugin-manifests.mjs
node scripts/check-plugin-manifests.mjs --self-test
node scripts/validate-plugins.mjs
node scripts/build-registry.mjs
git diff --exit-code registry.json
```

`registry.json` lists each plugin's files with exact SHA-256 digests and byte lengths so `agenthub-runner` can download and verify every file atomically into `~/.agenthub/plugins/installed/<plugin_id>/`.

## Building & Testing a New Plugin

To build a third-party ACP adapter from scratch:

1. Start from the runnable minimal starter in [`examples/minimal-acp/`](examples/minimal-acp) (kept outside `plugins/` so it does not enter `registry.json`).
2. Follow [`CONTRIBUTING.md`](CONTRIBUTING.md) for the 3-step workflow, manifest v1 field reference, AgentHub Runner security/identifier rules, and capability-to-RPC compatibility matrix.
3. Verify your adapter locally against all four contract scenarios (happy path, missing CLI, cancellation, and Windows `.cmd` shim safety) with:

```bash
node scripts/test-adapter-contract.mjs --dir examples/minimal-acp
```
