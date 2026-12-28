# GitHub Copilot CLI ACP Plugin (`copilot_cli`)

Zero-dependency AgentHub ACP stdio adapter for [GitHub Copilot CLI](https://github.com/github/copilot-cli) (`@github/copilot`).

## Prerequisites & Setup

1. Install GitHub Copilot CLI:
   ```bash
   npm install -g @github/copilot
   ```
2. Authenticate locally before launching sessions from AgentHub:
   ```bash
   copilot login
   ```
3. Optional environment variables:
   - `COPILOT_CLI_BIN`: Explicit path to the `copilot` executable or Windows `copilot.cmd` shim. Missing paths, directories, and non-executable files (`EACCES` on POSIX) are reported explicitly instead of falling back silently.
   - `COPILOT_AUTO_UPDATE`: The adapter forces `COPILOT_AUTO_UPDATE=false` on probed and spawned child processes so background auto-updates do not stall ACP startup.
   - `COPILOT_PROBE_TIMEOUT_MS`: Positive decimal integer (`1..2147483647`, default `2500`) bounding `--version` and ACP `initialize` probes; timed-out probes are force-killed with `SIGKILL`.
   - `COPILOT_REQUEST_TIMEOUT_MS`: Positive decimal integer (`1..2147483647`, default `30000`) bounding `initialize` and `session/new` control RPCs; stalled children are recycled with `SIGKILL` so the next request spawns cleanly.
   - `COPILOT_PROMPT_TIMEOUT_MS`: Positive decimal integer (`1..2147483647`, default `600000`) bounding `session/prompt`; on timeout the adapter sends a best-effort `session/cancel` for the native session ID and clears only that session's pending permissions.

## Upstream Compatibility (`@github/copilot@1.0.129`)

- **ACP stdio flags**: Prefers `copilot --acp --stdio` (hidden `--stdio` option supported since `@github/copilot@1.0.107`, verified against `@github/copilot@1.0.129`) and automatically falls back to `copilot --acp` if an older CLI rejects `--stdio`.
- **Protocol version**: Sends integer `protocolVersion: 1` during ACP `initialize`.
- **Sanitized diagnostics & authentication**: Captures child `stderr` in a bounded 4 KiB buffer and classifies failures into fixed categories (signal termination, authentication error with `copilot login` guidance, permission error, missing binary or dependency, network or rate-limit error, or process exit error) without leaking raw `stderr` into probe or JSON-RPC errors. Also maps JSON-RPC `-32000` (`Authentication required`) from `copilot` to an actionable `copilot login` message.
- **Process lifecycle & reaping**: Parses `--version` from `stdout` only with a `1 MiB` buffer, checks `proc.signalCode === null` alongside `proc.exitCode === null`, guards `stdin.write`, escalates `SIGTERM` to `SIGKILL` on shutdown/fallback, and isolates late events from recycled children.
- **Bidirectional approvals & post-refusal continuation**: Safely bridges `session/request_permission` even when the child request uses numeric `"id": 0`, forwards AgentHub's `selected` (`reject_once` / `reject_always`) or `cancelled` outcome verbatim, clears only the cancelled/timed-out session's pending permissions, and preserves the child process and `copilot_` session mapping so subsequent turns continue in the same session (supported upstream since `@github/copilot@1.0.118`).
- **Windows `.cmd` shims**: Resolves npm-generated `copilot.cmd` shims (`node_modules\@github\copilot\npm-loader.js`) directly through `process.execPath` without `shell: true`, while also supporting native `copilot` / `copilot.exe` binaries.

## Capabilities

| Capability | Supported | Notes |
| --- | --- | --- |
| `launch` | `true` | `session/new`, `session/prompt`, `session/cancel`, streaming `session/update` |
| `approvals` | `true` | Bidirectional `session/request_permission` (including numeric `id: 0`) |
| `discover` | `false` | Not implemented |
| `resume` | `false` | Not implemented |
| `models` | `false` | Not implemented |
| `history` | `false` | Not implemented |

## Verification Matrix

### Verified

- Syntax and UTF-8 / LF hygiene checks (`scripts/check-syntax.mjs`, `scripts/check-hygiene.mjs`).
- Deterministic registry generation and SHA-256 / byte-length validation (`scripts/build-registry.mjs`, `scripts/validate-plugins.mjs`).
- Isolated fake-CLI tests with isolated `HOME`/`XDG_*` and `COPILOT_AUTO_UPDATE=false` (no real tokens or paid backend calls):
  - Missing binary `agenthub/probe` diagnostic.
  - Unauthenticated `-32000` (`Authentication required`) diagnostic with `copilot login` guidance.
  - Two-turn `session/new` + `session/prompt` streaming `session/update` + `session/cancel` + follow-up turn.
  - Bidirectional `session/request_permission` with numeric `id: 0` refusal (`reject_once`) followed by turn 2 in the same `copilot_` session and child process.
  - Older CLI `--stdio` flag rejection fallback to `--acp`.
  - Explicit `COPILOT_CLI_BIN` override diagnostics (missing path, directory, and POSIX `0644` `EACCES`).
  - Raw `stderr` secret redaction on `--version` probe, `--acp` probe, and child exit (preserving `copilot login` auth guidance).
  - `SIGTERM`-ignoring probe force-killed with `SIGKILL` under `COPILOT_PROBE_TIMEOUT_MS` (`ESRCH` PID check).
  - `COPILOT_REQUEST_TIMEOUT_MS` stalled-child `SIGKILL` recycling and clean respawn recovery.
  - `COPILOT_PROMPT_TIMEOUT_MS` native `session/cancel` forwarding, session-scoped permission cleanup, and follow-up turn recovery.
  - Windows `copilot.cmd` -> `npm-loader.js` shim resolution parser test (executed on Linux).

### Untested

- Native Windows OS process execution (tested via cross-platform `resolveSpawnSpec(..., "win32")` unit tests on Linux).
- Live authenticated GitHub Copilot backend turns against GitHub's hosted service.
