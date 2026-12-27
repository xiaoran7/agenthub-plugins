# JetBrains Junie ACP Plugin (`jetbrains_junie`)

Standalone [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) adapter for the [JetBrains Junie CLI](https://junie.jetbrains.com/docs/junie-cli.html) in AgentHub (`>= 2.8.0`).

- **Plugin ID**: `jetbrains_junie`
- **Session Prefix**: `junie_`
- **Aliases**: `junie`
- **Upstream Target Version**: JetBrains Junie CLI `4327.12` (`26.12.2`)

## Capabilities

| Capability | Supported | Notes |
| --- | --- | --- |
| `launch` | Yes | Spawns `junie --acp true` over stdio without requiring a running JetBrains IDE |
| `approvals` | Yes | Bridges `session/request_permission` bidirectionally with unique host request IDs |
| `models` | Yes | Runs `junie list-models` with a bounded timeout and defensive JSON parsing |
| `discover` | No | Intentionally disabled until an official on-disk transcript schema is verified |
| `history` | No | Intentionally disabled until an official on-disk transcript schema is verified |
| `resume` | No | Intentionally disabled until an official `session/load` contract is verified |

## Binary Discovery & Diagnostics

`agenthub/probe` discovers the `junie` executable in the following order without requiring a running JetBrains IDE:

1. `JUNIE_BINARY` environment variable (explicit override; missing, directory, or inaccessible paths return an explicit error naming `JUNIE_BINARY` and the invalid path)
2. `~/.local/bin/junie` (including `junie.exe` and `junie.bat` on Windows)
3. `~/.local/share/junie/current` resolving to `versions/<ver>/junie/junie.exe` (or `junie`)
4. `%USERPROFILE%\AppData\Roaming\npm\junie.cmd` (npm `@jetbrains/junie` global install)
5. `PATH`

On Windows, `resolveSpawnSpec` executes npm `.cmd` JavaScript entrypoints directly with `process.execPath` (avoiding `cmd.exe`), and runs managed `.bat`/`.cmd` shims safely with `windowsHide: true` while rejecting shell metacharacters.

`agenthub/probe` validates executability by running `junie --version` with a bounded timeout and `maxBuffer: 1024 * 1024`. Spawn errors (`ETIMEDOUT`, `EACCES`, `EPERM`, `ENOENT`, `ENOEXEC`), signal terminations, and non-zero exits return `available: false`, `version: null`, and a sanitized diagnostic without leaking raw `stderr`.

Child `junie --acp true` processes capture `stderr` in a bounded 4 KiB buffer for local classification into fixed diagnostic categories (`authentication error`, `permission error`, `missing binary or dependency`, `network or rate-limit error`, `signal termination`, `process exit error`) without echoing raw `stderr` or bare internal error codes into JSON-RPC responses.

## Timeout Configuration

Non-positive or non-numeric environment variable values automatically fall back to defaults:

- `JUNIE_PROBE_TIMEOUT_MS` (default `2500` ms): Bounded timeout for `junie --version` probes.
- `JUNIE_REQUEST_TIMEOUT_MS` (default `30000` ms): Bounded timeout for ACP control RPCs (`initialize` and `session/new`). On `initialize` timeout, the unresponsive child is terminated with `SIGTERM` and child state is reset so subsequent calls spawn a fresh child cleanly.
- `JUNIE_PROMPT_TIMEOUT_MS` (default `600000` ms): Bounded timeout for `session/prompt`. On timeout, the adapter forwards a `session/cancel` notification with the native `sessionId` to the child process.

## Trust & Safety Boundaries

- The adapter forwards the caller's explicit project root `cwd` and `mcpServers` on `session/new`.
- It **never** forces `--trust-project`, `JUNIE_TRUST_PROJECT=true`, or `--brave` by default, preserving Junie's project-root trust isolation (`~/.junie/trust`) and interactive user approval prompts.

## Verification Scope

- **Verified in automated CI (`scripts/validate-plugins.mjs`)**:
  - Registry manifest, SHA-256 digests, and byte sizes
  - Missing binary probe (`available: false`) and empty model list fallback
  - Explicit invalid `JUNIE_BINARY` override diagnostics (missing path and directory path)
  - Isolated fake-CLI IDE-off probe (`junie --version`), including `0644` `EACCES` (POSIX), exit-2, `SIGTERM`, `JUNIE_PROBE_TIMEOUT_MS` timeout, and non-positive timeout fallback without `stderr` canary leaks
  - Binary discovery for `~/.local/share/junie/current` and `AppData/Roaming/npm/junie.cmd`
  - Full stdio ACP session lifecycle (`initialize`, `session/new` with explicit `cwd` and `mcpServers`, `junie_` session ID prefixing/stripping, two-turn `session/prompt` continuity, `session/update` streaming, bidirectional `session/request_permission`, `session/cancel` including same-batch cancel race)
  - Spawn `EACCES` recovery (POSIX), sanitized authentication vs generic child exit diagnostics without `stderr` canary leaks or bare `junie_acp_exited`
  - Bounded `JUNIE_REQUEST_TIMEOUT_MS` (`initialize` timeout with `SIGTERM` + fresh child recovery, `session/new` timeout) and `JUNIE_PROMPT_TIMEOUT_MS` (`session/prompt` timeout forwarding `session/cancel` with native `sessionId` + follow-up turn recovery)
  - `agenthub/models` JSON parsing and malformed/error fallback
  - Windows `junie.bat` and npm `junie.cmd` shim resolution with shell metacharacter rejection
- **Untested in CI**:
  - Live execution against a real JetBrains `junie` CLI binary, JetBrains account authentication, native Windows host execution, and live upstream API calls (out of scope for hermetic CI).
