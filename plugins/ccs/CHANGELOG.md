# Changelog

## [1.0.1] - 2026-12-27

- Split `discoverCcsBinary()` into `inspectCcsBinary()` and a thin `discoverCcsBinary()` wrapper so invalid `CCS_BINARY` overrides (missing path, directory, or inaccessible path) return explicit diagnostics naming `CCS_BINARY` and the path while preserving empty `CCS_BINARY=""` missing-CLI behavior.
- Hardened `agenthub/probe` to run `ccs --version` inside an isolated temporary `CCS_DIR` (removed in `finally`) with `CCS_NO_PRE_DISPATCH` deleted from the probe child env, configurable `CCS_PROBE_TIMEOUT_MS` (default `2500` ms), and explicit checks on spawn errors, signal terminations, and non-zero exits returning `available: false`, `version: null`, and sanitized diagnostics.
- Aligned `discoverCcsHome()` with `kaitranntt/ccs` `v8.11.1` precedence: `CCS_DIR` (direct) > `CCS_HOME` (parent + `.ccs`) > `~/.ccs`, keeping `agenthub/discover` strictly read-only and non-secret.
- Added bounded `CCS_PROMPT_TIMEOUT_MS` (default `120000` ms) to `runCcsPrompt` (retaining `CCS_NO_PRE_DISPATCH=1`) with `SIGTERM` + `SIGKILL` fallback and sanitized `-32000` timeout errors.

## [1.0.0] - 2026-12-26

- Initial release of the zero-dependency CCS (`kaitranntt/ccs` v8.11.1) account-profile ACP stdio adapter (`schema_version: 1`, `id: "ccs"`, `session_prefix: "ccs_"`).
- Added read-only, non-secret `account` profile discovery from `~/.ccs/config.yaml` and `~/.ccs/profiles.json` without spawning `ccs`.
- Added profile-bound composite session IDs (`ccs_<profile>__<nativeId>`) with strict character validation and cross-profile resume rejection.
- Added per-session execution via `ccs <profile> -p <prompt> --output-format stream-json --verbose` with `CCS_NO_PRE_DISPATCH=1`.
- Added explicit rejection with actionable guidance for `settings` and `cliproxy` profiles.
- Added clean `session/cancel` child-process termination and Windows `.cmd` npm shim resolution (`resolveSpawnSpec`).
