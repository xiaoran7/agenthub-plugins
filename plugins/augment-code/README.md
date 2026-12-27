# Augment Code ACP Plugin (`augment_code`)

Zero-dependency AgentHub ACP adapter for [Augment Code](https://www.augmentcode.com/) (`@augmentcode/auggie` / `auggie --acp`).

## Capabilities

| Capability | Supported | Notes |
| --- | --- | --- |
| `discover` | Yes | Reads local sessions from `~/.augment/sessions-v2` (respects `AUGGIE_CODING_AGENT_DIR`, `AUGMENT_CACHE_DIR`, and `--augment-cache-dir`). |
| `launch` | Yes | Spawns a workspace-isolated `auggie --acp` process per session. |
| `resume` | Yes | Resumes existing sessions via `session/load` with validated native session IDs. |
| `models` | Yes | Queries `auggie model list --json` with safe local config fallback. |
| `history` | Yes | Loads conversation history from `~/.augment/sessions-v2` with strict traversal and symlink containment checks. |
| `approvals` | Yes | Bridges non-indexing `session/request_permission` requests to AgentHub. |
| `slash_commands` | No | Not advertised (`false`). |

## Safety & Isolation Guardrails

- **Integer ACP Protocol Negotiation**: Accepts `protocolVersion` as `1` or `"1.0"` from AgentHub, and always sends integer `protocolVersion: 1` to upstream `auggie --acp` (upstream rejects `"1.0"` with `-32602`).
- **Per-Workspace Process Isolation**: Every workspace / session uses its own upstream `auggie` child process spawned with:
  ```text
  auggie --acp --workspace-root <cwd> --no-discover-workspaces --no-cloud
  ```
  The adapter never passes `--allow-indexing` and never reuses a child process across different workspace roots.
- **No-Auto-Index-Upload Safeguard**: When upstream sends `session/request_permission` matching `Allow indexing for`, the adapter automatically replies with the `reject_once` option (`Skip indexing for this session`) without mutating global Augment settings. All other tool permission prompts are forwarded to AgentHub.
- **Windows `.cmd` Shim Resolution**: Exports `resolveSpawnSpec` to resolve npm `.cmd`/`.bat` shims directly to their Node.js entrypoint and reject unsafe shell metacharacters on fallback.

## Diagnostics & Timeout Hardening

- **Explicit `AUGGIE_BINARY` Validation**: Missing, directory, or inaccessible `AUGGIE_BINARY` overrides are reported explicitly with the configured path instead of falling back to a generic PATH error.
- **Hardened Version Probing**: `agenthub/probe` treats spawn errors (`EACCES`, `EPERM`, `ENOENT`, `ENOEXEC`, `ETIMEDOUT`), signal terminations, and non-zero exit codes as `available: false` with fixed sanitized error categories and recovery hints.
- **Bounded Sanitized Child Diagnostics**: Upstream `auggie --acp` `stderr` is captured in a bounded 4 KiB buffer for local error classification (authentication, permission, missing binary or dependency, network or rate-limit, signal termination, process exit) without echoing raw `stderr` into JSON-RPC responses. `stdin` errors (`EPIPE`) and guarded `error`/`close` handlers keep the adapter responsive for subsequent RPC calls.
- **Bounded RPC & Prompt Timeouts**: Setup/control requests (`initialize`, `session/new`, `session/load`) enforce `AUGGIE_REQUEST_TIMEOUT_MS` and terminate stalled setup children so subsequent calls spawn cleanly. `session/prompt` enforces `AUGGIE_PROMPT_TIMEOUT_MS` and sends `session/cancel` to the upstream child before rejecting. Invalid or non-positive timeout values fall back to defaults.

## Environment Variables & Flags

- `AUGGIE_BINARY`: Optional explicit path to the `auggie` CLI binary.
- `AUGGIE_CODING_AGENT_DIR` / `AUGMENT_CACHE_DIR` / `--augment-cache-dir <dir>`: Override the Augment data directory (defaults to `~/.augment`).
- `AUGGIE_PROBE_TIMEOUT_MS`: Timeout in milliseconds for `auggie --version` probes (default: `2500`).
- `AUGGIE_REQUEST_TIMEOUT_MS`: Timeout in milliseconds for control/setup RPCs (`initialize`, `session/new`, `session/load`; default: `30000`).
- `AUGGIE_PROMPT_TIMEOUT_MS`: Timeout in milliseconds for `session/prompt` turns (default: `600000`).

## Verification Boundary

Automated tests in `scripts/validate-plugins.mjs` run completely offline using synthetic fixtures and a fake `auggie` CLI with zero real credentials and zero paid API calls. Live authenticated Augment Cloud prompt execution requires manual verification with user credentials.
