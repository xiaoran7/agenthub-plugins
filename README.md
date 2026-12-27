# AgentHub Plugins

Official ACP (Agent Client Protocol) plugin registry and runtime adapters for [AgentHub](https://github.com/xiaoran7/agenthub) (`>= 2.8.0`).

Use these coding-agent adapters with AgentHub's workstation runner to discover local sessions, start or resume supported agents, and read session history. For setup, start with the [AgentHub README](https://github.com/xiaoran7/agenthub#readme). The [registry manifest](registry.json) identifies the supported adapters and exact file digests.

AgentHub core natively supports 5 first-party agents (`antigravity`, `codex`, `claude_desktop`, `claude_code`, `deepseek_harness`). All additional coding agents and CLI adapters live in this external repository and are downloaded, SHA-256 verified, and managed authoritatively by `agenthub-runner` on the user's workstation.

## Included Plugins

| Plugin ID | Name | Category | Session Prefix | Capabilities |
| --- | --- | --- | --- | --- |
| `dsh_acp` | [DeepSeek Harness (DSH ACP)](plugins/dsh-acp) | `agent` | `dshacp_` | discover, launch, resume, models, approvals |
| `zcode` | [ZCode](plugins/zcode) | `agent` | `zcode_` | discover, launch, resume, models, history, approvals |
| `grok_build` | [xAI Grok Build](plugins/grok-build) | `agent` | `grok_` | discover, launch, resume, models, history |
| `gemini_cli` | [Google Gemini CLI](plugins/gemini-cli) | `agent` | `gemini_` | discover, launch, resume, models, history, approvals |
| `ccusage` | [ccusage](plugins/ccusage) | `tool` | `ccusage_` | discover, history (read-only) |

### `ccusage` Utility Plugin

The `ccusage` plugin (`plugins/ccusage`) wraps upstream [`ccusage/ccusage`](https://github.com/ccusage/ccusage) (`ccusage@20.1.4`, MIT) as a read-only `category: "tool"` plugin:

- **Capabilities**: `discover: true`, `history: true`, `launch: false`, `resume: false`, `models: false`, `approvals: false`. Interactive chat methods (`session/new`, `session/load`, `session/prompt`) are explicitly rejected.
- **Static bounded views**: `agenthub/discover` returns four read-only report views (`ccusage_daily_7d`, `ccusage_weekly_4w`, `ccusage_monthly_3m`, `ccusage_sessions_10`) with `resumable: false` without spawning `ccusage`.
- **Offline & privacy-safe execution**: `agenthub/history` runs `ccusage daily|weekly|monthly --last <N> --json --offline` for date-windowed views and `ccusage session --json --offline` (sorted by most recent activity and capped at 10 rows) for sessions, with `DO_NOT_TRACK=1`, `CCUSAGE_TELEMETRY_DISABLED=1`, `LOG_LEVEL=0`, and `NO_COLOR=1`, caps stdout at 256 KiB, enforces a 4.5s timeout, supports `session/cancel`, and redacts local home directories, file paths, and raw session IDs.
- **Environment overrides**: Set `CCUSAGE_BINARY` to point directly to a `ccusage` executable or `.cmd` shim when it is not on `PATH` or standard user binary directories.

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