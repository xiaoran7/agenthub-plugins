# Google Gemini CLI ACP Plugin (`gemini_cli`)

Zero-dependency AgentHub ACP adapter for [Google Gemini CLI](https://github.com/google-gemini/gemini-cli), combining local `~/.gemini` session discovery and history reading with native `gemini --experimental-acp` stdio proxying.

## Overview

- **Plugin ID**: `gemini_cli`
- **Category**: `agent`
- **Session Prefix**: `gemini_`
- **Aliases**: `gemini`
- **Protocol**: Native ACP stdio proxy over `gemini --experimental-acp` (`node adapter.mjs`).
- **Capabilities**: `discover: true`, `launch: true`, `resume: true`, `models: true`, `history: true`, `approvals: true`.

## Prerequisites & Installation

Install Google Gemini CLI and authenticate locally:

```bash
npm install -g @google/gemini-cli
gemini --version
```

Ensure `gemini` is available on `PATH` or `~/.local/bin` (or set `GEMINI_BINARY`).

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `GEMINI_BINARY` | *(auto-discovered)* | Explicit path to the `gemini` executable. Checked before `~/.local/bin`, npm global bin, and `PATH`. |
| `GEMINI_CLI_HOME` | `USERPROFILE` / `HOME` | Overrides the base home directory used to locate `.gemini/` local session transcripts and settings. |
| `GEMINI_PROBE_TIMEOUT_MS` | `2500` | Positive integer timeout in ms for `agenthub/probe` (`gemini --version`). |
| `GEMINI_ACP_REQUEST_TIMEOUT_MS` | `30000` | Positive integer timeout in ms for ACP control requests (`initialize`, `session/new`, `session/load`, etc.). |
| `GEMINI_ACP_PROMPT_TIMEOUT_MS` | `600000` | Positive integer timeout in ms for `session/prompt` turns. |

## Protocol & Safety Behavior

- **Local Session Discovery & History**: Reads local transcripts under `<GEMINI_CLI_HOME>/.gemini` with bounded async I/O concurrency (`16`), lightweight `(mtimeMs, size)` summary caching, and `gemini_` session ID prefix translation.
- **ACP Proxy & Bidirectional Approvals**: Proxies `session/new`, `session/load`, `session/prompt`, `session/cancel`, streaming `session/update`, and bidirectional `session/request_permission` to `gemini --experimental-acp`.
- **Sanitized Diagnostics & Timeouts**: Bounds child `stderr` capture to `4096` bytes for failure classification without echoing raw `stderr` into JSON-RPC responses, and enforces separate probe, control, and prompt timeouts.
- **Windows `.cmd` Shim Resolution**: `resolveSpawnSpec` resolves npm `.cmd`/`.bat` shims directly to `process.execPath` with `windowsHide: true` and rejects unsafe shell metacharacters on shell fallback.

## Verification Status

### Verified (Automated in `scripts/validate-plugins.mjs`)

- Manifest v1 schema, SHA-256 digests, byte sizes, and deterministic `registry.json` packaging.
- `agenthub/probe` with missing binary and isolated fake CLI.
- Local `~/.gemini` `agenthub/discover`, `agenthub/history`, and `agenthub/models` parsing and caching.
- Isolated fake `gemini --experimental-acp` session lifecycle, streaming updates, approvals, and cancellation.
- Windows `.cmd` shim resolution via `resolveSpawnSpec(..., "win32")`.

### Untested (Requires External Environment / Live Credentials)

- Live execution against a real installed `@google/gemini-cli` binary and real Google Gemini API credentials.
- Native Windows host execution (verified via `platform = "win32"` unit tests on Linux).
