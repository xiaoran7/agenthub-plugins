# Changelog

## [Unreleased]

### Added

- **`mcp_inspector` (`plugins/mcp-inspector`)**: Added a zero-dependency, read-only MCP Inspector utility tool plugin (`category: "tool"`, `session_prefix: "mcpinsp_"`, `launch: false`, `resume: false`) aligned with `@modelcontextprotocol/inspector` v2.21.0 CLI (`--cli --format json --stored-auth-only --connect-timeout`), supporting `agenthub/probe`, isolated local `stdio` discovery (`agenthub/discover`), and read-only `initialize` + `tools/list --strict` inspection (`agenthub/history`, including exit code `6` `schemaFindings`) with a bounded `<= 3500ms` timeout, child process-tree reaping, Windows `.cmd` shim resolution, and explicit rejection of agent lifecycle methods, `tools/call`, and remote HTTP/SSE URLs.
- **Validation (`scripts/validate-plugins.mjs`)**: Added isolated fake `mcp-inspector` CLI + local fake stdio MCP server verification covering tool list output, `inputSchema` and `--strict` `schemaFindings` (exit code `6`), timeout and POSIX process-tree reaping (`ESRCH` PID check), missing CLI handling, two consecutive request rounds, unsupported agent/tool-call/remote-URL rejection, and Windows `.cmd` shim resolution. Untested boundaries (live Windows host `taskkill /T /F`, live upstream npm CLI binary, and real remote MCP servers) are documented in `plugins/mcp-inspector/README.md`.
- **`ccs` (`plugins/ccs`)**：新增零依赖 CCS (`kaitranntt/ccs` v8.11.1) `account` profile ACP stdio 适配插件（`id: "ccs"`，`session_prefix: "ccs_"`，`aliases: ["ccs_account"]`），支持只读非密钥账号配置发现、`CCS_NO_PRE_DISPATCH=1` 子进程隔离、`ccs_<profile>__<nativeId>` 复合会话绑定防跨账号恢复串扰、`settings`/`cliproxy` 配置显式拒绝引导、`session/cancel` 取消、脱敏分类的 CLI 失败诊断以及 Windows `.cmd` shim 解析，并在 `scripts/validate-plugins.mjs` 中补齐隔离伪 CLI 回归测试。
- **`augment_code` (`plugins/augment-code`)**：新增零依赖 Augment Code (`auggie --acp`) ACP 适配插件，支持本地 `~/.augment/sessions-v2` 会话发现、历史读取（含路径遍历与符号链接逃逸校验）、`auggie model list --json` 模型查询与回退、工作区/会话级子进程隔离（固定 `--acp --workspace-root <cwd> --no-discover-workspaces --no-cloud`，禁止 `--allow-indexing`）、上游整数 `protocolVersion: 1` 协商、自动以 `reject_once` 拦截 `Allow indexing for` 权限提示、Windows `.cmd` npm shim 解析（`resolveSpawnSpec`），并在 `scripts/validate-plugins.mjs` 补充 6 项离线假 CLI / shim 契约测试。
- **独立只读 Magpie 用量模块 (`plugins/magpie/usage.mjs` + `plugins/magpie/pricing.mjs`)**：零第三方依赖（Node 24+ 内置 ESM），实现全部 8 项 P3 对齐规则（脱敏输入守卫、`rejected`/`handed_on`/零 token 非失败行过滤、`served -> model -> req` 与 `cloud/`/`models/`/`[1m]` 模型归一化、缓存命中率与含长上下文阈值及零费率 `cache_write` 保留的分档 `cost_split` 计费、缺失配额显式 `unknown` 状态、精确六元组与 15 秒/会话跨源去重、显式时区偏移本地日切分桶、离线降级 `unknown` 结构化返回与多账号严格隔离）。
- **离线合成对齐校验套件 (`scripts/validate-magpie-usage.mjs` + `scripts/validate-plugins.mjs`)**：使用内存与临时目录合成夹具验证上述 8 项用量回归；当 `plugins/magpie/plugin.json` 尚未合入时校验 `registry.json` 无孤立 `magpie` 条目，合入集成后（与 `#40` 对齐）则校验实际 `gateway` 清单能力、入口文件与 `registry.json` 文件清单一致性。
- **`openclaw` (`plugins/openclaw`)**：新增零依赖本地 OpenClaw Gateway (`v2026.12.21`) ACP 桥接插件，支持 `agenthub/probe`、基于 `session/list` 的 `agenthub/discover`（离线/缺失优雅降级）、`cwd` 绝对路径归一化、强制空 `mcpServers: []`、脱敏子进程失败错误提示（固定错误类别、退出码与网关检查提示，不回传原始 stderr 或本机路径）、Gateway 断连透传与子进程自动重启恢复、`_meta` 与环境变量会话路由、双向 `session/request_permission` 审批转发及 Windows `.cmd` shim 解析，并在 `scripts/validate-plugins.mjs` 中补齐隔离 Fake-CLI 回归测试。
- **`magpie` 官方只读网关插件 (`plugins/magpie/`)**：新增零依赖 Node 24+ ACP 只读网关插件（`category: "gateway"`，非会话能力集 `discover/launch/resume/history/approvals: false`、`models: true`），支持显式数据面配置下的 `initialize`、`agenthub/probe` 健康探测、`agenthub/models` 模型目录（含上下文长度/模态/推理/工具/视觉能力分级与路由元数据），显式以 `-32601` 拒绝 `session/new`、`session/load`、`session/prompt`，并内置防 3xx 重定向、超时中止、401/403 不缓存 fail-closed、512 KiB 响应体上限、IPv6 字面量地址请求支持（如 `http://[::1]:<port>`）、跨源凭证剥离（显式非空但无效的 `MAGPIE_CREDENTIAL_ORIGIN` 禁止回退 base origin、抑制凭据发送并以 `invalid_config` fail-closed）与禁用/未配置零请求保障；同步在 `README.md` 说明只读能力、端点与凭据作用域及配置错误行为；严格遵守已合并契约门禁（不引入未合并的 A1/A3/P1 推测字段或 MCP 工具执行）。
- **本地隔离 HTTP 安全测试套件 (`scripts/validate-plugins.mjs`)**：新增基于临时本地 `node:http` 假服务器的 Magpie 网关安全回归测试，覆盖健康探测、模型能力分级与路由元数据、会话 RPC 拒绝、禁用/未配置零请求、HTTP 403 fail-closed 与非缓存、超时中止、HTTP 3xx 重定向拒绝、跨源凭证剥离、`MAGPIE_CREDENTIAL_ORIGIN` 未配置/合法异源/无效非空三组凭据作用域与 `invalid_config` 校验、IPv6 回环（`[::1]`）请求与同源/异源凭据校验以及响应体大小上限校验。
- **`copilot_cli` (`plugins/copilot-cli`)**: Added zero-dependency GitHub Copilot CLI ACP stdio plugin (`session_prefix: "copilot_"`, aliases `copilot`, `github_copilot`, `github-copilot`, verified capabilities `launch` and `approvals`) targeting upstream `@github/copilot@1.0.129`.
  - Implemented `agenthub/probe` with `COPILOT_AUTO_UPDATE=false`, `COPILOT_CLI_BIN`/PATH/Windows `.cmd` shim discovery, `--acp --stdio` verification (with `--acp` fallback for older CLIs), and actionable missing-binary and `copilot login` diagnostics.
  - Bridged `initialize` (integer `protocolVersion: 1`), `session/new` (mapping JSON-RPC `-32000` `Authentication required` to `copilot login` guidance), `session/prompt` streaming (`session/update`), `session/cancel`, and numeric-zero-safe (`id === 0`) bidirectional `session/request_permission` handling that preserves the child process and session map after permission refusals.
  - Extended `scripts/validate-plugins.mjs` with isolated fake-CLI tests (missing binary, unauthenticated `-32000`, two-turn streaming + `session/cancel`, `id: 0` permission refusal + continuation, `--stdio` fallback, and Windows `copilot.cmd` -> `npm-loader.js` shim resolution) and regenerated `registry.json`.
