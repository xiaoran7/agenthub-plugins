# Kimi CLI ACP Plugin (`kimi_cli`)

Zero-dependency Agent Client Protocol (ACP) proxy plugin for Moonshot AI's Kimi CLI (`kimi acp`).

## Upstream Repository

- **Active upstream**: [`MoonshotAI/kimi-code`](https://github.com/MoonshotAI/kimi-code) (`@moonshot-ai/kimi-code`), which provides the native `kimi acp` stdio JSON-RPC server.
- **Archived legacy upstream**: [`MoonshotAI/kimi-cli`](https://github.com/MoonshotAI/kimi-cli) (archived and replaced by `MoonshotAI/kimi-code`).

## Installation & Configuration

Install the Kimi CLI so `kimi` is available in `PATH` or `~/.local/bin`:

```bash
npm install -g @moonshot-ai/kimi-code
```

You can also point the adapter to a specific executable via the `KIMI_BINARY` environment variable. Invalid `KIMI_BINARY` overrides (missing path, directory, or inaccessible file) are reported explicitly by `agenthub/probe` and child startup.

### Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `KIMI_BINARY` | auto-discovered | Explicit path to the `kimi` executable (overrides `~/.local/bin` and `PATH` discovery). |
| `KIMI_PROBE_TIMEOUT_MS` | `2500` | Timeout in milliseconds for the `kimi --version` check during `agenthub/probe`. |
| `KIMI_ACP_REQUEST_TIMEOUT_MS` | `30000` | Timeout in milliseconds for control JSON-RPC calls (`initialize`, `session/new`, `session/load`, `session/resume`). |
| `KIMI_ACP_PROMPT_TIMEOUT_MS` | `600000` | Timeout in milliseconds for `session/prompt` turns; sends `session/cancel` to `kimi acp` when exceeded. |

## Capabilities

| Capability | Supported | Notes |
| --- | --- | --- |
| `launch` | Yes | Spawns `kimi acp`, initializes with numeric `protocolVersion: 1`, and preserves real upstream session IDs as `kimi_<native_id>`. |
| `resume` | Yes | Replay-free restart recovery: calls upstream `session/resume` first and falls back to `session/load` while suppressing replayed `session/update` notifications until load resolves. |
| `approvals` | Yes | Bridges bidirectional `session/request_permission` requests and responses. |
| `discover` | No | Intentionally disabled to avoid coupling to undocumented `~/.kimi-code` internal storage files. |
| `history` | No | Intentionally disabled to avoid coupling to undocumented `~/.kimi-code` internal storage files. |
| `models` | No | Intentionally disabled to avoid coupling to undocumented local model catalogs. |

## Protocol Behavior

- **Session IDs**: Upstream `kimi acp` session IDs are treated as opaque values. Outbound responses and notifications (`session/new`, `session/load`, `session/update`, `session/request_permission`) always prepend one `kimi_` layer (`kimi_<native_id>`), even if `<native_id>` itself starts with `kimi_` (for example, native `kimi_demo01` is exposed to the host as `kimi_kimi_demo01`). Inbound requests and notifications (`session/load`, `session/prompt`, `session/cancel`) strip at most one leading `kimi_` prefix before forwarding to `kimi acp`.
  - **Bare vs. prefixed ID ambiguity**: Although unprefixed IDs are accepted for convenience when the native ID does not start with `kimi_`, passing a bare native ID that starts with `kimi_` (e.g. `kimi_demo01`) is indistinguishable from passing the prefixed host ID for native `demo01`, because the adapter strips one leading `kimi_` prefix and routes it to `demo01`. Always pass the prefixed `sessionId` returned by `session/new` or `session/load` to avoid ambiguity.
  - Malformed IDs (path traversal, slashes, control characters, leading dashes, empty) are rejected with JSON-RPC `-32602`.
- **Streaming**: `agent_thought_chunk` and `agent_message_chunk` notifications are forwarded as distinct `session/update` events with prefixed `sessionId` and are never merged or re-emitted on turn completion.
- **Cancellation**: `session/cancel` notifications are forwarded to `kimi acp` using the native session ID.
- **Windows `.cmd` Shims**: Exports and uses `resolveSpawnSpec` to resolve Windows npm `.cmd`/`.bat` shims to their underlying `.mjs`/`.cjs`/`.js` entrypoint and guard fallback shell arguments against unsafe metacharacters.

## Verified vs Untested Boundaries

- **Verified**:
  - Manifest v1 structure, capability flags, and deterministic SHA-256 `registry.json` packaging.
  - Isolated fake-CLI ACP contract tests in `scripts/validate-kimi-cli.mjs` (invoked by `scripts/validate-plugins.mjs`) covering:
    - `agenthub/probe` healthy detection, missing CLI fallback, explicit missing/directory `KIMI_BINARY` override errors, `0644` non-executable `EACCES` (POSIX), non-zero exit and `SIGTERM` probes without `stderr` canary leaks, and `KIMI_PROBE_TIMEOUT_MS` timeout handling.
    - Numeric `protocolVersion: 1` handshake, real `session/new` IDs, opaque `kimi_` prefix isolation, `-32602` invalid session ID rejection, multi-turn `session/prompt`, restart recovery across a fresh adapter process (both `session/resume` and replay-suppressed `session/load` fallback), separated non-duplicated `agent_thought_chunk` and `agent_message_chunk`, immediate and in-flight `session/cancel`, and bidirectional `session/request_permission`.
    - Spawn `EACCES` resilience (POSIX), bounded 4 KiB child `stderr` classification into sanitized categories (`authentication error`, `process exit error`, etc.) without leaking raw `stderr` or bare `kimi_acp_exited`, and configurable `KIMI_ACP_REQUEST_TIMEOUT_MS` (with uninitialized-child `SIGTERM` recovery) and `KIMI_ACP_PROMPT_TIMEOUT_MS` (with `session/cancel` forwarding and follow-up recovery).
    - Windows `.cmd` npm shim resolution (`resolveSpawnSpec`).
- **Not tested in CI**:
  - Live or paid Moonshot API calls and real user authentication flows.
  - Native Windows host execution (Windows `.cmd` resolution is unit-tested cross-platform by passing `platform = "win32"`, and POSIX `chmod 0644` / `SIGTERM` fixtures are skipped on `win32`).
  - Undocumented `~/.kimi-code` local session discovery, history projection, or model catalog parsing (explicitly out of scope).
