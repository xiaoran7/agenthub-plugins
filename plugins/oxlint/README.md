# Oxlint JS/TS Linter Plugin (`plugins/oxlint`)

Read-only AgentHub tool plugin (`category: "tool"`) that runs bounded, isolated static analysis on JavaScript and TypeScript files (`.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.mts`, `.cts`, `.tsx`) per allowlisted local directory using [Oxlint](https://github.com/oxc-project/oxc) and renders redacted `default` (built-in `correctness`) and `strict` (`correctness` + `-W suspicious -W perf`) summaries.

## Upstream Compatibility

- Target upstream CLI: **`oxc-project/oxc@oxlint_v1.100.0`** (MIT, invoked strictly as an external user-installed read-only CLI binary; zero npm dependencies are bundled).
- Exact bounded read-only CLI flags used by this adapter:
  - `oxlint_default_<slug>_<hash>` runs:
    `oxlint --format json --disable-nested-config --config <temp-empty.json> --no-error-on-unmatched-pattern -- <repo-relative-files...>`
  - `oxlint_strict_<slug>_<hash>` runs:
    `oxlint --format json --disable-nested-config --config <temp-empty.json> --no-error-on-unmatched-pattern -W suspicious -W perf -- <repo-relative-files...>`
- Mutating, interactive, and type-aware flags (`--fix`, `--fix-suggestions`, `--fix-dangerously`, `--init`, `--suppress-all`, `--prune-suppressions`, `--lsp`, `--type-aware`, `--type-check`, `--type-check-only`, `--print-config`) are forbidden and never passed.
- Exit code `0` and exit code `1` with valid JSON `{ diagnostics: [...] }` are treated as valid diagnostic runs and rendered as redacted summaries (capped at 50 findings). Exit code `1` without valid JSON diagnostics (or any other non-zero exit/signal) is mapped to a classified, sanitized JSON-RPC `-32000` error without echoing raw `stderr`.

## Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `OXLINT_BINARY` | *(auto-discovered)* | Explicit path to the `oxlint` binary (falls back to `~/.local/bin` and `PATH`). |
| `OXLINT_ALLOWED_DIRS` | *(unset)* | Explicit local directory allowlist, separated by `path.delimiter` (`:` on POSIX, `;` on Windows) or encoded as a JSON string array. Takes precedence over `OXLINT_ALLOWLIST_FILE` when set. |
| `OXLINT_ALLOWLIST_FILE` | `~/.agenthub/oxlint-dirs.json` | JSON file listing allowlisted local directories (`["/path/a"]` or `{"allowed_dirs": ["/path/a"]}`). |
| `OXLINT_MAX_STDOUT_BYTES` | `262144` | Maximum captured stdout bytes (capped at 256 KiB). |
| `OXLINT_TIMEOUT_MS` | `4500` | Subprocess timeout in milliseconds (capped at `5000`ms to stay within AgentHub Runner's 6-second `PLUGIN_RPC_TIMEOUT`). |

## Supported RPC Methods

- `initialize` — declares `capabilities: { discover: true, launch: false, resume: false, models: false, history: true, approvals: false }`.
- `agenthub/probe` — locates `oxlint` (resolving Windows `.cmd`, `.bat`, and `.exe` shims via `resolveSpawnSpec`), runs `oxlint --version` with a 2.5s timeout under a sanitized environment, and returns `{ available, binary_path, version, error }` with sanitized diagnostics.
- `agenthub/discover` — emits two deterministic read-only views (`resumable: false`, `status: { type: "idle" }`) per canonical allowlisted directory without spawning `oxlint`: `oxlint_default_<slug>_<hash>` and `oxlint_strict_<slug>_<hash>`.
- `agenthub/history` — validates the target against the allowlist and enforces strict mode-to-session parity, performs bounded preflight discovery of regular JS/TS files (depth 6, excluding `.git`, `.jj`, `node_modules`, build output dirs, `.min.*` files, symlinks, symlink escapes, and files > 512 KiB, capped at 200 files), returns a zero-spawn summary when no files match, otherwise writes an isolated `0o600` empty JSON config (`{}`) under `os.tmpdir()`, runs `oxlint` in read-only JSON mode, cleans up the temporary config in `finally`, parses `{ diagnostics: [...] }` into a workspace summary, severity breakdown, top rules, and capped findings list (max 50 rows), and returns `oxlint_diagnostic` items on stdout cap, malformed JSON, or schema drift.
- `session/cancel` — supports both JSON-RPC requests (`{ cancelled }`) and notifications to terminate active `oxlint` child process trees.
- `session/new`, `session/load`, `session/prompt`, `agenthub/models` — rejected with JSON-RPC `-32601` (`Method not supported by read-only tool plugin`).

## Security Guardrails

- **Explicit local allowlist only**: Every directory entry is canonicalized with `fs.lstatSync` and `fs.realpathSync`. Empty allowlists, relative paths, flags, remote URLs, symlink directory targets, `..` traversal, unlisted directories, and mode-to-session mismatches are rejected with JSON-RPC `-32602` before spawning `oxlint`.
- **Symlink & untrusted config isolation**: Pre-flight discovery enforces `fs.lstatSync` + `fs.realpathSync` containment to defeat upstream `Walk::new` `follow_links(true)`, and every scan passes `--disable-nested-config --config <temp-empty.json>` (`0o600` under `os.tmpdir()`, deleted in `finally` and on EOF) so repository `.oxlintrc.json` or `oxlint.config.ts` files are never loaded or executed.
- **Environment hygiene**: Pins `NO_COLOR=1` and strips `OXLINT_*`, `OXC_*`, `VP_VERSION`, `GITHUB_ACTIONS`, `AI_AGENT`, `CLAUDECODE`, `GEMINI_CLI`, `CODEX_*`, `CURSOR_AGENT`, `OPENCODE`, `COPILOT_CLI`, `JUNIE_*`, and `REPL_ID` from child environments.
- **Redacted, source-free output**: Runs `stripAnsi()` and `redactSecrets()` on `message`, `help`, `note`, `labels[].label`, and all error messages; drops absolute or `..`-escaping filenames to `(unknown)`. Child `stderr` is capped at 4 KiB for local error classification only and is never echoed into JSON-RPC responses.
- **Bounded scope and process cleanup**: Caps discovery at depth 6, 200 files, and 512 KiB per file; caps stdout at 256 KiB; enforces a 4.5s default / 5s max timeout; and reaps the full child process tree (`process.kill(-pid, "SIGKILL")` on POSIX; `taskkill /PID <pid> /T /F` on Windows) on `session/cancel`, timeout, stdout cap, or host EOF.

## Verified vs. Unverified Boundaries

- **Verified**:
  - Manifest v1 registration, SHA-256 digests, and deterministic `registry.json` generation via `scripts/build-registry.mjs`.
  - Repository CI checks: syntax (`scripts/check-syntax.mjs`), UTF-8 / LF hygiene (`scripts/check-hygiene.mjs`), starter contract (`scripts/test-adapter-contract.mjs --dir examples/minimal-acp`), manifest/RPC audit (`scripts/check-plugin-manifests.mjs`, including `--self-test`), and full plugin validation (`scripts/validate-plugins.mjs`).
  - Isolated synthetic fake-CLI tests in `scripts/validate-oxlint.mjs`: manifest checks, missing CLI guidance, `-32601` rejections, `-32602` allowlist and mode-mismatch rejections, empty-repo zero-spawn summary, `default` and `strict` views, temp config `0o600` creation and cleanup, env var stripping, secret redaction and ANSI stripping across `message`/`help`/`note`/`labels[].label`/errors, path escape dropping to `(unknown)`, exit `1` with valid JSON vs exit `1` without valid JSON, truncated/malformed/drifted JSON diagnostics, `session/cancel` (notification, request, host EOF) and timeout process-tree reaping (`ESRCH` even when ignoring `SIGTERM`), 200-file and 50-finding caps, and Windows `.cmd`/`.bat`/`.exe` shim resolution.
- **Unverified (requires host/runtime environment)**:
  - Live execution against an installed upstream `oxc-project/oxc@oxlint_v1.100.0` binary on real user repositories.
  - Native Windows host execution (`taskkill /T /F`) and full `agenthub-runner` / AgentHub UI rendering.
