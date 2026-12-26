# AgentHub Plugins

Official ACP (Agent Client Protocol) plugin registry and runtime adapters for [AgentHub](https://github.com/xiaoran7/agenthub) (`>= 2.8.0`).

Use these coding-agent adapters with AgentHub's workstation runner to discover local sessions, start or resume supported agents, and read session history. For setup, start with the [AgentHub README](https://github.com/xiaoran7/agenthub#readme). The [registry manifest](registry.json) identifies the supported adapters and exact file digests.

AgentHub core natively supports 5 first-party agents (`antigravity`, `codex`, `claude_desktop`, `claude_code`, `deepseek_harness`). All additional coding agents and CLI adapters live in this external repository and are downloaded, SHA-256 verified, and managed authoritatively by `agenthub-runner` on the user's workstation.

## Included Plugins

| Plugin ID | Name | Session Prefix | Capabilities |
| --- | --- | --- | --- |
| `zcode` | [ZCode](plugins/zcode) | `zcode_` | discover, launch, resume, models, history, approvals |
| `grok_build` | [xAI Grok Build](plugins/grok-build) | `grok_` | discover, launch, resume, models, history |
| `gemini_cli` | [Google Gemini CLI](plugins/gemini-cli) | `gemini_` | discover, launch, resume, models, history, approvals |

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
node scripts/check-syntax.mjs
node scripts/check-hygiene.mjs
node scripts/test-adapter-contract.mjs --dir examples/minimal-acp
node scripts/build-registry.mjs
node scripts/validate-plugins.mjs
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
