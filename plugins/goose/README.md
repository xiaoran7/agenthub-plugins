# Goose ACP Plugin (`goose`)

Official zero-dependency [Agent Client Protocol (ACP)](https://github.com/xiaoran7/agenthub-plugins) plugin for [Goose](https://github.com/aaif-goose/goose) (`v1.64.0` baseline).

## Upstream Baseline

- Upstream project: `aaif-goose/goose` `v1.64.0`
- Transport: native ACP over stdio via `goose acp` (or standalone `goose-acp`)
- Runtime: Node.js built-ins only (`node:child_process`, `node:fs`, `node:os`, `node:path`, `node:readline`, `node:url`), zero third-party dependencies

## Default External-Extension Policy

Upstream `goose acp` (`crates/goose/src/acp/server.rs`) loads user-configured external extensions and MCP servers by default when `_meta.enabledExtensions` is omitted from `session/new`.

To prevent unintended external extensions from starting automatically:

- On `session/new`, this adapter explicitly injects `_meta.enabledExtensions: []` and `mcpServers: []` by default.
- On `session/load`, this adapter explicitly passes `mcpServers: []`.
- To opt in to specific Goose extensions, set `GOOSE_ACP_ENABLED_EXTENSIONS` to a comma-separated list of extension names (for example `GOOSE_ACP_ENABLED_EXTENSIONS=developer,memory`).

## Environment Variables

| Variable | Description | Default |
| --- | --- | --- |
| `GOOSE_BINARY` | Explicit path to the `goose` or `goose-acp` executable (bypasses `PATH` search). | Auto-discovered (`goose`, `goose-acp` in `~/.local/bin`, `~/.cargo/bin`, `PATH`) |
| `GOOSE_ACP_ENABLED_EXTENSIONS` | Comma-separated opt-in list of Goose extensions passed in `_meta.enabledExtensions` on `session/new`. | Unset (`[]`, external extensions disabled) |
| `GOOSE_ACP_CANCEL_TIMEOUT_MS` | Fallback convergence timeout (ms, range `20..5000`) for settling an in-flight `session/prompt` after `session/cancel` if the child does not reply promptly. | `500` |
| `GOOSE_PROBE_TIMEOUT_MS` | Timeout (ms) for the `goose --version` probe executed by `agenthub/probe`. | `2500` |
| `GOOSE_ACP_REQUEST_TIMEOUT_MS` | Timeout (ms) for ACP control RPCs (`initialize`, `session/new`, `session/load`, `session/set_mode`, `session/set_config_option`). Metadata RPCs (`discover`, `history`, `models`) remain bounded by the 4500ms internal budget. | `30000` |
| `GOOSE_ACP_PROMPT_TIMEOUT_MS` | Timeout (ms) for an in-flight `session/prompt` turn before forwarding `session/cancel`, clearing pending state, and rejecting with a sanitized timeout error. | `600000` |
| `GOOSE_MODEL` | Optional fallback model identifier surfaced by `agenthub/models` if configured in the environment. | Unset |

## Supported Protocol Methods

- **ACP**:
  - `initialize` (accepts numeric `1` and string `"1.0"`; forwards integer `1` to `goose acp`)
  - `session/new` (returns `goose_`-prefixed `sessionId`, enforces `_meta.enabledExtensions: []` and `mcpServers: []` by default)
  - `session/load` (resumes session with `mcpServers: []`)
  - `session/prompt` (streams `session/update` notifications with `goose_`-prefixed `sessionId`)
  - `session/cancel` (cancels pending permission waiters immediately, forwards `session/cancel`, converges active turn to `stopReason: "cancelled"`, and clears busy state)
  - `session/set_mode`
  - `session/set_config_option`
  - Bidirectional `session/request_permission` (`allow_always`, `allow_once`, `reject_once`, `reject_always`)
- **AgentHub Metadata Extensions** (4.5s internal timeout within the 6s Runner budget, graceful fallback when Goose is absent):
  - `agenthub/probe`
  - `agenthub/discover` (backed by ACP `session/list`)
  - `agenthub/history` (backed by buffered ACP `session/load` replay)
  - `agenthub/models` (backed by ACP `configOptions` / `models`)

## Verification Status

### Verified (Automated, Isolated Fake-CLI & Unit Tests)

- Manifest v1 schema, unique `goose_` prefix, and `registry.json` SHA-256 / byte-length integrity
- Missing CLI probe (`available: false`) with explicit `GOOSE_BINARY` diagnostics (missing and directory overrides) and graceful metadata fallbacks (`discover`, `models`, `history`)
- Valid CLI probe (`--version`) and hardened probe failure diagnostics (non-executable `0644` `EACCES` on POSIX, non-zero exit, `SIGTERM`, and `GOOSE_PROBE_TIMEOUT_MS` timeout) without leaking raw `stderr`
- Sanitized child-process exit classification (`authentication error`, `process exit error`, spawn `EACCES`) from bounded 4 KiB `stderr` capture without leaking raw `stderr`
- Configurable control (`GOOSE_ACP_REQUEST_TIMEOUT_MS`, with hung `initialize` termination and clean respawn) and prompt (`GOOSE_ACP_PROMPT_TIMEOUT_MS`, with `session/cancel` forwarding, pending permission cleanup, and same-session recovery) timeouts
- `initialize` handling for both `1` and `"1.0"` while forwarding integer `1` to child `goose acp`
- `session/new` default `_meta.enabledExtensions: []` and `mcpServers: []` enforcement, plus `GOOSE_ACP_ENABLED_EXTENSIONS` opt-in
- Two-round streaming `session/prompt` with `goose_`-prefixed `session/update` events
- Bidirectional `session/request_permission` (both allow and reject outcomes across Goose's four options)
- Post-interrupt state convergence for `session/cancel` during streaming and during pending tool approval, each followed by a clean recovery turn
- `session/load` (`mcpServers: []`), `session/set_mode`, `session/set_config_option`
- `agenthub/discover`, `agenthub/models`, and `agenthub/history`
- Windows `.cmd` npm shim resolution and shell metacharacter guard via `resolveSpawnSpec`

### Untested

- Live `goose` / `goose-acp` `v1.64.0` binary execution against real LLM provider credentials
- Native Windows runtime execution (Windows `.cmd` shim resolution is unit-tested on Linux via `platform = "win32"`)
