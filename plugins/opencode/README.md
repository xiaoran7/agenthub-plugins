# OpenCode ACP Plugin (`opencode`)

Zero-dependency AgentHub ACP adapter for [OpenCode](https://github.com/anomalyco/opencode), bridging AgentHub's JSON-RPC 2.0 stdio protocol to native `opencode acp`.

## Overview

- **Plugin ID**: `opencode`
- **Category**: `agent`
- **Session Prefix**: `opencode_`
- **Aliases**: `opencode_cli`
- **Protocol**: Native ACP stdio proxy over `opencode acp` (`node adapter.mjs`), translating AgentHub `"1.0"` to upstream integer `protocolVersion: 1`.
- **Capabilities**: `discover: true`, `launch: true`, `resume: true`, `models: true`, `history: true`, `approvals: true`.

## Prerequisites & Installation

Install [OpenCode](https://opencode.ai) so `opencode` is available on `PATH` or standard user bin directories:

```bash
npm install -g opencode-ai
opencode --version
```

Alternatively, point `OPENCODE_BINARY` directly to the `opencode` executable.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `OPENCODE_BINARY` | *(auto-discovered)* | Explicit path to the `opencode` executable. Checked before standard user directories and `PATH`. |
| `OPENCODE_PROBE_TIMEOUT_MS` | `2500` | Positive integer timeout in ms (`1..2147483647`) for `agenthub/probe` (`opencode --version`). |
| `OPENCODE_REQUEST_TIMEOUT_MS` | `30000` | Positive integer timeout in ms (`1..2147483647`) for ACP control requests (`initialize`, `session/new`, `session/load`, `session/resume`, etc.). |
| `OPENCODE_PROMPT_TIMEOUT_MS` | `600000` | Positive integer timeout in ms (`1..2147483647`) for `session/prompt` turns. |
| `OPENCODE_METADATA_TIMEOUT_MS` | `4500` | Timeout in ms for ACP-backed metadata queries (`agenthub/discover`, `agenthub/models`, `agenthub/history`; clamped to `500..5000`). |

## Protocol & Safety Behavior

- **Native ACP Translation**: Translates AgentHub `protocolVersion: "1.0"` to integer `1` for `opencode acp`, rewrites `opencode_` session prefixes on requests and streaming `session/update` notifications, and bridges `session/load` / `session/resume`, `session/cancel`, and bidirectional `session/request_permission` (`once`, `always`, `reject`).
- **ACP-Backed Metadata**: Implements `agenthub/discover`, `agenthub/history`, and `agenthub/models` via bounded ACP calls within `OPENCODE_METADATA_TIMEOUT_MS`, degrading gracefully when the CLI is absent.
- **Sanitized Diagnostics & Child Lifecycle**: Captures child `stderr` in a bounded `4096`-byte buffer for classification without echoing raw `stderr` into JSON-RPC responses, and cleans up stalled or exited child processes deterministically.
- **Windows `.cmd` Shim Resolution**: `resolveSpawnSpec` resolves npm `.cmd`/`.bat` shims directly to `process.execPath` with `windowsHide: true` and rejects unsafe shell metacharacters on shell fallback.

## Verification Status

### Verified (Automated in `scripts/validate-opencode.mjs` via `scripts/validate-plugins.mjs`)

- Manifest v1 schema, SHA-256 digests, byte sizes, and deterministic `registry.json` packaging.
- `agenthub/probe` with missing binary and isolated fake CLI.
- Isolated fake `opencode acp` end-to-end tests covering integer `protocolVersion: 1` handshake, `agenthub/discover`, `agenthub/history`, `agenthub/models`, `session/new`, `session/load`/`session/resume`, multi-turn `session/prompt` streaming, `session/cancel`, and bidirectional `session/request_permission`.
- Windows `.cmd` shim resolution via `resolveSpawnSpec(..., "win32")`.

### Untested (Requires External Environment / Live Credentials)

- Live execution against a real installed `opencode` binary and real LLM provider API credentials.
- Native Windows host execution (verified via `platform = "win32"` unit tests on Linux).
