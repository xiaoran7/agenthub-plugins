# actionlint Workflow Linter Plugin (`plugins/actionlint`)

Read-only AgentHub tool plugin (`category: "tool"`) that runs bounded static analysis on GitHub Actions workflow files (`.github/workflows/*.yml`, `*.yaml`) per allowlisted local directory using [actionlint](https://github.com/rhysd/actionlint) and renders redacted full and security-focused summaries without leaking raw workflow source lines.

## Upstream Compatibility

- Target upstream CLI: **rhysd/actionlint `v1.7.12`** (MIT, invoked as an external user-installed CLI binary).
- Exact bounded CLI flags used by this adapter:
  - `actionlint -no-color -shellcheck "" -pyflakes "" -format "{{json .}}" -- <repo-relative-workflow-files...>`
- Both views execute with `cwd` set to the canonical allowlisted directory and explicit repo-relative `.github/workflows/*.yml|*.yaml` arguments so `actionlint`'s `LintRepository` never walks parent directories searching for `.git`.
- External sub-linters are always disabled (`-shellcheck ""` and `-pyflakes ""`) so `actionlint` spawns zero nested external binaries.
- Forbidden flags (`-init-config`, `-config-file`, `-verbose`, `-debug`, `-color`, `-stdin-filename`, `-ignore`) are never passed.
- Exit codes `0` (clean: empty stdout, `[]`, or `null`) and `1` (findings JSON array) are treated as valid analysis runs; exit codes `2` (invalid option) and `3` (fatal error) are mapped to classified, sanitized JSON-RPC `-32000` errors without echoing raw `stderr`.

## Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `AGENTHUB_ACTIONLINT_BIN` | *(auto-discovered)* | Explicit path to the `actionlint` binary (also falls back to `ACTIONLINT_BINARY`, `~/.local/bin`, `~/go/bin`, `~/bin`, and `PATH`). |
| `AGENTHUB_ACTIONLINT_ALLOWED_DIRS` | *(unset)* | Explicit local directory allowlist, separated by `path.delimiter` (`:` on POSIX, `;` on Windows) or encoded as a JSON string array. Takes precedence over `ACTIONLINT_ALLOWED_DIRS`, `AGENTHUB_TOOL_ALLOWED_DIRS`, and `ACTIONLINT_ALLOWLIST_FILE` when set. |
| `AGENTHUB_TOOL_ALLOWED_DIRS` | *(unset)* | Shared local directory allowlist fallback when `AGENTHUB_ACTIONLINT_ALLOWED_DIRS` and `ACTIONLINT_ALLOWED_DIRS` are unset. |
| `ACTIONLINT_ALLOWLIST_FILE` | `~/.agenthub/actionlint-dirs.json` | JSON file listing allowlisted local directories (`["/path/a"]` or `{"allowed_dirs": ["/path/a"]}`). |
| `AGENTHUB_ACTIONLINT_MAX_STDOUT_BYTES` | `262144` | Maximum captured stdout bytes (capped at 256 KiB; also accepts `ACTIONLINT_MAX_STDOUT_BYTES`). |
| `AGENTHUB_ACTIONLINT_TIMEOUT_MS` | `4500` | Subprocess timeout in milliseconds (capped at `5000`ms to stay within AgentHub Runner's 6-second `PLUGIN_RPC_TIMEOUT`; also accepts `ACTIONLINT_TIMEOUT_MS`). |

## Supported RPC Methods

- `initialize` — declares `capabilities: { discover: true, launch: false, resume: false, models: false, history: true, approvals: false }`.
- `agenthub/probe` — locates `actionlint` (resolving Windows `.exe`, `.cmd`, and `.bat` shims via `resolveSpawnSpec`), runs `actionlint -version` with a 2.5s timeout, and returns `{ available, binary_path, version, error }` with sanitized diagnostics without throwing.
- `agenthub/discover` — emits two static read-only views (`resumable: false`, `status: { type: "idle" }`) per canonical allowlisted directory without spawning `actionlint`:
  - `actionlint_all_<slug>_<hash>` — all built-in `actionlint` rules.
  - `actionlint_security_<slug>_<hash>` — filtered to high-risk security rule kinds (`credentials`, `permissions`, `expression`, `action`, `deprecated-commands`, `workflow-call`).
- `agenthub/history` — validates the target against the allowlist, performs bounded preflight discovery of regular `.github/workflows/*.yml` and `*.yaml` files (rejecting symlinks, symlinked `.github`/`.github/workflows` directories, path escapes, and files > 512 KiB, capped at 100 files), returns a clean zero-workflow summary without spawning `actionlint` if `.github/workflows` is absent or empty, otherwise runs `actionlint` with `-no-color -shellcheck "" -pyflakes "" -format "{{json .}}" -- <files...>`, omits `snippet` completely, redacts secrets, summarizes by rule kind and relative workflow path, caps rendered findings at 50 with an explicit truncation notice, and returns structured `actionlint_diagnostic` items on stdout cap, malformed JSON, or schema drift.
- `session/cancel` — supports both JSON-RPC requests (`{ cancelled }`) and notifications to terminate active `actionlint` child process trees.
- `session/new`, `session/load`, `session/prompt`, `agenthub/models` — rejected with JSON-RPC `-32601` (`Method not supported by read-only tool plugin`).

## Security Guardrails

- **Explicit local allowlist only**: Every directory entry is canonicalized with `fs.realpathSync`. Relative paths, flags, remote URLs, symlink directory targets, `..` traversal, and unlisted directories are rejected with JSON-RPC `-32602` before spawning `actionlint`.
- **No parent directory traversal**: Always passes explicit repo-relative `.github/workflows/<file>` paths after `--` and never invokes `actionlint` with zero file arguments, preventing `LintRepository` from walking parent directories for `.git`.
- **Zero nested external binaries**: Always passes `-shellcheck ""` and `-pyflakes ""` and blocks `-init-config`, `-config-file`, `-verbose`, and `-debug`.
- **Snippet-free, redacted output**: Completely drops `snippet` from `ErrorTemplateFields`, rejects absolute or escaping `filepath` values outside `.github/workflows/`, strips ANSI escape sequences, and applies regex secret redaction to all messages and errors.
- **No raw stderr leakage**: Child `stderr` is bounded to 4 KiB for local error classification only and is never echoed into JSON-RPC errors or ACP history messages.
- **Bounded scope and process cleanup**: Caps workflow discovery at 100 files and 512 KiB per file, caps stdout at 256 KiB, enforces a 4.5s default / 5s max timeout, and reaps the full child process tree (`process.kill(-pid, "SIGKILL")` on POSIX; `taskkill /PID <pid> /T /F` on Windows) on `session/cancel`, timeout, stdout cap, or host EOF.

## Verified vs. Unverified Boundaries

- **Verified**:
  - Manifest v1 registration, SHA-256 digests, and deterministic `registry.json` generation via `scripts/build-registry.mjs`.
  - Node 24+ CI checks: syntax (`scripts/check-syntax.mjs`), UTF-8 / LF hygiene (`scripts/check-hygiene.mjs`), starter contract (`scripts/test-adapter-contract.mjs --dir examples/minimal-acp`), manifest/RPC audit (`scripts/check-plugin-manifests.mjs`), and full plugin validation (`scripts/validate-plugins.mjs` and `scripts/validate-actionlint.mjs`).
  - Isolated synthetic fake-CLI tests in `scripts/validate-actionlint.mjs`: `all` and `security` views (`exit 0` and `exit 1`), missing binary, empty allowlist and `AGENTHUB_TOOL_ALLOWED_DIRS` fallback, missing/empty `.github/workflows` zero-spawn summary, symlink escape rejection, >512 KiB large-file skip and 100-file cap, exact `-shellcheck ""` / `-pyflakes ""` / `-format "{{json .}}"` args, `-init-config` rejection, `snippet` omission, secret and stderr redaction, findings cap truncation notice, exit codes `2` and `3` sanitized diagnostics, malformed/drifted/truncated JSON diagnostics (`actionlint_diagnostic`), Windows `.exe`/`.cmd`/`.bat` shim resolution, and timeout/`session/cancel`/EOF process-tree reaping (`ESRCH` even when ignoring `SIGTERM`).
- **Unverified (requires host/runtime environment)**:
  - Live execution against an installed upstream `rhysd/actionlint` `v1.7.12` binary on a real user repository.
  - Native Windows host execution (`taskkill /T /F`) and full `agenthub-runner` / AgentHub UI rendering.
