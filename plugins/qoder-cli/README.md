# Qoder CLI ACP Plugin (`qoder_cli`)

Zero-dependency AgentHub ACP adapter for [Qoder CLI](https://www.npmjs.com/package/@qoder-ai/qodercli) (target upstream version: `@qoder-ai/qodercli@1.2.6`).

## Features

- **Stdio ACP Bridging (`--acp`)**:
  - Sends integer `protocolVersion: 1` during `initialize` (upstream `@qoder-ai/qodercli@1.2.6` rejects string versions such as `"1.0"` with `-32602`).
  - Supports `session/new`, `session/load`, `session/prompt`, `session/cancel` notifications, `session/request_permission` bidirectional approvals, and streaming `session/update` notifications.
  - Maps `qoder_`-prefixed AgentHub session IDs cleanly to and from native Qoder session IDs.
- **Fast Offline Metadata (`agenthub/probe`, `agenthub/discover`, `agenthub/history`)**:
  - Never spawns `qoder --acp` for probe, discover, or history, staying well inside AgentHub Runner's 6-second metadata RPC timeout despite upstream's ~7.8–8.6s cold start.
  - Resolves Qoder config root in upstream precedence order: `QODER_CONFIG_DIR`, `QODER_CLI_HOME/.qoder`, then `~/.qoder`.
  - Reads local JSONL transcripts under `<configDir>/projects/<sanitizedProjectDir>/<sessionId>.jsonl`, extracts the true `cwd` from JSONL records (avoiding lossy folder-name reversal for spaces and CJK paths), and applies title precedence: `customTitle` > `aiTitle` > `lastPrompt` > `summary` > first user message.
  - Enforces strict `nativeId` validation and `realpathSync` containment checks to prevent path traversal and symlink escape.
- **Windows `.cmd` npm Shim Support**:
  - Prefers `qodercli` with fallback to `qoder` (and supports `QODER_BINARY` override for isolated testing).
  - Resolves Windows `.cmd` npm shims directly to their JavaScript target and spawns `process.execPath` with `windowsHide: true` and without `shell: true`, preserving spaces and CJK characters in arguments and working directories.

## Setup

1. Install Qoder CLI globally:
   ```bash
   npm install -g @qoder-ai/qodercli
   ```
2. Authenticate Qoder CLI on your workstation before launching live sessions.
3. Optional environment overrides:
   - `QODER_BINARY`: explicit path to the `qodercli` or `qoder` binary.
   - `QODER_CONFIG_DIR`: explicit Qoder config directory (highest precedence).
   - `QODER_CLI_HOME`: base home directory containing `.qoder/` (used when `QODER_CONFIG_DIR` is unset).

## Capabilities

| Capability | Declared | Notes |
| --- | --- | --- |
| `discover` | `true` | Offline scan of `<configDir>/projects/*/*.jsonl` |
| `history` | `true` | Offline JSONL transcript reader with traversal/symlink protection |
| `launch` | `true` | Stdio ACP `session/new` + `session/prompt` |
| `resume` | `true` | Stdio ACP `session/load` + `session/prompt` |
| `approvals` | `true` | Bidirectional `session/request_permission` bridging |
| `models` | `false` | Offline model catalog listing is not verified for Qoder CLI |

## Verification Matrix (`@qoder-ai/qodercli@1.2.6`)

### Verified (Automated in `scripts/validate-plugins.mjs`)

- Manifest v1 schema, unique `qoder_` session prefix, and SHA-256 / byte-length registry determinism.
- Integer `protocolVersion: 1` handshake with fake CLI enforcing integer-only `protocolVersion`.
- Missing CLI handling: `agenthub/probe` returns `available: false` with install guidance; `session/new` returns a structured JSON-RPC error without crashing.
- Binary preference: `qodercli` preferred over `qoder` on `PATH`.
- Two-turn streaming conversation (`session/update` chunks), bidirectional `session/request_permission`, `session/load`, and `session/cancel` notification forwarding with `qoder_` prefix stripping.
- Offline `agenthub/discover` and `agenthub/history` with a space-and-CJK working directory, full 5-level title precedence, `QODER_CLI_HOME` fallback, and path traversal + symlink escape rejection.
- Windows `.cmd` npm shim resolution and execution in a space-and-CJK path via `process.execPath` with `windowsHide: true` and without `shell: true`, plus rejection of unresolvable `.cmd` shims.

### Untested / Not Verified in CI

- Live authenticated Qoder CLI sessions against upstream Qoder backend APIs (intentionally excluded from CI to avoid credentials and paid API calls).
- Native Windows OS execution (validated on Linux via `platform = "win32"` shim resolution and real child-process execution in space-and-CJK directories).
- Offline model listing (`capabilities.models` intentionally set to `false`).
