# Hadolint Dockerfile Linter Plugin (`plugins/hadolint`)

Read-only AgentHub tool plugin (`category: "tool"`) that runs bounded static analysis on Dockerfiles (`Dockerfile`, `Dockerfile.*`, `*.dockerfile`) per allowlisted local directory using [Hadolint](https://github.com/hadolint/hadolint) and renders redacted full (`all`) and warnings-only (`warnings`) summaries.

## Upstream Compatibility

- Target upstream CLI: **`hadolint/hadolint@v2.20.0`** (GPL-3.0, invoked strictly as an external user-installed read-only CLI binary; no GPL source code or npm dependencies are bundled).
- Exact bounded read-only CLI flags used by this adapter:
  - Both `hadolint_all_<slug>_<hash>` and `hadolint_warnings_<slug>_<hash>` views run:
    `hadolint --format json --no-color --no-fail -- <repo-relative-dockerfiles...>`
  - The `all` view reports all `DL*` and embedded `SC*` rules across all severity levels; the `warnings` view filters parsed findings to `error` and `warning` severity levels only.
- Write and config-override flags (`-o`, `--output`, `-c`, `--config`) are forbidden and never passed.
- Exit code `0` is treated as a valid run (both clean and with findings, because `--no-fail` is passed). Broken `.hadolint.yaml` configuration files exit with code `1` even when `--no-fail` is passed and are mapped to a classified, sanitized JSON-RPC `-32000` configuration error without echoing raw `stderr`.

## Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `HADOLINT_BINARY` | *(auto-discovered)* | Explicit path to the `hadolint` binary (falls back to `~/.local/bin` and `PATH`). |
| `HADOLINT_ALLOWED_DIRS` | *(unset)* | Explicit local directory allowlist, separated by `path.delimiter` (`:` on POSIX, `;` on Windows) or encoded as a JSON string array. Takes precedence over `HADOLINT_ALLOWLIST_FILE` when set. |
| `HADOLINT_ALLOWLIST_FILE` | `~/.agenthub/hadolint-dirs.json` | JSON file listing allowlisted local directories (`["/path/a"]` or `{"allowed_dirs": ["/path/a"]}`). |
| `HADOLINT_MAX_STDOUT_BYTES` | `262144` | Maximum captured stdout bytes (capped at 256 KiB). |
| `HADOLINT_TIMEOUT_MS` | `4500` | Subprocess timeout in milliseconds (capped at `5000`ms to stay within AgentHub Runner's 6-second `PLUGIN_RPC_TIMEOUT`). |

## Supported RPC Methods

- `initialize` — declares `capabilities: { discover: true, launch: false, resume: false, models: false, history: true, approvals: false }`.
- `agenthub/probe` — locates `hadolint` (resolving Windows `.cmd`, `.bat`, and `.exe` shims via `resolveSpawnSpec`), runs `hadolint --version` with a 2.5s timeout, strips all `HADOLINT_*` environment variables, pins `NO_COLOR=1`, and returns `{ available, binary_path, version, error }` with sanitized diagnostics.
- `agenthub/discover` — emits two static read-only views (`resumable: false`, `status: { type: "idle" }`) per canonical allowlisted directory without spawning `hadolint`: `hadolint_all_<slug>_<hash>` and `hadolint_warnings_<slug>_<hash>`.
- `agenthub/history` — validates the target against the allowlist, performs bounded preflight discovery of regular `Dockerfile`, `Dockerfile.*`, and `*.dockerfile` files (bounded depth 6, excluding `.git`, `node_modules`, build/VCS dirs, symlinks, symlink-escaping paths, and files > 512 KiB, capped at 100 files), returns a clean zero-Dockerfile report without spawning `hadolint` if none exist, otherwise runs `hadolint --format json --no-color --no-fail -- <files...>`, parses the JSON array `{ file, line, column, level, code, message }` into a workspace summary, severity breakdown, top `DL*`/`SC*` rule counts, and capped findings list (max 50 rows), and returns structured `hadolint_diagnostic` items on stdout cap, malformed JSON, or schema drift.
- `session/cancel` — supports both JSON-RPC requests (`{ cancelled }`) and notifications to terminate active `hadolint` child process trees.
- `session/new`, `session/load`, `session/prompt`, `agenthub/models` — rejected with JSON-RPC `-32601` (`Method not supported by read-only tool plugin`).

## Security Guardrails

- **Explicit local allowlist only**: Every directory entry is canonicalized with `fs.realpathSync`. Relative paths, flags, remote URLs, symlink directory targets, `..` traversal, and unlisted directories are rejected with JSON-RPC `-32602` before spawning `hadolint`.
- **Environment & flag isolation**: Strips all `HADOLINT_*` environment variables (including all 14 upstream `HADOLINT_*` overrides such as `HADOLINT_FORMAT`, `HADOLINT_NO_FAIL`, and `HADOLINT_CONFIG`) from the child environment, pins `NO_COLOR=1`, passes `--`, and blocks write flags (`-o`, `--output`).
- **Redacted, source-free output**: Never echoes raw Dockerfile source contents or raw `stderr` in JSON-RPC responses, strips ANSI sequences, replaces absolute or escaping finding paths with `(unknown)`, and redacts secret-like tokens in finding messages (including `DL1000` Megaparsec parse errors) and paths.
- **No raw stderr leakage**: Child `stderr` is bounded to 4 KiB for local error classification only (such as broken `.hadolint.yaml` exit 1 detection) and is never echoed into JSON-RPC errors or ACP history messages.
- **Bounded scope and process cleanup**: Caps Dockerfile discovery at depth 6, 100 files, and 512 KiB per file, caps stdout at 256 KiB, enforces a 4.5s default / 5s max timeout, and reaps the full child process tree (`process.kill(-pid, "SIGKILL")` on POSIX; `taskkill /PID <pid> /T /F` on Windows) on `session/cancel`, timeout, stdout cap, or host EOF.

## Verified vs. Unverified Boundaries

- **Verified**:
  - Manifest v1 registration, SHA-256 digests, and deterministic `registry.json` generation via `scripts/build-registry.mjs`.
  - Repository CI checks: syntax (`scripts/check-syntax.mjs`), UTF-8 / LF hygiene (`scripts/check-hygiene.mjs`), starter contract (`scripts/test-adapter-contract.mjs --dir examples/minimal-acp`), manifest/RPC audit (`scripts/check-plugin-manifests.mjs`, including `--self-test`), and full plugin validation (`scripts/validate-plugins.mjs`).
  - Isolated synthetic fake-CLI tests in `scripts/validate-hadolint.mjs`: normal `all` (`DL*` + `SC*`) and `warnings` (`error`/`warning` only) views, clean runs, missing binary guidance, broken `.hadolint.yaml` config exit 1 (despite `--no-fail`), empty directory zero-spawn report, bounded depth / oversized / symlink exclusion and 100-file cap, allowlist and path-escape `-32602` rejection, `HADOLINT_*` environment stripping and `NO_COLOR=1` pinning, stdout cap / malformed JSON / schema drift diagnostics (`hadolint_diagnostic`), `DL1000` secret redaction and no raw `stderr` leakage, Windows `.exe`/`.cmd`/`.bat` shim resolution, and `session/cancel` / timeout / host-EOF process-tree reaping (`ESRCH` even when ignoring `SIGTERM`).
- **Unverified (requires host/runtime environment)**:
  - Live execution against an installed upstream `hadolint/hadolint@v2.20.0` binary on real user repositories.
  - Native Windows host execution (`taskkill /T /F`) and full `agenthub-runner` / AgentHub UI rendering.
