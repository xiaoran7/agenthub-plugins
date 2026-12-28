# Factory Droid ACP Plugin (`factory_droid`)

Zero-dependency ACP (Agent Client Protocol) stdio adapter for [Factory Droid CLI](https://docs.factory.com/droid-cli/cli-reference.md) (`droid@1.42.0`), speaking the official Factory `stream-jsonrpc` protocol (`factoryApiVersion: "1.0.0"`, `factoryProtocolVersion: "1.509.0"`).

## Overview

- **Plugin ID**: `factory_droid`
- **Session Prefix**: `droid_`
- **Aliases**: `droid`, `factory`
- **Transport**: `acp_stdio` (`droid exec --input-format stream-jsonrpc --output-format stream-jsonrpc --cwd <cwd>`)
- **Upstream Target**: `droid@1.42.0` (`stream-jsonrpc` `1.509.0`)
- **Runtime**: Node.js built-ins only (zero npm dependencies, Node 24+ CI)

## Capabilities

| Capability | Supported | Notes |
| --- | --- | --- |
| `launch` | Yes | Starts a persistent `droid exec --input-format stream-jsonrpc --output-format stream-jsonrpc` session via `droid.initialize_session`. |
| `resume` | Yes | Reuses active persistent session state and supports `session/load` via `droid.load_session`. |
| `models` | Yes | Queries `droid.list_models` on a live session, falling back to `~/.factory/settings.json` (`model` and `customModels`) when no daemon is running. |
| `approvals` | Yes | Enforces read-only defaults and bridges `droid.request_permission` to ACP `session/request_permission` when interactive approvals are enabled. |
| `cancel` | Yes | Sends `droid.interrupt_session` (`{"reason": "user"}`), handles `-32800`, and escalates to `SIGTERM` after a short grace period. |
| `discover` | No | Local `~/.factory/sessions` discovery is intentionally disabled until verified against live fixtures. |
| `history` | No | Local session JSONL history replay is intentionally disabled until verified against live fixtures. |
| `images` | No | Text prompt streaming only. |

## Binary Discovery & Probing

The adapter probes for the `droid` executable in the following order:

1. `DROID_BINARY` environment variable (explicit override; if set to a missing, directory, or non-executable path on POSIX, fails closed with an explicit error instead of falling back to `PATH`)
2. `~/.local/bin/droid` (and `.exe`/`.cmd` on Windows)
3. npm global shims (`~/.npm-global/bin/droid`, `~/AppData/Roaming/npm/droid.cmd`)
4. `PATH` lookup (verifying POSIX `X_OK` execute permissions on non-Windows platforms)

On Windows, POSIX `X_OK` checks are skipped and `.cmd`/`.bat` npm shims are resolved directly to `node <entrypoint>` via `resolveSpawnSpec` to avoid `EINVAL` and shell metacharacter injection.

`agenthub/probe` runs `droid --version` with a bounded timeout (`DROID_PROBE_TIMEOUT_MS`, default `2500` ms) and `SIGKILL` on timeout. Spawn errors (`EACCES`, `ETIMEDOUT`, etc.), signal terminations, and non-zero exit codes all report `available: false` with sanitized diagnostics and never expose raw `stderr`.

## Process Lifecycle & Bounded Timeouts

- **Child reaping**: Spawned `droid exec` child processes are reaped (`SIGTERM` with `SIGKILL` escalation) when `droid.initialize_session` or `droid.load_session` fails, when a prompt times out, on `session/cancel` escalation, and when the adapter receives stdin EOF, `SIGINT`, or `SIGTERM`. Stale `stdout`/`error`/`close` events from detached children are ignored so follow-up turns spawn a fresh child cleanly.
- **Post-cancel update gating**: `assistant_text_delta`, `tool_progress_update`, and `tool_result` notifications are dropped once a turn is cancelled or no active turn exists.
- **Environment timeout overrides** (invalid or out-of-range values fall back to defaults):
  - `DROID_PROBE_TIMEOUT_MS`: default `2500` ms (bounded `50..30000`)
  - `DROID_REQUEST_TIMEOUT_MS`: default `30000` ms (bounded `50..300000`)
  - `DROID_PROMPT_TIMEOUT_MS`: default `600000` ms (bounded `50..3600000`)
  - `DROID_CANCEL_GRACE_MS`: default `1500` ms (bounded `50..30000`)

## Permissions & Read-Only Default

By default, every new session initializes with:

- `interactionMode: "auto"`
- `autonomyLevel: "off"` (read-only)

Explicit ACP `_meta.permissionMode` overrides map to Factory autonomy levels:

| ACP `permissionMode` | Factory `autonomyLevel` |
| --- | --- |
| omitted / `default` / `readOnly` | `off` |
| `acceptEdits` | `low` |
| `bypassPermissions` | `medium` |
| `high` | `high` |

When `droid.request_permission` arrives in read-only mode (`autonomyLevel: "off"`), mutations are denied with `{ selectedOption: "cancel", reason: "user_declined" }` unless the ACP host explicitly enables interactive approvals and approves the request via `session/request_permission`.

## Protocol Framing & Error Mapping

- **LF-only framing**: Uses `node:string_decoder` (`StringDecoder`) splitting strictly on `\n` (trimming trailing `\r`) rather than `node:readline`, ensuring U+2028 and U+2029 inside JSON string values never split messages.
- **Factory JSON-RPC errors**:
  - `-32001`: Authentication error
  - `-32004`: Resource / binary not found
  - `-32005`: Disconnected
  - `-32006`: Session conflict
  - `-32800`: Request cancelled (`REQUEST_CANCELLED`)
- **CLI exit codes**:
  - `0`: Normal exit (`end_turn` or `cancelled`)
  - `1`: Runtime error (`-32000`)
  - `2`: Invalid CLI arguments (`-32602`)
  - `129` / `130` / `143` (`SIGHUP` / `SIGINT` / `SIGTERM`): Signal termination (`-32800`, or `stopReason: "cancelled"` if triggered by `session/cancel`)

## Verification Status

### Verified Checks (Isolated Fake-CLI Fixtures)

- Manifest schema v1 and `registry.json` SHA-256 / byte-length determinism (`scripts/build-registry.mjs`)
- ESM syntax and UTF-8 / LF hygiene (`scripts/check-syntax.mjs`, `scripts/check-hygiene.mjs`)
- Binary probe (present, missing, non-executable `0644` fail-closed override, exit-1, and timed-out probes without leaking raw `stderr`)
- Model listing via `~/.factory/settings.json` fallback and live `droid.list_models`
- Read-only default enforcement (`autonomyLevel: "off"`), `droid.request_permission` refusal, and explicit `permissionMode` override mapping
- 2-turn streaming conversation (`assistant_text_delta` including U+2028/U+2029, `tool_progress_update`, `tool_result`, `droid_working_state_changed: "idle"`) and `session/load` resume via `droid.load_session`
- Long-running cancellation via `droid.interrupt_session`, `-32800`, `SIGTERM` escalation, and post-cancel notification suppression
- Child process reaping (`SIGTERM` -> `SIGKILL`) on `droid.initialize_session` / `droid.load_session` errors, bounded `DROID_REQUEST_TIMEOUT_MS` / `DROID_PROMPT_TIMEOUT_MS` timeouts with clean follow-up turns, and `SIGINT` / `SIGTERM` shutdown cleanup
- JSON-RPC error code mapping (`-32001`, `-32004`, `-32005`, `-32006`) and CLI exit-code mapping (`1`, `2`, `143`)
- Windows `.cmd` npm shim resolution and unsafe metacharacter rejection (`resolveSpawnSpec`)

### Untested Items

- Live authenticated `droid@1.42.0` CLI execution against Factory cloud endpoints (no real credentials or paid calls used in tests)
- Native Windows `cmd.exe` process spawning (verified via `resolveSpawnSpec(..., "win32")` unit tests on Linux)
- Node.js 24 CI runtime when validated locally on Node.js 22 (CI runs on Node 24)
