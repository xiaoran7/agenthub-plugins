# AgentHub Plugins

Official ACP (Agent Client Protocol) plugin registry and runtime adapters for [AgentHub](https://github.com/xiaoran7/agenthub) (`>= 2.8.0`).

Use these coding-agent adapters with AgentHub's workstation runner to discover local sessions, start or resume supported agents, and read session history. For setup, start with the [AgentHub README](https://github.com/xiaoran7/agenthub#readme). The [registry manifest](registry.json) identifies the supported adapters and exact file digests.

AgentHub core natively supports 5 first-party agents (`antigravity`, `codex`, `claude_desktop`, `claude_code`, `deepseek_harness`). All additional coding agents and CLI adapters live in this external repository and are downloaded, SHA-256 verified, and managed authoritatively by `agenthub-runner` on the user's workstation.

## Included Plugins

| Plugin ID | Name | Session Prefix | Capabilities |
| --- | --- | --- | --- |
| `copilot_cli` | [GitHub Copilot CLI](plugins/copilot-cli) | `copilot_` | launch, approvals |
| `dsh_acp` | [DeepSeek Harness (DSH ACP)](plugins/dsh-acp) | `dshacp_` | discover, launch, resume, models, approvals |
| `zcode` | [ZCode](plugins/zcode) | `zcode_` | discover, launch, resume, models, history, approvals |
| `grok_build` | [xAI Grok Build](plugins/grok-build) | `grok_` | discover, launch, resume, models, history |
| `gemini_cli` | [Google Gemini CLI](plugins/gemini-cli) | `gemini_` | discover, launch, resume, models, history, approvals |
| `augment_code` | [Augment Code](plugins/augment-code) | `augment_` | discover, launch, resume, models, history, approvals |
| `openclaw` | [OpenClaw](plugins/openclaw) | `openclaw_` | discover, launch, resume, approvals |
| `qoder_cli` | [Qoder CLI](plugins/qoder-cli) | `qoder_` | discover, launch, resume, history, approvals |
| `pi_coding_agent` | [Pi Coding Agent](plugins/pi-coding-agent) | `pi_agent_` | discover, launch, resume, models, history |
| `ccs` | [CCS (Claude Code Switch)](plugins/ccs) | `ccs_` | discover, launch, resume |
| `magpie` | [Magpie Gateway](plugins/magpie) | — *(read-only gateway)* | models (read-only) |

### Pi Coding Agent (`pi_coding_agent`) Usage Notes

- **Upstream CLI**: Requires [earendil-works/pi](https://github.com/earendil-works/pi) (`pi` binary available on `PATH`, `~/.local/bin`, or `PI_BINARY`).
- **Live execution**: Runs persistent `pi --mode rpc` child processes with strict LF-only JSONL framing, v1.12.0 `prompt`/`agent_settled` retry and abort handling, and clean stdin-EOF shutdown.
- **Offline sessions & history**: Scans local JSONL v3 session trees under `~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<session-id>.jsonl` (respecting `PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR`) and reconstructs the active branch via `id`/`parentId` without spawning `pi`.
- **Models & approvals**: Lists models via RPC `get_available_models` (`--offline` / `PI_OFFLINE=1`) with local fallback to `~/.pi/agent/settings.json` and `models.json`. Declares `approvals: false` because built-in Pi tools execute without ACP permission prompts.

### Magpie Gateway (`magpie`) Notes

- **Read-only capabilities**: `category: "gateway"` with `models: true` and all session capabilities (`discover`, `launch`, `resume`, `history`, `approvals`) set to `false`. Supports `initialize`, `agenthub/probe`, and `agenthub/models`, and explicitly rejects `session/new`, `session/load`, and `session/prompt` with JSON-RPC `-32601`.
- **Endpoints & transport**: configured via `MAGPIE_BASE_URL` / `MAGPIE_ENDPOINT` (defaulting health to `<base>/health` and models to `<base>/v1/models`) or explicit `MAGPIE_HEALTH_URL` / `MAGPIE_MODELS_URL`. Sends `GET`-only requests over `https://` (or `http://` only for loopback, RFC1918 private LAN, link-local, or Tailnet hosts), rejects HTTP `3xx` redirects, enforces request timeout (default `1800ms`) and response size cap (default `512 KiB`), and fails closed without caching on HTTP `401`/`403`.
- **Credential scoping**: `MAGPIE_API_KEY` / `MAGPIE_AUTH_TOKEN` is sent (`Authorization: Bearer ...` and `x-api-key`) only when the request origin matches `MAGPIE_CREDENTIAL_ORIGIN`. When `MAGPIE_CREDENTIAL_ORIGIN` is omitted or empty, it inherits the `MAGPIE_BASE_URL` origin; requests to any other origin strip credentials automatically.
- **Configuration error behavior**: when `MAGPIE_ENABLED=false` or no endpoint is configured, `agenthub/probe` and `agenthub/models` return `disabled` or `not_configured` with zero outbound HTTP requests. When `MAGPIE_CREDENTIAL_ORIGIN` is explicitly set to an invalid non-empty value, it never falls back to the base origin: credentials are suppressed (`credentialOrigin: ""`) and RPCs fail closed with `code: "invalid_config"` and zero outbound HTTP requests.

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

```bash
node scripts/build-registry.mjs
node scripts/validate-plugins.mjs
```

`registry.json` lists each plugin's files with exact SHA-256 digests and byte lengths so `agenthub-runner` can download and verify every file atomically into `~/.agenthub/plugins/installed/<plugin_id>/`.