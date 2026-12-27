# Changelog

## [1.0.0] - 2026-12-26

- Initial release of the zero-dependency CCS (`kaitranntt/ccs` v8.11.1) account-profile ACP stdio adapter (`schema_version: 1`, `id: "ccs"`, `session_prefix: "ccs_"`).
- Added read-only, non-secret `account` profile discovery from `~/.ccs/config.yaml` and `~/.ccs/profiles.json` without spawning `ccs`.
- Added profile-bound composite session IDs (`ccs_<profile>__<nativeId>`) with strict character validation and cross-profile resume rejection.
- Added per-session execution via `ccs <profile> -p <prompt> --output-format stream-json --verbose` with `CCS_NO_PRE_DISPATCH=1`.
- Added explicit rejection with actionable guidance for `settings` and `cliproxy` profiles.
- Added clean `session/cancel` child-process termination and Windows `.cmd` npm shim resolution (`resolveSpawnSpec`).
