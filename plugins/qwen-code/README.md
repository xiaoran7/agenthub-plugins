# Qwen Code ACP Plugin (`qwen_code`)

Official AgentHub ACP plugin for [Qwen Code](https://github.com/QwenLM/qwen-code) (verified against upstream `QwenLM/qwen-code` `v0.32.0`).

## Features

- **Native ACP stdio proxy**: Spawns `qwen --acp` over stdio NDJSON with Windows `.cmd` npm shim resolution (`resolveSpawnSpec`).
- **Full ACP session lifecycle**: Forwards `initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`, `session/request_permission`, `session/set_mode`, `session/set_model`, and `session/set_config_option` with `qwen_` session ID prefix rewriting.
- **Model switching & route preservation**: Applies `_meta.model` on `session/new` and `session/prompt` via `session/set_model` (falling back to `session/set_config_option` with `configId: "model"` when needed) while preserving `qwen-route:v1:` route-qualified model identifiers.
- **UTF-8 multi-byte streaming**: Decodes stdio with explicit UTF-8 `StringDecoder` and strict `\n` line splitting (stripping only trailing `\r`) so multi-byte Chinese UTF-8 chunks and `U+2028`/`U+2029` characters stream intact.
- **Tool call & result fidelity**: Forwards `tool_call` and `tool_call_update` payloads (`toolCallId`, `title`, `kind`, `status`, `locations`, `rawInput`, `content`, `rawOutput`) intact and reconstructs `tool_result` records during `agenthub/history` replay.
- **Strict `~/.qwen` history isolation**: Discovers and replays sessions exclusively under `QWEN_RUNTIME_DIR`, `QWEN_HOME`, or `~/.qwen/projects/<sanitized-cwd>/chats/<sessionId>.jsonl` with `<sessionId>.cwd.json` and `<sessionId>.title.json` sidecars and symlink/path-traversal guards. Never reads `~/.gemini` or `GEMINI_*` environment variables.

## Environment Variables

- `QWEN_BINARY`: Optional absolute path to the `qwen` executable (overrides `~/.local/bin` and `PATH` discovery).
- `QWEN_RUNTIME_DIR`: Optional override for the Qwen Code runtime directory containing `projects/` and `settings.json`.
- `QWEN_HOME`: Optional fallback override for Qwen Code home directory.
- `QWEN_MODEL`: Optional default model ID surfaced in `agenthub/models`.

## Verification Status

### Verified (automated local fake-CLI & fixture checks in `scripts/validate-plugins.mjs`)
- Manifest schema v1, unique `qwen_` prefix, and deterministic SHA-256 `registry.json` packaging
- Missing CLI structured error (`agenthub/probe` and `session/new`)
- Fake `qwen` CLI probe (`--version`)
- Multi-turn session (`session/new` + two `session/prompt` turns)
- Model switching (`_meta.model`, `qwen-route:v1:` preservation, `session/set_model` fallback to `session/set_config_option`, `session/set_mode`)
- Multi-byte Chinese UTF-8 chunk splitting across raw buffer boundaries and `U+2028`/`U+2029` preservation
- `tool_call` / `tool_call_update` field preservation and `tool_result` history replay reconstruction
- `session/cancel` forwarding and bidirectional `session/request_permission` bridging
- History isolation (`~/.qwen` vs `~/.gemini`), `.cwd.json` / `.title.json` sidecars, `QWEN_RUNTIME_DIR`, and path-traversal / symlink escape rejection
- Windows `.cmd` npm shim resolution unit tests (`resolveSpawnSpec`)

### Untested in CI / Sandbox
- Live authenticated Qwen API calls against remote endpoints (no real credentials or paid calls in CI)
- Native Windows host runtime execution (Windows `.cmd` resolution is unit-tested on Linux with `platform = "win32"`)
