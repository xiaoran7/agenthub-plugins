# Fast Agent ACP Plugin (`fast_agent`)

Official zero-dependency [Agent Client Protocol (ACP)](https://github.com/xiaoran7/agenthub-plugins) plugin for [Fast Agent](https://github.com/evalstate/fast-agent) (`v0.11.0` baseline).

## Upstream Baseline

- Upstream project: `evalstate/fast-agent` (`v0.11.0`, Apache-2.0)
- Transport: native ACP over stdio via `fast-agent-acp` (preferred) or `fast-agent serve --transport acp`
- Runtime: Node.js 24+ built-ins only (`node:child_process`, `node:fs`, `node:os`, `node:path`, `node:readline`, `node:url`), zero third-party dependencies

## Binary Discovery & Environment Overrides

The adapter resolves the Fast Agent executable in the following priority order:

1. `FAST_AGENT_ACP_BINARY`: explicit path to a `fast-agent-acp` executable (or Windows `.cmd`/`.bat`/`.exe` shim). Fails closed with a diagnostic if set to a nonexistent file.
2. `FAST_AGENT_BINARY`: explicit path to a `fast-agent` (or `fast-agent-acp`) executable. Launches `serve --transport acp` unless the basename is `fast-agent-acp`. Fails closed if set to a nonexistent file.
3. Automatic lookup on `PATH`, `~/.local/bin`, `~/.cargo/bin`, and `%USERPROFILE%\AppData\Roaming\npm`, preferring `fast-agent-acp` over `fast-agent`.

| Variable | Description | Default |
| --- | --- | --- |
| `FAST_AGENT_ACP_BINARY` | Explicit path to the `fast-agent-acp` binary or shim. | Unset |
| `FAST_AGENT_BINARY` | Explicit path to the `fast-agent` binary or shim. | Unset |
| `FAST_AGENT_PROBE_TIMEOUT_MS` | Timeout (ms, positive integer) for `agenthub/probe` (`--version`) execution. | `2500` |
| `FAST_AGENT_REQUEST_TIMEOUT_MS` | Timeout (ms, positive integer) for ACP control RPC requests (`initialize`, `session/new`, `session/load`, `session/resume`, `session/set_mode`). | `30000` |
| `FAST_AGENT_PROMPT_TIMEOUT_MS` | Timeout (ms, positive integer) for `session/prompt` execution. | `600000` |
| `FAST_AGENT_METADATA_TIMEOUT_MS` | Timeout (ms, range `200..5500`) for `agenthub/discover` and `agenthub/history` RPC calls. | `4500` |
| `FAST_AGENT_CANCEL_TIMEOUT_MS` | Fallback convergence timeout (ms, range `20..5000`) for settling an in-flight `session/prompt` after `session/cancel`. | `500` |

## Tool Approvals Policy

The adapter rejects a cancel request without a valid session ID. Permission replies apply only to the prompting session; replay cannot request tool execution. Control RPCs default to 30 seconds and prompts to 10 minutes. A timed-out prompt sends a cancellation for its native session ID.

The adapter **never** passes `--no-permissions` by default when spawning `fast-agent-acp` or `fast-agent serve --transport acp`. Interactive tool permission prompts remain active and all four upstream options (`allow_once`, `allow_always`, `reject_once`, `reject_always`) are forwarded bidirectionally through `session/request_permission`.

## Capabilities & Intentional `models: false` Boundary

| Capability | Declared | Notes |
| --- | --- | --- |
| `discover` | `true` | Paginates upstream `session/list` via `nextCursor`, prefixing session IDs with `fastagent_`. |
| `launch` | `true` | Translates `initialize` to integer `protocolVersion: 1` and enforces absolute `cwd` on `session/new`. |
| `resume` | `true` | Proxies `session/load` and `session/resume` with `-32002` (not found) / `-32003` (busy) error handling. |
| `history` | `true` | Captures replayed `session_info_update`, `user_message_chunk`, and `agent_message_chunk` updates via `session/load` while suppressing replay leakage to stdout. |
| `approvals` | `true` | Bidirectional `session/request_permission` preserving `allow_once`, `allow_always`, `reject_once`, and `reject_always`, with clean cancellation on `session/cancel`. |
| `models` | `false` | Intentional: upstream `AgentACPServer` exposes no ACP model catalog and returns `method_not_found` for `session/set_config_option`. |

## Verification Status

### Verified (Automated, Isolated Fake-CLI & Unit Tests)

- Manifest v1 schema, unique `fastagent_` prefix, aliases (`fast-agent`, `fast_agent_acp`, `fast-agent-acp`), and `registry.json` SHA-256 / byte-length integrity
- Missing CLI probe (`available: false`) and graceful metadata fallbacks (`discover`, `history`)
- Binary discovery priority (`FAST_AGENT_ACP_BINARY` > `FAST_AGENT_BINARY` > `fast-agent-acp` > `fast-agent serve --transport acp`) without `--no-permissions`
- `initialize` (`"1.0"` -> child integer `1`) and `agenthub/probe` (`--version`)
- Paginated `agenthub/discover` across multiple `nextCursor` pages
- `session/new` absolute `cwd` enforcement, multi-turn `session/prompt` streaming, `session/set_mode`, and `session/cancel`
- `agenthub/history` replay capture (`session_info_update`, `user_message_chunk`, `agent_message_chunk`) with zero stdout replay leakage, `session/load` / `session/resume`, and `-32002` / `-32003` error handling
- Bidirectional `session/request_permission` across all four approval options and cancellation during pending approval
- Windows `.cmd` npm shim resolution and shell metacharacter guard via `resolveSpawnSpec`

### Untested

- Live `fast-agent-acp` / `fast-agent` binary execution against real LLM provider credentials
- Native Windows runtime execution (Windows `.cmd` shim resolution is unit-tested on Linux via `platform = "win32"`)
