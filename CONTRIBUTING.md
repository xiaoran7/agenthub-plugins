# Contributing to AgentHub Plugins

This guide explains how to build, test, and verify a compliant ACP (Agent Client Protocol) plugin adapter for [AgentHub](https://github.com/xiaoran7/agenthub) from scratch.

## Repository Guardrails

- **Zero dependencies**: Do not add `package.json` or third-party packages. Use built-in Node.js ESM modules (`node:*`) only.
- **Node.js runtime**: Adapters run on Node.js 22+ (use **Node.js 24+** for full repository validation including `node:sqlite`).
- **Text hygiene**: Keep all source, manifest, SVG, and Markdown files UTF-8 encoded with LF (`\n`) line endings.
- **Isolated tests**: Never invoke real credentials, paid APIs, or external networks in tests. Use isolated fake CLIs.
- **Registry isolation**: Starter templates live under `examples/` (excluded from `registry.json`). Only official plugins live under `plugins/`.

## 3-Step Quickstart (Empty Directory to Verified Adapter)

### Step 1: Copy the Minimal Starter

```bash
cp -r examples/minimal-acp /tmp/my-agent-plugin
```

`examples/minimal-acp/` contains a complete, runnable zero-dependency starter:

- `plugin.json`: valid manifest v1 with honest `capabilities`.
- `adapter.mjs`: line-delimited JSON-RPC 2.0 stdio adapter implementing `initialize`, `agenthub/probe`, `session/new`, `session/prompt` (emitting `session/update`), `session/cancel`, and an exported `resolveSpawnSpec` guarded by `isMain`.
- `icon.svg`: vector icon.
- `fixtures/fake-cli.mjs`: isolated fake CLI used for deterministic local testing.

### Step 2: Customize `plugin.json` and `adapter.mjs`

1. Update `plugin.json` with a unique `id`, a `>= 4`-character `session_prefix`, `aliases`, `icon`, and honest `capabilities` (only set a capability to `true` if your adapter implements its RPC method).
2. Update `adapter.mjs` to wrap your target CLI:
   - Honor `AGENTHUB_TEST_CLI_BIN` (or pass `--cli-env MY_CLI_BIN` to the contract runner) so tests can substitute an isolated fake CLI or nonexistent path.
   - Stream output as `session/update` notifications (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `usage_update`).
   - Handle `session/cancel` by terminating the active child process and resolving `session/prompt` with `{ "stopReason": "cancelled" }`.
   - Export `resolveSpawnSpec(bin, args, platform)` and guard the stdin/stdout loop with `isMain` so tests can verify Windows `.cmd` shim resolution without hanging.

### Step 3: Run the Contract Test Harness

```bash
node scripts/test-adapter-contract.mjs --dir /tmp/my-agent-plugin
```

You can also run it directly against the starter template:

```bash
node scripts/test-adapter-contract.mjs --dir examples/minimal-acp
```

Optional flags:

- `--cli-env <ENV_VAR>`: override an adapter-specific binary lookup environment variable in addition to `AGENTHUB_TEST_CLI_BIN`.
- `--fake-cli <path>`: use a custom fake CLI script (defaults to `<dir>/fixtures/fake-cli.mjs`, falling back to `examples/minimal-acp/fixtures/fake-cli.mjs`).

The harness verifies:

1. **Manifest & Runner security constraints** (schema, IDs, prefixes, paths, forbidden env keys, forbidden Node flags).
2. **Scenario A (Happy path & capability alignment)**: `initialize`, `agenthub/probe` (`available: true`), claimed capability RPCs, `session/new`, `session/prompt`, and `>= 1` `session/update` notification.
3. **Scenario B (Missing CLI)**: `agenthub/probe` returns `available: false` with an actionable `error`; `session/prompt` returns a structured JSON-RPC error without crashing the adapter.
4. **Scenario C (Cancellation & same-session concurrency)**: slow `session/prompt` + concurrent same-session `session/prompt` + `session/cancel` resolves the cancelled prompt with `{ "stopReason": "cancelled" }`, rejects or serializes the concurrent request cleanly, emits no stale `session/update` after cancellation, and settles every request exactly once.
5. **Scenario D (Windows `.cmd` shim safety)**: npm `.cmd` shim resolves to `process.execPath` without `shell: true`; plain `.cmd` fallback uses `{ shell: true, windowsHide: true }`; shell metacharacters (`&`, `|`, `<`, `>`, `^`, `%`, `!`, `"`, `'`, `\r`, `\n`) throw.

## Manifest v1 (`plugin.json`) Reference

| Field | Required | Type | Description |
| --- | --- | --- | --- |
| `schema_version` | Yes | `number` | Must be `1`. |
| `id` | Yes | `string` | `2..64` chars matching `^[a-z][a-z0-9_-]{1,63}$`; must not be a reserved native agent ID. |
| `name` | Yes | `string` | Short plugin name. |
| `display_name` | No | `string` | UI display name (defaults to `name`). |
| `version` | Yes | `string` | Strict SemVer version string (e.g. `"1.0.0"`). |
| `category` | No | `string` | Allowed values: `"agent"`, `"gateway"`, or `"tool"` (defaults to `"agent"`). |
| `description` | No | `string` | Human-readable summary. |
| `author` | No | `string` | Maintainer or organization name. |
| `license` | No | `string` | SPDX license identifier (e.g. `"MIT"`). |
| `homepage` | No | `string` | Documentation or repository URL. |
| `min_runner_version` | No | `string` | Minimum `agenthub-runner` strict SemVer version string (e.g. `"2.8.0"`). |
| `session_prefix` | No | `string` | Primary session ID prefix (defaults to `"<id>_"`); must be `4..64` chars. |
| `session_prefixes` | No | `string[]` | Additional legacy session ID prefixes; each must be `4..64` chars. |
| `icon` | Yes | `string` | Safe relative path to an existing `.svg` or `.png` file inside the plugin directory. |
| `aliases` | No | `string[]` | Alternative provider names; each must be `4..64` chars. |
| `runtime` | Yes | `object` | `{ protocol: "acp", command: "node", args: ["adapter.mjs"], binary_hints?: [...], env?: {} }`. |
| `capabilities` | Yes | `object` | Strict boolean flags only: `discover`, `launch`, `resume`, `models`, `history`, `approvals` (unknown keys are rejected). |

## AgentHub Runner Security & Identifier Rules

`agenthub-runner` (`crates/runner/src/plugins/security.rs` and `types.rs`) enforces the following rules at install and launch time. `scripts/test-adapter-contract.mjs` checks the same rules locally:

- **Reserved native IDs**: `id` cannot be `antigravity`, `codex`, `claude_desktop`, `claude_code`, `claude`, `deepseek_harness`, or `acp`.
- **Identifier length & reserved prefixes**: `session_prefix`, every entry in `session_prefixes`, and every entry in `aliases` must be `4..64` characters, cannot match a reserved native ID (with or without trailing `_`), and cannot start with `codex`, `claude_`, `antigravity_`, `acp_`, or `deepseek_harness`.
- **Safe relative paths**: `icon` and `runtime.args[0]` must be relative paths using `/` separators with no leading `/` or `\`, no `\`, `:`, `\0`, `.`, or `..` segments, and the target file must exist inside the plugin directory.
- **Portable runtime command**: `runtime.protocol` must be `"acp"` and `runtime.command` must be `"node"` (non-Node native executables are rejected unless `AGENTHUB_ALLOW_NATIVE_PLUGINS=1`). `runtime.args[0]` must end with `.mjs` or `.js`.
- **Registry collisions**: IDs and aliases are case-insensitive across plugins. Within a plugin, list each alias once. Primary and legacy session prefixes cannot equal or overlap another plugin’s prefixes, including the default `<id>_` when only legacy prefixes are declared.
- **Entrypoint & symlinks**: `runtime.args[0]` cannot start with `-`, and resolving intermediate directories must stay inside the plugin root. Symlinks are forbidden anywhere inside a plugin directory, including the entrypoint, icons, and helper files.
- **Forbidden `runtime.env` keys**: `AGENTHUB_*` and the exact keys in `FORBIDDEN_RUNTIME_ENV_KEYS` in [`scripts/registry-contract.mjs`](scripts/registry-contract.mjs), including `NODE_PATH` and `SSL_KEYLOG_FILE`. Matching ignores case and surrounding whitespace.
- **Forbidden Node.js flags in `runtime.args`**: See `FORBIDDEN_NODE_FLAGS` in the same file. Bare flags and `flag=value` forms are rejected, including `-C`, `--conditions`, `--env-file`, `--env-file-if-exists`, `--inspect`, `--inspect-brk`, `--inspect-port` and `--inspect-wait`.
- **Windows `.cmd` / `.bat` shim safety**: Under Node.js 22+/24+ on Windows, spawning `.cmd`/`.bat` directly without `shell: true` throws `EINVAL`. Resolve npm `.cmd` shims to their JS entrypoint and invoke `process.execPath` directly; if falling back to `shell: true` + `windowsHide: true`, reject arguments containing `&`, `|`, `<`, `>`, `^`, `%`, `!`, `"`, `'`, `\r`, or `\n`.

## Capability-to-RPC Compatibility Matrix

`tool` and `gateway` plugins must set all six capability flags explicitly. Both require `launch`, `resume` and `approvals` to be `false`; gateways must also set `discover` and `history` to `false`.

Only set a capability flag to `true` in `plugin.json` (and `initialize`) when your adapter implements the corresponding RPC method(s):

| Capability | Triggered RPC Method(s) | Request Params | Expected Result | Notes |
| --- | --- | --- | --- | --- |
| *(always)* | `initialize` | `{ protocolVersion }` | `{ protocolVersion, agentInfo, agentCapabilities, capabilities }` | Must return a non-empty string or positive integer `protocolVersion` and matching `capabilities`. |
| `launch` or `discover` | `agenthub/probe` | `{}` | `{ available: boolean, binary_path: string \| null, version: string \| null, error: string \| null, allowlist?: { ... } }` | Runner calls `agenthub/probe` whenever `discover \|\| launch` is `true`. Return `available: false` and an actionable `error` when the CLI is missing. Directory-scoped `tool` plugins may include an additive `allowlist` diagnostic object while keeping CLI readiness fields unchanged. |
| `launch` | `session/new`, `session/prompt`, `session/cancel` | `session/new`: `{ cwd, mcpServers, _meta? }`<br>`session/prompt`: `{ sessionId, prompt, _meta? }`<br>`session/cancel`: `{ sessionId }` | `session/new`: `{ sessionId }`<br>`session/prompt`: `{ stopReason: "end_turn" \| "cancelled" }` | `session/prompt` streams `session/update` notifications. `session/cancel` is sent as a notification and resolves the in-flight prompt with `stopReason: "cancelled"`. |
| `resume` | `session/load` | `{ sessionId, cwd, mcpServers }` | `{ sessionId, cwd }` | Validate `sessionId` strictly and return JSON-RPC `-32602` on invalid IDs or path traversal attempts. |
| `discover` | `agenthub/discover` | `{}` | `{ sessions: [{ id, cwd, title?, model?, last_activity_at_ms?, resumable?, status? }], allowlist?: { ... } }` | Session IDs should use the plugin's `session_prefix`. Directory-scoped `tool` plugins may include an additive `allowlist` diagnostic object alongside `sessions` without spawning the target CLI. |
| `models` | `agenthub/models` | `{}` | `{ models: [{ id, name?, display_name? }] }` | Runner deduplicates models by lowercase `id`. |
| `history` | `agenthub/history` | `{ sessionId, cwd? }` | `{ items: [...] }` | Return `{ items: [] }` for unknown or invalid session IDs without leaking files outside session storage. |
| `approvals` | `session/request_permission` | Bidirectional JSON-RPC request from adapter to runner | Permission decision object from runner | Set `approvals: false` unless your adapter actively bridges interactive tool approvals. |

### Optional Allowlist Diagnostics (`tool` Plugins)

Directory-scoped read-only `tool` plugins (such as `scc`, `shellcheck`, `gitleaks`, and `repomix`) may include an additive `allowlist` diagnostic object in both `agenthub/probe` and `agenthub/discover` results:

- `status`: `"configured"`, `"unconfigured"`, or `"invalid"`.
- `source`: `"env"`, `"file"`, or `"none"`.
- `configured_count`: number of valid canonical allowlisted directories.
- `parse_error`: sanitized parse or structure error string when the allowlist source cannot be parsed, or `null` (never echo raw file contents, raw malformed JSON payloads, or secrets).
- `rejected_entries`: bounded array of sanitized skipped entries (`{ entry, reason, message }`) with machine-readable reason codes (`invalid_entry`, `empty_path`, `remote_or_flag`, `path_traversal`, `relative_path`, `missing_path`, `symlink`, `not_a_directory`, `unreadable_path`).
- `setup_hint`: plain-language setup instruction naming the plugin's environment variable and `~/.agenthub/<tool>-dirs.json`, reused across `agenthub/probe`, `agenthub/discover`, and `agenthub/history` errors.

### Standard JSON-RPC Error Codes

- `-32601`: Method not found (for unimplemented optional methods).
- `-32602`: Invalid params (e.g. malformed or unsafe `sessionId`).
- `-32000`: Adapter / CLI runtime error (e.g. missing CLI binary during `session/prompt`, non-zero CLI exit).

## Submitting an Official Plugin Pull Request

When contributing a plugin under `plugins/<dir>/`:

1. Enable the local pre-commit hook: `git config core.hooksPath .githooks`.
2. Regenerate `registry.json`: `node scripts/build-registry.mjs`.
3. Run the full local validation suite:
   ```bash
   node scripts/check-syntax.mjs
   node scripts/check-hygiene.mjs
   node scripts/test-adapter-contract.mjs --dir examples/minimal-acp
   node scripts/check-plugin-manifests.mjs
   node scripts/check-plugin-manifests.mjs --self-test
   node scripts/validate-plugins.mjs
   node scripts/build-registry.mjs
   git diff --exit-code registry.json
   ```
