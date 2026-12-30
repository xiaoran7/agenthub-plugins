# xAI Grok Build ACP Plugin (`grok_build`)

Zero-dependency AgentHub ACP adapter for **xAI Grok Build** (`grok`), supporting local `~/.grok` session discovery, history replay, model catalog lookup, and streaming remote prompt execution.

## Overview

- **Plugin ID**: `grok_build`
- **Category**: `agent`
- **Session Prefix**: `grok_`
- **Aliases**: `grok`, `grokbuild`
- **Protocol**: AgentHub ACP JSON-RPC 2.0 stdio adapter (`node adapter.mjs`).
- **Capabilities**: `discover: true`, `launch: true`, `resume: true`, `models: true`, `history: true`, `approvals: false`.

## Prerequisites & Installation

Install the xAI Grok Build CLI (`grok`) so it is available on `PATH` or `~/.local/bin`, and verify it runs:

```bash
grok --version
```

Alternatively, set `GROK_BINARY` to the explicit path of the `grok` executable.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `GROK_BINARY` | *(auto-discovered)* | Explicit path to the `grok` executable. Checked before standard user bin directories and `PATH`. |
| `GROK_HOME` | `~/.grok` | Overrides the Grok Build data directory used for local session discovery, history, and model metadata. |
| `GROK_PROBE_TIMEOUT_MS` | `2500` | Positive integer timeout in ms for `agenthub/probe` (`grok --version`). |
| `GROK_PROMPT_TIMEOUT_MS` | `600000` | Positive integer timeout in ms for `session/prompt` turns. |

## Protocol & Safety Behavior

- **Local Storage Containment**: Validates native session IDs with `isValidNativeSessionId` and resolves session files under `$GROK_HOME` using `fs.realpathSync` containment checks to prevent path traversal and symlink escapes.
- **Sanitized Diagnostics & Timeouts**: Captures child `stderr` in a bounded `4096`-byte buffer for sanitized failure reporting without leaking raw `stderr` into JSON-RPC responses, and enforces `GROK_PROBE_TIMEOUT_MS` and `GROK_PROMPT_TIMEOUT_MS`.
- **Windows `.cmd` Shim Resolution**: `resolveSpawnSpec` resolves npm `.cmd`/`.bat` shims directly to `process.execPath` with `windowsHide: true` and rejects unsafe shell metacharacters on shell fallback.

## Verification Status

### Verified (Automated in `scripts/validate-plugins.mjs`)

- Manifest v1 schema, SHA-256 digests, byte sizes, and deterministic `registry.json` packaging.
- `agenthub/probe` with missing binary and isolated fake CLI.
- Local `$GROK_HOME` `agenthub/discover`, `agenthub/history`, and `agenthub/models` parsing, plus path-traversal and symlink-escape rejection.
- Isolated fake `grok` CLI prompt streaming, resume, and cancellation flows.
- Windows `.cmd` shim resolution via `resolveSpawnSpec(..., "win32")`.

### Untested (Requires External Environment / Live Credentials)

- Live execution against a real installed `grok` CLI binary and xAI API credentials.
- Native Windows host execution (verified via `platform = "win32"` unit tests on Linux).
