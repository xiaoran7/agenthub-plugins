# Hermes Agent Plugin (`hermes_agent`)

Official zero-dependency ACP stdio adapter for [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) (`v1.1.1`) in AgentHub (`>= 2.8.0`).

## Features

- **Availability probe (`agenthub/probe`)**: Inspects `HERMES_BINARY` / `HERMES_ACP_BINARY` overrides explicitly and runs `hermes acp --version` and `hermes acp --check` (or `hermes-acp --version` / `--check`) with bounded timeouts (`HERMES_PROBE_TIMEOUT_MS`, default `2500` ms, `SIGKILL`) well within AgentHub's 6-second RPC budget. Returns sanitized diagnostics without echoing raw `stderr` or `stdout`.
- **ACP stdio lifecycle**: Proxies `initialize`, `session/new`, `session/load`, `session/resume`, `session/prompt` streaming (`session/update`), `session/cancel`, `session/close`, and bidirectional `session/request_permission` with `hermes_` session ID prefixing, bounded 4 KiB child `stderr` classification, `hostPermissions` cleanup on exit/cancel/close/timeout, and configurable RPC/prompt timeouts.
- **Profile isolation**: Isolates sessions, models, and state via explicit `HERMES_HOME` or `HERMES_PROFILE` (forwarded as `-p <profile>` to `hermes` and resolved to `<HERMES_ROOT>/profiles/<profile>`). Also accepts per-request `_meta.hermesHome` or `_meta.profile`.
- **Read-only metadata (`agenthub/discover`, `agenthub/history`, `agenthub/models`)**: Reads `<HERMES_HOME>/state.db` (`readOnly: true` via `node:sqlite`), `<HERMES_HOME>/config.yaml`, and model keys from `<HERMES_HOME>/.env` without ever exposing API keys or mutating files. Degrades gracefully to empty arrays when files or tables are absent or changed.
- **Windows shim safety**: Resolves Windows `.cmd`/`.bat` shims via `resolveSpawnSpec` and guards CLI entrypoint execution with `isMain`.

## Configuration & Usage

Install `NousResearch/hermes-agent` (`v1.1.1` or compatible) so `hermes` (or `hermes-acp`) is available on `PATH` or in `~/.local/bin`.

Supported environment variables:

| Variable | Description |
| --- | --- |
| `HERMES_HOME` | Explicit profile directory containing `config.yaml`, `.env`, `skills/`, and `state.db`. Takes precedence over `HERMES_PROFILE`. |
| `HERMES_PROFILE` | Named profile passed via `-p <name>` and resolved to `<HERMES_ROOT>/profiles/<name>` (defaults to `~/.hermes/profiles/<name>`). |
| `HERMES_ROOT` | Optional base directory for named profiles (defaults to `~/.hermes`). |
| `HERMES_BINARY` | Optional explicit path to the `hermes` or `hermes-acp` executable. Takes precedence over `HERMES_ACP_BINARY`. |
| `HERMES_ACP_BINARY` | Optional fallback explicit path to the `hermes` or `hermes-acp` executable when `HERMES_BINARY` is unset. |
| `HERMES_PROBE_TIMEOUT_MS` | Optional timeout in milliseconds for `agenthub/probe` subprocess checks (default `2500`, invalid/non-positive values fall back to default). |
| `HERMES_ACP_REQUEST_TIMEOUT_MS` | Optional timeout in milliseconds for control RPCs (`initialize`, `session/new`, `session/load`, `session/resume`, `session/close`; default `30000`, invalid/non-positive values fall back to default). |
| `HERMES_ACP_PROMPT_TIMEOUT_MS` | Optional timeout in milliseconds for `session/prompt` turns (default `600000`, invalid/non-positive values fall back to default). On timeout, sends `session/cancel` for the timed-out session without terminating healthy sibling sessions on the same profile. |
| `HERMES_MODEL` | Optional default model hint surfaced by `agenthub/models`. |
| `HERMES_INFERENCE_PROVIDER` | Optional inference provider hint paired with `HERMES_MODEL`. |

## Gateway Boundary

This adapter **never** starts, restarts, stops, or mutates any Hermes gateway daemon:

- `agenthub/probe` only executes `hermes acp --version` and `hermes acp --check`.
- `agenthub/discover`, `agenthub/history`, and `agenthub/models` perform strictly read-only inspection of the active profile directory.
- Active chat sessions communicate exclusively with `hermes acp` over stdio and respect any externally managed gateway configuration in the active profile.

## Verified vs. Untested Scope

### Verified in Automated CI (`scripts/validate-plugins.mjs`)

- Manifest v1 schema validation (`id: "hermes_agent"`, `session_prefix: "hermes_"`, zero forbidden env keys) and deterministic `registry.json` SHA-256 digests.
- Syntax (`scripts/check-syntax.mjs`) and UTF-8 / LF hygiene (`scripts/check-hygiene.mjs`).
- Missing binary, invalid/directory `HERMES_BINARY` / `HERMES_ACP_BINARY` overrides, `0644` (`EACCES`) non-executable probe and spawn handling without crashing the adapter, and graceful read-only degradation when `state.db` or `config.yaml` is absent or unreadable.
- Sanitized probe and child exit diagnostics (auth failure, exit-2 failure, `SIGTERM` signal exit) with bounded 4 KiB `stderr` capture and zero raw `stderr` secret/canary leaks.
- Bounded timeouts: `HERMES_PROBE_TIMEOUT_MS` (`SIGKILL` on `SIGTERM`-ignoring probe), `HERMES_ACP_REQUEST_TIMEOUT_MS` (`initialize` timeout terminating hung child with clean respawn recovery), and `HERMES_ACP_PROMPT_TIMEOUT_MS` (`session/cancel` recovery and sibling session survival on the same profile).
- `hostPermissions` cleanup on child exit, `session/cancel`, `session/close`, and prompt timeout.
- Two-turn `session/prompt` streaming, `session/update` prefixing, bidirectional `session/request_permission`, and read-only `discover`/`history`/`models` against an isolated fake CLI + synthetic SQLite/YAML profile.
- Two-profile isolation (`HERMES_HOME` vs. `HERMES_PROFILE` / `-p`) verifying zero cross-profile leakage.
- Concurrent multi-session streaming plus `session/load`, `session/resume`, `session/close`, and invalid/traversal `sessionId` rejection (`-32602`).
- `session/cancel` handling and invocation-log assertion that no gateway start/restart/mutate command is ever invoked.
- Windows `.cmd`/`.bat` npm shim resolution (`resolveSpawnSpec`) and `isMain` import guard.

### Not Tested in CI

- Live Hermes gateway daemon inference or real LLM API calls (no real credentials or paid inference calls are used in CI).
- Native Windows host execution (Windows `.cmd`/`.bat` resolution is unit-tested via `resolveSpawnSpec(..., "win32")` on Linux).
