# CC Switch Desktop Tool Plugin (`cc_switch`)

Read-only diagnostic tool plugin for desktop [CC Switch](https://github.com/farion1231/cc-switch) (`v4.0.64`, schema `v32`, backward-compatible with `v4.0.63` / schema `v31`).

> **Scope distinction**: This plugin targets desktop **CC Switch** (`farion1231/cc-switch`, plugin ID `cc_switch`, session prefix `ccswitch_`). It is strictly distinct from `kaitranntt/ccs` and does not launch, resume, or execute coding-agent turns.

## Capabilities

- `category`: `"tool"`
- `discover`: `true` (emits read-only diagnostic snapshots with `resumable: false`, surfacing `routing disabled` instead of `proxy offline` when `routing` is disabled and noting apps outside `managedApps`)
- `history`: `true` (returns formatted non-secret diagnostic reports including scope and feature-gate status)
- `launch`, `resume`, `models`, `approvals`: `false` (agent RPC methods `session/new`, `session/load`, `session/prompt`, `session/cancel`, and `agenthub/models` return JSON-RPC `-32601`)

## Configuration Resolution

The adapter locates the CC Switch config directory in order:

1. `CC_SWITCH_CONFIG_DIR` environment variable (override for isolated diagnostics/testing).
2. Default `~/.cc-switch` resolved via `USERPROFILE || HOME || os.homedir()`.

## Read-Only & Zero-Secret Guarantees

- **SQLite (`cc-switch.db`)**:
  - Opened strictly read-only via `new DatabaseSync(dbPath, { readOnly: true })` followed immediately by `PRAGMA query_only = ON`.
  - Queries **only** non-secret metadata columns:
    - `PRAGMA user_version`
    - `providers(id, app_type, name, category, is_current, in_failover_queue)`
    - `proxy_config(app_type, proxy_enabled, listen_address, listen_port, enabled, auto_failover_enabled)`
    - `provider_health(provider_id, app_type, is_healthy, consecutive_failures, last_success_at, last_failure_at, updated_at)`
    - `COUNT(*)` totals for `mcp_servers`, `prompts`, `skills`, and `proxy_live_backup` (compatible with schema `v32` `enabled_stepcode` columns)
  - **Never** reads or selects `providers.settings_config`, `providers.meta`, `providers.notes`, `mcp_servers.server_config`, or `proxy_live_backup.original_config`.
  - Never executes write SQL (`INSERT`, `UPDATE`, `DELETE`, or DDL) and never mutates the database file.
- **Settings (`settings.json`)**:
  - Parsed through a strict non-secret key allowlist: `visibleApps`, `managedApps`, `disabledFeatures`, `enableLocalProxy`, `enableStackMode`, `minimizeToTrayOnClose`, `silentStartup`, and `language`.
  - `managedApps` and `disabledFeatures` are sanitized as bounded arrays (up to 64 unique items) of validated lowercase identifiers (`^[a-z0-9_-]{1,32}$`). Omitted or non-array values fall back to v4.0.63 defaults (all apps managed, all features enabled); an empty `managedApps` array reports zero managed apps cleanly.
  - All other keys (including `webdavSync` and `s3Sync`) are dropped.
- **Local Proxy Probes**:
  - When `disabledFeatures` includes `routing`, skips opening loopback HTTP connections and records a skipped probe entry with reason `routing_disabled` (surfacing `routing disabled` instead of `proxy offline`).
  - Otherwise probes `GET /health` and `GET /status` **only** when `listen_address` resolves to a loopback host (`127.0.0.1`, `::1`, or `localhost`).
  - Sends requests without an `Origin` header and enforces a strict `1500ms` timeout (well within the AgentHub runner 6-second RPC timeout).
  - Non-loopback hosts are rejected without opening a network connection.

## Tested vs. Untested Boundaries

### Tested (Automated in `scripts/validate-plugins.mjs` / `scripts/validate-cc-switch.mjs`)

- Missing `~/.cc-switch` graceful degradation (`available: false`, empty sessions/history).
- Synthetic WAL SQLite databases (`PRAGMA user_version = 31` and `PRAGMA user_version = 32` with `enabled_stepcode` columns on `mcp_servers` and `skills`) and `settings.json` with secret canaries across `providers.settings_config`, `providers.meta`, `providers.notes`, `mcp_servers.server_config`, `proxy_live_backup.original_config`, `webdavSync`, `s3Sync`, and invalid `managedApps`/`disabledFeatures` entries: verifies zero secret leakage across `initialize` -> `agenthub/probe` -> `agenthub/discover` -> `agenthub/history` and verifies identical DB `mtimeMs`, size, and SHA-256 checksum before and after all RPC calls.
- `managedApps` allowlist reporting (including empty `managedApps: []`, non-array fallback, and 64-item cap) and `disabledFeatures: ["routing"]` skipping loopback HTTP connections with `reason: "routing_disabled"` and `routing disabled` diagnostic output.
- Corrupt `cc-switch.db` graceful degradation without leaking raw file contents or SQLite errors.
- Loopback mock proxy server verifying `GET /health` and `GET /status` requests without an `Origin` header, response discrimination (HTML, empty 204, unrelated/single-field JSON), plus rejection of non-loopback `listen_address` entries.
- Rejection of unsupported agent methods (`session/new`, `session/load`, `session/prompt`, `session/cancel`, `agenthub/models`) with `-32601`.
- Windows path resolution (`USERPROFILE` and `CC_SWITCH_CONFIG_DIR`) and loopback host normalization.

### Untested

- Live end-to-end execution against a running desktop `farion1231/cc-switch` `v4.0.64` Tauri GUI binary on macOS/Windows/Linux desktops (CI validates against synthetic schema-v31/v32 WAL fixtures and a local loopback mock HTTP server).
