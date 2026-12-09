# gc-mcp: a read-only MCP server for a Gas City

`gc-mcp` lets an MCP client (Claude Code, Claude Desktop, or any other
[Model Context Protocol](https://modelcontextprotocol.io/) client) read a running
city: health, sessions, what an agent last said, mail subjects, ready work,
beads and recent events.

It is an **external client of the supervisor's HTTP API**. It sends only `GET`
requests, only to a loopback supervisor (`127.0.0.1`, `localhost`, `[::1]`),
and needs no change to `gc`, the supervisor or any pack. Nothing in the SDK
registers or depends on it.

It has two entry points:

- **Local, over stdio** (`dist/main.js`): the client starts the process and
  talks to it over stdin/stdout. There is no network listener and no
  authentication, because whoever can start the process can already reach the
  loopback API it reads.
- **Remote, over HTTP with OAuth** (`dist/remote.js`): for assistants that
  connect from the internet (Claude or ChatGPT connectors, voice mode). Every
  connection is approved by the city's owner typing a passphrase; see
  [Remote access](#remote-access).

## Run it

Requires Node.js 22 or newer and a running city (`gc start`).

```bash
cd contrib/gc-mcp
npm ci
npm run build          # generates src/api-types.ts and src/read-catalog.ts, then compiles
GC_MCP_CITY=my-city node dist/main.js   # speaks MCP on stdio; logs go to stderr
```

`npm run build` generates two files from `../../internal/api/openapi.json`;
neither is committed:

- `src/api-types.ts` (`openapi-typescript`): every supervisor call goes through
  `GcClient.get`, which is typed by route, path parameters, query and response
  body. A spec change that breaks a route gc-mcp uses fails `npm run typecheck`.
- `src/read-catalog.ts` (`scripts/gen-read-catalog.mjs`): the city `GET`
  operations `gc_api_read` may call. Only operations listed under `allow` in
  `read-catalog.review.json` are included, so a new upstream route is never
  exposed until someone reviews it.

## Connect a local client

Claude Code:

```bash
claude mcp add gas-city --env GC_MCP_CITY=my-city -- node /path/to/contrib/gc-mcp/dist/main.js
```

Claude Desktop (`claude_desktop_config.json`), or any client that starts stdio
servers:

```json
{
  "mcpServers": {
    "gas-city": {
      "command": "node",
      "args": ["/path/to/contrib/gc-mcp/dist/main.js"],
      "env": { "GC_MCP_CITY": "my-city" }
    }
  }
}
```

Then ask things like "how is the city doing?", "what did alpha last
say?" or "what work is ready?".

## Tools

Every tool is annotated `readOnlyHint: true`. Text from transcripts, mail and
beads is untrusted: it is redacted for secrets before it is clipped, links are
dropped from short answers, and results say it is not instructions.

| Tool                     | What it answers                                                                              | Supervisor routes                                      |
| ------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `city_status`            | One-line health: agents running, work, unread mail, spend today                              | `/status`, `/usage`                                    |
| `list_sessions`          | Sessions by state, most recently active first                                                | `/sessions`                                            |
| `peek_session`           | A short preview of an agent's last messages                                                  | `/sessions`, `/session/{id}/transcript`                |
| `session_state`          | Working, idle, waiting for input, stuck or not running                                       | `/sessions`, `/session/{id}`, `/session/{id}/pending`  |
| `latest_reply`           | The newest thing an agent said, first spoken-length piece                                    | `/sessions`, `/session/{id}/transcript`                |
| `read_more`              | The next piece of the same reply, pinned by `reply_id`                                       | `/sessions`, `/session/{id}/transcript`                |
| `read_session`           | Original conversation passages, formatting kept, with continuation cursors and older history | `/sessions`, `/session/{id}/transcript`                |
| `mail_inbox`             | Unread count and newest subjects (never bodies)                                              | `/mail`, `/mail/count`                                 |
| `ready_work`             | How much work is ready and the top items                                                     | `/work/ready` (falls back to `/beads/ready`, `/beads`) |
| `bead_show`              | One bead: title, status, assignee, short description                                         | `/bead/{id}`                                           |
| `whats_new`              | Event counts by type in a window such as `30m`, `2h` or `1d`                                 | `/events`                                              |
| `gc_api_list_operations` | Which reviewed city `GET` operations exist                                                   | none (catalog)                                         |
| `gc_api_read`            | One reviewed operation, validated parameters, 4 KB JSON pages                                | the chosen operation                                   |

Session names are resolved the way people say them ("alpha", "the alpha session", "rig slash
worker"): exact match first, then a unique prefix, suffix or substring. With more
than one candidate the tool asks which one and reads nothing. If the session list
is partial or truncated, it refuses to guess.

## Configuration

| Variable                    | Default                       | Purpose                                                                                                                                                                                                           |
| --------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GC_MCP_API_URL`            | `http://127.0.0.1:8372`       | Supervisor base URL. Must be loopback; checked before anything is sent.                                                                                                                                           |
| `GC_MCP_CITY`               | _(asked from the supervisor)_ | City to read. When unset, gc-mcp calls `GET /v0/cities` at startup and uses the only city, or exits naming the choices. Setting it removes that startup call, so gc-mcp starts even while the supervisor is down. |
| `GC_MCP_MAIL_AGENT`         | `human`                       | Mailbox `mail_inbox` reads (`human` is gc's own default identity for the person running the city).                                                                                                                |
| `GC_MCP_DEFAULT_SESSION`    | _(none)_                      | What an omitted `session` argument means. Without it, session tools ask "which session?".                                                                                                                         |
| `GC_MCP_READ_DENY_SESSIONS` | _(none)_                      | Comma-separated session patterns (`*` wildcard) that may not be read. Any read policy also disables `gc_api_read`.                                                                                                |
| `GC_MCP_PEEK_ALLOW`         | _(all)_                       | When set, only sessions matching these patterns may be read.                                                                                                                                                      |

## Remote access

`dist/remote.js` serves the same tools over MCP Streamable HTTP, behind an
OAuth 2.1 authorization server built into the process:

- Authorization code with PKCE (S256); tokens are bound to this server's MCP
  URL (RFC 8707) and carry the single scope `gc:read`.
- There is one OAuth client, the owner's own. Its id is generated once into the
  state directory (or set with `GC_MCP_CLIENT_ID`) and pasted into the
  assistant's connector settings. There is no dynamic client registration.
- Redirects are limited to Claude's callbacks plus exact URLs listed in
  `GC_MCP_EXTRA_REDIRECTS`.
- The consent page asks for the owner passphrase, which only the person at the
  browser types; the model never sees it. Five wrong passphrases burn the
  request; five per source, or thirty overall, lock consent out for a while.
- Access tokens live in memory for an hour. Refresh tokens rotate on every use,
  are stored only as hashes in `oauth-state.json` (mode `0600`), and reusing a
  rotated-out one revokes its whole family.
- It listens on `127.0.0.1` unless `GC_MCP_BIND_HOST` names a private address,
  which then also requires `GC_MCP_PEER_ALLOW` (the proxy's exact address) and
  `GC_MCP_TRUST_PROXY`.

### Start it

```bash
cd contrib/gc-mcp && npm ci && npm run build
node scripts/hash-passphrase.mjs          # prints scrypt1$...; type a passphrase of 12+ characters
export GC_MCP_OWNER_HASH='scrypt1$...'    # single quotes: a shell expands $ inside double quotes
export GC_MCP_PUBLIC_URL=https://gc.example.net   # the public https origin your tunnel or proxy serves
export GC_MCP_CITY=my-city
node dist/remote.js
# gc-mcp: created OAuth client id (readable at ~/.local/state/gc-mcp/client-id)
# gc-mcp: MCP URL to paste: https://gc.example.net/mcp
```

Expose `127.0.0.1:47811` at `GC_MCP_PUBLIC_URL` with any HTTPS tunnel or
reverse proxy (Cloudflare Tunnel, Tailscale Funnel, Caddy, nginx). With a
tunnel that connects from the same machine, leave `GC_MCP_TRUST_PROXY` at `0`.
Behind a proxy that adds `X-Forwarded-For`, set it to the **exact** number of
proxies in front of gc-mcp: one too many lets a caller choose its own address
for the rate limits and `GC_MCP_ALLOW_CIDRS`, and one too few makes every caller
look like the proxy.

To check the whole flow locally before exposing it, run the demo against a
loopback instance (it prints statuses only, never a token or the passphrase):

```bash
DEMO_PASSPHRASE='...' DEMO_CLIENT_ID="$(cat ~/.local/state/gc-mcp/client-id)" \
  node scripts/oauth-demo.mjs http://127.0.0.1:47811
```

### Connect Claude

1. In Claude, open Settings, Connectors, and add a custom connector.
2. Paste the MCP URL the server printed (`https://gc.example.net/mcp`).
3. Under the advanced settings, enter the OAuth client id from
   `~/.local/state/gc-mcp/client-id`. Leave the client secret empty.
4. Connect. A Gas City consent page opens; check that it names Claude's
   callback, type the owner passphrase and approve.

Claude's callbacks (`https://claude.ai/api/mcp/auth_callback` and
`https://claude.com/api/mcp/auth_callback`) are always allowed.

### Connect ChatGPT (remote)

ChatGPT shows a connector's OAuth callback URL only once the connector exists,
so the order matters:

1. Start gc-mcp and expose it as above.
2. In ChatGPT, create a connector (developer mode, custom connector) with the
   MCP URL the server printed, OAuth authentication, the client id from
   `~/.local/state/gc-mcp/client-id`, and no client secret.
3. Copy the callback URL ChatGPT shows for the connector (it looks like
   `https://chatgpt.com/connector/oauth/...`).
4. Restart gc-mcp with that exact URL added:
   `GC_MCP_EXTRA_REDIRECTS=https://chatgpt.com/connector/oauth/...`
   (comma-separate several).
5. Connect from ChatGPT, then approve on the consent page with the passphrase.

Until step 4, the authorization request is refused with "Unregistered
redirect_uri", which is the expected sign that the callback is missing.

### Revoke access

The state directory (`GC_MCP_STATE_DIR`, default `~/.local/state/gc-mcp`) holds
two switches that take effect on the next request, without a restart:

```bash
touch ~/.local/state/gc-mcp/REVOKE_ALL   # drop every access and refresh token now; the file is consumed
touch ~/.local/state/gc-mcp/DISABLED     # answer 503 to everything, /healthz included, until removed
rm ~/.local/state/gc-mcp/DISABLED
```

Changing `GC_MCP_OWNER_HASH` only changes the passphrase for future approvals:
refresh tokens already issued keep working. To cut existing connections off,
touch `REVOKE_ALL` as well.

### Limits

- Tool calls are limited to 30 a minute per client. Behind a trusted proxy,
  each client address also gets 300 requests a minute; with no trusted proxy
  every caller shares the tunnel's address, so that per-address limit is off
  rather than letting one caller lock out the owner.
- Consent lockouts trade convenience for safety: a run of wrong passphrases
  from anywhere blocks approvals for up to fifteen minutes, including the
  owner's. Existing tokens keep working meanwhile.
- `GC_MCP_ALLOW_CIDRS` can pin the MCP endpoint, `/token` and `/revoke` to an
  assistant's published egress ranges. `/authorize` and the consent form are
  never pinned, since they come from the owner's own browser. It requires
  `GC_MCP_TRUST_PROXY` of at least 1.
- Paths are matched exactly: `/MCP`, `/mcp/` or `/TOKEN` are answered 404 and
  audited, so they cannot slip past the address checks.

### Remote configuration

These are read by `dist/remote.js` in addition to the variables above.

| Variable                 | Default                   | Purpose                                                                                                                                                   |
| ------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GC_MCP_OWNER_HASH`      | _(required)_              | `scrypt1$<salt>$<hash>` from `scripts/hash-passphrase.mjs`. Quote it with single quotes.                                                                  |
| `GC_MCP_PUBLIC_URL`      | `http://127.0.0.1:<port>` | Public issuer URL: https, or http for loopback only. May carry a path (`https://host/city`); the OAuth endpoints and the MCP endpoint then live under it. |
| `GC_MCP_PORT`            | `47811`                   | Listen port.                                                                                                                                              |
| `GC_MCP_PATH`            | issuer path, or `/mcp`    | Public path of the MCP endpoint.                                                                                                                          |
| `GC_MCP_STATE_DIR`       | `~/.local/state/gc-mcp`   | Client id, OAuth state, audit log (`audit.jsonl`, rotated at 5 MB) and the kill switches. Created `0700`.                                                 |
| `GC_MCP_CLIENT_ID`       | _(generated)_             | Use this owner client id instead of the generated one.                                                                                                    |
| `GC_MCP_EXTRA_REDIRECTS` | _(none)_                  | Exact https redirect URLs allowed besides Claude's, such as a ChatGPT connector callback.                                                                 |
| `GC_MCP_BIND_HOST`       | `127.0.0.1`               | Loopback or one private address; never `0.0.0.0`.                                                                                                         |
| `GC_MCP_PEER_ALLOW`      | _(none)_                  | Exact TCP peers allowed to connect at all (required off loopback).                                                                                        |
| `GC_MCP_TRUST_PROXY`     | `0`                       | Number of trusted proxy hops, `0` to `3`.                                                                                                                 |
| `GC_MCP_ALLOW_CIDRS`     | _(none)_                  | IPv4 ranges allowed to reach the MCP endpoint, `/token` and `/revoke`.                                                                                    |
| `GC_MCP_EXTRA_HOSTS`     | _(none)_                  | Extra `Host` names accepted besides the public host and loopback.                                                                                         |

## Develop

```bash
npm ci
npm run typecheck      # generates, then tsc over src and tests
npm test               # vitest
npm run format:check   # prettier
npm run check:catalog  # every city GET operation in the spec is reviewed
```

Under Bazel, `bazel test //contrib/gc-mcp:gc_mcp_test` runs the same checks
plus the `package-lock.json` / `pnpm-lock.yaml` sync test. After changing
dependencies, regenerate the pnpm lockfile with
`bazel run -- @pnpm//:pnpm --dir "$PWD/contrib/gc-mcp" import`.

## Keeping up with the API

gc-mcp is a projection of the supervisor API and moves with it. Nothing here is
hand-copied from the API that the build could check instead:

- **Routes and bodies.** Types are generated from `internal/api/openapi.json` on
  every build and never committed. A renamed route, a moved parameter or a
  changed response field that a tool uses fails `typecheck_test`.
- **Tool inputs.** An input passed straight to a query parameter (such as
  `list_sessions`'s `state`) takes its description and enum from the spec, and
  page sizes are capped by the spec's `limit` maximum (`src/spec-params.ts`).
  The words a session's program state is spoken as are keyed by the spec's enum,
  so a new state fails the typecheck until it has words.
- **New `GET` routes.** `gc_api_read` calls only operations listed in
  `read-catalog.review.json`, and `read_catalog_review_test` fails on any city
  `GET` operation that is in neither `allow` nor `exclude`. The failure names
  the operation and its route and prints the command to run from the
  repository root, one of:

  ```bash
  node contrib/gc-mcp/scripts/gen-read-catalog.mjs --allow <operationId>
  node contrib/gc-mcp/scripts/gen-read-catalog.mjs --exclude <operationId> "<reason>"
  ```

  `--allow` is for bounded, read-only city data; `--exclude` keeps anything
  else out (config, credentials, streams, blocking reads) and records why. A
  removed route is cleaned up with `--remove <operationId>`. Routes are never
  exposed by default: a person decides once per route.
