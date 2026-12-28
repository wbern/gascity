---
status: proposed
date: 2026-12-20
applies_to:
  - "examples/gc-mcp/**"
  - "cmd/gc/cmd_mcp.go"
  - "cmd/gc/cmd_service.go"
  - "internal/config/service*.go"
  - "internal/workspacesvc/**"
complexity: standard
---

# 0014. gc-mcp configuration and lifecycle within Gas City

## Context

`examples/gc-mcp` is the remote voice/chat MCP server that fronts the
supervisor API. Today it is configured and run entirely outside Gas City:

- **Configuration** is about 50 `GC_MCP_*` environment variables, read in
  `examples/gc-mcp/src/main.ts` and a dozen sibling modules. They are set from
  an env file (`~/.config/gc-mcp/env`, read by `deploy/gc-mcp-run.sh`) that
  Ansible/launchd writes.
- **Lifecycle** is a systemd user unit (`deploy/gc-mcp.service`, an example) or
  launchd, driven in production by `scripts/gc-mcp-deploy.sh` and
  `scripts/gc-mcp-ctl.sh` in the `gas-city-infra` repo (external to this
  repo; referenced here, not vendored).
- **Visibility**: none. `gc config show`, `gc config explain`, `gc service list`
  and the supervisor API know nothing about it. Which write rails are on, which
  sessions are denied and whether step-up is required can be read only from the
  host's env file or from the server's start-up log lines.

