# Kiro CLI ACP Plugin (`kiro_cli`)

Zero-dependency ACP (Agent Client Protocol) runtime adapter for **Kiro CLI V3** (targeting upstream Kiro CLI `3.14.0`) in [AgentHub](https://github.com/xiaoran7/agenthub) (`>= 2.8.0`).

## Overview

- **Plugin ID**: `kiro_cli`
- **Session Prefix**: `kiro_`
- **Aliases**: `kiro`, `kiro-cli`
- **Transport**: Line-delimited JSON-RPC 2.0 over stdio (`node adapter.mjs`)
- **Upstream Target**: Kiro CLI `3.14.0` (`kiro-cli acp --agent-engine=v3`)
- **Dependencies**: Zero third-party dependencies (Node.js built-ins only)

## Prerequisites & Setup

1. Install [Kiro CLI](https://kiro.dev/docs/cli/) `3.x` (tested against the `3.14.0` ACP V3 contract) and authenticate locally.
2. Ensure `kiro-cli` is available on `PATH` or at `~/.local/bin/kiro-cli` (or set `KIRO_BINARY` / `KIRO_CLI_BINARY`).
3. AgentHub downloads and SHA-256 verifies this plugin from `registry.json` automatically.

## Environment Variables

| Variable | Description |
| --- | --- |
| `KIRO_BINARY` | Explicit path to the `kiro-cli` executable (highest priority). |
| `KIRO_CLI_BINARY` | Secondary explicit path override to `kiro-cli`. |
| `KIRO_WORKSPACE_TRUST` | Optional workspace trust mode: `trusted` or `untrusted` (passes `--workspace-trust=<mode>`). |
| `KIRO_PROBE_TIMEOUT_MS` | Optional positive integer timeout in ms (`1..2147483647`) for `agenthub/probe` `--version` checks (default `2500`). Invalid values fall back to default. |
| `KIRO_REQUEST_TIMEOUT_MS` | Optional positive integer timeout in ms (`1..2147483647`) for control RPCs (`initialize`, `session/new`, `session/load`, `session/set_config_option`; default `30000`). Wedged children are force-killed (`SIGKILL`) and reset so subsequent requests recover. |
| `KIRO_PROMPT_TIMEOUT_MS` | Optional positive integer timeout in ms (`1..2147483647`) for `session/prompt` turns (default `600000`). On timeout, cancels the dispatched prompt and its pending permission requests before returning `-32001`. Queued turns remain available. |
| `KIRO_METADATA_TIMEOUT_MS` | Optional timeout in ms for `agenthub/discover`, `agenthub/models`, and `agenthub/history` (default `4000`, max `5000`, staying well within AgentHub's 6-second metadata RPC limit). |

## ACP V3 Protocol Behavior

- **Strict V3 Engine**: Always spawns `kiro-cli acp --agent-engine=v3` and never passes removed V2-only flags (`--agent`, `--model`, `--effort`, `--trust-all-tools`, `--trust-tools`).
- **Capability Negotiation**: Negotiates V3 support from `initialize` response fields (`agentInfo.version`, `agentCapabilities`, and `agentCapabilities._meta.kiro.extensionMethods`) rather than `protocolVersion` alone (`1` is used by both V2 and V3).
- **Workspace Trust**: Forwards `--workspace-trust=trusted|untrusted` when configured, captures `workspace-trust:` stderr diagnostics, and maps untrusted `-32602` rejections into structured JSON-RPC errors.
- **Session Lifecycle**:
  - `session/new`: Forwards requested `_meta.model` via `_meta.kiro.modelId` and applies `session/set_config_option` when advertised `configOptions` differ.
  - `session/load`: Registers `session/update` listeners before loading and re-sends `cwd` and `mcpServers`.
  - `session/prompt`: Streams `session/update` notifications and settles turns strictly on the JSON-RPC response (not `TurnEnd`).
  - `session/cancel`: Forwards cancellation to Kiro CLI and settles pending permissions cleanly.
- **Bidirectional Permissions & Recovery**:
  - Forwards `session/request_permission` preserving exact agent-supplied `options[]` without inventing or mutating options.
  - Preserves `tool_call_update` notifications with `_meta.kiro.failureReason` (`denied`, `cancelled`, `error`).
  - Recovers cleanly on subsequent turns after permission denial, cancellation, or unexpected child process exit.
- **Server-Backed Metadata (No Disk Reads)**:
  - `agenthub/probe`: Uses `inspectKiroBinary` to diagnose missing paths, directories, and POSIX `EACCES` (`X_OK`) on `KIRO_BINARY` / `KIRO_CLI_BINARY` (skipping POSIX `X_OK` on Windows), runs `--version` with `KIRO_PROBE_TIMEOUT_MS` (`2500` ms), `1 MiB` `maxBuffer`, and `killSignal: "SIGKILL"`, and returns `available: false` with sanitized category errors (never raw `stderr`) on spawn errors, timeouts, signals, non-zero exits, or V2 versions (`major < 3`).
  - `agenthub/discover`: Queries ACP `session/list` with bounded timeout and graceful empty fallback when signed out or unavailable.
  - `agenthub/models`: Extracts models from advertised `configOptions` / `availableModels`.
  - `agenthub/history`: Replays history via `session/load` update capture without reading Kiro V3 internal files from disk.
- **Bounded Diagnostics & RPC Timeouts**:
  - Caps child `stderr` capture at 4096 bytes and classifies unexpected exits into fixed categories (signal, authentication, permission, missing binary or dependency, network or rate-limit, process exit) with recovery hints and zero raw `stderr` leakage, while preserving structured `workspace-trust:` diagnostics on `-32602`.
  - Guards child lifecycle with `proc`-scoped pending requests, `signalCode === null` checks, `stdin` `error` handling, and single-fire `error`/`close` handlers so stale children never clobber a new child.
  - Enforces `KIRO_REQUEST_TIMEOUT_MS` on control RPCs (force-killing and resetting wedged children) and `KIRO_PROMPT_TIMEOUT_MS` on `session/prompt` (forwarding `session/cancel` with the native `sessionId` before rejecting).
- **Windows Shim Support**: Exports `resolveSpawnSpec` to resolve Windows `.cmd`/`.bat` npm shims directly to Node JS entrypoints and guard shell fallback arguments.

## Verification Status

### Verified (Automated CI & Fake-CLI E2E Tests)

- Manifest schema v1, unique `kiro_` session prefix, and deterministic SHA-256 `registry.json` packaging.
- Syntax (`scripts/check-syntax.mjs`) and UTF-8/LF hygiene (`scripts/check-hygiene.mjs`).
- Present, missing, directory, and POSIX `0644` (`EACCES`) binary `agenthub/probe` checks, plus crashing, `SIGKILL` timeout, and V2 (`2.1.0`) probe rejection and graceful metadata degradation.
- Sanitized child exit classification (authentication, permission, missing binary/dependency, network/rate-limit, generic process exit) with raw `stderr` canary non-leak assertions and unrelated `stderr` isolation on `-32602` `workspace-trust:` errors.
- Bounded control timeout (`KIRO_REQUEST_TIMEOUT_MS`) with `SIGKILL` recovery for wedged children, prompt timeout (`KIRO_PROMPT_TIMEOUT_MS`) with native `sessionId` `session/cancel` forwarding, and invalid timeout env var fallback.
- V3 capability negotiation (`agentInfo.version`, `agentCapabilities`, `agentCapabilities._meta.kiro.extensionMethods`) and V2-only rejection.
- Spawned argv enforcement (`acp --agent-engine=v3`, zero V2-only flags).
- Workspace trust flags (`--workspace-trust=trusted` and `--workspace-trust=untrusted`) and `-32602` + `workspace-trust:` stderr structured error mapping.
- Server-backed `agenthub/discover`, `agenthub/models`, and `agenthub/history` replay (plus signed-out fallback).
- 2-turn streaming conversation, model selection via `_meta.kiro.modelId` / `session/set_config_option`, and response-based turn settlement.
- Bidirectional `session/request_permission` (exact `options[]` preservation, allow, deny with `_meta.kiro.failureReason: "denied"`, and post-denial recovery).
- `session/cancel` (with `_meta.kiro.failureReason: "cancelled"`) and post-cancel recovery.
- Unexpected child exit cleanup and respawn recovery.
- Windows `.cmd` shim resolution and shell metacharacter rejection (`resolveSpawnSpec`).

### Untested (Not Executed in Isolated CI)

- Real upstream `kiro-cli` `3.14.0` binary execution.
- Live AWS Builder ID / IAM Identity Center authentication and paid backend API calls.
- Native Windows host execution (Windows `.cmd` shim logic is unit-tested via `resolveSpawnSpec(..., "win32")`).
