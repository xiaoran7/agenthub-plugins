# MCP Inspector Tool Plugin (`mcp_inspector`)

Zero-dependency, read-only AgentHub utility tool plugin (`category: "tool"`) backed by [`@modelcontextprotocol/inspector`](https://github.com/modelcontextprotocol/inspector) **v2.21.0** CLI flags.

## Overview

`mcp_inspector` is intentionally registered as a non-launchable utility tool (`category: "tool"`, `launch: false`, `resume: false`, `models: false`, `approvals: false`, `session_prefix: "mcpinsp_"`). It never impersonates a coding agent, never invokes `tools/call`, and never connects to remote HTTP/SSE MCP servers.

### Supported RPC Methods

- `initialize`: advertises read-only tool capabilities (`discover: true`, `history: true`, all launch/resume/approval flags `false`).
- `agenthub/probe`: resolves `MCP_INSPECTOR_BIN`, `mcp-inspector`, or `inspector` (including Windows `.cmd`/`.bat` npm shims via `resolveSpawnSpec`), runs `--version`, and returns `{ available, binary_path, version, error }`. Launch errors, timeouts, and non-zero exit codes mark `available: false` with a sanitized reason; a missing binary includes an install hint.
- `agenthub/discover`: parses isolated local MCP server configuration (`MCP_INSPECTOR_CONFIG`, `MCP_STORAGE_DIR/{servers.json,mcp.json,config.json}`, or `~/.config/mcp-inspector/{servers.json,mcp.json}`) and returns read-only (`resumable: false`) local `stdio` entries with non-sensitive metadata only (startup commands and arguments stay in the local catalog and are looked up by ID during `agenthub/history`). Remote HTTP/SSE entries are excluded. Returns `{ sessions: [] }` when the CLI is missing.
- `agenthub/history`: inspects an explicit local `stdio` server by invoking:
  - `mcp-inspector --cli --format json --stored-auth-only --connect-timeout <ms> --method initialize -- <command> [args...]`
  - `mcp-inspector --cli --format json --stored-auth-only --connect-timeout <ms> --method tools/list --strict -- <command> [args...]`
  - Validates launch status, exit codes, and JSON payloads at each stage: stops immediately on `initialize` failure, reports sanitized errors on `tools/list` failure (distinct from a legitimate empty tool list), and preserves `--strict` `schemaFindings` diagnostics for exit code `6` only when a valid JSON `tools` payload is returned.
  - Enforces a hard subprocess timeout `<= 3500ms` (well below AgentHub Runner's 6s `PLUGIN_RPC_TIMEOUT`) and reaps spawned child process trees (`detached` process-group `SIGTERM` -> `SIGKILL` on POSIX, `taskkill /T /F` fallback on Windows) on timeout, abort, or adapter exit.

### Explicitly Rejected Operations

- Agent session lifecycle methods: `thread/start`, `thread/resume`, `session/new`, `session/load`, `session/prompt`, `session/cancel`
- Tool execution: `tools/call`
- Remote MCP targets: `http://`, `https://`, `ws://`, `wss://`, and `http`/`sse`/`streamable-http` transports

## Environment Variables

- `MCP_INSPECTOR_BIN`: explicit path override for the `mcp-inspector` binary.
- `MCP_INSPECTOR_CONFIG`: explicit path to a local MCP JSON config file (`mcpServers` or `servers`).
- `MCP_STORAGE_DIR`: isolated storage directory for config/state (defaults to an ephemeral path under `os.tmpdir()`).
- `MCP_INSPECTOR_OAUTH_STATE_PATH`: isolated OAuth state file path (defaults to an ephemeral path under `os.tmpdir()`; always paired with `--stored-auth-only`).
- `MCP_INSPECTOR_TIMEOUT_MS`: optional inspection timeout in milliseconds, clamped to `[150, 3500]` (default `3000`).

## Verification & Untested Boundaries

### Verified in Automated CI (`scripts/validate-plugins.mjs`)

- Registry manifest schema, `category: "tool"`, `session_prefix: "mcpinsp_"`, `launch: false`, `resume: false`, SHA-256 digests, and byte lengths.
- `agenthub/probe` with an isolated fake `mcp-inspector` CLI (`2.21.0`) and with a missing CLI (install hint + empty `agenthub/discover`).
- `agenthub/discover` returning read-only (`resumable: false`) local `stdio` entries while filtering out remote HTTP/SSE URLs.
- `agenthub/history` across two consecutive request rounds against a local fake stdio MCP server, returning tool list output, `inputSchema` summaries, and `--strict` `schemaFindings` with exit code `6`.
- Hard timeout (`<= 3500ms`) and POSIX process-tree reaping (`SIGTERM` -> `SIGKILL`) verified against a hung local fake stdio MCP server that ignores `SIGTERM`, confirming the fake server PID exits (`ESRCH`).
- Explicit JSON-RPC rejection of `thread/start`, `thread/resume`, `session/new`, `session/load`, `session/prompt`, `session/cancel`, `tools/call`, and remote HTTP/SSE URLs.
- Windows `.cmd` npm shim entrypoint resolution and shell metacharacter guard via exported `resolveSpawnSpec(..., "win32")`.

### Untested Boundaries

- Execution on a live Windows host (including `taskkill /T /F` process-tree termination on Windows).
- Live execution against an installed upstream `@modelcontextprotocol/inspector` v2.21.0 npm binary in CI.
- Real remote HTTP/SSE MCP servers and interactive browser OAuth flows (intentionally blocked by read-only guardrails and `--stored-auth-only`).
