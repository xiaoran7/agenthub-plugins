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
   - `COPILOT_CLI_BIN`: Explicit path to the `copilot` executable or Windows `copilot.cmd` shim.
   - `COPILOT_AUTO_UPDATE`: The adapter forces `COPILOT_AUTO_UPDATE=false` on probed and spawned child processes so background auto-updates do not stall ACP startup.

## Upstream Compatibility (`@github/copilot@1.0.129`)

- **ACP stdio flags**: Prefers `copilot --acp --stdio` (hidden `--stdio` option supported since `@github/copilot@1.0.107`, verified against `@github/copilot@1.0.129`) and automatically falls back to `copilot --acp` if an older CLI rejects `--stdio`.
- **Protocol version**: Sends integer `protocolVersion: 1` during ACP `initialize`.
- **Authentication diagnostics**: Maps JSON-RPC `-32000` (`Authentication required`) from `copilot` to an actionable `copilot login` message.
- **Bidirectional approvals & post-refusal continuation**: Safely bridges `session/request_permission` even when the child request uses numeric `"id": 0`, forwards AgentHub's `selected` (`reject_once` / `reject_always`) or `cancelled` outcome verbatim, and preserves the child process and `copilot_` session mapping so subsequent turns continue in the same session (supported upstream since `@github/copilot@1.0.118`).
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
  - Windows `copilot.cmd` -> `npm-loader.js` shim resolution parser test (executed on Linux).

### Untested

- Native Windows OS process execution (tested via cross-platform `resolveSpawnSpec(..., "win32")` unit tests on Linux).
- Live authenticated GitHub Copilot backend turns against GitHub's hosted service.
