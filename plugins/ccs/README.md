# CCS (Claude Code Switch) ACP Plugin

Zero-dependency ACP (Agent Client Protocol) stdio adapter for [`kaitranntt/ccs`](https://github.com/kaitranntt/ccs) account profiles (verified against `kaitranntt/ccs` `v8.11.1`).

## Capabilities

| Capability | Supported | Notes |
| --- | --- | --- |
| `discover` | `true` | Reads non-secret `account` profile names and metadata from `~/.ccs/config.yaml` and `~/.ccs/profiles.json` without spawning `ccs`. |
| `launch` | `true` | Spawns `ccs <profile> -p <prompt> --output-format stream-json --verbose` with `CCS_NO_PRE_DISPATCH=1`. |
| `resume` | `true` | Encodes the owning profile in composite ACP session IDs (`ccs_<profile>__<nativeId>`) and rejects cross-profile resume mismatches. |
| `models` | `false` | Model catalog discovery is out of scope for v1. |
| `history` | `false` | Reading local Claude transcript history is out of scope for v1. |
| `approvals` | `false` | Interactive approval bridging is out of scope for v1. |

## Upstream `kaitranntt/ccs` v8.11.1 Behavior

This adapter is designed around four verified behaviors in `kaitranntt/ccs` `v8.11.1`:

1. **`account` vs `settings` vs `cliproxy` profiles (`src/ccs.ts:L87-L95`)**:
   - `account` profiles pass `-p` / `--output-format stream-json --verbose` directly to `claude` with per-account `CLAUDE_CONFIG_DIR` isolation (`~/.ccs/instances/<safeName>`) and `stripAnthropicEnv()`.
   - `settings` profiles route `-p` / `--prompt` through `DelegationHandler` and `ResultFormatter`, consuming `stream-json` internally, printing ASCII boxes, and writing `~/.ccs/delegation-sessions.json`.
   - `cliproxy` profiles rely on external proxy daemon lifecycle management.
   - Therefore, this adapter supports **only `account` profiles** and explicitly rejects `settings` and `cliproxy` profiles with actionable guidance.
2. **Pre-dispatch suppression & isolated version probing (`src/dispatcher/pre-dispatch.ts:L62-L111`, `src/commands/root-command-router.ts:L47-L53`)**:
   - Invoking `ccs` normally runs `autoMigrate()` and `recovery.recoverAll()`, which can create files in `~/.ccs/` or print recovery hints to stdout.
   - However, setting `CCS_NO_PRE_DISPATCH=1` causes `runPreDispatchHandlers` to return early before `tryHandleRootCommand` handles `--version`.
   - Therefore:
     - `agenthub/discover` never spawns `ccs` (strictly read-only and non-secret).
     - `agenthub/probe` runs `ccs --version` in a fresh temporary `CCS_DIR` created with `fs.mkdtempSync` (removed in a `finally` block) with `CCS_NO_PRE_DISPATCH` deleted from the probe child environment, keeping real `~/.ccs/` untouched while verifying exit status, signals, spawn errors, and timeouts.
     - `session/prompt` always sets `CCS_NO_PRE_DISPATCH=1` on prompt child processes so turns skip pre-dispatch side effects.
3. **Config directory precedence (`src/utils/config-manager.ts:L75-L92`)**:
   - Config discovery follows upstream `kaitranntt/ccs` `v8.11.1` precedence: `CCS_DIR` (direct `.ccs` directory) > `CCS_HOME` (parent directory with `.ccs` appended) > `~/.ccs`.
4. **Profile-bound resume isolation (`src/auth/resume-lane-warning.ts:L63-L120`)**:
   - Resuming a session ID under a different account profile fails across separate `CLAUDE_CONFIG_DIR` lanes.
   - Every ACP session ID uses the strict composite format `ccs_<profile>__<nativeId>`. Both `session/load` and `session/prompt` validate profile and native ID characters strictly and reject any request whose profile mismatches the bound profile.
5. **Windows `.cmd` npm shim safety**:
   - Exported `resolveSpawnSpec` resolves npm `.cmd`/`.bat` shims (`%~dp0`, `%dp0%`, `%_basedir%`) directly to `node <jsTarget>` when possible and rejects unsafe shell metacharacters in both `bin` and `args` on shell fallback.

## External Setup & Usage

Install `ccs` and create isolated account profiles externally before using this plugin in AgentHub:

```bash
npm install -g @kaitranntt/ccs
ccs auth create work
ccs auth create personal
```

Then in AgentHub:

- `agenthub/probe` checks whether `ccs` is available via `CCS_BINARY` (reporting explicit diagnostics if the override path is missing, a directory, or non-executable/inaccessible), `PATH` (skipping non-executable files on POSIX), or `~/.local/bin/ccs`, and verifies `ccs --version` inside an isolated temporary `CCS_DIR` (with `CCS_NO_PRE_DISPATCH` removed) within `CCS_PROBE_TIMEOUT_MS` (default `2500` ms). Successful probes extract a semver string into `version` (or `null` when absent); spawn errors, non-zero exit codes, signals, and timeouts return `available: false`, `binary_path: null`, `version: null`, and a sanitized diagnostic `error`.
- `agenthub/discover` lists discovered non-secret `account` profiles from `CCS_DIR` (direct), `CCS_HOME/.ccs` (parent), or `~/.ccs` (`config.yaml` and `profiles.json`) without spawning `ccs`.
- `session/new` accepts `_meta.profile` (or falls back to the configured default/sole account profile) and returns `ccs_<profile>__<nativeId>`.
- `session/load` and `session/prompt` keep every turn strictly bound to `<profile>`, with `CCS_NO_PRE_DISPATCH=1` and a bounded `CCS_PROMPT_TIMEOUT_MS` (default `120000` ms) that sends `SIGTERM` followed by a `SIGKILL` fallback and returns a sanitized `-32000` timeout error on hung turns.
- `session/cancel` cleanly terminates any in-flight `ccs` child process and returns `{ stopReason: "cancelled" }`. Host `stdin` EOF, `SIGTERM`, and `SIGINT` also reap active child processes (`SIGTERM` -> `SIGKILL` escalation) before exiting.

### Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `CCS_BINARY` | _(auto-discovered)_ | Explicit path to the `ccs` executable. Invalid paths/directories return explicit diagnostics naming `CCS_BINARY` and the path; an empty value preserves missing-CLI behavior. |
| `CCS_DIR` | _(unset)_ | Direct path to the CCS config directory (highest precedence, matches upstream `kaitranntt/ccs` `v8.11.1`). |
| `CCS_HOME` | _(unset)_ | Parent directory containing `.ccs` (second precedence after `CCS_DIR`, matches upstream `kaitranntt/ccs` `v8.11.1`). |
| `CCS_PROBE_TIMEOUT_MS` | `2500` | Positive finite integer timeout in milliseconds for `agenthub/probe` (`ccs --version`). Invalid or non-positive values fall back to `2500`. |
| `CCS_PROMPT_TIMEOUT_MS` | `120000` | Positive finite integer timeout in milliseconds for `session/prompt` child turns. Invalid or non-positive values fall back to `120000`. |

## Safety Boundaries

- **Zero third-party dependencies**: Uses only Node.js built-in modules (`node:*`).
- **No secret access**: Never reads, logs, or returns OAuth tokens, API keys, or credential files under `~/.ccs/` or `~/.claude/`. Only allowlisted non-secret profile metadata (`type`, `created`, `last_used`, `context_mode`, `bare`, `label`) is read.
- **No mutating CCS commands**: Never runs `ccs auth create`, `ccs <provider> --auth`, `ccs auth default`, or `ccs doctor --fix`, and never creates or modifies files in `~/.ccs/` or `~/.claude/`.

## Untested Boundaries

- Automated CI validation uses an isolated temporary `HOME` and a fake `ccs` binary; **live credentials and paid API calls were not tested**.
- **Native Windows runtime execution** of `.cmd` shims is not exercised in Linux CI; Windows `.cmd` npm shim resolution and unsafe metacharacter rejection are verified via unit tests of `resolveSpawnSpec`.
