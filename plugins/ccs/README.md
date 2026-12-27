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
2. **Pre-dispatch suppression (`src/dispatcher/pre-dispatch.ts:L62-L111`)**:
   - Invoking `ccs` normally runs `autoMigrate()` and `recovery.recoverAll()`, which can create files in `~/.ccs/` or print recovery hints to stdout.
   - The adapter never spawns `ccs` during `agenthub/discover`, and always sets `CCS_NO_PRE_DISPATCH=1` in child process environments (`agenthub/probe` and `session/prompt`).
3. **Profile-bound resume isolation (`src/auth/resume-lane-warning.ts:L63-L120`)**:
   - Resuming a session ID under a different account profile fails across separate `CLAUDE_CONFIG_DIR` lanes.
   - Every ACP session ID uses the strict composite format `ccs_<profile>__<nativeId>`. Both `session/load` and `session/prompt` validate profile and native ID characters strictly and reject any request whose profile mismatches the bound profile.
4. **Windows `.cmd` npm shim safety**:
   - Exported `resolveSpawnSpec` resolves npm `.cmd`/`.bat` shims directly to `node <jsTarget>` when possible and rejects unsafe shell metacharacters on shell fallback.

## External Setup & Usage

Install `ccs` and create isolated account profiles externally before using this plugin in AgentHub:

```bash
npm install -g @kaitranntt/ccs
ccs auth create work
ccs auth create personal
```

Then in AgentHub:

- `agenthub/probe` checks whether `ccs` is available on `PATH` (or `CCS_BINARY` / `~/.local/bin/ccs`) and reports its version using `CCS_NO_PRE_DISPATCH=1`.
- `agenthub/discover` lists discovered non-secret `account` profiles from `~/.ccs/config.yaml` and `~/.ccs/profiles.json`.
- `session/new` accepts `_meta.profile` (or falls back to the configured default/sole account profile) and returns `ccs_<profile>__<nativeId>`.
- `session/load` and `session/prompt` keep every turn strictly bound to `<profile>`.
- `session/cancel` cleanly terminates any in-flight `ccs` child process and returns `{ stopReason: "cancelled" }`.

## Safety Boundaries

- **Zero third-party dependencies**: Uses only Node.js built-in modules (`node:*`).
- **No secret access**: Never reads, logs, or returns OAuth tokens, API keys, or credential files under `~/.ccs/` or `~/.claude/`. Only allowlisted non-secret profile metadata (`type`, `created`, `last_used`, `context_mode`, `bare`, `label`) is read.
- **No mutating CCS commands**: Never runs `ccs auth create`, `ccs <provider> --auth`, `ccs auth default`, or `ccs doctor --fix`, and never creates or modifies files in `~/.ccs/` or `~/.claude/`.

## Untested Boundaries

- Automated CI validation uses an isolated temporary `HOME` and a fake `ccs` binary; **live credentials and paid API calls were not tested**.
- **Native Windows runtime execution** of `.cmd` shims is not exercised in Linux CI; Windows `.cmd` npm shim resolution and unsafe metacharacter rejection are verified via unit tests of `resolveSpawnSpec`.
