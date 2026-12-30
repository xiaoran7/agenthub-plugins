# ccusage Read-Only Usage Tool Plugin (`ccusage`)

Zero-dependency AgentHub read-only tool adapter for [`ccusage`](https://github.com/ryoppippi/ccusage) (`ccusage --json --offline`), surfacing local AI CLI token usage and cost summaries by day, week, month, and recent sessions.

## Overview

- **Plugin ID**: `ccusage`
- **Category**: `tool`
- **Session Prefix**: `ccusage_`
- **Aliases**: `cc-usage`, `usage`
- **Protocol**: Read-only ACP stdio tool adapter (`node adapter.mjs`); rejects agent session RPCs (`session/new`, `session/load`, `session/prompt`) with JSON-RPC `-32601`.
- **Capabilities**: `discover: true`, `history: true`, `launch: false`, `resume: false`, `models: false`, `approvals: false`.

## Prerequisites & Installation

Install `ccusage` globally so it is available on `PATH` or in a standard user bin directory:

```bash
npm install -g ccusage
ccusage --version
```

Alternatively, point `CCUSAGE_BINARY` directly to the `ccusage` executable (or `.cmd` shim on Windows).

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `CCUSAGE_BINARY` | *(auto-discovered)* | Explicit path to the `ccusage` executable. Checked before standard user bin directories and `PATH`. |
| `CCUSAGE_TIMEZONE` | *(system local)* | Optional timezone identifier passed to `ccusage` report grouping (validated against `/^[A-Za-z0-9_/+.-]{1,64}$/`). |

## Protocol & Safety Behavior

- **Bounded Read-Only Views**: `agenthub/discover` returns 4 static, non-resumable (`resumable: false`) report views: `ccusage_daily_7d`, `ccusage_weekly_4w`, `ccusage_monthly_3m`, and `ccusage_sessions_10`.
- **Offline & Telemetry-Disabled Execution**: `agenthub/history` invokes `ccusage` asynchronously with `--json --offline` and sets `DO_NOT_TRACK=1`, `CCUSAGE_TELEMETRY_DISABLED=1`, `LOG_LEVEL=0`, and `NO_COLOR=1`.
- **Timeouts, Cancellation, & Sanitization**:
  - `agenthub/probe` runs `ccusage --version` with a `2500 ms` timeout; `agenthub/history` enforces a `4500 ms` timeout, `256 KiB` stdout cap, and `session/cancel` process termination.
  - Raw `stdout`/`stderr`, local paths, and raw session/project identifiers are sanitized and never echoed in JSON-RPC error responses or report output.
- **Windows `.cmd` Shim Resolution**: `resolveSpawnSpec` resolves npm `.cmd`/`.bat` shims directly to `process.execPath` with `windowsHide: true` and rejects unsafe shell metacharacters on shell fallback.

## Verification Status

### Verified (Automated in `scripts/validate-ccusage.mjs` via `scripts/validate-plugins.mjs`)

- Manifest v1 schema, tool capability constraints, SHA-256 digests, and deterministic `registry.json` packaging.
- `agenthub/probe` with fake CLI, missing binary remediation text, non-zero exit (`2`) sanitization, and hang timeout reaping.
- `agenthub/discover` static views and `agenthub/history` daily/weekly/monthly/session JSON parsing, deduplication, `CCUSAGE_TIMEZONE` handling, missing-price `N/A` formatting, output truncation, and `session/cancel` interruption.
- Explicit `-32601` rejection of `session/new`, `session/load`, and `session/prompt`.
- Windows `.cmd` shim resolution via `resolveSpawnSpec(..., "win32")`.

### Untested (Requires External Environment)

- Live execution against a real installed `ccusage` CLI binary and real local usage logs.
- Native Windows host execution (verified via `platform = "win32"` unit tests on Linux).
