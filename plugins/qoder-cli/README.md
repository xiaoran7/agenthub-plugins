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
- **Hardened Probes, Sanitized Diagnostics & Bounded Timeouts**:
  - Validates explicit `QODER_BINARY` overrides (missing paths, directories, and POSIX `X_OK` executability) and enforces `X_OK` during `PATH` lookup while preferring `qodercli` over `qoder`.
  - Fails closed in `agenthub/probe` on spawn errors (`EACCES`, `ENOENT`, `ETIMEDOUT`, `ENOEXEC`), signals, non-zero exits, or broken `.cmd` shims, using `killSignal: "SIGKILL"` and a 1 MiB `maxBuffer` cap without leaking raw `stderr` or host paths.
  - Captures up to 4 KiB of child `stderr` locally to classify authentication, permission, missing binary/dependency, network/rate-limit, signal, and generic exits into sanitized guidance without echoing raw `stderr`.
  - Enforces bounded control RPC timeouts (`QODER_REQUEST_TIMEOUT_MS`, default `30000` ms) with forced termination and fresh-child recovery, prompt timeouts (`QODER_PROMPT_TIMEOUT_MS`, default `600000` ms) with native-session `session/cancel`, and session-scoped permission cleanup so cancelling or timing out one session drops only its stale permission replies.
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
   - `QODER_PROBE_TIMEOUT_MS`: timeout in milliseconds for `agenthub/probe` version checks (default: `2500`).
   - `QODER_REQUEST_TIMEOUT_MS`: timeout in milliseconds for control RPCs (`initialize`, `session/new`, `session/load`; default: `30000`).
   - `QODER_PROMPT_TIMEOUT_MS`: timeout in milliseconds for `session/prompt` turns (default: `600000`).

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

### Verified (Automated in `scripts/validate-plugins.mjs` & `scripts/validate-qoder-cli.mjs`)

- Manifest v1 schema, unique `qoder_` session prefix, and SHA-256 / byte-length registry determinism.
- Integer `protocolVersion: 1` handshake with fake CLI enforcing integer-only `protocolVersion`.
- Missing CLI and invalid `QODER_BINARY` override handling (missing path, directory, and `0644` `EACCES`): `agenthub/probe` returns `available: false` with sanitized diagnostics; `session/new` returns a structured JSON-RPC error without crashing.
- Fail-closed probe hardening: non-zero exit (code 2), signal termination (`SIGTERM`), `SIGTERM`-ignoring timed-out probes (`QODER_PROBE_TIMEOUT_MS` + `SIGKILL`), offline `package.json` fast path gated on executability and valid `.cmd` shims, and non-leakage of raw `stderr` or host paths.
- Bounded 4 KiB child `stderr` exit classification (authentication, permission, missing dependency, network/rate-limit, signal, and generic exits) with secret canary non-leak checks.
- Control RPC timeout (`QODER_REQUEST_TIMEOUT_MS`) terminating hung children and recovering on the next request while ignoring stale `close` events from replaced children.
- Prompt timeout (`QODER_PROMPT_TIMEOUT_MS`) forwarding `session/cancel` with the native session ID and session-scoped `hostPermissions` cleanup (dropping stale replies for cancelled/timed-out sessions without affecting other active sessions).
- Binary preference: `qodercli` preferred over `qoder` on `PATH` with POSIX `X_OK` executability checks.
- Two-turn streaming conversation (`session/update` chunks), bidirectional `session/request_permission`, `session/load`, and `session/cancel` notification forwarding with `qoder_` prefix stripping.
- Offline `agenthub/discover` and `agenthub/history` with a space-and-CJK working directory, full 5-level title precedence, `QODER_CLI_HOME` fallback, async transcript summary caching, and path traversal + symlink escape rejection.
- Windows `.cmd` npm shim resolution and execution in a space-and-CJK path via `process.execPath` with `windowsHide: true` and without `shell: true`, plus rejection of unresolvable `.cmd` shims.

### Untested / Not Verified in CI

- Live authenticated Qoder CLI sessions against upstream Qoder backend APIs (intentionally excluded from CI to avoid credentials and paid API calls).
- Native Windows OS execution (validated on Linux via `platform = "win32"` shim resolution and real child-process execution in space-and-CJK directories).
- Offline model listing (`capabilities.models` intentionally set to `false`).
