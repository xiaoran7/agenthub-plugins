# Changelog

## [Unreleased]

### Added & Changed

- **`opencode` (`plugins/opencode`)**：新增原生 [OpenCode](https://github.com/anomalyco/opencode) ACP 适配插件（`id: "opencode"`、`session_prefix: "opencode_"`、`aliases: ["opencode_cli"]`），支持 `OPENCODE_BINARY` / PATH 探测、Windows `.cmd`/`.bat` shim 解析、AgentHub `"1.0"` 与 `opencode acp` 整数 `protocolVersion: 1` 协议转换、流式 `session/update` 前缀重写、`session/cancel`、`session/load` / `session/resume`、`session/request_permission`（`once` / `always` / `reject`）双向审批，以及基于 ACP 的 `agenthub/discover`、`agenthub/history` 与 `agenthub/models`；并在 `scripts/validate-plugins.mjs` 中补充隔离的 fake-CLI 协议回归测试。
- **`zcode` (`plugins/zcode`)**：从 `plugin.json` 的 `aliases` 中移除 `"opencode"` 并将 `description` 更新为仅支持 ZCode，消除与独立 `opencode` 插件的路由冲突。

### Added & Improved (2026-12-26 PR Review Integration: `#7`)

- **仓库工程卫生与预提交门禁 (`#7`)**：新增零依赖 `scripts/check-syntax.mjs`、`scripts/check-hygiene.mjs`、`.githooks/pre-commit`、`.editorconfig`、`.gitattributes`，并在 `.github/workflows/ci.yml` 与 `AGENTS.md` 接入语法与纯 LF / UTF-8 校验门禁。

### Fixed & Improved (2026-12-25 PR Review Integration: `#2`, `#3`, `#4`)

- **`zcode` (`#2`)**：将会话发现中的关联子查询重构为集合查询（`DISCOVERY_SQL` + `ROW_NUMBER()` + `json_each`），在 `scripts/validate-plugins.mjs` 新增 `EXPLAIN QUERY PLAN` 回归校验以防止退化为关联标量子查询，并补充 `isMain` 入口守卫。
- **`grok_build` (`#3`)**：新增 `isValidNativeSessionId` 严格校验与 `resolveContainedSessionFile` 路径/符号链接逃逸防线，覆盖 `agenthub/history`、`session/load`、`session/prompt`、`session/cancel`，并补齐路径遍历与符号链接安全回归测试。
- **CI 与工程文档 (`#4`)**：新增 `.github/workflows/ci.yml`（固定动作 SHA、Node 24、`validate-plugins.mjs` 与 `registry.json` 确定性门禁）及 `AGENTS.md` 本地验证指南。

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
