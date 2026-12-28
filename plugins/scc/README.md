# SCC Code Metrics Plugin (`plugins/scc`)

Read-only AgentHub tool plugin (`category: "tool"`) that runs bounded language breakdown, COCOMO estimates, and file complexity hotspot views per allowlisted local directory using [boyter/scc](https://github.com/boyter/scc).

## Upstream Compatibility

- Target upstream CLI: **boyter/scc `v4.1.0`** (MIT).
- Exact bounded CLI flags used by this adapter:
  - Summary view (`scc_summary_<slug>_<hash>`):
    `scc --format json2 --no-config --no-large --large-line-count 40000 --large-byte-count 1000000 --no-duplicates --sort code .`
  - Hotspots view (`scc_hotspots_<slug>_<hash>`):
    `scc --format json2 --by-file --no-config --no-large --large-line-count 40000 --large-byte-count 1000000 --no-duplicates --sort complexity .`
- Write, config, symlink, and server flags (`-o`, `--output`, `--report`, `--format-multi`, `--mcp`, `--config`, `--include-symlinks`) are explicitly forbidden via `FORBIDDEN_CLI_FLAGS`.

## Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `SCC_BINARY` | *(auto-discovered)* | Explicit path to the `scc` binary (falls back to `~/.local/bin`, `~/go/bin`, and `PATH`). |
| `SCC_ALLOWED_DIRS` | *(unset)* | Explicit local directory allowlist, separated by `path.delimiter` (`:` on POSIX, `;` on Windows) or encoded as a JSON string array. Takes precedence over `SCC_ALLOWLIST_FILE` when set. |
| `SCC_ALLOWLIST_FILE` | `~/.agenthub/scc-dirs.json` | JSON file listing allowlisted local directories (`["/path/a"]` or `{"allowed_dirs": ["/path/a"]}`). |
| `SCC_MAX_STDOUT_BYTES` | `262144` | Maximum captured stdout bytes (capped at 256 KiB). |
| `SCC_TIMEOUT_MS` | `4500` | Subprocess timeout in milliseconds (capped at `5500`ms to stay within AgentHub Runner's 6-second `PLUGIN_RPC_TIMEOUT`). |

## Supported RPC Methods

- `initialize` — declares `capabilities: { discover: true, launch: false, resume: false, models: false, history: true, approvals: false }`.
- `agenthub/probe` — locates `scc` (resolving Windows `.cmd`, `.bat`, and `.exe` shims via `resolveSpawnSpec`), runs `scc --version` with a 2.5s timeout, and returns `{ available, binary_path, version, error }` with sanitized diagnostics and actionable install guidance when missing.
- `agenthub/discover` — returns two bounded static views (`resumable: false`) per canonical allowlisted directory without spawning `scc`: `scc_summary_<slug>_<hash>` and `scc_hotspots_<slug>_<hash>`.
- `agenthub/history` — validates the target against the allowlist, executes `scc` with fixed read-only JSON2 flags, renders language totals and COCOMO estimates in summary mode or top-25 complex files (relative POSIX paths, language, lines, code, complexity) in hotspots mode, and returns structured non-crashing diagnostics on empty/truncated/malformed/schema-drifted stdout.
- `session/cancel` — supports both JSON-RPC requests (`{ cancelled }`) and notifications to cleanly reap active `scc` child process trees.
- `session/new`, `session/load`, `session/prompt`, `agenthub/models` — rejected with JSON-RPC `-32601` (`Method not supported by read-only tool plugin`).

## Security Guardrails

- **Explicit local allowlist only**: Every directory entry is canonicalized with `fs.realpathSync`. Relative paths, flags, remote URLs, symlink directory targets, `..` traversal, and non-allowlisted directories are rejected with JSON-RPC `-32602` before spawning `scc`.
- **Metadata-only output**: Parses only JSON2 aggregate metrics (`languageSummary`, `estimatedCost`, `estimatedScheduleMonths`, `estimatedPeople`) and per-file metadata (`Location`/`Filename`, `Language`, `Lines`, `Code`, `Comment`, `Blank`, `Complexity`). Never emits raw source code lines or file contents.
- **No raw stderr leakage**: Child `stderr` is bounded to 4 KiB for local error classification only and is never echoed into JSON-RPC errors or ACP history messages.
- **Bounded scope and runtime**: Enforces `--no-config`, `--no-large`, `--large-line-count 40000`, `--large-byte-count 1000000`, `--no-duplicates`, default symlink exclusion, a 4.5s default timeout (capped at 5.5s), and a 256 KiB stdout capture cap. Cancellation, timeout, and host stdin EOF reap the child process tree (`SIGKILL` on POSIX process group, `taskkill /T /F` on Windows).

## Verified vs. Unverified Boundaries

- **Verified**:
  - Manifest v1 registration, SHA-256 digests, and deterministic `registry.json` generation via `scripts/build-registry.mjs`.
  - Node 24+ CI checks: syntax (`scripts/check-syntax.mjs`), UTF-8 / LF hygiene (`scripts/check-hygiene.mjs`), starter contract (`scripts/test-adapter-contract.mjs --dir examples/minimal-acp`), manifest/RPC audit (`scripts/check-plugin-manifests.mjs`), and full plugin validation (`scripts/validate-plugins.mjs`).
  - Isolated fake-CLI tests in `scripts/validate-scc.mjs`: summary and hotspots runs, exact flag verification and `FORBIDDEN_CLI_FLAGS` enforcement, empty repository handling, missing CLI guidance, `session/cancel` (request and notification) + stdin EOF + timeout process-tree reaping even when ignoring `SIGTERM`, empty/truncated/malformed/schema-drifted stdout diagnostics, allowlist/relative/symlink/traversal/URL/flag rejection, sanitized `stderr` diagnostics, and Windows `.cmd`/`.bat`/`.exe` shim resolution.
- **Unverified (requires host/runtime environment)**:
  - Live execution against an installed upstream `boyter/scc v4.1.0` binary on a real user repository.
  - Live Windows host execution and full `agenthub-runner` / AgentHub UI rendering.
