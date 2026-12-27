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
| `DSH_BINARY` | auto-discovered | Explicit path to the `dsh` executable (or Windows `.cmd` npm shim). |
| `DSH_PROFILE` | `agenthub-acp` | Isolated DSH profile name passed to `--profile`. |
| `DSH_PATCH` | *(unset)* | Optional JSON patch file path passed to `--patch <path>`. |
| `DSH_HOME` | *(inherited)* | Optional DSH home directory override for full profile/state isolation. |

## Protocol Bridge & Known Capability Gaps

- **Identifier isolation**: Uses `id: "dsh_acp"`, `session_prefix: "dshacp_"`, and `aliases: ["dsh_acp", "deepseek_dsh"]` to avoid colliding with AgentHub's reserved built-in `deepseek_harness` / `deepseek` namespaces.
- **`session/load` -> `session/resume`**: Upstream `@deepseek-ai/dsh-acp` `v0.4.0-rc.1` omits `session/load` in favor of `session/resume`. This adapter checks active session state, validates the native session ID and absolute `cwd`, and translates `session/load` into `session/resume`.
- **Paginated discovery**: `agenthub/discover` paginates upstream `session/list` and prefixes every session ID with `dshacp_`.
- **Model & effort selection**: `agenthub/models` surfaces available models from upstream config options / DSH profile configuration, and `_meta.model` / `_meta.effort` on `session/new` and `session/prompt` are translated into upstream `session/set_config_option` requests.
- **Permission enrichment (fail-closed, one-shot)**: Upstream `session/request_permission` only sends `toolCall.toolCallId`. This adapter caches `title`, `kind`, and `rawInput` from streamed `tool_call` updates to enrich permission prompts for AgentHub, and enforces fail-closed one-shot `allow-once`, `reject-once`, or `cancelled` responses.
- **History (`history: false`)**: Upstream `@deepseek-ai/dsh-acp` `v0.4.0-rc.1` does not expose a history replay RPC. This plugin honestly declares `history: false` and does not fabricate synthetic history.
