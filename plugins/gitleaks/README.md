# Gitleaks Secret Scanner Plugin (`plugins/gitleaks`)

Read-only AgentHub tool plugin (`category: "tool"`) that runs bounded working-tree (`gitleaks dir`) and staged Git (`gitleaks git --staged`) secret scans per allowlisted local directory using [Gitleaks](https://github.com/gitleaks/gitleaks) and renders metadata-only redacted summaries.

## Upstream Compatibility

- Target upstream CLI: **Gitleaks `v8.30.1`** (MIT).
- Exact bounded CLI flags used by this adapter:
  - Working-tree view (`gitleaks_dir_<slug>_<hash>`):
    `gitleaks dir --report-format json --report-path - --redact=100 --exit-code 0 --no-banner --no-color --log-level error --max-target-megabytes 1 --max-archive-depth 0 --max-decode-depth 0 .`
  - Staged Git view (`gitleaks_staged_<slug>_<hash>`, only with a local `.git` directory; linked worktrees and `.git` symlinks are excluded):
    `gitleaks git --staged --report-format json --report-path - --redact=100 --exit-code 0 --no-banner --no-color --log-level error --max-target-megabytes 1 --max-archive-depth 0 --max-decode-depth 0 .`
- `--follow-symlinks` is intentionally omitted so symlink traversal remains disabled by default.

## Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `GITLEAKS_BINARY` | *(auto-discovered)* | Explicit path to the `gitleaks` binary (falls back to `~/.local/bin`, `~/go/bin`, and `PATH`). |
| `GITLEAKS_ALLOWED_DIRS` | *(unset)* | Explicit local directory allowlist, separated by `path.delimiter` (`:` on POSIX, `;` on Windows) or encoded as a JSON string array. Takes precedence over `GITLEAKS_ALLOWLIST_FILE` when set. |
| `GITLEAKS_ALLOWLIST_FILE` | `~/.agenthub/gitleaks-dirs.json` | JSON file listing allowlisted local directories (`["/path/a"]` or `{"allowed_dirs": ["/path/a"]}`). |
| `GITLEAKS_MAX_STDOUT_BYTES` | `262144` | Maximum captured stdout bytes (capped at 256 KiB). |
| `GITLEAKS_TIMEOUT_MS` | `4500` | Subprocess timeout in milliseconds (capped at `5000`ms to stay within AgentHub Runner's 6-second `PLUGIN_RPC_TIMEOUT`). |

## Supported RPC Methods

- `initialize` — declares `capabilities: { discover: true, launch: false, resume: false, models: false, history: true, approvals: false }`.
- `agenthub/probe` — locates `gitleaks` (resolving Windows `.cmd`, `.bat`, and `.exe` shims via `resolveSpawnSpec`), runs `gitleaks version` with a 2.5s timeout, and returns `{ available, binary_path, version, error }` with sanitized diagnostics.
- `agenthub/discover` — returns bounded static views (`resumable: false`) per canonical allowlisted directory without spawning `gitleaks`: always emits `gitleaks_dir_<slug>_<hash>` and emits `gitleaks_staged_<slug>_<hash>` only when `.git` exists.
- `agenthub/history` — validates the target against the allowlist, executes `gitleaks dir` or `gitleaks git --staged` with bounded JSON flags and `--redact=100`, normalizes both `[]` and `null` to zero findings, returns structured non-crashing diagnostics on truncated/malformed/schema-drifted stdout, and renders metadata-only summaries containing only `RuleID`, `Description`, relative `File`, `StartLine`, `EndLine`, short `Commit`, `Entropy`, and `Tags`.
- `session/cancel` — supports both JSON-RPC requests (`{ cancelled }`) and notifications to cleanly terminate active `gitleaks` child processes.
- `session/new`, `session/load`, `session/prompt`, `agenthub/models` — rejected with JSON-RPC `-32601` (`Method not supported by read-only tool plugin`).

## Security Guardrails

- **Explicit local allowlist only**: Every directory entry is canonicalized with `fs.realpathSync`. Relative paths, flags, remote URLs, symlink directory targets, `..` traversal, and non-allowlisted directories are rejected with JSON-RPC `-32602` before spawning `gitleaks`.
- **Metadata-only redacted output**: Passes `--redact=100` to Gitleaks and strictly renders only `RuleID`, `Description`, relative `File`, `StartLine`, `EndLine`, short `Commit`, `Entropy`, and `Tags`. Never renders `Secret`, `Match`, `Line`, `Email`, or `Author`, and applies regex secret redaction to all output and error strings.
- **No raw stderr leakage**: Child `stderr` is bounded to 4 KiB for local error classification only and is never echoed into JSON-RPC errors or ACP history messages.
- **Bounded scope and runtime**: Resolves the scanner before changing directories. Scans drop inherited `GIT_*` settings such as `GIT_DIR` and `GIT_INDEX_FILE`. Cancellation, timeout and host shutdown terminate the scan. The default timeout is 4.5s (maximum 5s), with a 256 KiB output cap.
- Only allowlist trusted local projects. Their Git and Gitleaks configuration can affect scans; this plugin is not a sandbox. A clean result covers only the selected view and limits above.

## Verified vs. Unverified Boundaries

- **Verified**:
  - Manifest v1 registration, SHA-256 digests, and deterministic `registry.json` generation via `scripts/build-registry.mjs`.
  - Node 24+ CI checks: syntax (`scripts/check-syntax.mjs`), UTF-8 / LF hygiene (`scripts/check-hygiene.mjs`), starter contract (`scripts/test-adapter-contract.mjs --dir examples/minimal-acp`), manifest/RPC audit (`scripts/check-plugin-manifests.mjs`), and full plugin validation (`scripts/validate-plugins.mjs`).
  - Isolated fake-CLI tests in `scripts/validate-gitleaks.mjs`: working-tree (`dir`) and staged (`git --staged`) scans, exact flag verification and `--follow-symlinks` absence, `[]` and `null` zero-finding normalization, missing CLI guidance, `session/cancel` process termination (request and notification), timeout enforcement, oversized/malformed/schema-drifted output diagnostics, allowlist/relative/symlink/traversal/URL/flag rejection, metadata-only redaction assertions (`Secret`/`Match`/`Line`/`Email`/`Author` excluded), sanitized `stderr` diagnostics, and Windows `.cmd`/`.bat`/`.exe` shim resolution.
- **Unverified (requires host/runtime environment)**:
  - Live execution against an installed upstream `gitleaks v8.30.1` binary on a real user repository.
  - Live Windows host execution and full `agenthub-runner` / AgentHub UI rendering.