- **独立零依赖插件清单与 RPC 契约审计脚本**：新增 `scripts/check-plugin-manifests.mjs`，支持仓库全量审计、单插件目录审计（`--dir <pluginDir>`）与隔离临时目录自测（`--self-test`）；单遍收集全部错误并按 `<file>:<field> - <reason>. Fix: <hint>` 格式输出，覆盖重复插件 ID、跨插件别名/会话前缀碰撞、AgentHub Runner 标识符/路径/符号链接与 `registry.json` 哈希字节数一致性、运行时 `runtime.env`（键名/字符串值及禁用键）/Node 参数与入口/图标文件安全校验，以及最小隔离运行环境与临时目录下的实时 stdio `initialize` 与 `agenthub/*` 能力契约探测（不继承宿主无关环境变量、屏蔽子进程原始 `stderr`，并包含合成标记不下传自测断言）；并接入 `.github/workflows/ci.yml`、`.githooks/pre-commit` 与 `AGENTS.md`。
- **`dsh_acp` (`plugins/dsh-acp`)**：新增独立 DeepSeek Harness (`@deepseek-ai/dsh` `dsh-v0.4.0-rc.1`) ACP Profile 插件（`id: "dsh_acp"`、`session_prefix: "dshacp_"`、`aliases: ["dsh_acp", "deepseek_dsh"]`、`history: false`），支持隔离 Profile 启动（`--profile` / `--from-default-profile acp` / `--patch` / `DSH_HOME`）、Windows `.cmd` npm shim 解析、`session/load` 到 `session/resume` 协议桥接、分页 `session/list` 会话发现、`_meta.model`/`_meta.effort` 到 `session/set_config_option` 翻译、多轮流式与 `session/cancel` 取消、`tool_call` 元数据缓存补全 `session/request_permission` 及 fail-closed 一次一审处理，并在 `scripts/validate-plugins.mjs` 补齐隔离 Fake CLI 回归测试。
- **`qoder_cli` (`plugins/qoder-cli`)**: Added zero-dependency Qoder CLI ACP plugin (`schema_version: 1`, prefix `qoder_`, targeting upstream `@qoder-ai/qodercli@1.2.6`) with integer `protocolVersion: 1` stdio ACP bridging (`session/new`, `session/load`, `session/prompt`, `session/cancel`, `session/request_permission`, `session/update`), fast offline `agenthub/probe`/`agenthub/discover`/`agenthub/history` over local JSONL transcripts with real `cwd` extraction, title precedence, and `realpathSync` traversal protection, plus Windows `.cmd` npm shim resolution without `shell: true`. Extended `scripts/validate-plugins.mjs` with isolated fake-CLI, missing-CLI, two-turn streaming, cancellation, traversal, and space-and-CJK Windows shim tests.

