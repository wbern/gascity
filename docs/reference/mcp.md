---
title: "MCP Server Definitions"
---

An MCP server is one TOML file in a pack's or agent's `mcp/` directory:
`mcp/<server>.toml`, or `mcp/<server>.template.toml` when the file uses
prompt-template expansion. Gas City writes each agent's effective servers
into its provider's native MCP config (`.mcp.json`, `.codex/config.toml`,
`.gemini/settings.json`, and so on), or passes them in-band to ACP sessions.

Every key is listed below. A key that is not listed, including one in the
wrong `[providers.<family>]` table, is an error that names the file and key.

## Server

| Key | Type | Description |
|---|---|---|
| `name` | string | Required. Must equal the filename stem and match `[a-z0-9-]+`. |
| `description` | string | Metadata only. Not projected and not part of the restart fingerprint. |
| `command` | string | Stdio server launch command. A path containing `/` is resolved relative to the file. |
| `args` | []string | Stdio server arguments. |
| `[env]` | table of strings | Stdio server environment. |
| `url` | string | Streamable HTTP server URL. |
| `[headers]` | table of strings | HTTP server request headers. |
| `include_providers` | []string | Project the server only to these provider families. |
| `exclude_providers` | []string | Never project the server to these provider families. |
| `[providers.<family>]` | table | Settings for one provider family. See below. |

Exactly one of `command` and `url` must be set. A stdio server may not set
`headers`; an HTTP server may not set `args` or `env`. At most one of
`include_providers` and `exclude_providers` may be set.

Provider families are `claude`, `codex`, `gemini`, `opencode`, `mimocode`,
`cursor`, and `antigravity`. A family is the built-in provider an agent's
provider is, or inherits from, so a custom `[providers.codex-fast]` that
builds on `codex` is family `codex`.

## Provider settings

A `[providers.<family>]` table applies only to sessions of that family. Its
settings are written into that family's server entry and nowhere else.

| Key | Families | Type | Projects to |
|---|---|---|---|
| `include_models` | all | []string | Project the server only when the session's configured model is listed. |
| `exclude_models` | all | []string | Never project the server when the session's configured model is listed. |
| `always_load` | `claude` | bool | `alwaysLoad` in `.mcp.json`. |
| `enabled_tools` | `codex` | []string | `enabled_tools` in `.codex/config.toml`. Must list at least one tool. |
| `startup_timeout_sec` | `codex` | int | `startup_timeout_sec` in `.codex/config.toml`. Must be positive. |

At most one of `include_models` and `exclude_models` may be set.

The configured model is the agent's effective `model` option default: the
provider schema's default, overridden by the provider's
`option_defaults.model`, overridden by the agent's own `option_defaults.model`.
A model chosen for one session at creation time is not consulted. The value
is compared verbatim with the listed values, so
list the value as it is written in config (for example `"sonnet"`, not the
model id it expands to). An agent with no configured model matches no
`include_models` list and no `exclude_models` list.

## Example

```toml
# mcp/sentry.toml
name = "sentry"
command = "assets/scripts/sentry-mcp.sh"
exclude_providers = ["gemini", "antigravity"]

[providers.claude]
always_load = false

[providers.codex]
include_models = ["gpt-5.4"]
enabled_tools = ["search_issues", "get_issue_details"]
startup_timeout_sec = 30
```

A Claude session gets `sentry` with `"alwaysLoad": false`. A Codex session
configured with `gpt-5.4` gets it with the two tools and a 30-second startup
timeout; one configured with any other model does not get it. Gemini and
Antigravity sessions do not get it.

## Scope

Provider and model rules decide which servers a session receives, whether
they are written into its provider's native MCP config file or passed in-band
over ACP. Per-provider settings such as `always_load` and `enabled_tools` are
native config keys, so they reach only the file projection.

A server that a rule leaves out of a session is not reported as skipped:
leaving it out is what the definition asks for.
