# ZCode Agent ACP Plugin (`zcode`)

Zero-dependency AgentHub ACP adapter for **ZCode Agent**, combining read-only local SQLite (`node:sqlite`) session discovery and history replay with `zcode.cjs` app-server stdio proxying.

## Overview

- **Plugin ID**: `zcode`
- **Category**: `agent`
- **Session Prefix**: `zcode_` (also recognizes legacy `sess_` via `session_prefixes`)
- **Aliases**: `z_code`
- **Protocol**: AgentHub ACP JSON-RPC 2.0 stdio adapter (`node adapter.mjs`) bridging to ZCode's `zcode.cjs` app-server.
- **Capabilities**: `discover: true`, `launch: true`, `resume: true`, `models: true`, `history: true`, `approvals: true`.

## Prerequisites & Installation

1. Install **ZCode** so `zcode.cjs` is available in one of the standard installation locations (`~/.zcode/resources/glm/zcode.cjs`, `/opt/zcode/resources/glm/zcode.cjs`, or Windows `Program Files` / `AppData\Local\Programs\zcode\resources\glm\zcode.cjs`), or set `ZCODE_APP_SERVER_PATH` explicitly.
2. Run with **Node.js 24+** (required for built-in `node:sqlite`).

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `ZCODE_APP_SERVER_PATH` | *(auto-discovered)* | Explicit path to ZCode's `zcode.cjs` app-server script. Missing, directory, or inaccessible paths report explicit diagnostics on `agenthub/probe`. |
| `ZCODE_DB` | `~/.zcode/cli/db/db.sqlite` | Explicit path to the ZCode SQLite database used for local session discovery and history replay. |
| `NODE_BINARY` | `process.execPath` | Optional Node.js binary override used when launching `zcode.cjs`. |
| `ZCODE_REQUEST_TIMEOUT_MS` | `30000` | Positive integer timeout in ms for control RPCs (`initialize`, `session/new`, `session/load`, etc.). |
| `ZCODE_PROMPT_TIMEOUT_MS` | `600000` | Positive integer timeout in ms for `session/prompt` turns. |

## Protocol & Safety Behavior

- **Local SQLite Discovery & History**: Uses built-in `node:sqlite` to read local ZCode sessions and history from `~/.zcode/cli/db/db.sqlite` (or `ZCODE_DB`) with `zcode_` prefix normalization.
- **App-Server Proxy & Approvals**: Launches `zcode.cjs` via Node.js, proxies `session/new`, `session/load`, `session/prompt`, `session/cancel`, streaming `session/update`, and bidirectional `session/request_permission`.
- **Sanitized Diagnostics & Timeouts**: Bounds child `stderr` capture to `4096` bytes for failure classification without echoing raw `stderr` into JSON-RPC responses, and enforces `ZCODE_REQUEST_TIMEOUT_MS` and `ZCODE_PROMPT_TIMEOUT_MS`.

## Verification Status

### Verified (Automated in `scripts/validate-plugins.mjs`)

- Manifest v1 schema, SHA-256 digests, byte sizes, and deterministic `registry.json` packaging.
- `agenthub/probe` with missing app-server script, invalid `ZCODE_APP_SERVER_PATH` overrides, and isolated fake app-server fixtures.
- Local SQLite `agenthub/discover`, `agenthub/history`, and `agenthub/models` against temporary test databases.
- Isolated fake `zcode.cjs` session creation, streaming prompts, resume, approvals, and cancellation.

### Untested (Requires External Environment / Live Credentials)

- Live execution against a real ZCode desktop/CLI installation and live model provider credentials.
- Native Windows host execution.
