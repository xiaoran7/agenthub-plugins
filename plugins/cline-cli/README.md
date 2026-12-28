# Cline CLI ACP Plugin (`cline_cli`)

Zero-dependency AgentHub ACP adapter for standalone [Cline CLI](https://github.com/cline/cline) (`cline@3.0.77` / `cli-v3.0.77`).

## Overview

- **Plugin ID**: `cline_cli`
- **Session Prefix**: `cline_`
- **Aliases**: `cline`
- **Protocol**: Native ACP stdio proxy over `cline --acp` (does **not** use non-ACP `cline --json` mode, because upstream `apps/cli/src/utils/approval.ts` rejects non-TTY approvals when auto-approve is disabled).
- **Capabilities**: `discover`, `launch`, `resume`, `models`, `history`, `approvals`.

## Standalone CLI Storage vs IDE Extension Boundary

This adapter reads **only** standalone Cline CLI local storage under `~/.cline/data/` and never reads or modifies VS Code or JetBrains IDE extension storage:

- `data/db/sessions.db` — read-only SQLite discovery via `node:sqlite` (`{ readOnly: true }`), with automatic fallback/merge from `data/sessions/<id>/`.
- `data/sessions/<id>/` — session history loading with strict `isValidNativeSessionId` validation, directory containment checks, and `fs.realpathSync` symlink-escape protection.
- `data/settings/providers.json` and `data/settings/global-settings.json` — configured model discovery.

### Environment Overrides

- `CLINE_BINARY`: Explicit path to the `cline` executable. Invalid overrides (missing path, directory, or inaccessible file) are reported explicitly by `agenthub/probe` and child launch.
- `CLINE_DIR`: Overrides `~/.cline` (data directory resolves to `$CLINE_DIR/data`).
- `CLINE_DATA_DIR`: Overrides the data directory directly (takes precedence over `CLINE_DIR`).
- `CLINE_PROBE_TIMEOUT_MS`: Timeout in milliseconds for `agenthub/probe` (`cline --version`, default `2500`). All three timeout settings accept decimal integers from `1` to `2147483647`; invalid values fall back to the default.
- `CLINE_REQUEST_TIMEOUT_MS`: Timeout in milliseconds for ACP control requests (`initialize`, `session/new`, `session/load`, `session/set_mode`, `session/set_config_option`; default `30000`). Non-numeric or non-positive values fall back to the default.
- `CLINE_PROMPT_TIMEOUT_MS`: Timeout in milliseconds for `session/prompt` turns (default `600000`). Non-numeric or non-positive values fall back to the default.

## Safety & Protocol Behavior

- **Strict No-Auto-Approve Policy**:
  - The adapter spawns `cline --acp` with no auto-approve flags and explicitly rejects `-y`, `--yolo`, `--auto-approve`, `--autoapprove`, `-z`, and `--zen`.
  - Any incoming ACP `session/set_config_option` targeting `auto_approve` is rejected with JSON-RPC `-32602` and never forwarded to `cline --acp`.
  - `auto_approve` entries are stripped from surfaced `configOptions`.
  - All file edits and tool calls route through bidirectional ACP `session/request_permission` (`allow_once`, `allow_always`, `reject_once`).
- **Plan / Act Mode Forwarding & Turn-1 Caveat (`cli-v3.0.77`)**:
  - `plan` or `act` mode passed via `permissionMode` or `_meta.mode` on `session/new`, `session/load`, or `session/prompt` is forwarded via ACP `session/set_mode` **before** turn 1 starts.
  - Because upstream `cline@3.0.77` (`cli-v3.0.77`) does not rebuild an existing `sessionManager` after turn 1, the adapter tracks whether turn 1 has started per session and rejects explicit mid-session `session/set_mode` switches to a different mode after turn 1 (start or reload a session to switch mode).
- **Hardened Probe, Exit Diagnostics, & Timeouts**:
  - `agenthub/probe` validates `CLINE_BINARY` overrides before running `cline --version` (bounded by `CLINE_PROBE_TIMEOUT_MS` and a `1 MiB` buffer) and returns `available: false` with sanitized diagnostics on spawn errors (`ETIMEDOUT`, `EACCES`, `EPERM`, `ENOENT`, `ENOEXEC`), signal terminations, or non-zero exits.
  - Child `stderr` is captured in a bounded `4096`-byte buffer for local classification into fixed error categories (signal termination, authentication error, permission error, missing binary or dependency, network or rate-limit error, or process exit error) without leaking raw `stderr` into JSON-RPC responses.
  - Guarded `error`, `close`, and `stdin` error listeners prevent uncaught `EACCES`/`EPIPE` crashes and ensure per-child cleanup without affecting a newer spawned child.
  - Timed-out `session/prompt` calls emit a best-effort `session/cancel` notification for the active native session ID. Timed-out probes and control requests force-stop the stalled process even if it ignores `SIGTERM`. The next request starts a fresh child without accepting late updates from the old one.
- **Windows `.cmd` Shim Resolution**:
  - `resolveSpawnSpec` resolves npm-generated `cline.cmd` shims — including extensionless targets such as `node_modules/cline/bin/cline` — directly to `process.execPath` with `windowsHide: true`, avoiding Node.js 22+/24+ `EINVAL` spawn errors while preserving `bin/ca-certs.cjs` CA certificate initialization.
  - Unrecognized `.cmd`/`.bat` shims fall back to `shell: true` only after rejecting unsafe shell metacharacters.

## Verification Status

### Verified (Automated in `scripts/validate-plugins.mjs`)
- Manifest v1 schema, SHA-256 digests, byte sizes, and deterministic `registry.json` generation.
- `agenthub/probe` when `cline` is available (isolated fake CLI), missing, overridden with a missing path or directory, non-executable (`0644` `EACCES`), exiting non-zero (exit `2`), or exceeding `CLINE_PROBE_TIMEOUT_MS`.
- Child spawn `EACCES` resilience (adapter stays alive), sanitized exit diagnostics without raw `stderr` leakage, `CLINE_REQUEST_TIMEOUT_MS` stalled-child recovery, and `CLINE_PROMPT_TIMEOUT_MS` `session/cancel` forwarding.
- Local `~/.cline/data/` `agenthub/discover` (read-only `sessions.db` + `data/sessions/` fallback), `agenthub/history`, and `agenthub/models`.
- Path-traversal and symlink-escape rejection on `agenthub/history`, `session/load`, and `session/prompt`.
- Isolated fake `cline --acp` end-to-end tests:
  - Spawned args verified to be `["--acp"]` with zero auto-approve flags.
  - `session/new` + streaming `session/update` with `cline_` prefix translation.
  - Plan and Act mode forwarding via `session/set_mode` before turn 1, plus post-turn-1 mode switch guard.
  - Two-turn `session/prompt` and `session/load` resume.
  - Bidirectional `session/request_permission` (`allow_once`, `allow_always`, `reject_once`).
  - Blocking `session/set_config_option` for `auto_approve` (`-32602`).
  - `session/cancel` forwarding and cancellation stop reason.
- Windows `resolveSpawnSpec` resolution of `cline.cmd` -> extensionless `node_modules/cline/bin/cline` and unsafe shell metacharacter rejection.

### Untested (Requires External Environment / Live Credentials)
- Live execution against a real installed `cline@3.0.77` binary and real LLM provider API calls.
- Live Windows host execution with `cline.cmd` and `@cline/cli-windows-x64/bin/cline.exe` (verified via cross-platform `platform = "win32"` unit tests on Linux).
