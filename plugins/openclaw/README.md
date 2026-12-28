# OpenClaw ACP Plugin for AgentHub

Official zero-dependency ACP (Agent Client Protocol) bridge plugin connecting [AgentHub](https://github.com/xiaoran7/agenthub) (`>= 2.8.0`) to a user's already-configured local [OpenClaw](https://github.com/openclaw/openclaw) (`v2026.12.21`) Gateway via `openclaw acp`.

## How It Works

- Spawns `openclaw acp` over stdio with `OPENCLAW_HIDE_BANNER=1` and `OPENCLAW_SUPPRESS_NOTES=1` so stdout carries clean ACP JSON-RPC 2.0 frames while diagnostics stay on stderr.
- Bridges strictly to your existing local OpenClaw Gateway. It **never** opens listening network ports, never starts the Gateway daemon on its own, and never modifies OpenClaw Gateway configuration files.
- Normalizes relative `cwd` paths via `path.resolve(...)` on `session/new`, `session/load`, `session/resume`, and `session/list`, and forces `mcpServers: []` on session creation and load calls (matching OpenClaw `v2026.12.21` ACP translator requirements).
- Prefixes session IDs with `openclaw_` for AgentHub routing and strips the prefix when forwarding upstream.

## Prerequisites & Setup

1. Install OpenClaw (`v2026.12.21` or compatible) so `openclaw` is available in `PATH`, `~/.local/bin`, `~/.openclaw/bin`, or `%USERPROFILE%\AppData\Roaming\npm\openclaw.cmd`.
   - You can also point directly to a binary using the `OPENCLAW_BINARY` environment variable.
2. Ensure your local OpenClaw Gateway is configured and running before launching or prompting sessions.

## Capabilities

| Capability | Supported | Notes |
| --- | --- | --- |
| `discover` | Yes | Bridges `agenthub/discover` to upstream `session/list` with an absolute `cwd`; falls back gracefully to `{ sessions: [] }` if the CLI is missing or the local Gateway is offline. |
| `launch` | Yes | `session/new` with normalized absolute `cwd` and `mcpServers: []`. |
| `resume` | Yes | `session/load` (and `session/resume`) with `openclaw_` prefix mapping. |
| `approvals` | Yes | Bidirectional `session/request_permission` relay. |
| `models` | No | OpenClaw `v2026.12.21` does not expose ACP model selection config options. |
| `history` | No | OpenClaw `v2026.12.21` does not expose a standalone local history file format for out-of-band replay. |

## Session Routing Options

Explicit `_meta` routing keys passed on `session/new`, `session/load`, or `session/resume` are preserved verbatim:

- `sessionKey`
- `sessionLabel`
- `resetSession`
- `requireExisting`

Optional environment defaults (applied only when not explicitly set in `_meta`):

- `AGENTHUB_OPENCLAW_SESSION`: default `_meta.sessionKey`
- `AGENTHUB_OPENCLAW_SESSION_LABEL`: default `_meta.sessionLabel`

## Probe & Timeout Configuration

- **Probe (`agenthub/probe`)**: Checks POSIX execute permissions and runs `openclaw --version` with a 1 MiB output cap. An invalid `OPENCLAW_BINARY`, spawn failure, nonzero exit, signal or timeout returns `available: false` and `binary_path: null` without raw diagnostics. A successful probe returns the binary path and a recognizable version or `null`. It does not establish Gateway connectivity.
- **Child lifecycle**: Concurrent requests share one ACP v1 initialization. Incompatible handshakes and host shutdown terminate the child. The next request after a failed handshake starts a fresh process.
- **Configurable timeouts** (positive integer milliseconds):
  - `OPENCLAW_PROBE_TIMEOUT_MS`: `openclaw --version` probe timeout (default `2500` ms).
  - `OPENCLAW_REQUEST_TIMEOUT_MS`: control RPC timeout (`initialize`, `session/list`, `session/new`, `session/load`, `session/resume`; default `30000` ms — well above OpenClaw's 5000 ms `ACP_GATEWAY_DISCONNECT_GRACE_MS` reconnect window). On timeout, the hung child is force-killed and state is reset so `agenthub/discover` degrades to `{ sessions: [] }` and subsequent calls respawn cleanly.
  - `OPENCLAW_PROMPT_TIMEOUT_MS`: `session/prompt` timeout (default `600000` ms). On timeout, the adapter sends `session/cancel` for the native session ID. Pending permissions for that session expire on cancellation, timeout or completion of its last active turn.

## Offline Diagnostics & Disconnect Recovery

- **Gateway offline at startup**: When `openclaw acp` exits with code 1 before `initialize` (or fails to spawn), the adapter returns a sanitized JSON-RPC error with a fixed error category (`openclaw_acp_startup_failed` / `openclaw_acp_spawn_error`), exit/error code, and a local Gateway check hint — without leaking raw child stderr or local host paths. `agenthub/discover` degrades gracefully to `{ sessions: [] }`.
- **Transient disconnects**: The 30 s default control RPC timeout (`OPENCLAW_REQUEST_TIMEOUT_MS`) stays well above upstream `openclaw acp`'s 5000 ms grace window (`ACP_GATEWAY_DISCONNECT_GRACE_MS`), allowing transient Gateway disconnects to buffer while preventing indefinite hangs.
- **Interruptions & respawn**: Upstream `[OpenClaw interruption]` updates and `Gateway disconnected:` errors are forwarded verbatim. If the `openclaw acp` child exits unexpectedly, the adapter returns a sanitized `openclaw_acp_exited` error (with exit code/signal and Gateway hint, without raw stderr), isolates stale child exits from active child state, and automatically respawns and re-initializes on the next request.

## Verification Scope

- **Verified automatically**:
  - `node scripts/check-syntax.mjs` and `node scripts/check-hygiene.mjs` (UTF-8, LF).
  - `node scripts/build-registry.mjs` deterministic SHA-256 and byte-size generation.
  - `node scripts/validate-plugins.mjs` isolated fake-CLI fixture tests covering missing/directory/non-executable/failing/signal/timed-out probes, sanitized gateway-offline startup / mid-run exit / spawn-error diagnostics (asserting no raw stderr or host path leakage), graceful offline discovery, control and prompt RPC timeouts with hung-child reaping and respawn recovery, stale-child exit isolation, session-scoped permission cleanup, relative `cwd` normalization, forced `mcpServers: []`, online `agenthub/discover`, two-turn streaming, `session/cancel`, `session/request_permission` round-trip, Gateway disconnect recovery, `_meta` and environment session routing, and Windows `.cmd` shim resolution.
- **Manual / not verified in CI**:
  - Live end-to-end execution against a real running local OpenClaw `v2026.12.21` Gateway daemon.
  - Native Windows runtime execution (Windows `.cmd` shim resolution is unit-tested via `resolveSpawnSpec(..., "win32")`).
