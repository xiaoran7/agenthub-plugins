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

You can also point the adapter to a specific executable via the `KIMI_BINARY` environment variable.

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
  - Isolated fake-CLI ACP contract tests in `scripts/validate-plugins.mjs` covering `agenthub/probe` (present and missing CLI), numeric `protocolVersion: 1` handshake, real `session/new` IDs, `-32602` invalid session ID rejection, multi-turn `session/prompt`, restart recovery across a fresh adapter process (both `session/resume` and replay-suppressed `session/load` fallback), separated non-duplicated `agent_thought_chunk` and `agent_message_chunk`, `session/cancel`, bidirectional `session/request_permission`, and Windows `.cmd` npm shim resolution.
- **Not tested in CI**:
  - Live or paid Moonshot API calls and real user authentication flows.
  - Native Windows host execution (Windows `.cmd` resolution is unit-tested cross-platform by passing `platform = "win32"`).
  - Undocumented `~/.kimi-code` local session discovery, history projection, or model catalog parsing (explicitly out of scope).
