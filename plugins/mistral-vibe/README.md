# Mistral Vibe Plugin (`mistral_vibe`)

Official AgentHub ACP plugin for [Mistral Vibe](https://github.com/mistralai/mistral-vibe) (`v3.2.9`), proxying AgentHub JSON-RPC 2.0 stdio requests to Mistral Vibe's native `vibe-acp` server and reading local `$VIBE_HOME` session logs and model configuration.

## Installation

Install Mistral Vibe CLI so that `vibe-acp` is available on your workstation:

```bash
uv tool install mistral-vibe
# or
pip install mistral-vibe
```

Verify the ACP entrypoint is installed:

```bash
vibe-acp --version
```

## Configuration & Path Resolution

- **Binary discovery (`vibe-acp`)**: checked in order:
  1. `VIBE_ACP_BIN` (explicit path override; missing paths, directories, and POSIX non-executable `EACCES` files return explicit `VIBE_ACP_BIN` diagnostics)
  2. `PATH`
  3. `~/.local/bin`
  4. `~/.vibe/bin`
- **Timeout configuration** (decimal integers from `1` to `2147483647` ms; invalid values use the defaults). Probes and stalled initialization are forcibly stopped even if the process ignores SIGTERM.
  - `VIBE_PROBE_TIMEOUT_MS`: `vibe-acp --version` probe timeout (default `2500` ms, `maxBuffer: 1 MiB`).
  - `VIBE_REQUEST_TIMEOUT_MS`: control RPC timeout for `initialize`, `session/new`, `session/load`, and `session/set_config_option` (default `30000` ms). If `initialize` times out before the child is ready, the wedged child is terminated and reset so subsequent requests recover cleanly.
  - `VIBE_PROMPT_TIMEOUT_MS`: `session/prompt` turn timeout (default `600000` ms). On timeout, the adapter forwards `session/cancel` with the native `sessionId` before rejecting.
- **Sanitized diagnostics**: child `stderr` is captured in a bounded 4 KiB buffer for local failure classification (authentication, permission, missing binary/dependency, network/rate-limit, signal termination, or process exit) without echoing raw `stdout` or `stderr` into JSON-RPC responses.
- **Data & config directory (`VIBE_HOME`)**: defaults to `~/.vibe`.
  - Model catalog: `$VIBE_HOME/config.toml` (`active_model` and `[[models]]`, falling back to `mistral-large-4-0` when absent).
  - Local sessions: `$VIBE_HOME/logs/session/<session_dir>/meta.json` and `messages.jsonl` (strict `realpath` containment blocks symlink escapes).

## Protocol & Capabilities

- **Manifest ID**: `mistral_vibe` (`session_prefix: "vibe_"`, aliases: `vibe`, `mistral-vibe`)
- **Upstream target**: `mistralai/mistral-vibe` `v3.2.9` (`agent-client-protocol==1.0.0`)
- **Protocol translation**:
  - Returns `protocolVersion: "1.0"` to AgentHub while initializing child `vibe-acp` with integer `protocolVersion: 1`.
  - Translates `vibe_` session prefixes across `session/new`, `session/load`, `session/prompt`, `session/cancel`, `session/update`, and `session/request_permission`.
  - Applies `_meta.model` on `session/new` and `session/prompt` via `session/set_config_option` (`configId: "model"`).
  - Bridges bidirectional `session/request_permission` decisions (`allow`, `reject_once`, `cancelled`, or error).
  - Reaps child `vibe-acp` processes deterministically on stdin close, `SIGINT`, or `SIGTERM` (close stdin, `SIGTERM`, 1500 ms grace window, escalate to `SIGKILL` or `taskkill /T /F` on Windows).

## Verification Coverage

### Verified (Automated CI / Synthetic Fixtures)

- Manifest schema, SHA-256 digests, byte sizes, and deterministic `registry.json` generation.
- Missing `vibe-acp` binary probe (`available: false`, clean error without crash) and explicit `VIBE_ACP_BIN` override diagnostics (missing path, directory, and POSIX `0644` `EACCES`).
- Probe timeout (`VIBE_PROBE_TIMEOUT_MS`), invalid timeout value fallback, and sanitized failure classification (`category=probe_exit`, `category=probe_timeout`, `category=process_exit`, `category=process_signal`, `401` authentication vs generic exit) with canary non-leak assertions.
- Bounded `VIBE_REQUEST_TIMEOUT_MS` (with wedged `initialize` termination and clean recovery on the next request) and `VIBE_PROMPT_TIMEOUT_MS` (with native `sessionId` `session/cancel` forwarding).
- Synthetic `vibe-acp` stdio server tests covering:
  - `initialize` (`"1.0"` externally, integer `1` to child `vibe-acp`)
  - `agenthub/probe` and `agenthub/models` (`config.toml` parsing and `mistral-large-4-0` fallback)
  - `session/new`, mid-session model switching via `session/set_config_option`, and 2-turn `session/prompt` streaming
  - `session/update` forwarding (`agent_thought_chunk`, `agent_message_chunk`, `tool_call`, `tool_call_update`, `usage_update`)
  - Bidirectional `session/request_permission` (allow and `reject_once`) and `session/cancel`
  - Local `agenthub/discover` and `agenthub/history` with path traversal (`-32602`) and symlink escape rejection
  - Child process reaping including escalation to `SIGKILL` for a `SIGTERM`-ignoring child
- Windows `.cmd` / `.exe` spawn resolution via `resolveSpawnSpec(..., "win32")` including shell metacharacter rejection.

### Untested (Not Executed in CI)

- Live Mistral API calls and real `vibe-acp` binary execution with user credentials.
- Native Windows runtime execution (`taskkill /T /F` and real `.cmd`/`.exe` shims on Windows).
- End-to-end `agenthub-runner` desktop/web UI integration.
