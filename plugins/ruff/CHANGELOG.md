# 更新日志 (`plugins/ruff`)

## [1.0.0] - 2026-12-31

### 新增

- 新增零依赖、只读 `category: "tool"` Ruff Python 静态分析插件（`id: "ruff"`，`session_prefix: "ruff_"`），面向目标上游版本 **`astral-sh/ruff@0.17.8`**。
- 声明真实能力：`discover: true`、`history: true`，`launch` / `resume` / `models` / `approvals` 均为 `false`；拒绝交互式会话方法并返回 JSON-RPC `-32601`。
- 支持 `AGENTHUB_RUFF_ALLOWED_DIRS`（及 `RUFF_ALLOWED_DIRS`、`RUFF_ALLOWLIST_FILE` / `~/.agenthub/ruff-dirs.json` 回退）显式白名单与 `realpath` 规范化，拒绝未授权路径、相对路径、参数注入、远端 URL 及符号链接逃逸。
- 为每个白名单目录提供两个确定性只读视图：
  - `ruff_all_<slug>_<hash>`：`ruff check --isolated --no-fix --no-unsafe-fixes --no-cache --output-format json --color never -- .`
  - `ruff_security_<slug>_<hash>`：同上并附加 `--select S`（`flake8-bandit` 安全规则集）
- 强制清空子进程 `RUFF_*` 环境变量并固定 `NO_COLOR=1`；通过 `FORBIDDEN_CLI_FLAGS` 拦截写盘与非只读子命令/参数。
- 正确区分退出码 `0`（无告警）、`1`（发现告警并输出合法 JSON 数组）与 `2`（致命/配置错误）；空输出、非法 JSON 与结构漂移均输出结构化 `ruff_diagnostic`。
- 解析阶段彻底丢弃 `fix.edits` 防止源码泄露，归一化 `filename` 为工作区相对路径，对 `message` 中的密钥模式进行脱敏，限制 stdout 256 KiB、stderr 4 KiB 与最多 50 条渲染明细。
- 探测阶段校验 POSIX `X_OK` 可执行位，支持 Windows `.cmd`/`.bat` `%~dp0` shim 与 `.exe` 解析，并在超时、`session/cancel` 及宿主 EOF 时强制回收子进程树。
- 配套新增 `scripts/validate-ruff.mjs` 离线伪 CLI 回归测试并接入 `scripts/validate-plugins.mjs`。

### 未验证边界

- 原生 Windows 宿主环境下的真实 `ruff.exe` 执行。
- 超大型生产级 Python Monorepo 仓库的实际扫描性能与截断边界。