This is at odds with the transparency goal of epic gcw-uut2h ("every gc-mcp
answer is reproducible with gc"): the server's own posture is the one thing
gc cannot show.

### Naming clash

`gc mcp` already exists (`cmd/gc/cmd_mcp.go`: `gc mcp list`, `gc mcp validate`).
It inspects the **projected MCP catalog**: the MCP servers Gas City *hands to*
an agent session (outbound; Gas City is the client). gc-mcp is the opposite
direction: an MCP **server** that exposes the city *to* remote clients
(inbound; Gas City is the server's backend). Anything called "mcp server" in
`city.toml` or a new `gc mcp ...` subcommand would be read as the first
meaning. The name must not reuse `mcp` as a config section, a CLI noun or a
service name.

### Forces

- Secrets must never be in `city.toml` (it is committed, shown by `gc config
  show` and served over the API). The existing precedent is *reference, not
  value*: `webhook_secret_env`, storage `config_ref`, and the service
  `GC_SERVICE_SECRETS_DIR` (0700, under the service state root).
- AGENTS.md: "ZERO hardcoded roles" and the Primitive Test. A schema of 50
  gc-mcp-specific knobs in `internal/config` would put one product's policy
  vocabulary into the SDK. Gas City today has a generic `[[service]]`
  declaration (`internal/config/service.go`) and no per-product sections.
- Upstream alignment: gc-mcp is a fork contribution being ported to
  `gastownhall/gascity`. Checked against the GitHub API on 2026-12-20,
  #10137 ("feat(contrib): gc-mcp, a read-only MCP server over the supervisor
  API"), #10138 (`wait_for_reply`, chat-sized reply pages) and #10139
  (`briefing`, `what_is_working_on`) are all open and unmerged. So the
  upstream gc-mcp is **read-only**: the write, step-up and `run_command`
  knob classes (W, U, and the write-adjacent A/T rows) exist only in this
  fork. Anything that edits `internal/config` or `cmd/gc` core widens the
  upstream diff.
- Safety asymmetry (epic rule): security settings refuse, non-security
  settings warn. Start-up already validates strictly (typos in a 0/1 switch
  stop the server). A move must not weaken that, and a mis-parsed config file
  must fail closed, as the env parser does today.

### Inventory of current knobs

Derived, not copied from the README:

```bash
grep -rhoE 'GC_MCP_[A-Z0-9_]+' examples/gc-mcp/src | sort -u
```

This yields 50 names. A 51st, `GC_MCP_ENV_FILE`, is read only by
`deploy/gc-mcp-run.sh` (found by the same grep over `examples/gc-mcp/deploy`).
Defaults and meaning come from the reading code (`main.ts`, `netconfig.ts`,
`stepup.ts`, `shell.ts`, `writes.ts`, `oauth.ts`, `dcr.ts`, `city.ts`).

Class legend, used for placement below: **N** network/listener, **B** supervisor
binding and state, **A** auth and client registration, **W** write policy,
**R** read policy, **U** step-up and shell, **T** behavior toggle (0/1,
default on), **S** secret or secret reference.

| Knob | Class | Default / shape |
| --- | --- | --- |
| `GC_MCP_PORT` | N | 47811, whole number 1-65535 |
| `GC_MCP_PATH` | N | `/mcp`; must pass `checkPath` |
| `GC_MCP_BIND_HOST` | N | `127.0.0.1`; loopback or private IP only |
| `GC_MCP_TRUST_PROXY` | N | `0`; integer 0-3, must be >=1 when bound beyond loopback |
| `GC_MCP_PEER_ALLOW` | N | empty; exact private IPs, required when bound beyond loopback |
| `GC_MCP_PUBLIC_URL` | N | `http://127.0.0.1:<port>`; https unless loopback |
| `GC_MCP_ALLOW_CIDRS` | N | unset; CSV |
| `GC_MCP_EXTRA_HOSTS` | N | unset; CSV |
| `GC_MCP_API_URL` | B | `http://127.0.0.1:8372` (the supervisor) |
| `GC_MCP_CITY` | B | unset: resolved when the supervisor runs exactly one city, else start-up error |
| `GC_MCP_STATE_DIR` | B | `~/.local/state/gc-mcp` |
| `GC_MCP_ENV_FILE` | B | `~/.config/gc-mcp/env` (deploy script only, not read by the server) |
| `GC_MCP_OWNER_HASH` | S | required; `scrypt1$` verifier of the owner passphrase |
| `GC_MCP_OWNER_NAME` | A | unset; how the server addresses the owner |
| `GC_MCP_CLIENT_ID` | A | unset: generated and persisted in the state dir |
| `GC_MCP_ALLOW_DCR` | A | off; `1` enables RFC 7591 dynamic registration |
| `GC_MCP_DCR_EXTRA_REDIRECTS` | A | empty; exact https or loopback URIs |
| `GC_MCP_DCR_OPEN_REDIRECTS` | A | off; `1` is UNSAFE (any https redirect registers) |
| `GC_MCP_CHATGPT_ENABLED` | A | off; `1` adds a second static client |
| `GC_MCP_CHATGPT_REDIRECTS` | A | empty; exact `https://chatgpt.com/...` URIs |
| `GC_MCP_CHATGPT_SECRET_HASH` | S | unset (public PKCE client); `scrypt1$` verifier |
| `GC_MCP_WRITES_ENABLED` | W | off; `1` adds the write tools |
| `GC_MCP_WRITE_DENY_SESSIONS` | W | empty (no session denied); `*` patterns |
| `GC_MCP_WRITE_ALLOW_SESSIONS` | W | unset; `*` patterns |
| `GC_MCP_WRITE_ALLOW_ATTACHED` | W | on; `0` refuses a session a person is attached to |
| `GC_MCP_DOMAIN_WRITES` | W | on when writes are on; `0` hides mail and bead writes |
| `GC_MCP_WRITE_PER_MINUTE` | W | 20 per OAuth client; 1-1000 |
| `GC_MCP_WRITE_GLOBAL_PER_MINUTE` | W | 20 (or the per-client value if higher); 1-1000, not below per-client |
| `GC_MCP_PROVENANCE` | W | off; `1` prefixes MCP-originated text |
| `GC_MCP_SPAWN_DENY` | W | empty; template patterns `spawn_session` never starts |
| `GC_MCP_MAIL_AGENT` | W | `human`; mail sender identity |
| `GC_MCP_MAIL_NOTIFY` | T (retired) | always on; `=0` refuses to start |
| `GC_MCP_READ_DENY_SESSIONS` | R | unset: same as write deny; empty string opens reads |
| `GC_MCP_PEEK_ALLOW` | R | unset; CSV |
| `GC_MCP_STEPUP_TOTP` | U | off; `1` needs writes enabled and a secret file |
| `GC_MCP_TOTP_SECRET_FILE` | S | required when step-up is on; 0600 base32 file path (a reference, not the secret) |
| `GC_MCP_STEPUP_IDLE_SECONDS` | U | 1800; must not exceed max |
| `GC_MCP_STEPUP_MAX_SECONDS` | U | 14400 |
| `GC_MCP_EXTERNAL_TMUX_SOCKETS` | U | unset (off); CSV of `tmux -L` server names, letters/digits/`_`/`-` only; needs step-up; only sessions tagged `@gc-agent` are visible |
| `GC_MCP_SHELL` | U | off; `1` adds `run_command`, needs step-up |
| `GC_MCP_SHELL_CWD` | U | home directory; absolute existing directory |
| `GC_MCP_DEFAULT_SESSION` | B | unset; plain session name (a string, not a 0/1 toggle) |
| `GC_MCP_CHAT_READS` | T (retired) | always on; `=0` refuses to start |
| `GC_MCP_WAIT_DEFAULT_10S` | T (retired) | always on (10 s); `=0` refuses to start |
| `GC_MCP_REPLY_WORDS` | T (retired) | always on; `=0` refuses to start |
| `GC_MCP_ANYTHING_BACK` | T (retired) | always on; `=0` refuses to start |
| `GC_MCP_VOICE_REPLY_BUDGET` | T | on |
| `GC_MCP_SEND_WAIT` | T (retired) | always on; `=0` refuses to start |
| `GC_MCP_VOICE_LINE` | T (retired) | always on; `=0` refuses to start |
| `GC_MCP_CATALOG` | T | on |
| `GC_MCP_GUIDE_PROFILE` | B | unset; string, must match a verified profile, city and host (not a 0/1 toggle) |

**Retired switches (gcw-1tnxu).** The seven rows marked "retired" no longer switch anything: a tool definition must not depend on a setting, because a client's
"Always allow" is reported to be keyed on it (`examples/gc-mcp/docs/runbook.md`, "Client permissions"). Their features are always on. This **deviates** from the
safety asymmetry above ("non-security settings warn"): a retired switch set to `0` refuses to start instead of warning, because two of them widen what the model can do
or see when forced on (`GC_MCP_ANYTHING_BACK`: answers over every open send in the caller's scope; `GC_MCP_MAIL_NOTIFY`: the `notify` argument), and an operator who asked
for off must not silently get on. Set to `1` they log `is retired and always on; remove it` and start. A start reports every retired name found in one pass and exits once,
so `Restart=on-failure` does not loop through them one by one. The refusal is permanent, or lasts until the config-file move: if it were deleted, `=0` would be silently ignored.

Only the three **S** rows are secret material or references to it. Everything
else is policy and can be shown to the operator and to gc.

Two file-based controls are not env knobs but change posture at run time and
belong in any effective-config view: `WRITES_DISABLED` (state dir; switches
writes off for the next request, `main.ts`) and `STEPUP_LOCK` (state dir;
drops all step-up elevations, `stepup.ts`).

## Options

### (a) Status quo: env variables plus infra scripts

Keep `GC_MCP_*` in an env file; `gc-mcp-deploy.sh` and `gc-mcp-ctl.sh` in
`gas-city-infra` own install, start, stop and rollback.

| Class | Where it lives |
| --- | --- |
| N, B, A, W, R, U, T | the host env file |
| S | the same env file (0600) or a 0600 file it points at |
| lifecycle | systemd user unit / launchd, via the infra scripts |

- **gc visibility**: none. `gc config show`, `gc service list` and the API are
  blind to it.
- **`gc mcp` clash**: none, because gc does not know the server exists.
- **Upstream**: nothing to port beyond the example; no core change.
- **Security**: secrets stay out of `city.toml` by construction; the env file
  is the only copy of policy, so there is no drift between "declared" and
  "running" but also no way to audit it from gc.
- **Zero-roles**: not applicable.
- Cost: zero. The transparency goal stays unmet for the server's own posture.

### (b) A section in `city.toml`, read through the API

Add a section (placeholder `[remote_gateway]`, see Naming) whose keys mirror
the knobs; gc-mcp (or the CLI) reads it through
`GET /v0/city/{cityName}/config`, so `gc config show` and `gc config explain`
display it with provenance.

| Class | Where it lives |
| --- | --- |
| N | `city.toml` keys (but the server needs its bind address before it can ask the API; chicken-and-egg, so N would also have to stay in env) |
| B | `city.toml` for `city`, `state_dir`; `api_url` stays env (bootstrap) |
| A, W, R, U, T | `city.toml` keys, typed in `internal/config` |
| S | never in `city.toml`: key holds a path or env-var name (`owner_hash_env`, `totp_secret_file`), as `webhook_secret_env` does |
| lifecycle | still systemd/launchd; `city.toml` does not start anything |

- **gc visibility**: best. One command shows the whole posture, with
  provenance, and it is available over the API.
- **`gc mcp` clash**: a section named for the server would collide in meaning
  unless renamed (see Naming).
- **Upstream**: worst. It adds a gc-mcp-shaped schema to `internal/config`, the
  schema docs (`docs/reference/schema/*`, `TestOpenAPISpecInSync`-class
  generated artifacts) and the field-sync patch/override plumbing. Upstream
  has no per-product sections, so this is unlikely to be accepted and would be
  a permanent fork delta against the rule "Keep `upstream/main` easy to merge"
  (`engdocs/contributors/fork-integration.md:28`).
- **Security**: the config becomes remotely readable by anyone who can read
  the API. The policy is not secret, but a typo-tolerant TOML decode must fail
  closed, and the bootstrap split means two places still hold settings.
- **Zero-roles / Primitive Test**: weak. 50 product-specific keys in the SDK
  fail the "would the SDK be poorer without it" test; nothing here is an SDK
  primitive.
- Cost: highest, and it does not remove the lifecycle scripts.

### (c) A pack-level service managed by `gc service` / the supervisor

Ship gc-mcp as a pack that declares a `[[service]]` (`kind = "proxy_process"`,
`internal/config/service.go`). The controller starts, health-checks (`health_path`),
restarts and stops it; `gc service list` and
`GET /v0/city/{cityName}/services` show it. Policy lives in a pack-owned,
secret-free config file consumed by gc-mcp (env remains an override, so
existing deployments keep working). `gc service` today offers only `list`,
`doctor <name>` and `restart <name>` (`cmd/gc/cmd_service.go`), so it covers
the *restart and inspect* part of `gc-mcp-ctl.sh`, not start, stop, enable or
rollback; those verbs are a gap (below) and install/rollback stay with infra.

| Class | Where it lives |
| --- | --- |
| N | pack config file; the listener is the service's (see gaps) |
| B | derived: city and state root come from the service runtime env (`GC_CITY`, `GC_SERVICE_STATE_ROOT`), replacing `GC_MCP_CITY` / `GC_MCP_STATE_DIR`. `GC_CITY` is a city **path** (`internal/citylayout/runtime.go`) while `GC_MCP_CITY` is a city **name** the API route takes, so gc-mcp needs an explicit path-to-name mapping (for example the basename or a lookup in the supervisor's city list) |
| A, W, R, U, T | pack config file (`gc-mcp.toml`), parsed and validated by gc-mcp, same fail-closed rules |
| S | `$GC_SERVICE_SECRETS_DIR` (0700, the sanctioned home for pack credentials), referenced by path; never in `city.toml` or the pack file |
| lifecycle | controller-owned: `gc service`, health probe, restart with the city |

- **gc visibility**: the service (name, state, URL, visibility) is visible
  with no new schema. The *knobs* are not in `gc config show` unless gc-mcp
  also serves a secret-free effective-config view (see Decision); that view is
  the part that makes the transparency goal real. Nothing in `gc service`
  fetches a document from a service (`doctor` shows status only), so reading
  that view needs `curl` against `/svc/<name>/...` or a new CLI surface. A new
  surface is an SDK addition and must pass the Primitive Test
  (`engdocs/contributors/primitive-test.md`); it is a decision below.
- **`gc mcp` clash**: avoided: the pack name, service name and file are free
  of the `mcp` noun.
- **Upstream**: best for the *read-only* server, which is all upstream has
  (#10137 to #10139 are open and read-only). No core schema change; a pack
  plus an `examples/` move, and the existing generic `[[service]]` is the
  sanctioned extension point. The fork-only write, step-up and shell knobs
  cannot ride in that upstream pack; they need a fork overlay (a fork-owned
  pack layer or config file the upstream pack ignores). The split is a
  decision below.
- **Security**: smallest new surface. Secrets use the existing 0700 secrets
  directory; policy is not exposed by a generic config read.
- **Zero-roles / Primitive Test**: clean. The SDK gains nothing gc-mcp
  specific; gc-mcp is configuration plus a binary.
- Known gaps to close before this is real. Lifecycle verbs: `gc service` has
  no `start`, `stop`, `enable` or `rollback`, so either it gains them (SDK
  surface, Primitive Test) or infra keeps them and wraps `gc service restart`.
  Ingress and process model (checked in `internal/workspacesvc/proxy_process.go`): `ServiceProcessConfig` has only
  `command` and `health_path`, with no per-service env; the service is handed
  a unix socket (`GC_SERVICE_SOCKET`) and mounted under `/svc/{name}`, whereas
  gc-mcp binds TCP and needs its own OAuth issuer URL. gc-mcp already supports
  an issuer path prefix (`GC_MCP_PUBLIC_URL` path), so the mount is plausible,
  but a socket-listen mode is new work in gc-mcp, and the reverse-proxy hop in
  the runbook (nginx to a pinned private IP) changes shape.
- **Ingress gap (security)**: `serviceRequestAllowed`
  (`internal/api/handler_services.go`) returns not-found for non-loopback
  callers and demands an `X-GC-Request` header on mutating methods unless the
  service sets `publish_mode = "direct"`; a request carrying `X-GC-Request`
  also bypasses the loopback check. MCP and OAuth are POST-heavy and
  remote, so a remote gc-mcp behind `/svc/<name>` needs either
  `publish_mode = "direct"` (the supervisor listener becomes part of the
  public path, with its guards relaxed for that service) or a separate edge
  that injects the header (the runbook's nginx would have to be trusted to do
  so). Neither is free; which one is a security decision, below.

## Decision

**Recommended: (c), staged, with the effective-config view as the
transparency mechanism.** We will:

1. Make gc-mcp a pack-declared `proxy_process` service, supervised by the
   controller (restart and health on top of `gc service doctor|restart`).
   Start, stop, install and rollback stay in `gas-city-infra` until `gc
   service` gains those verbs.
2. Move all non-secret settings (classes N, A, W, R, U, T, and the derivable
   part of B) into a pack-owned `gc-mcp.toml`; keep `GC_MCP_*` as an override
   for one release so existing hosts do not break.
3. Keep secrets (class S) in `$GC_SERVICE_SECRETS_DIR` files referenced by
   path. They never enter `city.toml`, the pack file or the effective-config
   view.
4. Have gc-mcp expose a read-only, secret-free effective-config document.
   It is built from an explicit allowlist of non-secret settings (classes N,
   A, W, R, U, T and the derivable part of B), each with its value and whether
   it came from file, env or default; a setting is shown only if it is on the
   allowlist, so class S entries (including the path-valued references) and any
   new knob are excluded by default. It is reachable through the service mount. The view includes the
   file-based kill switches that override env at run time (`WRITES_DISABLED`
   and `STEPUP_LOCK` in the state dir, `main.ts`, `stepup.ts`), shown as
   present or absent. Reading it from `gc` is initially `curl` against
   `/svc/<name>/...`; a `gc service` verb for it is a separate SDK decision.
   This gives the `gc config explain`-style provenance of (b) without a core
   schema.

Reject (b) for now: it duplicates (c)'s visibility at the price of a permanent
upstream delta and a product schema in the SDK. Keep (a) as the fallback for
hosts that do not run the controller-supervised service.

### Non-colliding names

| Thing | Proposed name | Why |
| --- | --- | --- |
| Pack and service | `remote-gateway` | describes the direction (inbound remote clients), no `mcp` noun |
| Config file | `gc-mcp.toml` inside the pack | file name only; not a `city.toml` section |
| Section if (b) is ever taken | `[remote_gateway]` | same word, same meaning |
| CLI | none new; use `gc service ...` | avoids a second `gc mcp`-like noun |
| Env prefix | `GC_MCP_*` unchanged | the prefix stays as the documented override; note `GC_CITY` is a path and `GC_MCP_CITY` a name |

`gc mcp` keeps its meaning (projected catalog). The runbook and README should
add a one-line "not to be confused with" note pointing each at the other.

### Migration sketch

1. **Doc and parity**: add the effective-config view to gc-mcp, reading the
   current env only and limited to the same non-secret allowlist (class S
   variables are never read into it). No behavior change; closes the visibility gap even before
   any move. Add the knob inventory command to CI so a new `GC_MCP_*` name
   without a documented row fails.
2. **File config**: add `gc-mcp.toml` loading beneath env (env wins), strict
   decode, same fail-closed rules and the same validation messages. Ship a
   converter that turns an existing env file into a toml file plus a secrets
   directory.
3. **Service packaging**: add the pack with the `[[service]]` declaration;
   add a unix-socket listen mode to gc-mcp and the issuer-prefix wiring.
   Cutover per host: stop the systemd/launchd unit, enable the service, run
   the same smoke the deploy script runs.
4. **Retire**: only if `gc service` gains start/stop verbs (ratifier decision
   7), `gas-city-infra` drops its start/stop verbs; otherwise infra keeps
   them. Either way `deploy/` becomes the unsupervised fallback. Remove the env fallback only after every host
   reports "source: file" in its effective-config view.

Rollback at each step is the previous step's launcher; steps 1 and 2 are
additive.

## What William must decide

1. Is (c) the direction, or is (b) worth its upstream cost for the single
   `gc config show` view?
2. Accept the name `remote-gateway`, or choose another that avoids the `mcp`
   noun?
3. May gc-mcp gain a unix-socket listen mode (needed for the service mount),
   given the current reverse-proxy and OAuth issuer setup?
4. Should env stay as a permanent override, or be retired after migration?
5. Ownership of lifecycle: move `gc-mcp-deploy.sh` / `gc-mcp-ctl.sh`
   responsibilities from `gas-city-infra` into the pack, or keep them there
   and wrap `gc service`?
6. Is a core `ServiceProcessConfig` env field (the smallest SDK change that
   helps every pack service) acceptable to propose upstream, or must it stay
   a pack-level convention?
7. Does `gc service` gain `start` and `stop` (and a way to read a service's
   effective-config document), or does `gas-city-infra` keep them? Each
   addition is an SDK change that must pass the Primitive Test.
8. Ingress for a remote service: `publish_mode = "direct"`, or a separate
   edge that injects `X-GC-Request`? Either puts the supervisor listener, or a
   trusted proxy, in the OAuth/MCP request path.
9. Do the fork-only write, step-up and shell knobs live in the upstreamable
   pack, or in a fork overlay, given upstream gc-mcp is read-only?

## Consequences

**Positive:**
- gc can show, health-check and restart gc-mcp like any other service
  (start, stop and rollback stay with infra until `gc service` gains them).
- One effective-config view makes the server's posture reproducible.
- No product schema in `internal/config`; upstream diff stays small.

**Negative:**
- Real work in gc-mcp (socket mode, file config, effective-config view).
- Two sources (file and env override) during migration; precedence must be
  shown in the view.
- Hosts on the old path keep an invisible posture until they migrate.

**Neutral:**
- `gc mcp` is unchanged.
- Secrets handling is unchanged in principle: files with 0600/0700 modes.

## References

- Epic gcw-uut2h; task gcw-uut2h.7.
- `examples/gc-mcp/src/{main,netconfig,stepup,shell,writes,oauth,dcr,city}.ts`
- `examples/gc-mcp/deploy/{gc-mcp-run.sh,gc-mcp.service}`,
  `examples/gc-mcp/docs/runbook.md`
- `cmd/gc/cmd_mcp.go` (projected MCP catalog),
  `internal/config/service.go`, `internal/workspacesvc/proxy_process.go`
- External, not in this repo: `gas-city-infra` `scripts/gc-mcp-deploy.sh`,
  `scripts/gc-mcp-ctl.sh`
- Upstream contribution status: `gastownhall/gascity` #10137, #10138 and
  #10139, open and unmerged as of 2026-12-20.
- `internal/api/handler_services.go` (`serviceRequestAllowed`),
  `cmd/gc/cmd_service.go`, `engdocs/contributors/fork-integration.md`,
  `engdocs/contributors/primitive-test.md`
