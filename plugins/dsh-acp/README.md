# DeepSeek Harness (DSH ACP) Plugin

Standalone AgentHub ACP plugin (`dsh_acp`) bridging AgentHub's ACP runner protocol to upstream `@deepseek-ai/dsh` (`dsh-v0.4.0-rc.1`) in an isolated ACP profile.

## Prerequisites

Install `@deepseek-ai/dsh` (`v0.4.0-rc.1` or compatible):

```bash
npm install -g @deepseek-ai/dsh@0.4.0-rc.1
dsh --version
```

Configure your default DeepSeek Harness credentials/provider once via `dsh` as usual. When AgentHub runs `dsh_acp`, the adapter launches `dsh` with an isolated ACP profile cloned from the default profile so your interactive default profile is never mutated:

```bash
dsh --profile agenthub-acp --from-default-profile acp
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `DSH_BINARY` | auto-discovered | Explicit path to the `dsh` executable (or Windows `.cmd` npm shim). Missing, directory, or non-executable overrides report explicit diagnostics. |
| `DSH_PROFILE` | `agenthub-acp` | Isolated DSH profile name passed to `--profile`. |
| `DSH_PATCH` | *(unset)* | Optional JSON patch file path passed to `--patch <path>`. |
| `DSH_HOME` | *(inherited)* | Optional DSH home directory override for full profile/state isolation. |
| `DSH_PROBE_TIMEOUT_MS` | `2500` | Timeout in milliseconds for `agenthub/probe` (`dsh --version`, force-killed with `SIGKILL` on timeout, `1 MiB` buffer cap). |
| `DSH_REQUEST_TIMEOUT_MS` | `30000` | Timeout in milliseconds for control RPCs (`initialize`, `session/list`, `session/new`, `session/resume`, `session/set_config_option`). Stalled control RPCs force-kill and reset the child so the next request recovers. |
| `DSH_PROMPT_TIMEOUT_MS` | `600000` | Timeout in milliseconds for `session/prompt`. Cancels only the affected session and discards stale permission replies. Tool metadata is scoped to its native session, even when tool IDs are reused. |

## Diagnostics & Failure Handling

- **Sanitized probe & exit diagnostics**: `agenthub/probe` returns `available: false` on spawn errors, timeouts, signal terminations, and non-zero exits. Child `stderr` is captured in a bounded `4 KiB` buffer and mapped to fixed diagnostic categories (`authentication error`, `permission error`, `missing binary or dependency`, `network or rate-limit error`, `signal termination`, `process exit error`) with actionable hints without echoing raw `stderr` into JSON-RPC responses.
- **Lifecycle & cancellation hygiene**: `session/cancel` clears pending permission prompts scoped to the cancelled session only. On EOF, `SIGINT`, or `SIGTERM`, the adapter escalates child termination from `SIGTERM` to `SIGKILL` (or `taskkill /T /F` on Windows).

## Protocol Bridge & Known Capability Gaps

- **Identifier isolation**: Uses `id: "dsh_acp"`, `session_prefix: "dshacp_"`, and `aliases: ["dsh_acp", "deepseek_dsh"]` to avoid colliding with AgentHub's reserved built-in `deepseek_harness` / `deepseek` namespaces.
- **`session/load` -> `session/resume`**: Upstream `@deepseek-ai/dsh-acp` `v0.4.0-rc.1` omits `session/load` in favor of `session/resume`. This adapter checks active session state, validates the native session ID and absolute `cwd`, and translates `session/load` into `session/resume`.
- **Paginated discovery**: `agenthub/discover` paginates upstream `session/list` and prefixes every session ID with `dshacp_`.
- **Model & effort selection**: `agenthub/models` surfaces available models from upstream config options / DSH profile configuration, and `_meta.model` / `_meta.effort` on `session/new` and `session/prompt` are translated into upstream `session/set_config_option` requests.
- **Permission enrichment (fail-closed, one-shot)**: Upstream `session/request_permission` only sends `toolCall.toolCallId`. This adapter caches `title`, `kind`, and `rawInput` from streamed `tool_call` updates to enrich permission prompts for AgentHub, and enforces fail-closed one-shot `allow-once`, `reject-once`, or `cancelled` responses.
- **History (`history: false`)**: Upstream `@deepseek-ai/dsh-acp` `v0.4.0-rc.1` does not expose a history replay RPC. This plugin honestly declares `history: false` and does not fabricate synthetic history.
