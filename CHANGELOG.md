# Changelog

## [Unreleased]

### Added

- **`cursor_cli` (`plugins/cursor-cli`)**：新增零依赖原生 Cursor CLI ACP stdio 代理插件（验证基于上游 `2026.12.23-045d656`），支持跨平台安全二进制发现（含 `CURSOR_AGENT_BINARY` / `CURSOR_CLI_BINARY`、官方安装路径、避免 `PATH` 冲突的 `agent` 身份校验回退与 Windows `.cmd`/`.bat` 垫片 `cmd.exe /d /s /c` 解析）、`initialize` (`protocolVersion: 1`)、非阻塞 `agenthub/probe`、工作区 `cwd` 透传、`cursor_` 会话前缀双向映射、流式 `tool_call`/`tool_call_update` 与 `session/request_permission` 桥接、无头未登录 `-32000` 可操作报错（不自动触发浏览器登录）；同步更新 `registry.json` 并在 `scripts/validate-plugins.mjs` 补齐隔离 fake-CLI 与 Windows `.cmd` 垫片回归测试。

### Changed

- Extracted shared CLI argument parsing, file discovery, and staged Git blob reading helpers from `scripts/check-syntax.mjs` and `scripts/check-hygiene.mjs` into zero-dependency `scripts/check-utils.mjs`, preserving full compatibility for `--staged` index checks (including empty staged files and `git show` blob reads) and `--root <dir>` custom-root scans (including non-Git directory-walk fallback, symlink skipping, excluded directories, exit codes, and CLI error handling).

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