### Fixed & Improved

- **Gemini CLI async transcript scanning & caching (`gemini_cli`)**:
  - Improved `gemini_cli` (`plugins/gemini-cli/adapter.mjs`) with bounded-concurrency async transcript scanning, a metadata-keyed (`mtimeMs`/`size`) transcript summary cache with deleted-file pruning, and a `sessionId -> path` index for `agenthub/discover` and `agenthub/history`; isolated corrupt or non-object transcript messages, avoided caching `null` summaries on read or parse failures so subsequent calls retry automatically, kept `loadHistory` index updates scoped to the target session with consistent latest-activity duplicate selection, and retained candidate paths for duplicate session IDs so `loadHistory` re-checks metadata and recovers after transient `stat`/`readFile` failures without an intervening `discover` while keeping the O(1) fast path for unique IDs.
- Improved `grok_build` (`plugins/grok-build/adapter.mjs`) `agenthub/history` loading to read `updates.jsonl` asynchronously from the file tail for the last 600 non-empty lines instead of synchronously reading the entire file, added tail-reading regression tests in `scripts/validate-plugins.mjs`, and refreshed `registry.json`.
- **Adapter child-process and probe diagnostics (`gemini_cli`, `zcode`, `grok_build`)**:
  - Captured child `stderr` in bounded 4 KiB buffers for safe local error classification, attached child `error` and `close` handlers to prevent uncaught `EACCES`/`EPIPE` crashes, and replaced raw internal snake_case error codes with plain-language diagnostics including exit codes/signals, error categories, and recovery steps without echoing raw `stderr` into JSON-RPC responses.
  - Added bounded request and prompt timeouts across `gemini_cli`, `zcode`, and `grok_build` so hung CLI handshakes or prompts fail cleanly with actionable guidance.
  - Updated `agenthub/probe` and binary/script discovery in all three adapters to report invalid `GEMINI_BINARY`, `GROK_BINARY`, and `ZCODE_APP_SERVER_PATH` overrides explicitly, and hardened `gemini_cli`/`grok_build` version probes to mark spawn errors (`EACCES`, timeouts, etc.), signal terminations, and non-zero exits as `available: false` with sanitized diagnostics.
  - Gated `grok_build` discovered session `resumable` status on `Boolean(discoverGrokBinary())` computed once per `discoverSessions` call, and added diagnostic regression fixtures in `scripts/validate-plugins.mjs`.

### Added & Improved (Registry Contract, Builder Hardening & Category Fixtures)

- **零依赖注册表契约模块 (`scripts/registry-contract.mjs`)**：提取与 AgentHub Runner 对齐的纯校验函数，校验 `category`（`agent` / `gateway` / `tool`，缺省兼容 `"agent"`）、分类与能力一致性（`tool` / `gateway` 强制显式声明 `capabilities.launch: false` 与 `capabilities.resume: false`）、`version` / `min_runner_version` SemVer、原生保留 ID 与前缀/别名、`runtime`（`acp` 协议、`node` 入口安全相对路径、16 项禁用环境变量与 10 项禁用 Node 参数及其 `=` 变体）。
- **构建器确定性与完整性加固 (`scripts/build-registry.mjs`)**：使用码点顺序替代 `localeCompare`，拒绝插件目录与文件级符号链接、重复 `manifest.id`、大小写不敏感路径冲突，并按 Runner 限制校验文件数（256）、单文件（16 MiB）、单插件总大小（64 MiB）及 `registry.json` UTF-8 字节上限（2 MiB）；导出无副作用 `buildRegistry` 并支持 `--root <dir>` 与 `--check` 模式。
- **隔离分类与负向回归测试 (`scripts/validate-plugins.mjs`)**：新增 `registry.json` 与 `buildRegistry` 逐字节一致性及契约校验，补充隔离的非会话 `tool`、非会话 `gateway`、最小传统 ACP `agent` 夹具，以及覆盖 G01–G12 契约/完整性负向用例与码点排序回归。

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
