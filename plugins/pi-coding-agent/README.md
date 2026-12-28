# Pi Coding Agent ACP Plugin (`pi_coding_agent`)

Zero-dependency ACP (Agent Client Protocol) stdio adapter for [Pi Coding Agent (`earendil-works/pi`)](https://github.com/earendil-works/pi), targeting upstream `v1.12.0` (`pi --mode rpc`).

## Overview

- **Plugin ID**: `pi_coding_agent`
- **Session Prefix**: `pi_agent_`
- **Aliases**: `pi-coding-agent`, `pi_agent`, `pi_cli`
- **Transport**: Persistent `pi --mode rpc` stdio child process with strict LF-only `StringDecoder("utf8")` JSONL framing (preserving literal U+2028 / U+2029 inside JSON strings)
- **Upstream Target**: `earendil-works/pi` `v1.12.0`
- **Runtime**: Node.js built-ins only (zero npm dependencies, Node 24+ CI)

## ACP Capabilities

| Capability | Supported | Notes |
| --- | --- | --- |
| `discover` | Yes | Scans local JSONL v3 session files under the Pi sessions directory with `realpathSync` containment guards against path traversal and symlink escape. |
| `launch` | Yes | Starts a persistent `pi --mode rpc` process, resolves `sessionId`/`sessionFile` via `get_state`, and streams `session/update` chunks (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `usage_update`). |
| `resume` | Yes | Supports `session/load` (`switch_session` on an active client or `--session <file>` on reconnect) and multi-turn follow-ups. |
| `models` | Yes | Queries `get_available_models` over a live or ephemeral offline RPC client (`--no-session --offline`, `PI_OFFLINE=1`), falling back to `settings.json` and `models.json`. |
| `history` | Yes | Reconstructs the active branch from JSONL v3 `parentId` links starting at the latest leaf entry, excluding abandoned branches. |
| `approvals` | No | Pi RPC mode does not expose ACP permission prompts (`approvals: false`). Blocking extension UI dialogs are auto-cancelled so headless turns never hang. |

## JSONL v3 Session Discovery & History

- Session files are read from `PI_CODING_AGENT_SESSION_DIR` (or `<PI_CODING_AGENT_DIR>/sessions`, defaulting to `~/.pi/agent/sessions`).
- Both top-level `*.jsonl` files and encoded working-directory subdirectories (`--<encoded-cwd>--/*.jsonl`) are scanned.
- Every candidate file is canonicalized with `fs.realpathSync` and verified to stay within the sessions root; invalid session IDs (`..`, leading `-`, NUL bytes, or path separators) are rejected with `-32602` on session methods and empty results on `agenthub/history`.
- Active-branch reconstruction follows `parentId` pointers backwards from the latest entry ID so abandoned branches do not leak into session metadata or history replay.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PI_BINARY` | _(unset)_ | Explicit path to the `pi` executable (highest priority). If set to a missing path or directory, `agenthub/probe` and session creation return an explicit diagnostic naming `PI_BINARY` and the path instead of silently falling back. |
| `PI_CODING_AGENT_BINARY` | _(unset)_ | Secondary explicit path override checked when `PI_BINARY` is unset, with the same strict validation and diagnostics. |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Base Pi configuration directory containing `settings.json`, `models.json`, and `sessions/`. |
| `PI_CODING_AGENT_SESSION_DIR` | `<PI_CODING_AGENT_DIR>/sessions` | Override for the JSONL v3 session root directory; also passed to `pi --mode rpc` as `--session-dir` when set. |
| `PI_PROBE_TIMEOUT_MS` | `2500` | Timeout in milliseconds for `pi --version` binary probing (`agenthub/probe`). Must be a positive integer (`<= 2147483647`); empty, non-numeric, zero, or negative values fall back to `2500`. |
| `PI_RPC_REQUEST_TIMEOUT_MS` | `15000` | Timeout in milliseconds for individual Pi RPC control commands (`get_state`, `get_available_models`, `set_model`, `switch_session`, `prompt` ack, `abort_retry`, `abort`). Invalid values fall back to `15000`. |
| `PI_PROMPT_TIMEOUT_MS` | `600000` | Overall turn timeout in milliseconds for `session/prompt`. The adapter aborts the turn, retires that client and ignores late output. The next turn reconnects to the saved Pi session file if available. Invalid values fall back to `600000`. |

A timeout while reading `get_state` fails session creation instead of reporting a generated session ID for an unresponsive CLI.

When neither `PI_BINARY` nor `PI_CODING_AGENT_BINARY` is set, binary discovery checks `~/.local/bin/pi` (and `.exe`/`.cmd`), `~/AppData/Roaming/npm/pi.cmd`, and `PATH`. On Windows, `.cmd`/`.bat` npm shims are resolved directly to `node <entrypoint>` via `resolveSpawnSpec` with metacharacter guards on shell fallback.

## Probe & Diagnostics Behavior

- `agenthub/probe` executes `pi --version` with `PI_PROBE_TIMEOUT_MS` and a `1 MiB` output buffer (`maxBuffer`).
- Spawn errors (`EACCES`, `ENOENT`, `ENOEXEC`), probe timeouts (`ETIMEDOUT`), signal terminations, and non-zero exit codes all report `available: false` with sanitized error categories and actionable hints — raw `stderr` is never echoed into JSON-RPC responses.
- Failed `probePiBinary()` results are not cached, so fixing permissions or replacing the binary on disk succeeds on the next `agenthub/probe` without restarting the adapter.

## Extension UI Dialog Auto-Cancel & Retry Cancellation

- Per `earendil-works/pi` `v1.12.0` (`packages/coding-agent/docs/rpc-extension-ui.md`), RPC mode sets `ctx.hasUI = true` and blocks on interactive dialog methods (`select`, `confirm`, `input`, `editor`) until the client replies with `extension_ui_response`.
- Because ACP hosts run Pi headlessly (`approvals: false`), the adapter automatically replies `{"type":"extension_ui_response","id":<id>,"cancelled":true}` to blocking dialog requests (`select`, `confirm`, `input`, `editor`) with a valid `id`, unblocking `session/prompt` immediately (guarded against closed stdin and concurrent `EPIPE`).
- Fire-and-forget UI events (`notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`) and malformed `extension_ui_request` events missing `id` are ignored without sending a response.
- During automatic retries (`auto_retry_start` .. `auto_retry_end`), `session/cancel` sends `abort_retry` before `abort` so retry backoffs terminate promptly.

## Verification Status

### Verified via Isolated Fake-CLI Fixtures (`scripts/validate-pi-coding-agent.mjs`)

- Offline JSONL v3 session discovery, active-branch tree reconstruction, and local `settings.json` / `models.json` fallback
- Path traversal and symlink escape rejection across `agenthub/history`, `session/load`, `session/prompt`, and `session/cancel`
- Probe hardening: `0644` non-executable (`EACCES`) + post-`chmod +x` recovery without restart, non-zero exit-2 probe with `stderr` canary non-leak, directory `PI_BINARY` / missing `PI_CODING_AGENT_BINARY` override errors, and `PI_PROBE_TIMEOUT_MS` timeout handling
- Live RPC flows: offline `get_available_models`, `set_model`, `disposition: "handled"`, retry survival with literal U+2028/U+2029, tool updates, usage updates, multi-turn follow-ups, `session/load` resume, concurrent prompt rejection, and clean child reaping on stdin EOF
- `extension_ui_request` auto-cancel (`confirm` replied with `cancelled: true`, `notify` and missing-`id` ignored without hanging `session/prompt`)
- `session/cancel` during `auto_retry_start` sending `abort_retry` before `abort`
- `PI_PROMPT_TIMEOUT_MS` overall turn timeout triggering `abort` and clean `-32000` rejection
- Sanitized CLI runtime exit diagnostics without leaking raw `stderr`

### Untested Boundaries

- Live `earendil-works/pi` CLI execution against real upstream models/credentials
- Native Windows `.cmd` / `.bat` shim spawning (verified via `resolveSpawnSpec(..., "win32")` unit tests on Linux)
