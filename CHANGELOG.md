# Changelog

## [Unreleased]

### Added (P3 Magpie Usage Phase 1 — Merged-Contract Gate)

- **独立只读 Magpie 用量模块 (`plugins/magpie/usage.mjs`)**：零第三方依赖（Node 24+ 内置 ESM），在不提前创建 `plugins/magpie/plugin.json` 或 `plugins/magpie/adapter.mjs`、保持 `registry.json` 与 `main` 字节级一致的前提下，实现全部 8 项 P3 对齐规则（脱敏输入守卫、`rejected`/`handed_on`/零 token 非失败行过滤、`served -> model -> req` 与 `cloud/`/`models/`/`[1m]` 模型归一化、缓存命中率与含长上下文阈值及零费率 `cache_write` 保留的分档 `cost_split` 计费、缺失配额显式 `unknown` 状态、精确六元组与 15 秒/会话跨源去重、显式时区偏移本地日切分桶、离线降级 `unknown` 结构化返回与多账号严格隔离）。
- **离线合成对齐校验套件 (`scripts/validate-magpie-usage.mjs` + `scripts/validate-plugins.mjs`)**：使用内存与临时目录合成夹具验证上述 8 项能力及阶段二合并契约边界（阶段二 `adapter.mjs` / `plugin.json` 能力接入仍以 A1、P2、A5 合并至 `main` 为准入前提）。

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
