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

## Binary Discovery

`agenthub/probe` discovers the `junie` executable in the following order without requiring a running JetBrains IDE:

1. `JUNIE_BINARY` environment variable (explicit override)
2. `~/.local/bin/junie` (including `junie.exe` and `junie.bat` on Windows)
3. `~/.local/share/junie/current` resolving to `versions/<ver>/junie/junie.exe` (or `junie`)
4. `%USERPROFILE%\AppData\Roaming\npm\junie.cmd` (npm `@jetbrains/junie` global install)
5. `PATH`

On Windows, `resolveSpawnSpec` executes npm `.cmd` JavaScript entrypoints directly with `process.execPath` (avoiding `cmd.exe`), and runs managed `.bat`/`.cmd` shims safely with `windowsHide: true` while rejecting shell metacharacters.

## Trust & Safety Boundaries

- The adapter forwards the caller's explicit project root `cwd` and `mcpServers` on `session/new`.
- It **never** forces `--trust-project`, `JUNIE_TRUST_PROJECT=true`, or `--brave` by default, preserving Junie's project-root trust isolation (`~/.junie/trust`) and interactive user approval prompts.

## Verification Scope

- **Verified in automated CI (`scripts/validate-plugins.mjs`)**:
  - Registry manifest, SHA-256 digests, and byte sizes
  - Missing binary probe (`available: false`) and empty model list fallback
  - Isolated fake-CLI IDE-off probe (`junie --version`)
  - Binary discovery for `~/.local/share/junie/current` and `AppData/Roaming/npm/junie.cmd`
  - Full stdio ACP session lifecycle (`initialize`, `session/new` with explicit `cwd` and `mcpServers`, `junie_` session ID prefixing/stripping, two-turn `session/prompt` continuity, `session/update` streaming, bidirectional `session/request_permission`, `session/cancel`)
  - `agenthub/models` JSON parsing and malformed/error fallback
  - Windows `junie.bat` and npm `junie.cmd` shim resolution with shell metacharacter rejection
- **Untested in CI**:
  - Live execution against a real JetBrains `junie` CLI binary, JetBrains account authentication, and live upstream API calls (out of scope for hermetic CI).
