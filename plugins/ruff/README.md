# Ruff Python 静态分析插件 (`plugins/ruff`)

只读 AgentHub 工具插件（`category: "tool"`），针对显式白名单内的本地 Python 项目目录运行隔离、无写入副作用的 [Ruff](https://github.com/astral-sh/ruff) 静态检查，并提供默认 lint 视图（`all`）与 `flake8-bandit` 安全审计视图（`security`）。

## 上游兼容版本

- 目标上游 CLI：**`astral-sh/ruff@0.17.8`**（MIT 许可，仅作为用户本地安装的外部只读二进制调用；插件本身零外部依赖，不包含 `package.json`）。
- 本适配器使用的固定只读 CLI 参数：
  - 默认 lint 视图（`ruff_all_<slug>_<hash>`）：
    `ruff check --isolated --no-fix --no-unsafe-fixes --no-cache --output-format json --color never -- .`
  - 安全审计视图（`ruff_security_<slug>_<hash>`）：
    `ruff check --isolated --no-fix --no-unsafe-fixes --no-cache --output-format json --color never --select S -- .`
- 禁止调用的子命令与危险参数（由 `FORBIDDEN_CLI_FLAGS` 强制拦截）：`format`、`clean`、`server`、`--fix`、`--fix-only`、`--unsafe-fixes`、`--add-noqa`、`--watch`、`--output-file`、`--config`、`--cache-dir`（及短参数 `-w`、`-o`、`-c`）。
- 退出码语义：
  - `0`：检查通过（无告警，stdout 为 `[]`）。
  - `1`：发现告警且 stdout 为合法 JSON 数组，视为正常诊断结果。
  - `2`（或其他异常退出码/信号）：视为致命或参数错误，映射为脱敏后的 JSON-RPC `-32000` 错误，不回显原始 `stderr`。
  - 空 stdout、非法 JSON 或结构漂移：返回结构化 `ruff_diagnostic` 提示而不崩溃。

## 配置说明

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `AGENTHUB_RUFF_ALLOWED_DIRS` | *(未设置)* | 显式本地目录白名单，支持 `path.delimiter`（POSIX 为 `:`，Windows 为 `;`）分隔或 JSON 字符串数组。优先级高于 `RUFF_ALLOWED_DIRS` 与白名单文件。 |
| `RUFF_ALLOWED_DIRS` | *(未设置)* | 兼容备用白名单环境变量（仅在 `AGENTHUB_RUFF_ALLOWED_DIRS` 未设置时生效）。 |
| `RUFF_ALLOWLIST_FILE` | `~/.agenthub/ruff-dirs.json` | JSON 白名单文件路径（支持 `["/path/a"]` 或 `{"allowed_dirs": ["/path/a"]}`）。 |
| `AGENTHUB_RUFF_BINARY` / `RUFF_BINARY` | *(自动发现)* | 显式指定 `ruff` 可执行文件路径（未设置时依次查找 `~/.local/bin`、`~/.cargo/bin` 与 `PATH`）。 |
| `RUFF_MAX_STDOUT_BYTES` | `262144` | stdout 最大捕获字节数（上限 256 KiB，超限时安全截断并终止子进程）。 |
| `RUFF_TIMEOUT_MS` | `4500` | 子进程超时时间（毫秒，上限 `5000`ms 以适配 AgentHub Runner 的 RPC 超时限制）。 |

## 支持的 RPC 方法

- `initialize` — 声明真实能力：`capabilities: { discover: true, launch: false, resume: false, models: false, history: true, approvals: false }`。
- `agenthub/probe` — 定位 `ruff`（POSIX 校验 `X_OK` 可执行位，Windows 通过 `resolveSpawnSpec` 解析 `.cmd`/`.bat` `%~dp0` shim 与 `.exe`），在清空 `RUFF_*` 环境变量并固定 `NO_COLOR=1` 的条件下以 2.5s 超时执行 `ruff --version`，返回 `{ available, binary_path, version, error }`。
- `agenthub/discover` — 不启动 `ruff`，为每个规范化白名单目录静态生成两个只读视图（`resumable: false`，`status: { type: "idle" }`）：`ruff_all_<slug>_<hash>` 与 `ruff_security_<slug>_<hash>`；当 `ruff` 缺失时优雅降级不报错。
- `agenthub/history` — 校验白名单与路径边界后执行隔离只读 `ruff check`，解析 JSON 诊断数组时完全丢弃 `fix` / `fix.edits`（防止 `fix.edits[].content` 泄露原始 Python 源码），将 `filename` 归一化为工作区相对路径，对 `message` 中的凭据/密钥模式进行脱敏，按严重级别与规则汇总并限制最多展示 50 条明细；在 stdout 超限、空输出、非法 JSON 或结构漂移时返回 `ruff_diagnostic`。
- `session/cancel` — 支持 JSON-RPC 请求（返回 `{ cancelled }`）与通知，立即回收运行中的 `ruff` 子进程树。
- `session/new`、`session/load`、`session/prompt`、`agenthub/models` — 显式返回 JSON-RPC `-32601`（`Method not supported by read-only tool plugin`）。

## 安全护栏与限制

- **显式本地目录白名单与路径约束**：所有目录均通过 `fs.realpathSync` 规范化，拒绝相对路径、远端 URL、以 `-` 开头的参数注入、`..` 路径穿越、符号链接目录目标以及未列入白名单的目录（返回 `-32602`，零子进程启动）。
- **严格只读隔离**：子进程环境清空所有 `RUFF_*` 环境变量并固定 `NO_COLOR=1`；始终传入 `--isolated --no-fix --no-unsafe-fixes --no-cache` 与 `--`，忽略仓库及用户级 `pyproject.toml`/`ruff.toml` 中的写盘或外部扩展配置。
- **源码零泄露与脱敏输出**：解析阶段彻底丢弃 `fix` / `fix.edits`，绝不输出 `fix.edits[].content`；去除 ANSI 转义序列；超出白名单目录或符号链接逃逸的 `filename` 统一替换为 `(unknown)`；对 `message` 及错误输出中的常见密钥/令牌模式进行 `[REDACTED]` 脱敏；`stderr` 仅在本地捕获最多 4 KiB 用于错误分类，绝不原样回显。
- **预算与进程树回收**：stdout 上限 256 KiB、明细上限 50 条、默认超时 4.5s（上限 5s）；超时、`session/cancel`、stdout 截断或宿主 stdin EOF 时强制回收完整子进程树（POSIX 使用 `process.kill(-pid, "SIGKILL")`，Windows 使用 `taskkill /PID <pid> /T /F`）。
- **使用限制**：由于使用 `--isolated` 模式，本插件不会加载项目自定义的 `pyproject.toml` 或 `ruff.toml` 规则覆盖；如需自定义规则或自动修复，请在本地终端直接运行 `ruff`。

## 已验证与未验证边界

- **已验证**：
  - `plugin.json` 清单 v1 规范、SHA-256 摘要与 `scripts/build-registry.mjs` 确定性构建。
  - 仓库全量 CI 检查：`check-syntax.mjs`、`check-hygiene.mjs`、`check-plugin-manifests.mjs`（含 `--self-test`）、`validate-ruff.mjs`、`validate-plugins.mjs`。
  - `scripts/validate-ruff.mjs` 隔离伪 CLI 测试：默认 lint 与安全视图（退出码 `1`）、干净目录（退出码 `0` 返回 `[]`）、缺失二进制与优雅降级、POSIX `X_OK` 可执行位校验、空输出/非法 JSON/结构漂移诊断、退出码 `2` 分类报错且无原始 `stderr` 泄露、超限 stdout 截断、>50 条明细截断、未授权路径与符号链接逃逸拦截、`fix.edits` 彻底丢弃与密钥脱敏、`RUFF_*` 环境变量剥离与 `NO_COLOR=1`、Windows `.cmd`/`.bat` `%~dp0` shim 解析，以及超时/`session/cancel`/宿主 EOF 进程树回收。
- **未验证边界（需实际宿主环境验证）**：
  - 原生 Windows 环境下真实 `ruff.exe` 二进制与 `taskkill /T /F` 的实际运行表现。
  - 超大型生产级 Python Monorepo 场景下的扫描耗时、超时阈值与 256 KiB stdout 预算表现。
