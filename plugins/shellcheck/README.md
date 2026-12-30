# ShellCheck Script Linter Plugin (`plugins/shellcheck`)

Read-only AgentHub tool plugin (`category: "tool"`) that runs bounded static analysis on shell scripts (`*.sh`, `*.bash`, `*.ksh`) per allowlisted local directory using [ShellCheck](https://github.com/koalaman/shellcheck) and renders redacted full and warnings-only summaries.

## Upstream Compatibility

- Target upstream CLI: **ShellCheck `v0.12.0`** (GPL-3.0, invoked as an external user-installed CLI binary; no GPL code is bundled).
- Exact bounded CLI flags used by this adapter:
  - All severities view (`shellcheck_all_<slug>_<hash>`):
    `shellcheck --format=json1 --norc --color=never -- <repo-relative-scripts...>`
  - Warnings-and-above view (`shellcheck_warn_<slug>_<hash>`):
    `shellcheck --format=json1 --norc --color=never --severity=warning -- <repo-relative-scripts...>`
- Forbidden flags (`-x`, `--external-sources`, `-a`, `--check-sourced`, `-P`, `--source-path`, `--rcfile`, `--files-from`) are never passed.
- Exit codes `0` (clean) and `1` (findings present) are treated as valid analysis runs; exit codes `2`, `3`, and `4` are mapped to classified, sanitized JSON-RPC `-32000` errors without echoing raw `stderr`.

## Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `SHELLCHECK_BINARY` | *(auto-discovered)* | Explicit path to the `shellcheck` binary (falls back to `~/.local/bin` and `PATH`). |
| `SHELLCHECK_ALLOWED_DIRS` | *(unset)* | Explicit local directory allowlist, separated by `path.delimiter` (`:` on POSIX, `;` on Windows) or encoded as a JSON string array. Takes precedence over `SHELLCHECK_ALLOWLIST_FILE` when set. |
| `SHELLCHECK_ALLOWLIST_FILE` | `~/.agenthub/shellcheck-dirs.json` | JSON file listing allowlisted local directories (`["/path/a"]` or `{"allowed_dirs": ["/path/a"]}`). |
| `SHELLCHECK_MAX_STDOUT_BYTES` | `262144` | Maximum captured stdout bytes (capped at 256 KiB). |
| `SHELLCHECK_TIMEOUT_MS` | `4500` | Subprocess timeout in milliseconds (capped at `5000`ms to stay within AgentHub Runner's 6-second `PLUGIN_RPC_TIMEOUT`). |

## Supported RPC Methods

- `initialize` — declares `capabilities: { discover: true, launch: false, resume: false, models: false, history: true, approvals: false }`.
- `agenthub/probe` — locates `shellcheck` (resolving Windows `.cmd`, `.bat`, and `.exe` shims via `resolveSpawnSpec`), runs `shellcheck --version` with a 2.5s timeout and `SHELLCHECK_OPTS` removed, and returns `{ available, binary_path, version, error }` with sanitized diagnostics.
- `agenthub/discover` — emits two static read-only views (`resumable: false`, `status: { type: "idle" }`) per canonical allowlisted directory without spawning `shellcheck`: `shellcheck_all_<slug>_<hash>` and `shellcheck_warn_<slug>_<hash>`.
- `agenthub/history` — validates the target against the allowlist, performs bounded preflight discovery of regular `*.sh`/`*.bash`/`*.ksh` scripts (excluding `.git`, `node_modules`, symlinks, symlink-escaping paths, and files > 512 KiB, capped at 100 files), returns a clean zero-script report without spawning `shellcheck` if no matching scripts exist, otherwise runs `shellcheck --format=json1 --norc --color=never` (plus `--severity=warning` for warnings view) with `--`, parses JSON1 output into a workspace summary, severity breakdown, top `SC<code>` rule counts, and capped findings table (max 50 rows), and returns structured `shellcheck_diagnostic` items on stdout cap, malformed JSON, or schema drift.
- `session/cancel` — supports both JSON-RPC requests (`{ cancelled }`) and notifications to terminate active `shellcheck` child process trees.
- `session/new`, `session/load`, `session/prompt`, `agenthub/models` — rejected with JSON-RPC `-32601` (`Method not supported by read-only tool plugin`).

## Security Guardrails

- **Explicit local allowlist only**: Every directory entry is canonicalized with `fs.realpathSync`. Relative paths, flags, remote URLs, symlink directory targets, `..` traversal, and unlisted directories are rejected with JSON-RPC `-32602` before spawning `shellcheck`.
- **Environment & flag isolation**: Always deletes `SHELLCHECK_OPTS` from the child environment, sets `NO_COLOR=1`, passes `--norc` and `--`, and blocks external-source / rcfile / files-from flags.
- **Redacted, snippet-free output**: Completely omits `fix.replacements` (exposing at most a boolean `has_fix: true` indicator), strips ANSI sequences, rejects absolute or escaping file paths in findings, and applies regex secret redaction to all messages and errors.
- **No raw stderr leakage**: Child `stderr` is bounded to 4 KiB for local error classification only and is never echoed into JSON-RPC errors or ACP history messages.
- **Bounded scope and process cleanup**: Caps script discovery at 100 files and 512 KiB per file, caps stdout at 256 KiB, enforces a 4.5s default / 5s max timeout, and reaps the full child process tree (`process.kill(-pid, "SIGKILL")` on POSIX; `taskkill /PID <pid> /T /F` on Windows) on `session/cancel`, timeout, stdout cap, or host EOF.

## Verified vs. Unverified Boundaries

- **Verified**:
  - Manifest v1 registration, SHA-256 digests, and deterministic `registry.json` generation via `scripts/build-registry.mjs`.
  - Node 24+ CI checks: syntax (`scripts/check-syntax.mjs`), UTF-8 / LF hygiene (`scripts/check-hygiene.mjs`), starter contract (`scripts/test-adapter-contract.mjs --dir examples/minimal-acp`), manifest/RPC audit (`scripts/check-plugin-manifests.mjs`), and full plugin validation (`scripts/validate-plugins.mjs`).
  - Isolated synthetic fake-CLI tests in `scripts/validate-shellcheck.mjs`: all-severities and warnings-only views (`exit 0` and `exit 1`), preflight script discovery (zero-script no-spawn report, `.git`/`node_modules`/symlink/oversized exclusion, 100-file cap), exact flag verification, `SHELLCHECK_OPTS` removal, forbidden flag checks, missing CLI guidance, `session/cancel` (request, notification, host EOF) and timeout process-tree reaping (`ESRCH` even when ignoring `SIGTERM`), exit codes `2`/`3`/`4` sanitized diagnostics, oversized/malformed/schema-drifted output diagnostics (`shellcheck_diagnostic`), allowlist and path-escape rejection (`-32602`), `fix.replacements` omission and secret/stderr redaction, and Windows `.exe`/`.cmd`/`.bat` shim resolution.
- **Unverified (requires host/runtime environment)**:
  - Live execution against an installed upstream `koalaman/shellcheck` `v0.12.0` binary on a real user repository.
  - Native Windows host execution (`taskkill /T /F`) and full `agenthub-runner` / AgentHub UI rendering.
