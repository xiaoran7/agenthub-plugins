# Cursor CLI Plugin (`cursor_cli`)

Official ACP (Agent Client Protocol) stdio proxy plugin for [Cursor CLI](https://cursor.com/cli) (`cursor-agent acp`) in [AgentHub](https://github.com/xiaoran7/agenthub).

- **Plugin ID**: `cursor_cli`
- **Session Prefix**: `cursor_`
- **Upstream CLI Version Verified Against**: `2026.12.23-045d656`

## Prerequisites

1. Install the official Cursor CLI:
   - macOS / Linux: `curl https://cursor.com/install -fsS | bash`
   - Windows: `irm 'https://cursor.com/install?win32=true' | iex`
2. Authenticate before starting a session:
   - Interactive login: `cursor-agent login`
   - Headless / CI token: set `CURSOR_API_KEY` in the environment.

The adapter intentionally **never** auto-invokes interactive browser `authenticate` flows during headless ACP execution. If Cursor CLI is logged out, `agenthub/probe` still returns availability and version without blocking, and `session/new` surfaces a JSON-RPC `-32000` error instructing you to run `cursor-agent login` or set `CURSOR_API_KEY`.

## Binary Discovery & Environment Overrides

Discovery checks locations in this order:

1. `CURSOR_AGENT_BINARY` or `CURSOR_CLI_BINARY` (explicit file path override; fails closed with an explicit error naming the variable and path if missing, a directory, or inaccessible)
2. Official install paths:
   - macOS / Linux: `~/.local/bin/cursor-agent`, `~/.local/share/cursor-agent`
   - Windows: `%LOCALAPPDATA%\cursor-agent\cursor-agent.cmd`, `%LOCALAPPDATA%\cursor-agent\cursor-agent.exe`, `%USERPROFILE%\.local\bin\cursor-agent.{cmd,exe}`
3. `PATH` lookup for `cursor-agent`
4. Verified fallback to `agent` (accepted only after confirming realpath or `--help` identifies Cursor CLI, preventing collisions with unrelated `agent` binaries on `PATH`)

On Windows, `.cmd` and `.bat` shims resolve npm JS entrypoints directly to `node` when applicable, and otherwise spawn through `cmd.exe /d /s /c` with metacharacter guards and `windowsHide: true`.

### Probe & RPC Timeouts

`agenthub/probe` fails closed on `--version` spawn errors (`ETIMEDOUT`, `EACCES`, `EPERM`, `ENOENT`, `ENOEXEC`), signal terminations, and non-zero exit codes, returning `available: false`, `version: null`, and sanitized diagnostic categories without echoing raw `stderr`. Version strings are parsed strictly from `stdout` on exit code `0`, and both `--version` and best-effort `status` checks enforce a `SIGKILL` timeout and `1 MiB` `maxBuffer` cap.

Timeout environment variables (positive integer milliseconds; invalid or non-positive values fall back to defaults):

| Variable | Default | Scope |
| --- | --- | --- |
| `CURSOR_PROBE_TIMEOUT_MS` | `2500` | `agenthub/probe` `--version` and best-effort `status` checks (terminated with `SIGKILL` on timeout) |
| `CURSOR_REQUEST_TIMEOUT_MS` | `30000` | ACP control RPCs (`initialize`, `session/new`, `session/load`); stalled `initialize` or uninitialized control children are reaped with `SIGKILL` so the next call spawns a fresh process |
| `CURSOR_PROMPT_TIMEOUT_MS` | `600000` | `session/prompt` turns; on timeout, sends `session/cancel` with the native `sessionId` and clears only pending `hostPermissions` entries for that session |

## Declared Capabilities

Only verified capabilities are declared in `plugin.json`:

| Capability | Declared | Notes |
| --- | --- | --- |
| `launch` | `true` | Proxies `session/new` with workspace `cwd` and `cursor_` session prefix |
| `resume` | `true` | Proxies `session/load` with workspace `cwd` and stripped native session ID |
| `approvals` | `true` | Bridges bidirectional `session/request_permission` with remapped host request IDs |
| `discover` | `false` | Not declared (no verified local session catalog parser) |
| `models` | `false` | Not declared (no verified local model catalog parser) |
| `history` | `false` | Not declared (no verified local transcript storage parser) |

## Verification Matrix

### Verified (Automated in `scripts/validate-plugins.mjs`)

- Manifest schema v1 compliance, unique `cursor_` prefix, verified-only capabilities, and deterministic `registry.json` SHA-256 digests
- Headless `initialize` handshake (`protocolVersion: 1`, `agentCapabilities.loadSession: true`)
- Fail-closed `agenthub/probe`: explicit missing/directory `CURSOR_AGENT_BINARY` and `CURSOR_CLI_BINARY` errors, non-executable (`0644`), exit-2, `SIGTERM`, and hanging (`SIGTERM`-ignoring) `--version` probes with `SIGKILL` reaping, `stdout`-only version parsing, invalid timeout fallback, and zero raw `stderr` leakage
- Workspace `cwd` forwarding on `session/new` and `session/load`
- Streaming `session/update` notifications (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`) with `cursor_` prefix translation
- Bidirectional `session/request_permission` forwarding and host reply routing
- Two-turn `session/prompt` continuity on the same `cursor_` session ID and `session/cancel` forwarding
- Bounded `CURSOR_REQUEST_TIMEOUT_MS` stalled-handshake `SIGKILL` reaping with clean retry on a fresh child process
- Bounded `CURSOR_PROMPT_TIMEOUT_MS` timeout forwarding `session/cancel` with native `sessionId` while preserving pending approvals for other sessions
- Unauthenticated JSON-RPC `-32000` error propagation with actionable `cursor-agent login` / `CURSOR_API_KEY` hint without auto-invoking `authenticate`
- Safe `agent` fallback identity verification (rejecting unrelated `agent` binaries on `PATH`)
- Windows `.cmd` shim resolution (`resolveSpawnSpec` npm JS target, `cmd.exe /d /s /c` fallback, and unsafe metacharacter rejection)

### Untested / Not Executed in CI

- Live authenticated paid Cursor CLI turn against Cursor cloud servers (excluded from CI by design; no real credentials or paid calls)
- Native Windows host execution and Windows process termination (Windows `.cmd` resolution is unit-tested via `resolveSpawnSpec(..., "win32")` on Linux CI)
