# OpenHands CLI ACP Plugin (`openhands`)

Official AgentHub ACP adapter for [OpenHands CLI](https://github.com/OpenHands/OpenHands-CLI) (`openhands acp`).

> **Upstream Maintenance Notice**: `OpenHands/OpenHands-CLI` (`1.16.0`) is no longer actively maintained upstream. This adapter uses conservative, defensive JSON parsing for local conversation event files (`events/event-*.json`) and does not rely on undocumented event fields.

## Features

- **ACP Stdio Proxy (`protocolVersion: 1`)**: Proxies `initialize`, `session/new`, `session/load`, multi-turn `session/prompt`, `session/cancel`, `session/set_mode`, and interactive `session/request_permission` to `openhands acp`.
- **Bidirectional Path Mapping**: Maps between host `cwd` and the configured sandbox root (`OPENHANDS_SANDBOX_ROOT`, default `/workspace`) across `session/new`, `session/load`, prompt resource paths, and streamed `session/update` `locations[].path`, rejecting relative traversal (`..`) and symlink escapes outside the host root.
- **Deterministic Cleanup & Bounded Diagnostics**: Cancels active turns on `session/cancel` (clearing only session-scoped pending approvals), rejects pending RPC promises with sanitized exit categories (capturing up to 4 KiB of `stderr` locally without echoing raw `stderr`), enforces configurable probe/control/prompt timeouts, recycles timed-out handshakes, and terminates the child process on stdin EOF / `SIGINT` / `SIGTERM` (`SIGTERM` followed by `SIGKILL` escalation after grace timeout).
- **Local Discovery, History & Models**: Reads `${OPENHANDS_PERSISTENCE_DIR:-~/.openhands}/conversations/<uuid>/events/event-*.json`, `agent_settings.json`, and `LLM_MODEL` with strict UUID validation and symlink/path containment guards.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `OPENHANDS_BINARY` | Auto-discovered (`~/.local/bin`, `PATH`) | Explicit path to the `openhands` CLI executable (`.exe`/`.cmd` supported on Windows). |
| `OPENHANDS_PERSISTENCE_DIR` | `~/.openhands` | Root directory containing `conversations/<uuid>/events/event-*.json` and `agent_settings.json`. |
| `OPENHANDS_SANDBOX_ROOT` | `/workspace` | POSIX workspace root path inside the OpenHands sandbox mapped to host `cwd`. |
| `LLM_MODEL` | *(unset)* | Additional model ID surfaced by `agenthub/models`. |
| `OPENHANDS_KILL_GRACE_MS` | `500` | Grace period (ms) between `SIGTERM` and `SIGKILL` when stopping the child process. |
| `OPENHANDS_PROBE_TIMEOUT_MS` | `2500` | Timeout (ms) for `agenthub/probe` (`openhands --version`), terminated with `SIGKILL` on expiry. |
| `OPENHANDS_REQUEST_TIMEOUT_MS` | `30000` | Timeout (ms) for control RPCs (`initialize`, `session/new`, `session/load`, `session/set_mode`); handshake timeouts recycle the child process. |
| `OPENHANDS_PROMPT_TIMEOUT_MS` | `600000` | Timeout (ms) for `session/prompt`; sends `session/cancel` and clears session-scoped pending approvals on expiry. |

## Verification Scope

### Verified (Automated Container-Free Fixtures)
- Manifest v1 schema and deterministic `registry.json` SHA-256 digests (`scripts/build-registry.mjs`, `scripts/validate-plugins.mjs`).
- Syntax and UTF-8 / LF hygiene (`scripts/check-syntax.mjs`, `scripts/check-hygiene.mjs`).
- `agenthub/probe` with missing/directory `OPENHANDS_BINARY` override errors, `0644` `EACCES`, non-zero exit/signal classification with raw `stderr` secret redaction, `OPENHANDS_PROBE_TIMEOUT_MS` `SIGKILL` timeout handling, and fake `openhands --version`.
- Spawn `EACCES` recovery (adapter stays responsive), bounded 4 KiB child `stderr` classification without raw `stderr` leakage or legacy `openhands_acp_exited`, `OPENHANDS_REQUEST_TIMEOUT_MS` handshake timeout recycling, and `OPENHANDS_PROMPT_TIMEOUT_MS` prompt timeout with session-scoped approval cleanup.
- Integer `protocolVersion: 1` negotiation, two-turn `session/prompt` streaming, `session/set_mode`, `session/request_permission`, and `session/cancel` (including concurrent-session approval isolation) against a fake `openhands acp` child process.
- Bidirectional path mapping (`/workspace` <-> host `cwd`) and traversal/symlink escape rejection.
- Deterministic child-process reclamation on stdin EOF verified via PID liveness checks (including `SIGTERM` -> `SIGKILL` escalation).
- `agenthub/discover`, `agenthub/history`, and `agenthub/models` against synthetic persistence fixtures, plus malformed UUID and symlink escape rejection.
- Windows `.cmd` npm shim resolution and shell-metacharacter rejection (`resolveSpawnSpec`).

### Untested in Sandbox
- Real `openhands` CLI (`1.16.0`) binary execution.
- Live LLM API calls and provider credentials.
- Real Docker or cloud sandbox containers.
- Live Windows host execution.
- Node.js 24 CI runtime (local sandbox runs Node.js 22; CI validates on Node.js 24).
