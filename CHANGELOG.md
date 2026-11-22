# Changelog

## [1.0.2] - 2026-11-22

- Fixed Windows `EINVAL` failures in `gemini_cli` (`1.0.1`) and `grok_build` (`1.0.1`) adapters when launching `.cmd`/`.bat` CLI shims under Node.js 22+/24+ by resolving npm JS entrypoints cleanly and guarding shell fallback arguments.

## [1.0.1] - 2026-11-20

- Updated `zcode` manifest (`1.0.1`) with `session_prefixes: ["zcode_", "sess_"]` so legacy v2.7.x `sess_*` ZCode sessions continue routing and loading cleanly.
- Propagated optional `session_prefixes` in `scripts/build-registry.mjs` and aligned plugin ID length bounds (`2..64` chars) in `scripts/validate-plugins.mjs`.

## [1.0.0] - 2026-11-20

- Initial release of the official AgentHub ACP plugin registry (`schema_version: 1`).
- Added `zcode` (`plugins/zcode`): ZCode / OpenCode ACP adapter with SQLite session discovery, token/context stats, history loading, model catalog, and interactive permission bridging.
- Added `grok_build` (`plugins/grok-build`): xAI Grok Build ACP adapter with `~/.grok` session discovery, `updates.jsonl` history loading, model discovery, and streaming execution.
- Added `gemini_cli` (`plugins/gemini-cli`): Google Gemini CLI ACP adapter with `~/.gemini/tmp/*/chats` session discovery, history loading, model discovery, and `gemini --experimental-acp` proxy.
- Added `scripts/build-registry.mjs` and `scripts/validate-plugins.mjs` for deterministic SHA-256 registry packaging and live stdio protocol verification.