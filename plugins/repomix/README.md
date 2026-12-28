# Repomix Context Preview Plugin (`plugins/repomix`)

Read-only AgentHub tool plugin (`category: "tool"`) that previews explicitly allowlisted local directories using [Repomix](https://github.com/yamadashy/repomix) (`-o <tmpFile> --config <tmpConfigJson> --style plain --no-files --token-count-tree`).

## Upstream Compatibility

- Target upstream CLI: **Repomix `v1.19.0`** (MIT, Node.js `>= 22`, npm entrypoint `bin/repomix.cjs`).
- Supported CLI flags used by this adapter:
  - `-o <tmpOutputFile>` (per-run temporary file inside `os.tmpdir()`; never writes into the target directory and always removed in `finally`, avoiding `--stdout` which silences `Total Tokens:` logging in `repomix@1.19.0`)
  - `--config <tmpConfigFile>` (per-run strict temporary JSON config inside `os.tmpdir()`, preventing auto-discovery and execution of untrusted local `repomix.config.*` files)
  - `--style plain`
  - `--no-files` (always enabled; raw source file contents are never emitted)
  - `--token-count-tree`
  - `--top-files-len 10`
  - `--token-budget <N>`
  - `--ignore <patterns>`
- The generated temporary JSON config pins `security.enableSecurityCheck: true`, `ignore.useGitignore: true`, `ignore.useDotIgnore: true`, `ignore.useDefaultPatterns: true`, `ignore.customPatterns`, `output.filePath`, `output.style: "plain"`, `output.files: false`, `output.copyToClipboard: false`, `output.topFilesLength: 10`, `output.tokenCountTree: true`, `output.tokenBudget`, `output.git.includeDiffs: false`, `output.git.includeLogs: false`, `input.maxFileSize`, and `input.processors: []`.

## Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `REPOMIX_BINARY` | *(auto-discovered)* | Explicit path to the `repomix` binary (falls back to `~/.local/bin`, npm global shims, and `PATH`). |
| `REPOMIX_ALLOWED_DIRS` | *(unset)* | Explicit local directory allowlist, separated by `path.delimiter` (`:` on POSIX, `;` on Windows) or encoded as a JSON string array. Takes precedence over `REPOMIX_ALLOWLIST_FILE` when set. |
| `REPOMIX_ALLOWLIST_FILE` | `~/.agenthub/repomix-dirs.json` | JSON file listing allowlisted local directories (`["/path/a"]` or `{"allowed_dirs": ["/path/a"]}`). |
| `REPOMIX_TOKEN_BUDGET` | `128000` | Maximum allowed token count for a directory preview. |
| `REPOMIX_MAX_FILE_BYTES` | `1048576` | Pre-flight per-file byte limit checked before spawning `repomix` (also pinned in `input.maxFileSize`). |
| `REPOMIX_EXTRA_IGNORE` | *(empty)* | Comma-separated additional ignore globs appended to the default sensitive-file ignore list. |
| `REPOMIX_MAX_STDOUT_BYTES` | `262144` | Maximum captured stdout bytes (capped at 256 KiB). |
| `REPOMIX_TIMEOUT_MS` | `4500` | Subprocess timeout in milliseconds (capped at `5000`ms to stay within AgentHub Runner's 6-second `PLUGIN_RPC_TIMEOUT`). |

## Supported RPC Methods

- `initialize` — declares `capabilities: { discover: true, launch: false, resume: false, models: false, history: true, approvals: false }`.
- `agenthub/probe` — locates `repomix` (resolving Windows `.cmd`/`.bat` npm shims such as `bin/repomix.cjs`), executes `--version`, and returns `{ available, binary_path, version, error }`.
- `agenthub/discover` — returns one read-only entry (`resumable: false`) per canonical allowlisted directory without eagerly spawning `repomix`.
- `agenthub/history` — validates the target directory against the allowlist, runs pre-flight legacy Repopack, size, symlink, and sensitive-file checks, writes an isolated per-run temporary config under `os.tmpdir()`, executes `repomix` locally with `-o` / `--config` / `--no-files` and `NO_COLOR=1` + isolated `HOME`, cleans up the temporary directory in `finally`, sanitizes temporary paths from the preview output, and returns a concise summary plus bounded preview output.
- `session/new`, `session/load`, `session/prompt`, `session/cancel`, `agenthub/models` — rejected with JSON-RPC `-32601` (`Method not supported by read-only tool plugin`).

## Security Guardrails

- **Explicit local allowlist only**: Every entry is canonicalized with `fs.realpathSync` and must be an existing local directory. Empty allowlists, unselected directories, `..` path traversal, symlink targets/escapes, remote URLs (`https://`, `http://`, `ssh://`, `git://`, `git@...`), and `--remote` arguments are rejected before spawning `repomix`.
- **Isolated temporary config & output**: Each preview creates a unique `os.tmpdir()` directory (`agenthub-repomix-*`), writes a locked `repomix.config.json` with Secretlint enabled and `input.processors: []`, passes `--config` and `-o` pointing strictly outside `target.realPath`, sanitizes temp paths from returned preview text, and deletes the temporary directory in `finally` on both success and error paths.
- **Legacy Repopack migration guard**: Pre-flight rejects target directories containing `repopack.config.json`, `.repopackignore`, `repopack-instruction.md`, or `repopack-output.{txt,xml,md}` before spawning `repomix`, and isolates child `HOME` / `USERPROFILE` / `XDG_CONFIG_HOME` to the per-run temporary directory so global `~/.config/repopack/repopack.config.json` cannot trigger interactive migration prompts.
- **Forbidden CLI flags never passed**: The adapter never passes `--stdout`, `--no-gitignore`, `--no-dot-ignore`, `--no-default-patterns`, `--no-security-check`, `--remote`, `--copy`, or `--watch`.
- **Sensitive file exclusions**: Always passes `--ignore` (and `ignore.customPatterns`) containing `.env*`, `*.pem`, `*.key`, `*id_rsa*`, `*.p12`, `*.pfx` (plus any valid `REPOMIX_EXTRA_IGNORE` globs).
- **Sanitized CLI diagnostics & secret redaction**: Secretlint remains enabled, and CLI/probe failures return only fixed error categories with exit codes/signals instead of echoing raw `stderr` (which may contain local paths, emails, or account details) into JSON-RPC responses; secret redaction is retained as defense-in-depth.
- **Fail-closed token budget verification**: Sets `NO_COLOR=1`, strips ANSI CSI escape sequences in `parseTotalTokens`, and distinguishes `verified`, `exceeded`, and `unverified` token budgets; `exceeded` (`total > REPOMIX_TOKEN_BUDGET`) and `unverified` (stdout truncated at `REPOMIX_MAX_STDOUT_BYTES`, or missing/malformed/conflicting total token counts) are rejected with `-32000` instead of reporting `OK`.
- **No network or file exfiltration**: Preview mode always sets `--no-files`, captures bounded stdout (`<= 256 KiB`), and runs strictly on local directories.

## Verified vs. Unverified Boundaries

- **Verified**:
  - Manifest v1 registration, SHA-256 digests, and deterministic `registry.json` generation via `scripts/build-registry.mjs`.
  - Node 24+ CI checks: syntax (`scripts/check-syntax.mjs`), UTF-8 / LF hygiene (`scripts/check-hygiene.mjs`), starter contract (`scripts/test-adapter-contract.mjs --dir examples/minimal-acp`), manifest/RPC audit (`scripts/check-plugin-manifests.mjs`), and full plugin validation (`scripts/validate-plugins.mjs`).
  - Isolated fixture tests in `scripts/validate-repomix.mjs` using a local mock CLI mirroring `repomix@1.19.0` (`--stdout` log suppression and local config auto-load simulation): missing CLI handling, `-32601` agent RPC rejection, allowlist/path-traversal/symlink/remote-URL rejection, isolated temporary config pinning and hostile local `repomix.config.js`/`repomix.config.json` ignored, legacy Repopack pre-flight guard and isolated child `HOME`, per-run temp directory cleanup on both success and error paths (non-zero exit, budget exceeded, truncation, missing total, timeout), temp path sanitization, plain and ANSI-wrapped `Total Tokens:` parsing with fail-closed `evaluateTokenBudget`, sensitive-file exclusions, sanitized stderr diagnostics, two-round `agenthub/discover` + `agenthub/history` previews, and Windows `.cmd` npm shim resolution (`bin/repomix.cjs`) via `resolveSpawnSpec(..., "win32")`.
- **Unverified (requires host/runtime environment)**:
  - Live execution against an installed upstream `repomix@1.19.0` binary on a real user repository.
  - Live Windows host execution and full `agenthub-runner` / AgentHub UI rendering.
