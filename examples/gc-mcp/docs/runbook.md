# Runbook: Gas City by voice (Claude + gc-mcp)

Status: DESIGN + HARDENED BUILD. Nothing here has been applied to any host.
Every step that touches DNS, the reverse proxy, the firewall, systemd/launchd or the phone needs
a human go. Production deployment on GC3 is owned by `gas-city-infra`
(`doc/gc-mcp-deployment.md`, role `gc_mcp`); this file describes the service itself.

## 1. What runs where

```
Claude (voice) -> Claude cloud --HTTPS :443--> public hostname (DNS at HostUp)
                                                   |
                                  your LAN nginx (TLS, source allowlist, rate limit)
                                                   |  one private hop, one pinned peer
                                                   v
                                  gc-mcp on ONE private IP of the GC3 host (e.g. 192.168.23.69:47811)
                                                   | loopback, GET-only
                                                   v
                                  Gas City supervisor 127.0.0.1:8372 (never public)
```
One gc-mcp per machine, next to the supervisor it fronts (GC3 first; the Mac city is a
second instance). Default bind is 127.0.0.1. When a reverse proxy on another LAN host must reach
it, bind ONE validated private address instead (section 4). The raw supervisor API has no auth
and must never be public.

## 2. Security model (read before exposing)

Anyone who gets past auth can read agent transcripts, mail subjects and bead text. So:

- **Read-only tools by default** (`readOnlyHint`). Write tools exist only with `GC_MCP_WRITES_ENABLED=1` and a `gc:write` token
  (see "Phase 4: write control"). Read tools never return mail bodies.
- **One static OAuth client, no dynamic registration by default.** The client id is generated
  on first start (`<state>/client-id`, 0600) and pasted into Claude's *Use your own OAuth
  client* field. `/register` does not exist (404). Only the exact Claude callback URLs
  (`https://claude.ai/api/mcp/auth_callback`, `https://claude.com/...`) are accepted.
  `GC_MCP_ALLOW_DCR=1` re-enables registration, still allowlisted and capped (25 clients).
- **Consent needs the owner passphrase**, typed into a page this server serves, never seen
  by the model. scrypt, 5 wrong tries burn a request, per-source and global lockouts.
- Opaque tokens, audience-bound (RFC 8707), hashes at rest (0600). Access 1h, refresh 30d,
  rotating with **reuse detection**: a replayed old refresh token revokes its whole family.
- Free text (transcripts, mail, beads) is redacted BEFORE clipping, links are stripped, and
  it is labelled untrusted, because it can carry prompt-injection. `GC_MCP_PEEK_ALLOW`
  (comma list of aliases/templates) restricts which sessions `peek_session` may read.
- Host header check (421), request size caps, connection/time-out limits, audit log of
  every tool call and every failed auth request (size-rotated, redacted, client id hashed).
- **Owner kill switch, no restart needed:** `touch <state>/DISABLED` stops serving (503);
  `touch <state>/REVOKE_ALL` drops every token on the next request: access stops at once in memory, and the file is removed only once the revocation is durably saved (see the kill-switch note under "Directory sync after a rename" below). Confirm it in the audit log (section 9).

### What is NOT solved (residual risk, be honest)
- A public endpoint can be probed. Passphrase guessing is slow (scrypt + lockouts) but possible.
- Per-IP limiting is only meaningful when the real client IP is known. With `GC_MCP_TRUST_PROXY=0`
  (default) there is deliberately NO per-IP limiter (a shared bucket would let any stranger lock
  the owner out). Behind nginx set `GC_MCP_TRUST_PROXY=1` and make nginx OVERWRITE
  `X-Forwarded-For` with `$remote_addr`; verify with a forged header (it must be ignored).
- IP allowlisting (`GC_MCP_ALLOW_CIDRS`, applied to /mcp and /token only, never /authorize)
  needs the same verification. Anthropic documents TWO egress ranges:
  `160.79.104.0/21` and `153.61.208.0/20`; they promise notice before changes, not stability.
- Prompt injection can still lie to you by voice ("all clear"). Read-only limits the damage.
- The unauthenticated supervisor API on the tailnet (`tailscale serve :8372`) is a separate,
  pre-existing exposure; remove it deliberately, after confirming nothing uses it.

## 3. Requirements imposed by Claude (verified against docs 2026-11-21)

- **The server must be on port 443.** Claude does not support `https://host:8443/...`.
  Localhost/private hosts are rejected.
- `GC_MCP_PUBLIC_URL` must equal the exact URL typed into Claude (it is the issuer, the
  resource and the token audience). No redirects (Claude drops Authorization across hosts).
- An unauthenticated `/mcp` must answer 401 with `WWW-Authenticate: ...resource_metadata=`.
- Voice: Anthropic's help page says connected tools work in voice, but a collaborator wrote
  on 2026-05-12 that custom connector tools are not supported in voice, and users report it
  working then breaking. **Treat Android voice + custom connector as unproven until tested.**
  Text chat with the connector is the reliable fallback; a Telegram voice bot is plan B.

## 4. Reach: DNS at HostUp + your own nginx (decided)

No Cloudflare, no Funnel. Port 443 on its own hostname is required by Claude, so gc-mcp gets a
dedicated subdomain whose DNS record (in HostUp) points at the nginx that already fronts other
sites from this LAN (see gas-city-infra `doc/foxtrot-practice.md`, the same pattern).
Deployment files, the nginx vhost generator, the DNS script and the ordered runbook live in
`gas-city-infra` (`doc/gc-mcp-deployment.md`); this section is the app-side contract.

**How nginx reaches the app (three independent locks, all fail-closed):**
1. `GC_MCP_BIND_HOST=<one private IP>`: validated at startup; `0.0.0.0`, `::`, public addresses
   and hostnames are refused.
2. `GC_MCP_PEER_ALLOW=<nginx host IP>`: the app drops every TCP connection from any other peer
   before answering (even `/healthz`). Binding beyond loopback without it, or without
   `GC_MCP_TRUST_PROXY>=1`, refuses to start.
3. The host firewall and the systemd unit (`IPAddressAllow`) admit only the nginx host
   (infra role).

**Real client addresses.** nginx is the public edge, so its `$remote_addr` is the genuine caller. It
must set `X-Forwarded-For` to exactly `$remote_addr` (overwrite, never append), which makes
`GC_MCP_TRUST_PROXY=1` safe: per-IP limits, consent lockouts and the optional app-level source gate
(`GC_MCP_ALLOW_CIDRS`, Anthropic ranges) then work on real addresses. This resolves the shared-IP
problem that a tunnel would have had.

**What nginx must do** (the infra generator produces it): TLS on 443; allow only Anthropic's ranges
`160.79.104.0/21` and `153.61.208.0/20` on `/mcp` and `/token` (plus optionally your own IP); proxy
only the MCP/OAuth paths and 404 everything else (including `/register`, `/healthz`); rate limit;
`proxy_buffering off` for streamable HTTP; small body cap. `/authorize` and `/consent` stay open
(they are opened from your phone) but rate limited.

### 4.1 Public naming (final): one host per server, no path prefix

Host `mcp.gc3.enmansbyra.se` (HostUp record name `mcp.gc3`), MCP endpoint exactly `/mcp`. The **issuer is the host root**
(`https://mcp.gc3.enmansbyra.se`); the **resource and the RFC 8707 token audience are exactly
`https://mcp.gc3.enmansbyra.se/mcp`** (the check is an exact string comparison, so `/`, `/mcp/` and look-alikes are refused).
`GC_MCP_PUBLIC_URL=https://mcp.gc3.enmansbyra.se`; the endpoint path defaults to `/mcp`. A second city later gets its own
host (`mcp.gc2...`): not built. nginx routes only the nine locations in `gas-city-infra` (`/mcp`, `/authorize`, `/token`,
`/revoke`, `/consent`, the two protected-resource documents, the authorization-server document, and `/.well-known/openid-configuration`).

**Why no path prefix.** An independent review found, and I verified, two things. (1) The MCP SDK's all-in-one router builds its
endpoints with `new URL('/authorize', base)`, which drops any path, and serves authorization-server metadata only at the host
root; a path-bearing issuer therefore needs the SDK's handlers assembled by hand (I did that and proved it end to end in an
earlier iteration; the app still supports it) but it leaves the host root unserved, which is the very place Claude falls back to.
(2) Claude has **open, unresolved community reports** on path-based servers: anthropics/claude-ai-mcp **#878** (OAuth completes,
then no authenticated call is ever sent, only for endpoint paths other than exactly `/mcp`; no maintainer response) and **#716**
(when resource metadata 404s Claude falls back to `{issuer}/authorize`, ignoring the advertised endpoint; open, labelled `bug`).
A root issuer with the endpoint at exactly `/mcp` avoids both: the fallback `/authorize` is the real endpoint, and the path is the
one reported to work. These are third-party reports, not Anthropic statements.

**Documents served for robustness** (root-issuer mode): the protected-resource document at both `/.well-known/oauth-protected-resource/mcp`
and the host-root `/.well-known/oauth-protected-resource` (same content), and the authorization-server document at both
`/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration` (same content, so a client probing OIDC discovery
gets the same endpoints).

**Verified** (evidence: `docs/discovery-e2e.txt`, reproduce with `scripts/discovery-e2e.mjs`): the MCP TypeScript SDK's own OAuth
client, given only `https://mcp.gc3.enmansbyra.se:<port>/mcp`, discovers everything through a real nginx container running the
infra generator's config in front of the real app and completes consent, tokens and a tool call; the root aliases answer; every
other path (`/`, `/healthz`, `/register`, `/gc3`, `/gc2`, ...) is 404.

**NOT verified.** Claude's own connector (it needs the live public URL), and the TLS-terminating proxy and Claude's egress behaving
in production as documented. The reference client working is not proof that Claude works.

**Still your call / unknown:** the exact subdomain; the nginx host's address, OS and who runs it;
whether public 80/443 reach it (the Foxtrot site suggests yes); stability of the GC3 LAN address
(DHCP changes would break the pinned bind: fail loudly, not silently).

## 5. Prerequisites (human)

1. Owner passphrase (>= 12 chars, unique, in your password manager):
   `node scripts/hash-passphrase.mjs` (typed without echo, prints only a hash).
2. Env file `0600`, **value single-quoted** (the hash contains `$`; unquoted it is mangled
   when the file is sourced):
   ```
   GC_MCP_OWNER_HASH='scrypt1$...'
   GC_MCP_PUBLIC_URL=https://<hostname-on-443>
   GC_MCP_CITY=<city name from GET /v0/cities>
   # GC_MCP_PEEK_ALLOW=mayor,gc-architect    # OPTIONAL: restrict which sessions may be read (unset = gc:read reads any session)
   # behind your LAN nginx (section 4):
   GC_MCP_BIND_HOST=<GC3 private IP>
   GC_MCP_PEER_ALLOW=<nginx host IP>
   GC_MCP_TRUST_PROXY=1
   GC_MCP_ALLOW_CIDRS='160.79.104.0/21,153.61.208.0/20'   # defence in depth behind nginx's own allowlist
   ```
3. `npm ci && npm run build`.

## 6. Verify locally before any exposure
```
curl -s localhost:47811/healthz                       # ok
curl -si -XPOST localhost:47811/mcp | head -3         # 401 + resource_metadata
curl -s -o /dev/null -w '%{http_code}\n' -XPOST localhost:47811/register   # 404
DEMO_PASSPHRASE=... DEMO_CLIENT_ID=$(cat ~/.local/state/gc-mcp/client-id) node scripts/oauth-demo.mjs http://127.0.0.1:47811
```
(`docs/oauth-demo.txt` is a recorded run.)

## 7. Phone setup
1. claude.ai (web) -> Settings -> Connectors -> Add custom connector. URL
   `<GC_MCP_PUBLIC_URL>/mcp`. Open *advanced / Use your own OAuth client* and paste the
   client id from `<state>/client-id`. Leave the secret empty (public client + PKCE).
2. Claude opens the consent page served by gc-mcp. Check the redirect shown is
   `claude.ai`, type the passphrase, Approve.
3. The connector then shows on the Android app (add it there if not). Try text chat first,
   then voice. Headset button routing to Claude is unverified.

## 8. Verification checklist after deployment
- [ ] `/.well-known/oauth-protected-resource/mcp` returns JSON with the public URL
- [ ] `POST /mcp` without token -> 401; `/register` -> 404
- [ ] wrong passphrase -> no code; right passphrase -> connector works
- [ ] `audit.jsonl` shows the call and no token, passphrase or raw client id
- [ ] raw supervisor `:8372` is not reachable from the public hostname
- [ ] (if enabled) a request from outside the allowed ranges gets 403 on `/mcp`
- [ ] kill switch tested: `touch DISABLED` -> 503; remove -> works
- [ ] protocol conformance (8.1) passes for the deployed release and the public URL

### 8.1 Protocol conformance after every deploy (both handshakes)

`scripts/conformance.mjs` checks the two MCP handshakes gc-mcp serves: `initialize` (2025-11-25; ChatGPT, Codex,
Antigravity/Gemini, Claude Code) and `server/discover` with the per-request `_meta` envelope (2026-07-28; claude.ai).
It prints PASS/FAIL per step and a JSON summary (`--json` prints only the JSON), and exits 1 on any failure. It never
uses an owner token: the live server's access tokens exist only in its memory and only the owner's consent mints them.
Run it from a gc-mcp checkout with dev dependencies installed (`npm ci`), on the host that runs the server:

```sh
# 1. the deployed release itself, booted in-process on loopback: memory-only OAuth state, no audit file, a fake
#    supervisor that refuses writes, a throwaway passphrase and a read-only test token minted by its own OAuth flow.
#    Both eras: tools/list, city_status, send_to_session refused without gc:write; the two tool lists must match.
node scripts/conformance.mjs --self --dist /opt/gc-mcp/current/dist          # GC3 (clodcod)
node scripts/conformance.mjs --self --dist <GC2 release>/dist                # GC2 (the Mac)

# 2. the public URL through the real edge, no credentials: protected-resource and authorization-server metadata,
#    the 401 challenge (with resource_metadata) for an unauthenticated initialize AND server/discover, 405 on GET.
node scripts/conformance.mjs --target https://mcp.gc3.enmansbyra.se/mcp
node scripts/conformance.mjs --target https://mcp.gc2.enmansbyra.se/mcp
```

Both must report `"ok":true`. A release built before SDK v2 passes the edge and the 2025-11-25 steps and fails every
`modern-*` step ("the server did not offer pinned protocol version 2026-07-28 via server/discover"). The edge tier
alone cannot tell the two apart (everything past discovery is behind the bearer layer), which is why step 1 runs the
deployed artifact. CI runs the same checks against the in-process app (`test/conformance.test.ts`). Live clients
(claude.ai web, mobile and voice; ChatGPT chat and voice) still need a manual check after a deploy.

The same era check now has a test-level twin that runs with the voice hold set (`test/conformance.test.ts`, `test/frozen-tools.test.ts`), which the default-deps run above cannot see.

### 8.2 Client permissions: allow once, re-allow only when told

Clients ask "allow this tool?". Claude is reported to reset an "Always allow" when a tool's description or an argument's description changes (claude-ai-mcp issue 1032;
community reports, not confirmed by Anthropic, as read on 2026-12-28).
Evidence level: the statements below about other products (issue numbers, developer-mode docs, approval-mode names) come from the item-9 research notes of 2026-12-28 and were not
re-checked when this section was written; what this server does (stable definitions, annotations, the audit and the gate) is covered by `test/frozen-tools.test.ts` and `test/annotations.test.ts`.
The one experiment that would confirm Claude's grant key on this server is: Always allow `wait_for_reply`, change `GC_MCP_VOICE_HOLD_S` on a build *before* this change, and see whether a
"This tool has changed" card appears (not run). So the voice loop's definitions are frozen and a release that changes one says so in the log below.

**What is stable.** These 16 tools: `briefing`, `session_state`, `what_is_working_on`, `latest_reply`, `read_more`, `wait_for_reply`, `whos_next`, `catch_up`, `send_to_session`,
`respond_to_session`, `stop_turn`, `unlock`, `lock_now`, `unlock_status`, `list_external_sessions` and `peek_external_session`. Their definitions (name, title, description, every argument and
its description, annotations) never change with a flag, a setting, a duration, a redeploy or the protocol version, and the same list is served on both eras and to every client.
The list of tools may still differ by what is switched on and by the token's scope (a read token never lists a write). Whether a tool is listed is not part of its definition.
Nothing here depends on a client's name.

**Per client** (statements about other products are dated 2026-12-28 and will go stale):
- **Claude (web, desktop, mobile).**
  - Set the read-only group to Always allow, except the two external reads (below).
  - Set `send_to_session`, `stop_turn`, `unlock` and `lock_now` to Always allow **only on a server with `GC_MCP_STEPUP_TOTP=1`**. Without step-up, Always allow on writes lets text injected through another connector send to agents.
  - Leave `respond_to_session`, `spawn_session`, `run_command`, `send_to_external_session`, and the mail and bead writes on Needs approval.
  - After a re-allow, approve each tool from the in-chat card (claude-ai-mcp issue 1484: the settings page and the card keep separate grants).
  - Use Reconnect. Never remove and re-add the connector: that resets every grant (issue 1032).
  - Claude voice currently ignores Always allow and drops a call whose approval card times out (issue 1245, open on 2026-12-28). The server instructions tell the model it may say a call never reached Gas City
    only when the app reports it declined or its approval expired, and that a bare timeout is unknown (and must not be resent).
- **ChatGPT.** Read tools run without asking under "Allow read actions" or "Allow low-risk actions", because every read carries `readOnlyHint: true` (developer-mode docs, 2026-12-28).
  "Remember" lasts one conversation. Refresh the app after a release that logs a re-allow. In Voice, approvals are on screen only.
- **Claude Code.** Allow `mcp__<server>__<tool>` rules. They are keyed on the tool name, so a definition change never resets them.
- **Codex.** `default_tools_approval_mode` and the per-tool `approval_mode`. Both are keyed on the tool name.

**The two external reads, honestly.** `list_external_sessions` and `peek_external_session` are read-only toward tmux (they run `tmux list-sessions`, `show-options` and `capture-pane` and change nothing
outside this server, so `readOnlyHint: true` is truthful), but they sit behind the write gate: write scope, the kill switch and an active unlock. Each successful call keeps the write unlock alive
(it resets the step-up idle timer, up to the hard cap) and is audited as a write. On Always allow, text injected through another connector could read an external terminal and keep the unlock window
open with no prompt. Recommendation: leave both on Needs approval unless you accept that. Whether a gated read should reset the idle timer at all is a later decision.

**With `GC_MCP_EXTERNAL_UNIFIED=1`, two Always-allowed tools reach external terminals.** `send_to_session` then also types into an external agent when the person names one
(`external:<name>`, or the plain name when no city session has it), and `wait_for_reply` returns that agent's terminal text. Both work **only while the caller is unlocked** (locked, they answer
`Locked.` and touch no tmux, ps or file), and no tool definition changes: there is no re-allow line for the switch. This widens what an Always-allowed `send_to_session` can do, the same way
it can already type into every city session: while unlocked, text injected through another connector could type into an external terminal. A wait never resets the unlock's idle timer
(a peek and a send still do), so an Always-allowed wait cannot keep the window open. Hands-free paging of a long external reply needs `peek_external_session` on **Always allow** (the reply
comes back as the first page; the rest is read with `peek_external_session`, name, snapshot and offset); on Needs approval the person approves each page. Leave the switch off (the default)
if you do not accept that.

**Annotations.** Every tool states `readOnlyHint`, `destructiveHint` and `openWorldHint`. Writes say `readOnlyHint: false` and `destructiveHint: true`; `unlock` and `lock_now` change only this
server's own state (`destructiveHint: false`, `openWorldHint: false`). The hints are advisory (MCP schema), and the server never lowers `destructiveHint` to save a prompt.

**Retired switches.** Seven switches that changed a definition when set to `0` are retired (see "Voice loop"). Before a deploy that includes this change, check the env file for them:

```sh
grep -E '^(GC_MCP_(CHAT_READS|WAIT_DEFAULT_10S|REPLY_WORDS|ANYTHING_BACK|SEND_WAIT|VOICE_LINE|MAIL_NOTIFY))=' ~/.config/gc-mcp/env
```

Any line with `=0` stops the service from starting (every offender is named in one go). Delete those lines.

#### Tool definition changes (re-allow log)

Append-only. One line per release that changes a frozen definition: `- re-allow: <tool>@<digest>, ... (<change>)`; when a release first freezes tools whose text did not change, one
`- unchanged:` line of the same shape. `<digest>` is the first 8 hex of the sha256 of the tool's exact served definition as recorded in `test/fixtures/frozen-tools.json`.
`test/frozen-tools.test.ts` fails until every frozen tool's current digest appears here, so a definition cannot change
without a line. To change one on purpose: edit the code; run `REWRITE_FROZEN_TOOLS=1 npm test -- frozen-tools` (this rewrites the fixture; it is not vitest `-u`); review the fixture diff; append the line
here and the same line to the PR body; batch description edits so a release rarely carries more than one re-allow. A dependency bump (the MCP SDK or zod) can change `inputSchema` bytes and will trip the
fixture too: that is expected and needs the same review.

Not a frozen tool, so no log line: `catch_up_status` (gcw-hd28c) is a NEW tool, listed only with `GC_MCP_CATCH_UP=1`; the app shows one new permission card for it, and `catch_up` and every other definition are byte for byte what they were. `mail_send` (gcw-e2p74) has new description and `to` text (use the full name from `list_sessions`), so Claude's "Always allow" for that one tool may reset once at deploy.

- re-allow: wait_for_reply@72f8d8a0, briefing@c9be723f, send_to_session@adabe575, respond_to_session@f6665794, stop_turn@f4230d4e, unlock@c5505778, list_external_sessions@e141092a, peek_external_session@b6b409c8 (gcw-1tnxu, first frozen release: always wait_for_reply, briefing; with write tools listed also send_to_session, respond_to_session, stop_turn; with step-up also unlock; with external sessions also list_external_sessions, peek_external_session; ChatGPT needs one app refresh)
- unchanged: session_state@377c3ce1, what_is_working_on@08139836, latest_reply@5837e0fe, read_more@3d8b8f7c, whos_next@3d2ecd1d, catch_up@f36062cf, lock_now@e289e2cc, unlock_status@ff248ab1 (gcw-1tnxu, first frozen release: only readOnlyHint false added to the tools that write or change server state, so no re-allow is expected)
- re-allow: peek_external_session@4128b36d (gcw-267mt, peek_external_session gains optional snapshot and offset and says long output comes in pages; Claude's "Always allow" for this one tool resets once at deploy)

## 9. Rollback
Do these in order. Revocation is applied by a request, so it must happen while the service is still running and reachable.

1. `touch <state>/DISABLED`: the server answers 503 at once.
2. To invalidate every login, `touch <state>/REVOKE_ALL`, then send one request to the public MCP URL, for example `curl -s -o /dev/null -w '%{http_code}\n' <public MCP URL>` (503 is expected; `/healthz` does not trigger it).
3. Confirm it in the audit log: `grep -h 'ALL tokens revoked' <state>/audit.jsonl.1 <state>/audit.jsonl 2>/dev/null | tail -1` (`audit.jsonl.1` in case the log just rotated). The note must be exactly `ALL tokens revoked`, with a timestamp after your `touch`. `ALL tokens revoked in memory, not yet saved` means the save failed: fix the disk, wait 30 seconds, send another request and check again. No new line at all means no request reached the server, or the audit line was lost (stderr says `audit log is not being written`): fix that, then `touch <state>/REVOKE_ALL` again and repeat step 2. Doing it twice is safe; it only ends logins made in between.
4. Disable the nginx vhost (or delete the HostUp DNS record) and stop the service.
5. Rotate the passphrase if needed: new hash, then restart.

If you have to stop the service before step 3 is confirmed, leave `REVOKE_ALL` in place: the first request after a restart applies it. The audit line decides, not the file. A `REVOKE_ALL` that is still there means either that the revocation is not saved yet, or that it is saved but the file could not be removed (stderr says `REVOKE_ALL could not be removed after it was applied`). In the second case delete it by hand, or the next restart revokes every login again.

## 10. Linux and macOS service files
`deploy/gc-mcp-run.sh` + `deploy/gc-mcp.service` are a minimal systemd example. Production
GC3 deployment is the `gc_mcp` Ansible role in gas-city-infra (hardened unit, dedicated
user, SOPS-sourced env). On macOS use a launchd agent running the same wrapper.

## ChatGPT as a second client (optional, off by default)

Two steps, because ChatGPT's redirect URI is per connection and only exists after the connector is created:

1. **Enable with no redirects.** `GC_MCP_CHATGPT_ENABLED=1`, restart. The client id is created in the state dir (`chatgpt-client-id`, 0600).
   The ChatGPT client cannot authorize yet (fail closed). Optional: `GC_MCP_CHATGPT_SECRET_HASH` (scrypt1$ verifier) for a confidential client.
2. **Create the connector in ChatGPT** (chatgpt.com/plugins) with URL `<GC_MCP_PUBLIC_URL>/mcp`, "user-defined OAuth client", the ChatGPT client id
   (and the secret if confidential). Copy the redirect URI the plugin page shows. Set `GC_MCP_CHATGPT_REDIRECTS=<that exact URI>` and restart.
   Then connect, approve with the owner passphrase on the consent page (it names ChatGPT), and test in TEXT first.

Not verified against a live ChatGPT: whether it sends `client_secret_post` or HTTP Basic (only post is accepted), the exact redirect URI
shape, and whether it works with a public client. Failed secret attempts are limited per source address; behind a proxy that hides callers
(`GC_MCP_TRUST_PROXY=0`, or a source-NATting firewall) that bucket is shared, so wrong secrets can lock ChatGPT out for five minutes.

## Phase 4: write control (optional, OFF by default)

**What it is.** With `GC_MCP_WRITES_ENABLED=1` a client holding the `gc:write` scope gets seven write tools, each bound to one supervisor operation:

| Tool | What it does | Supervisor operation | Switch |
|---|---|---|---|
| `send_to_session` | types a message into a session (like its terminal) | `submit-session` | writes |
| `respond_to_session` | answers a waiting agent (allow, deny, a short reply) | `respond-session` | writes |
| `mail_send` | sends mail from `human` to an agent | `send-mail` | writes + domain |
| `mail_reply` | replies from `human` to a mail message | `reply-mail` | writes + domain |
| `mail_mark_read` | marks one mail message read | `POST /mail/{id}/read` | writes + domain |
| `bead_create` | creates a bead (task, bug, feature, epic) in a named rig | `create-bead` | writes + domain |
| `bead_sling` | routes an existing bead to a named agent or pool in a rig (never forced) | `POST /sling` | writes + domain |
| `spawn_session` | starts a session like `gc session new <template>` (name or unique part; answer states the gc command), optionally with a first message; then reads the request outcome | `create-session`, `get-request-outcome` | writes |

Nothing else mutates: the client has no stop, kill, reset, delete, close, config, hold, forced reassignment or generic POST path (fixed operation table, tested).
Write tools are annotated `readOnlyHint: false` and `destructiveHint: true`, and `openWorldHint: true` where the text reaches an autonomous agent (send, respond,
mail send/reply, sling), so Claude and ChatGPT may ask the person before calling one; they still work.

**Settings** (all optional; unset keeps the behaviour of the previous release):

| Variable | Default | Effect |
|---|---|---|
| `GC_MCP_WRITES_ENABLED` | off | `1` enables the write tools and the `gc:write` scope |
| `GC_MCP_DOMAIN_WRITES` | `1` | `0` hides and refuses the five mail and bead tools (reason `domain_writes_disabled`); session writes keep working. Only `0` or `1` |
| `GC_MCP_WRITE_DENY_SESSIONS` | none | comma list of `*` patterns: never write to these. Also applies to the mail recipient and the sling target |
| `GC_MCP_WRITE_ALLOW_SESSIONS` | none | comma list of `*` patterns: when set, write ONLY to these (deny still wins). Also applies to the mail recipient and the sling target |
| `GC_MCP_WRITE_ALLOW_ATTACHED` | `1` | `0` refuses a session a person is attached to |
| `GC_MCP_WRITE_PER_MINUTE` | `20` | writes a minute for EACH OAuth client (by client id), 1 to 1000 |
| `GC_MCP_WRITE_GLOBAL_PER_MINUTE` | `20` (or the per-client value if higher) | outer cap across all clients together, 1 to 1000, at least the per-client value |
| `GC_MCP_SPAWN_DENY` | none | comma list of `*` patterns of agent templates `spawn_session` never starts (refused as `spawn_denied`). Empty: anything `gc session new` accepts, minus the read and write lists |
| `GC_MCP_PROVENANCE` | `0` | `1` starts session messages, mail bodies and bead descriptions with `[via gc-mcp · <client name> · <client tag>]` (the tag is the audit's 8-hex OAuth client tag; the name is unverified). Only `0` or `1` |

How the lists apply to mail and beads: the recipient is resolved the way the supervisor resolves it, and every name it can reach is tested.
`mail_send` takes `to` as given (`rig` only selects the mail store, so it never qualifies the recipient); `mail_reply` takes the original sender (`GET /mail/{id}`);
`bead_sling` takes `rig/target` only when an agent or pool of that name exists, as the supervisor does, and otherwise the bare `target`. That name then stands
for every live session that carries it as an id, alias, session_name, template or agent name (an exact match, like the session resolver's first tier, never a
partial one) and every configured agent or pool of that name (`GET /agents`). Like the supervisor, a slash-less name also reaches rig-scoped sessions
and agents by basename (`steve` reaches `crm/steve`), and a pool instance name (`<pool>-<N>`) stands for its pool. Deny refuses when the name or any identifier of what it reaches is denied, so a
denied session cannot be reached by its id or another name; allow needs every session or agent it reaches to have an allowed name of its own. With a list set, a
name that resolves to nothing, or an incomplete session or agent list, is refused (`recipient_unknown`); with no list nothing is looked up, as before.
`bead_create` and `mail_mark_read` reach no agent, so the lists do not apply to them. Refusals use the session wording and reasons (`denied_session`, `not_in_allow_list`).

Provenance (`GC_MCP_PROVENANCE=1`) labels session messages, mail bodies and bead descriptions. `respond_to_session` answers are deliberately NOT labelled: they
answer a prompt the agent is already showing (a permission request or a question) with an action word such as `allow` or `deny` and an optional short reply, and
a label in front could change the meaning of that answer (a free-text reply would read as starting with the label). Responses are still audited with the client tag.
A message that would exceed the supervisor's 8000-byte request cap once labelled is refused before anything is sent or counted (`bad_text` / `bad_input`).

Rate limits: each OAuth client has its own bucket inside the global cap. With neither variable set both are 20, so the total is the same 20 a minute as before
and one client can still use all of it; set the per-client value below the global one (for example `GC_MCP_WRITE_PER_MINUTE=10`, global 20) so another token
holder cannot use up the owner's writes. A refusal says
`reason: rate_limited` with `limit: client` or `limit: global`; a write spends both buckets or neither.

Audit (`audit.jsonl` in the state dir): every write attempt, sent or refused, is one line with `app` (the client's display name), `client` (the first 8 hex characters of the
SHA-256 of the OAuth client id, the same tag the tool lines carry; never the id itself), `target` (session id, resolved mail recipient or sling target, or `mail:<id>`; ids appear only once validated, and redacted),
`rig` and `ref` (mail or bead id) where they apply, `intent` (the tool or the send intent), the outcome, and an 80-character redacted `preview` of the message, mail
subject and body, or bead title and description.

**The new risk, plainly.** A stolen token, or anyone with the owner passphrase, can now instruct agents, and agents can act on their own repos and PRs. There is no per-action approval page
(by decision); the optional spoken-TOTP step-up below is the second factor (off by default). Mitigations that are in place: a separate scope the client must ask for and the owner sees on the consent
page, which lists every kind of write; no session is protected by default (gc3 is the owner's machine); optional operator deny and allow lists; attached sessions are treated like any other unless `GC_MCP_WRITE_ALLOW_ATTACHED=0`; 20 writes a minute per client under a global cap; 4000-character plain text; every attempt audited with the client tag and target; the
`WRITES_DISABLED` kill switch (`touch /var/lib/gc-mcp/WRITES_DISABLED`; reads keep working), plus `DISABLED` and `REVOKE_ALL`. Untrusted-content labels stay on every read tool, but prompt injection through
what the assistant reads remains an accepted risk: it can now ask an agent to do something.

**Connecting with write access.** Claude: the connector requests the scopes the server advertises; if it only granted gc:read, remove and re-add the connector after enabling writes.
ChatGPT: in the connector form tick `gc:write` under the default scopes once the server advertises it. The consent page lists the granted scopes: `gc:read gc:write` means read AND write.

### Voice loop (vibe coding by voice)

Set `GC_MCP_DEFAULT_SESSION=claude-william` (or whichever session is yours): every tool then works with no session argument, because nobody says session ids. A spoken name ("steve",
"the mayor", "crm slash steve") is resolved against the live session list: exact first, then a unique partial match; if it is ambiguous the tool asks which one and sends nothing.
The loop is `send_to_session` (returns at once with an acknowledgement and a marker), `wait_for_reply` (default 10 seconds; the server caps one wait, 20 seconds unless the legacy-era hold below is set, so it returns before a chat client's tool timeout; call it again to keep waiting),
`session_state` (working, idle, waiting for input), `latest_reply` and `read_more` for long replies. A retried identical send within 60 seconds is acknowledged, not sent twice.
Retired switches: `GC_MCP_CHAT_READS`, `GC_MCP_WAIT_DEFAULT_10S`, `GC_MCP_REPLY_WORDS`, `GC_MCP_ANYTHING_BACK`, `GC_MCP_SEND_WAIT`, `GC_MCP_VOICE_LINE` and `GC_MCP_MAIL_NOTIFY` no longer exist.
Their features are always on, because a tool definition must not depend on a setting (see "Client permissions" below). Unset or empty is fine; `1` starts and logs `<name> is retired and always on; remove it`;
`0` or any other value refuses to start with `<name>=0 is no longer supported: <what it controlled> is always on`, and one refused start reports every retired name found in the environment. The refusal is
permanent (or until the ADR-0014 config-file move): if it were deleted, a host that still set `0` would silently get the feature it asked to turn off. **Before deploying, check the env file for the seven names**:
a refused start is an outage of the voice server until the file is edited. Rollback is by binary only.
The remaining switches, each with the default shown; anything but `0` or `1` stops startup, and none of them changes a tool definition:

| Variable | Default | Effect |
|---|---|---|
| `GC_MCP_ATTENTION_NOTICES` | `0` | An agent's answer to a send surfaces ONCE on a later tool result, as a separate first text block (`Attention: ...`) and in `structuredContent.notices` (one item, plus `notices_more` for the others, one per later call). The item comes first; the last sentence names who else is waiting, one entry per agent, agents with a question first, at most three names then "And N more." (`Also asking: A. Waiting: B and C. And 2 more.`), and `structuredContent.notices_waiting` lists up to 8 of them with their kinds (names only, never agent text); `whos_next` keeps its text within 280 characters by naming fewer agents or shortening a clipped answer's preview (not below 100). Naming an agent does not announce its item. Read-denied agents are neither named nor counted. With `GC_MCP_NOTICES_MID_WAIT` a trimmed result keeps the plain count. State: `notice-state.json` in the state directory (0600, bounded, separate from `reply-state.json`); reading the reply through any read tool marks it seen. Each call waits at most 750 ms for the refresh (cached 10 s per owner scope). Not on Task handles, write-lock/shell/external-tmux tools, errors or refusals, silent wait chains, or for the session the call is about. One exception: when a newer send to the same agent supersedes a send whose answer was never announced or read, that one unheard earlier answer (at most one per agent, a turn that ended, at or before the newer send) is kept and may ride that agent's own send or final wait result, reading `<agent> answered your earlier message` (`earlier: true` in `structuredContent.notices`); reading it, or announcing it once, closes it, and it never rides a result that keeps following. On a write tool the notice carries no agent text. On: INSTRUCTIONS says to say nothing after a send until there is news and how to treat a notice. Off: tool results and INSTRUCTIONS are byte-identical to before and the file is never read or written. A corrupt or wrongly-permissioned `notice-state.json` turns notices off only (logged `attention notices are off`, the file left untouched). A failed SAVE (disk full, permission) does not: notices keep working from memory, one `attention notices are memory-only: <reason>` line is logged, the next change saves again (`... are saved again`), and after a restart while memory-only an announced or seen notice may be announced again, never skipped. Rollback: running S0 code on a `notice-state.json` whose cursors carry `closed` turns notices off (the file is left untouched, nothing crashes) |
| `GC_MCP_NOTICES_MID_WAIT` | `0` | Needs `GC_MCP_ATTENTION_NOTICES`; no effect without it. Lets a notice ride a `wait_for_reply` result that keeps following (the notice text drops the offer to read and the options) and adds an Exception sentence to its `keep_following.instruction`: say it, then keep waiting. Enable only after a phone test shows the wait chain continues after the spoken notice; off, news arrives on the chain's final result (at most 5 minutes) |
| `GC_MCP_AMBIENT_NOTICES` | `0` | Needs `GC_MCP_ATTENTION_NOTICES`; no effect without it. While the person works with agent A, a result he is already getting may carry ONE short extra line about a listed agent he has not messaged during this call: `Also: devops has a question.`, `Also: devops mailed you.` (never the subject or body) or `Also: architect closed (untrusted) '<title>'.` (on a write tool: `Also: architect closed a work item.`). At most one per 3 minutes; never on a result that already carries a notice about his own agents; only events from this call (a call ends after 10 minutes without a tool result); only for the owner's static clients; `whos_next` lists them after his own items. Built from `bead.closed` (task, bug, feature, epic; not ephemeral; the listed agent as actor), `mail.sent` (to `GC_MCP_MAIL_AGENT`) and `session.pending` events: no transcript is read. The look is not awaited, so a line can come one call late and no call is slower. State is in memory only: `notice-state.json` is untouched, so binary rollback is safe. Off: tool results are byte-identical to before. Rollback: set to `0` |
| `GC_MCP_NOTICE_PACING` | `one` | Needs `GC_MCP_ATTENTION_NOTICES`; without it the start-up log says it has no effect. `one` (pacing A, the default once notices are on): other agents' updates reach the person one at a time, by name, at a closing point. The tool's own text stays the first block, untouched; a separate later block (about 260 characters at most) says `Updates waiting, not part of this answer: <names>` and when to mention them, and `structuredContent.updates_waiting` lists up to 8 agents with kinds, counts and a content-free `shape` (answer: word count; question: option count). There is no `Attention:` block and no `notices`, `notices_more` or `notices_waiting` on a result; no agent text, option, title, mail subject, reply handle or session id rides unrequested (only an earlier reply about the agent the result is about carries its session and reply id, for a direct read). Nothing is announced or marked seen by being mentioned. The content comes one item per request from `whos_next` (a blocked agent first, then answers oldest first, then mail and closed work; the rest is `updates_waiting`, names only), or by reading that agent. A new agent rides after 3 minutes since the last note; an agent blocked on the person, and an earlier reply about the agent the result is about, ride at once (a blocked agent once); one reminder (`reminder: true`) after 10 minutes, then silence; with `GC_MCP_NOTICES_MID_WAIT` only a newly blocked agent rides a silent wait (that flag stays off until its phone check passes). What each client was told is kept in memory per owner scope and client (a call gap of 10 minutes empties it; the owner's two apps each hear a name once); a restart empties it, so an update that was mentioned and not asked for is mentioned once more, and `notice-state.json` is unchanged. A restart CAN lose: ambient items (mail, closed work and questions of listed agents are memory only; under `one` they survive a call gap for at most 24 hours, a question only once a read of its pending events has confirmed it is still open, otherwise `whos_next` says it cannot confirm), the protection that keeps a mentioned answer from being superseded by a newer send (also dropped from the ledger at a call gap or clock step, but kept for 24 hours), and what the person was told. A mentioned update that is gone (cleared, superseded, expired or retired because its session closed) is listed once in `no_longer_waiting`, in the next note and in `whos_next`; a retired one is also in `session_closed` and said as "<name>'s session closed; its answer can still be read"; one that was delivered is not. A note names every agent that is new to the client (at most four names, blocked agents first, then "and N more"; only the named are recorded as told, so the rest are named by a later note), and "N mentioned earlier" counts only agents that really were. A blocked agent's mark holds until its blocking item is delivered or gone, then a new question rides again. An item told on either of the owner's apps stays listed on both. Nothing rides a result that keeps following unless `GC_MCP_NOTICES_MID_WAIT` is on. Read-denied agents are neither delivered, named nor counted. The server instructions carry `UPDATES_LINE` and a send line without "until there is news". `inline` is the behaviour before pacing (the `Attention:` block first), byte for byte: rollback is `GC_MCP_NOTICE_PACING=inline` and a restart, with no binary change. `all` is designed and not built: it refuses to start, like any other value. No tool definition changes, so nothing needs re-allowing |
| `GC_MCP_WHATS_NEW_FULL` | `0` | `whats_new` walks the whole window (1,000 events a page, at most 10 pages or 5 seconds) instead of 3 pages of 100, and never speaks the API's "of N" total. Past the cap it says `counted the newest 10000 events, back to <relative>`. `order.fired`, `order.completed` and `bead.*` events for wisps (`no_history` or `ephemeral`) fold into one routine count. Each failing order is named with its failure count and a one-line reason (`seq=N:`, `exit status N:` and the order's own name removed, paths shortened, durations spoken, redacted). For the 12 most-failing orders `GET /orders/history` is read: an order whose newest finished run succeeded after its last failure is dropped, and one whose history could not be read stays, marked `not checked for a later success`. Reads `orders/history` as well as `events`. Off: `whats_new` is byte-identical to before. Rollback: set to `0` |
| `GC_MCP_CATCH_UP` | `0` | The per-owner catch-up bookmark and the `catch_up` tool: where the person last caught up with the city, remembered across apps (the owner's static Claude and ChatGPT client ids share one bookmark; any other client id has its own; no client id has none), and a recap of what changed since. With the flag on, `catch_up` is listed (`briefing` and `whats_new` keep the same definition either way and their results do not change), the server instructions carry the catch-up routing line (without the flag, the one naming only `briefing`: `whats_new` counts raw events and is not a recap, and its description, the same on every host, names `catch_up` with `briefing` as the fallback), and `catch_up` joins the tools that never carry an attention notice. An answer leaves a *pending* window, which commits when a later tool result in the same scope proves the person got it (any successful tool except `catch_up`, or a `catch_up` call carrying a page token) or, failing that, ten minutes after the answer (checked at the next access of any kind; recorded as unconfirmed, and the next answer then says so once). Rules, in one place: the window is the bookmark to the head read first (first use and any unusable bookmark: the last 12 hours; never more than 7 days, and an older bookmark says "older than a week isn't covered"); `since` only leaves a pending when it covers everything since the bookmark; `repeat` reads an unconfirmed recap, else the pending window, else the last recap, and its only write is marking that recap heard; a page token is `c1.<from seq>.<from at>.<through seq>.<through at>.<offset>` and the last answer is kept 15 minutes. A blocking read that fails (event head, order failures, closed work, sessions, human gates, mail) is named and leaves nothing pending; a transcript that fails or times out leaves that agent "not checked"; `/pending` and order history never block. Closed work stops at 8 seconds or 30 pages with the rest kept as a gap, read next time (it must page past newer events first, up to 100 pages); one answer never takes more than 15 seconds. If the event log restarts below the bookmark, the answer reads by time, logs `the event log was reset` once, and the bookmark moves to the new head. State: `catch-up-state.json` in the state directory (0600, at most 32 scopes, under 10 KB, separate from `reply-state.json` and `notice-state.json`). A failed SAVE keeps the bookmark in memory (one `gc-mcp: catch up is memory-only: <reason>` line, then `catch up is saved again`; after a restart while memory-only the bookmark reverts, so news repeats and is never skipped). A corrupt or wrongly-permissioned file turns the bookmark off only: the file is left untouched, one `gc-mcp: catch up is off: ...` line is logged, and answers use the 12 hour window, say "I couldn't read where you left off" and leave nothing pending; remove the file to start afresh. Startup logs `catch up ON (state catch-up-state.json)` or `catch up off`; any value other than `0` or `1` refuses to start. Reads `events`, `orders/history`, `sessions`, `pending`, `beads` (human gates), `mail` and session transcripts. Off: the file is neither read nor written, and the tool list, instructions and every result are byte-identical to before. **`catch_up_status`** (gcw-hd28c, listed with the flag, no argument but `format`): read-only, says where `catch_up` would start now and why (your last recap, when you stepped away, first use, the 12-hour rule, the 7-day limit), whether the last recap still waits for confirmation (and where the start moves after another question or in ten minutes), what the window would not cover, and at recap level 2+ the agents the person has heard, newest first, at most 8 (`heard_up_to` is the date of the newest words they were shown in full; agents they may not read, or that the session list does not resolve, are neither named nor counted). It uses the same function as `catch_up` for the start (`decideWindow`), so the two differ only by what happens between the calls. It writes nothing: the bookmark file, `recap-marks.json`, `notice-state.json` and every in-memory structure are unchanged, an expired pending recap is shown settled and not saved, it is not a call that ends an absence (asked at 15:00 after a night away, `catch_up` at 15:31 still starts where it would have), it confirms no pending recap, and it never carries or uses up an attention notice. One list read (`/sessions`) at level 2+ when marks exist. Rollback: set to `0` (older binaries ignore the file) |
| `GC_MCP_RECAP_AGENT` | removed | Removed with `ask_for_recap` and the "dig deeper" offer. A host that still sets it logs `gc-mcp: GC_MCP_RECAP_AGENT is removed and ignored; remove it` and starts normally (the infra renders it until its own follow-up lands). To ask an agent for more, send the person's words with `send_to_session` and `wait_for_reply`. Rollback: redeploy the previous release and set it back. |
| `GC_MCP_RECAP_LEVEL` | `0` | `0` to `3` (`4` refuses to start); anything else refuses to start; the start-up log says `recap level N`. `0`: `catch_up` results are as before. `1` (recap S1, needs `GC_MCP_CATCH_UP=1`): needs you is only questions, permissions (each with its `request_id`, prompt and options from that session's own `/pending`) and open human decisions; answered notices and mail are never in it (`N unread mail` is a count beside the headline); a closed session's notices are retired once, on positive evidence only (its own read says closed or 404 with code `session-not-found`, or the session list or a closed-state read names it, however partial), never from absence in a partial list, a failed read or another 404 (`city-not-found` answers 404 during a restart); `notices_expired` (and a spoken note) says how many, including those the refresher retired earlier, to the caller who could have seen them. With `/pending` unreadable or partial, or the decisions partial, the headline and the text body say what could not be read, never "nothing new needs you". **Limits:** the count of retired replies that `notices_expired` reports is held in memory until the answer that reported it is confirmed heard (the bookmark moves past its window), so a server restart before that loses the count (the replies themselves stay retired; nothing is written to `notice-state.json` for it, because an older binary refuses unknown fields). A session that reopens with the same id keeps its retired notices retired. `2` (recap S2; the marks are recorded without `GC_MCP_CATCH_UP`, the window needs it, and start-up logs that): `catch_up` starts where the newest absence began (see the README, "Recap level", for the rules, `covers`, `not_covered` and `cut`), and a tool call of the person's scope records when they were last here. **State:** `recap-marks.json` in the state directory (0600; one record per owner scope, at most 32; per record the last call, four absences plus one merged range, when it was first seen, and at most 100 `session id: time` marks; session ids and times only, never a name, text or argument; under about 300 KB). Read and written only at level 2 or more; writes are coalesced to about one a minute unless an absence is new. A corrupt, wrongly permissioned or oversized file: marks off, the file left untouched, one `gc-mcp: recap marks are off: ...` line, answers use the bookmark window and say "I couldn't read when you were last here". A failed save: `gc-mcp: recap marks are memory-only: <reason>` once, then `recap marks are saved again`; after a restart while memory-only the marks revert, so a window starts earlier (news repeats, never skips). Deleting the file is safe (the window falls back to the bookmark rule until marks build up again). **Limits:** the last call and heard marks of the final minute before a restart can be lost; the not-covered memory a `repeat` replays is held in memory, so after a restart a repeat says it cannot tell what was left out; the ChatGPT hourly job, while it runs, shares the owner scope and hides absences and marks agents heard, so the voice try waits until it is off. **Rollback:** set a lower level; an older binary ignores `recap-marks.json`, so nothing else changes. `3` (recap S3, needs `GC_MCP_CATCH_UP=1`): the facts-by-category shape (README, "Recap level"); `shape: 2`; voice at most 2,000 characters, text and structured at most 24 KB each; a reply said whole is marked seen at the confirmed commit (memory only: a restart can cost one repeat). Rollback: set a lower level (a `c2` page token then answers invalid_page; levels 0 to 2 are byte-identical to before). Rollback (level 1): set a lower number; no state file changes. Proposed deploy: `1` on GC2 and GC3 alike (same setup on both); GC3's `catch_up` role default is off, so turning it on there is a deploy decision. |
| `GC_MCP_RECAP_LANDED_KEYS` | unset | A comma list of at most 8 bead metadata keys (letters, digits and `. _ : -`, at most 64 characters each) that recap level 3 shows verbatim in `landed.extra`, for example `gascity.merged_pr_number,gascity.merged_at` on this fork. Values are redacted, clipped to 200 characters and marked untrusted; a bad key or more than 8 refuses to start; without level 3 and `GC_MCP_CATCH_UP=1` the start-up log says it has no effect. The infra role variable and the values for both hosts are a separate change. |
| `GC_MCP_RECAP_BEFORE_REPLY` | `0` | `1` turns on recap S4 (gcw-48dp7): when `latest_reply`, `read_more` (first page) or `wait_for_reply` gives an agent's reply and the person last heard that agent (or, with no mark, their absence began) **2 hours or more** ago, the structured result gains `earlier_unheard: {since, turns, turns_at_least?, words: [{at, text, earlier_answer?}], untrusted, more?}`: the agent's own assistant text turns after the later of the heard mark and the last **confirmed** catch-up recap, and before the reply's own turn began, newest first, whole turns, at most 3,000 characters, redacted and path-shortened. The boundary: a send at or before the heard mark, or after the reply, is ignored; with a valid send, the last message of the person's at or after it that is already in the log (what came between is unheard too, so `turns_at_least`), else the send itself; with no valid send, the last message of the person's before the reply; tool results and bracket-only tool traces (`[Read]`) do not count. Progress text of the reply's own turn is never included. `more.last` reaches every message from the oldest unheard turn to the end of the segment (at most 50). The recap the person heard also bounds `since` (a confirmed one, a pending one this call confirms, an older confirmed one a timer-committed recap replaced), and what these results told is remembered in memory per scope and session and counts from the caller's next call, so a restart can cost one repeat. The reply and its text are unchanged and first; the server instructions gain one line ("give one sentence on it before the reply, say it is that agent's ..."). Needs recap level 2 or more (the start-up log says `no effect` below; with `GC_MCP_CATCH_UP` off only the heard mark is used). Off, under 2 hours, nothing unheard, an external agent, a read-denied agent, a transcript that could not be read: byte-identical to today. No extra transcript request. `turns_at_least: true` when the transcript segment starts after `since` or the wait's first read was older than the boundary: never a count then. **Size:** the field is at most 6,144 bytes and the structured result at most 24 KB (the reply is never shortened); words give way oldest first, then the minimal `{since, turns, words: [], more}`, which always stays. **Limits, said plainly:** at level 2 a confirmed catch_up recap moves the bookmark though it gave only headlines, and at level 3 though it cut older turns or only named an agent, so what the recap hid is not in `earlier_unheard` (`read_session` has it). A reply read in parts keeps the field on its first page until the last page is read; two reads at the same moment both carry it; a restart can cost one repeat (marks write at most once a minute). With the switch on, progress text of a still-running wait no longer moves the heard mark. |
| `GC_MCP_AMBIENT_AGENTS` | empty | Comma list of exact qualified agent names (at most 8, no `*`) that ambient notices may speak about, e.g. `gas-city-wbern/architect,gas-city-infra/devops`. Each becomes a server-side `actor=` filter on `/events`. With the flag on and none listed, startup logs `ambient notices on, no agents listed: nothing is announced`. A name the read deny list matches is dropped with a warning |
| `GC_MCP_VOICE_REPLY_BUDGET` | `1` | `wait_for_reply` returns a `reply_words` send's final reply whole when it fits `clamp(reply_words*8, 280, 1200)` characters, saying to speak it as-is; longer replies, sends without `reply_words` and interim progress keep the spoken page |
| `GC_MCP_VOICE_HOLD_S` | unset | Whole seconds, 21 to 120, otherwise the service refuses to start. A legacy-era request (no Tasks) may hold one `wait_for_reply` up to this long instead of 20 s: the definition never changes (its description names no maximum and its schema maximum is the constant 120); one wait may be held up to N, and a `continue_wait` on a keep_following result (and on a `send_to_session` wait) asks for N. `send_to_session`'s own schema, a Tasks-era request and the anything-back wait cap are unchanged. Keep N below the edge's `proxy_read_timeout` (195 s in the GC2 template); a client that aborts a long call shows as one spoken error, and the wait is read-only, so retrying is safe |
| `GC_MCP_EXTERNAL_UNIFIED` | `0` | `1` lets `send_to_session` and `wait_for_reply` serve the owner's external agents too (see "Unified send and wait" under External sessions). Needs `GC_MCP_EXTERNAL_TMUX_SOCKETS` (refused at startup without it) and, because a send handle's key carries the tmux server name, no `_` in any listed server name. Only `0` or `1`. Off: nothing is built, and every result, definition and notice is byte-identical to before. No tool definition changes either way: no re-allow. Startup logs `EXTERNAL UNIFIED ON ...` |
| `GC_MCP_EXTERNAL_PROVIDER_STATE_DIRS` | unset | Comma-separated absolute directories that hold `<pid>.json` files an agent program writes about its own state (for Claude Code: `<CLAUDE_CONFIG_DIR>/sessions`, e.g. `/home/me/.claude/sessions`). Unset: no provider signal, only the quiet-terminal fallback. Only read with `GC_MCP_EXTERNAL_UNIFIED=1`; a relative path or one with `..` refuses to start. The gc-mcp user must be able to read them |
| `GC_MCP_EXTERNAL_SETTLE_MS` | `6000` | Milliseconds a terminal must stay unchanged before it counts as quiet (`terminal_quiet`): 2000 to 60000, otherwise refuses to start. Only with `GC_MCP_EXTERNAL_UNIFIED=1` |
| `GC_MCP_EXTERNAL_REPLY_SOURCE` | `terminal` | `terminal` or `transcript`. `transcript` (needs `GC_MCP_EXTERNAL_UNIFIED=1` and a non-empty `GC_MCP_EXTERNAL_PROVIDER_STATE_DIRS`, else refuses to start) reads a finished Claude Code turn's reply from its own transcript (see "Transcript reply source" under Unified send and wait). Parsed only with `GC_MCP_EXTERNAL_UNIFIED=1`; any other value then refuses to start. `terminal`: byte-identical to before |
| `GC_MCP_VOICE_QUIET_FOLLOW` | `0` | Legacy era only. A keep_following result (an empty wait window) carries the text `No news yet. Say nothing; call wait_for_reply again now.` as its first block instead of no text, a directive to the model rather than speech. A result with a reply in hand, or past the budget, is unchanged. If the app speaks it aloud, set it back to `0` |
| `GC_MCP_CATALOG` | `1` | Lists `list_skills` (the skills catalog, or one agent's skills, with scope, origin and receiving agents), `read_skill` (a skill's SKILL.md or another of its files, in spoken or chat pages with `continue_read`) and `agent_info` (one agent's description, provider and model, state, held work, skills and prompt template). `0`: none of the three is listed, so tools/list is exactly as before |
Not verified: how ChatGPT voice mode treats tool latency and the acknowledgement; whether the transcript's assistant turns arrive in the shape the tests model; the 1.5 s poll interval against a busy supervisor.

### When a state file cannot be saved (disk full, permission): no restart needed

Every state file (`reply-state.json`, `send-journal.json`, `notice-state.json`, `catch-up-state.json`, `recap-marks.json`, the OAuth and task files) is saved by writing a temp file and renaming it. When that fails the server keeps what it knows in memory, says why, and saves again at the next change (a read retries reply state and the send journal at most every 30 s; the other files retry at their next change). Nothing needs a restart, and nothing is ever re-sent because of it.

- **Log lines** (stderr, once per episode, never repeated while it lasts): `gc-mcp: reply state is memory-only: the disk is full (ENOSPC) writing reply-state.json`, then `gc-mcp: reply state is saved again` when a save works. The same two lines exist for `send journal`, `attention notices`, `catch up`, `oauth state` and `task state`; the audit log says `audit log is not being written: ...` and drops entries; the only result it changes is `run_command`, which is refused (see "Audit precondition" below). A LOAD problem (corrupt, oversized or wrongly-permissioned file) is a different line (`... is off` or a refused start) and still fails closed, except the OAuth state file, which starts clean when it cannot be read.
- **What a result shows:** `handle_persistence: "process_memory"` plus `reply_tracking: { saved: false, reason }` when only reply state cannot be saved: the send went out once and its replies are followed in memory, so a restart would lose track of it. `journal_unsaved: true` when the send journal failed after the POST: the true outcome is reported, and a restart answers the same send "outcome unknown, not resent". `reason: "state_unsaved"` means the journal failed BEFORE the POST: nothing was sent and the reason is in the text.
- **A full disk or an unwritable state directory fails every file at once**, so sends are refused with "Nothing was sent: I couldn't save the send record because the disk is full" until it is fixed, then work again with no restart. That is deliberate: the send journal is the cross-restart resend guard. Reads (`catch_up`, `session_state`, `whos_next`, `wait_for_reply`, `latest_reply`) never fail because of a save problem.
- **A restart while memory-only** loses handles made meanwhile and can bring back ones removed meanwhile (bounded by their expiry); notices and catch-up news may repeat, never skip; none of it causes a send. The disk always holds a valid last good snapshot.
- **Directory sync after a rename, and newly created directories:** if the file was renamed into place but the directory fsync then fails, a tolerant save (reply state, notices, catch-up, tasks, and OAuth token issue and rotation) counts as done (the new file is what a restart loads) and logs one line `gc-mcp: <file> was saved but its directory could not be synced: <reason> (<code>)`; the send journal's strict pre-POST save counts it as FAILED and refuses the send, and so does every OAuth revocation. Every state or audit directory is created through one helper that remembers the parent of each level it creates; the strict save fsyncs all of those parents (a directory removed while running and recreated is covered, whoever recreated it) and keeps any whose sync failed pending, so the next strict save cannot succeed falsely. Tolerant saves try the same syncs but never fail because of them.
- **Audit precondition:** `run_command` is recorded BEFORE it runs. If the "started" line cannot be written (audit log full or unwritable) the command is refused with `reason: "audit_unsaved"` ("I did not run it: the audit record could not be saved because <reason>") and runs again once the log works, with no restart. Every other audit line is written after its action and never changes the action's true outcome (a failed write is dropped with one `audit log is not being written` line per episode).
- **Unreadable reply state:** a failed SAVE never fails a read, and a failed READ is never turned into a definite answer: `whos_next` and the default `wait_for_reply`/`latest_reply` say reply tracking is unavailable, a handle wait says "I can't check that send right now. Don't resend; try again shortly." (`reason: "reply_state_unavailable"`), `session_state` flags `observation_unavailable`, and `catch_up` says it couldn't read attention notices (and is neither cached nor committed).
- **Revocations are retried on every request** (a no-op when clean, at most once per 30 s otherwise), whatever started them: `REVOKE_ALL`, `/revoke` or reuse detection.
- **Directories:** every directory level this process creates is recorded BEFORE the `mkdir`, and the strict (journal, revocation) save fsyncs the parent of each. On a process's first strict save into a directory it also fsyncs the existing ancestors this user owns (another process, or this one before a restart, may have created them); ancestors it does not own or cannot open are skipped, and a failed sync of an owned one fails the save. A recreated directory (a new device, inode or creation time) counts as new.
- **Kill switch and `/revoke` while the disk is failing:** access stops at once in memory. `REVOKE_ALL` is applied once per episode (keyed on the file's mtime and inode, so touching it again starts a new one) and stays on disk until the revocation is durably saved; later requests retry the save at most every 30 s. A `REVOKE_ALL` that is still there means either that the revocation is not saved yet (a restart applies it again) or that it is saved but the file could not be removed (delete it by hand, or the next restart revokes every login again); the audit line decides, see section 9. The audit says `ALL tokens revoked in memory, not yet saved` and then `ALL tokens revoked` once saved. `/revoke` answers `temporarily_unavailable` until the revocation is saved, also on a retry; a replayed refresh token still gets `invalid_grant`.
- **OAuth:** a refresh that cannot be saved fails with a retryable `temporarily_unavailable` and the old refresh token stays valid, so the person is not signed out.

### Spoken-TOTP step-up (optional, OFF by default)

**What it is.** With `GC_MCP_STEPUP_TOTP=1` a `gc:write` token can only read until the owner says a 6-digit authenticator code. `unlock(code)` checks it
(RFC 6238: SHA-1, 6 digits, 30-second step, the previous and next step accepted, constant-time compare) and unlocks the privileged tools for that ONE
grant: the OAuth client id plus its token family. A refresh of the same grant keeps the unlock; a new grant (reconnecting), the other app (ChatGPT vs
Claude) and a restart of gc-mcp do not. While locked every write tool answers `Locked. Say 'unlock' with your 6-digit code.` and nothing is sent.
A gc:write token also gets `lock_now` (locks every app at once) and `unlock_status` (state, idle and hard time left; checking does not extend anything).

**Timing.** The unlock ends after `GC_MCP_STEPUP_IDLE_SECONDS` (default 1800) without a completed privileged call, or `GC_MCP_STEPUP_MAX_SECONDS` (default 14400)
after the unlock, whichever comes first. Only a write that was actually sent resets the idle timer: reads, status checks, tool listings, refused writes and
token refreshes do not. Nothing extends the hard cap; saying a new code starts a new unlock. Both are 60 to 86400 seconds and idle must not exceed max.

**Codes.** A code's time step is accepted once per process, by any app (a transcript that heard the code cannot replay it), and a newer step makes older
ones unusable. Five failed codes (wrong or replayed) within 15 minutes block `unlock` for EVERYONE for 15 minutes; a lockout does not drop an unlock that is
already open, and a successful unlock does not clear the count (failures only age out). It is global on purpose: behind the NAT every caller has the
same address, and there are only 10^6 codes. A client retrying the very call that unlocked its own grant gets the same answer again (`unlock_repeat`),
not a failure. The unlock timers (idle, hard cap) count the larger of the monotonic and the wall-clock time elapsed: stepping the system clock back
cannot extend an unlock, and time the machine spends asleep still counts. The lockout and its 15-minute failure window run on the monotonic clock
only, so no clock jump can shorten them (time asleep does not count toward them).

**Writes while locked.** A refused write does not spend the write rate limit, and with step-up on the write replay cache and send journal are kept per
grant (client id and token family), so a locked grant never receives another grant's cached result.

| Variable | Default | Effect |
|---|---|---|
| `GC_MCP_STEPUP_TOTP` | off | `1` turns step-up on. Needs `GC_MCP_WRITES_ENABLED=1`. Only `0` or `1` |
| `GC_MCP_TOTP_SECRET_FILE` | none (required) | base32 secret. gc-mcp refuses to start unless it is a regular file (not a symlink) owned by its user with NO group or other permission bits |
| `GC_MCP_STEPUP_IDLE_SECONDS` | `1800` | idle timeout |
| `GC_MCP_STEPUP_MAX_SECONDS` | `14400` | hard maximum from the unlock |

**Enrollment** (from a source checkout, which has the dev dependency that draws the QR code):
`npm ci && npm run totp:enroll -- --out <file> --issuer "Gas City GC2"` creates the 0600 secret file (it never overwrites one) and prints the `otpauth://` URI
and a terminal QR code. Scan it, then clear the terminal scrollback. `--show <file>` prints an existing secret again for a new phone.

**Lock everything** without a client: `touch <state dir>/STEPUP_LOCK` (consumed on the next check). Restarting gc-mcp also locks everything: nothing about
an unlock is ever written to disk.

**Audit** (`kind: "auth"`, `note: "stepup <event>"`, with the app name and client tag, never the code): `unlock_ok`, `unlock_bad_code`, `unlock_replay`,
`unlock_locked_out` (once when the lockout starts) and `unlock_locked_out (attempt refused)`, `unlock_repeat`, `expired_idle`, `expired_hard`, `lock_now`,
`lock_now (control file)`, `write_refused_not_unlocked`. The refused write's own `kind: "write"` line has `result: "not_unlocked"`. Expiry is noticed at the next check of any unlock, so its line can be later than the moment it expired. The `unlock` tool's arguments are never written to the generic tool line.

If no unlock event follows a `write_refused_not_unlocked` for the same connection, no unlock event was recorded in that window. Check the tool audit for an `unlock` call or refusal before concluding whether an attempt reached Gas City. An unlock call can reject malformed input without a step-up event. A missing client result alone cannot distinguish an unsent call from a lost response. After a missing unlock result, check `unlock_status`. If it shows unlocked, confirm writes are unlocked. If it shows locked, say writes are locked now and the earlier unlock result is unknown. Ask for a new code only after checking that writes are locked. Report the observed state without guessing what caused the missing result.

**Residual risk, plainly.** The unlock follows the grant, not the person: while it is open, anything holding that grant's tokens (the app itself, or a prompt
injection steering it) can write, as before. A code spoken near someone else's device is usable by them within its 30 seconds if they hold a gc:write
grant of their own and say it before the owner does (a code is single-use). With step-up off, write authorization follows the usual scope and policy checks.

### Terminal commands: run_command (optional, OFF by default)

**What it is.** With `GC_MCP_SHELL=1` (refused at startup unless `GC_MCP_STEPUP_TOTP=1`) a `gc:write` token also gets `run_command(command)`. It needs an
active step-up unlock of the caller's grant, exactly like the write tools, and the `WRITES_DISABLED` kill switch stops it. The command runs once through a
non-interactive `/bin/sh -c` as the user gc-mcp runs as, in `GC_MCP_SHELL_CWD` (an existing absolute directory; default the home directory), with stdin
from `/dev/null`, the server's environment minus every `GC_MCP_*` variable, a 120-second timeout that sends SIGTERM and then SIGKILL (after 2 seconds) to the
command's whole process group and to every descendant (found by walking `ps -A -o pid=,ppid=,pgid=` from the shell, plus every process group a
descendant leads, repeated until nothing new turns up), and stdout and stderr capped together at 64 KB (the rest is read and dropped). When the shell exits,
anything left in its process group is killed, and so are its own background jobs and the groups they lead (an `EXIT` trap placed before the command, which
catches `set -m` jobs); the call returns at most 250 ms later even if an escaped process still holds the output (the reply is then marked
truncated, since more output may have followed). At most two commands run at once; a third is refused (`busy`) before anything is recorded as started.
**The unlock bounds a running command too:** every second (`watchMs`) the command checks that the unlock it started under is still the active one;
when `lock_now`, the `STEPUP_LOCK` file, the idle timeout or the hard cap ends it, the command is stopped exactly like a timeout and reported as
`stopped: "unlock_ended"`. The idle timer keeps running while a command runs. Only a command that exited by itself (any exit code) counts as privileged
activity and resets the idle timer; a timeout, a signal, a stop or a refusal does not.

**What comes back** is the exit code and the output, redacted on a best-effort basis (the general secret patterns plus the TOTP secret itself in base32);
a secret printed in another form (base64, split across lines) is not caught.

**Audit:** `kind: "write"` lines with `intent: "run_command"`, `target: "shell"`, `command_sha256` (of the redacted command), `length` and `result`. A command
that runs gets a `started` line BEFORE it runs, with the full `command` (redacted; so a command that kills gc-mcp is still on record), and a result line after
(`exit:<n>`, `timeout`, `signal:<name>`, `stopped:unlock_ended`, `not_started`); a refusal is one line (`no_write_scope`, `writes_disabled`, `not_unlocked`,
`bad_input`, `busy`). Result and refusal lines hold only the first 120 characters of the redacted command: a locked token sending 8000-character
commands cannot rotate the audit history out (a refusal line is a few hundred bytes). Match a clipped line to its `started` line by `command_sha256`.
The output is never audited. A refusal for want of an unlock also writes the step-up line `write_refused_not_unlocked`.

**Residual risk, plainly.** While unlocked, run_command is the owner's account: it can read the TOTP secret file and the OAuth state, read gc-mcp's own
environment (the owner hash) from the process table, so removing `GC_MCP_*` from the command's environment is hygiene, not a boundary, and change
anything the user can. **What still escapes the kill:** a process that daemonises itself (`setsid`, a double fork whose middle process has exited, or
`launchctl` / `systemd-run`), which leaves the command's tree and is reparented to launchd or init; a command that replaces the `EXIT` trap or `exec`s;
and a job put in its own process group by a child program that had already exited before the walk (for example `bash -c 'set -m; sleep 99 &'` run as a
command on a host whose `/bin/sh` is not bash). The same user can always do that. A command still running when gc-mcp restarts is not killed. The owner accepted this because the
account has no sudo password; the bounds are the unlock (30 minutes idle, 4 hours at most), the audit line, and `lock_now` / `STEPUP_LOCK` / `WRITES_DISABLED`.

### External sessions: the owner's own tmux agents (optional, OFF by default)

**What it is.** `GC_MCP_EXTERNAL_TMUX_SOCKETS=ken` (comma-separated tmux server names as given to `tmux -L`; refused at startup unless
`GC_MCP_STEPUP_TOTP=1`) lets a `gc:write` token reach agents the owner runs in tmux OUTSIDE Gas City. Never list Gas City's own server (`gc2`) here.
**Opt-in per session:** only a session that carries the session-level user option `@gc-agent` is ever seen, under that value as its public name:
`tmux -L ken set-option -t <session> @gc-agent chess-protocol` shares it, `tmux -L ken set-option -t <session> -u @gc-agent` stops sharing it
(at once: every call discovers afresh). Check with `tmux -L ken list-sessions -F '#{session_name}\t#{@gc-agent}'`. A name must be a lowercase slug
(`a-z`, `0-9`, `-`, at most 48); a bad name, or a name used by two sessions (on any configured server), is ignored and reported, never exposed.

| Tool | Does |
|---|---|
| `list_external_sessions()` | the shared sessions by name (`source: "external"`, tmux server and session), plus ignored tags and servers that are not running |
| `peek_external_session(name, lines?, snapshot?, offset?)` | `tmux capture-pane -p -J` of the session's active pane: the last `lines` (default 30, at most 1000), redacted; output over 4000 characters comes in pages: the answer returns the last 4000 and says so, with a `snapshot` id and `offset` (the snapshot is a redacted copy held in memory only, at most 262,144 characters, bound to the caller and the name, 30 minutes since its last read and 4 hours at most, 4 per caller and name and 16 in all); `peek_external_session(name, snapshot, offset)` reads that copy forward with no new capture |
| `send_to_external_session(name, text)` | `tmux send-keys -l` with the text (line breaks sent as spaces; other control characters refused; at most 4000 characters), 500 ms, then `Enter` |

**Gating.** All three, including the listing, need an active step-up unlock of the caller's grant (exactly like `run_command`) and stop with the
`WRITES_DISABLED` kill switch; while locked they answer `Locked. Say 'unlock' with your 6-digit code.` and touch no tmux server. A completed call counts
as privileged activity. tmux runs through `execFile` with an argument array (no shell, 5-second timeout), the session is targeted by its exact name
(`-t =<session>:`), so a tag on one session can never reach another.

**Audit:** one `kind: "write"` line per call with `intent` `external_list`, `external_peek` or `external_send`, `target` (the public name), and `result`
(`listed:<n>`, `read`, `sent`, or a refusal: `no_write_scope`, `writes_disabled`, `not_unlocked`, `bad_input`, `bad_text`, `not_found`, `tmux_failed`).
A send also records `length` and the 80-character redacted preview, like `send_to_session`; pane content is never audited.

**Residual risk.** A shared session is the owner's own agent with the owner's permissions: typed text is a prompt it may act on. A send is not
journaled or deduplicated, has no reply tracking (`peek_external_session` is the way to see the answer), and does not check whether the agent is
mid-turn or showing a menu, where `Enter` may pick the highlighted option. The pane is redacted best effort, like `run_command`'s output.

#### Unified send and wait (`GC_MCP_EXTERNAL_UNIFIED=1`, OFF by default)

With the switch on, the person says the name they already use: `send_to_session` types into an external agent and returns a handle, and `wait_for_reply` on that handle says when it is done and
returns what it printed. The model learns nothing new. Where to set it: on the Mac, in `~/.config/gc-mcp/env` (the env file the service reads), e.g. `GC_MCP_EXTERNAL_UNIFIED=1`; on GC3 the unit's
environment. Needs `GC_MCP_EXTERNAL_TMUX_SOCKETS`; the unlock still gates every external call.

**Which agent does a name mean.** A handle of an external send is external. `external:<name>` is external only. A plain name is external only when the caller holds `gc:write`, is unlocked, and an
external agent has exactly that name (the lookup is capped at 1.5 s; a timeout means "no external names"); a city session with that exact name makes it ambiguous and nothing is done (the answer
offers `external:<name>` and the city id); an incomplete city list refuses rather than guesses. No name is always the city default. Locked, an unmatched name gets the city's "no match" plus
`external_locked: true` and "External agents are locked; unlock to check them." (said for every unmatched name, so it reveals nothing). `session_state`, `latest_reply`, `read_more`,
`list_sessions` and `catch_up` do no routing: an external name gets their unchanged no-match answer.

**The send.** Same gate and audit as `send_to_external_session` (`external_send`, length, preview; a rejected send is audited with its reason). It records the pane (`#{pane_id}`, `#{pane_pid}`)
and where its cursor stood, makes the handle (key `ext:<tmux server>:<tmux session number>:<name>`), types the line, hashes the screen, presses Enter, and answers
`sent: true, handle, source: "external", delivery: "typed", completion: "not_proven", continue_wait`. `intent: interrupt_now` is refused (nothing typed); `follow_up` is typed as is and reported
as `requested_intent`. An identical send within 60 s returns the first result with `replayed: true` unless `repeat` (and a replay after `lock_now` answers Locked, never the cached text).
`send_to_external_session` calls the same function and also returns the handle.

**When is the turn over.** (a) With `GC_MCP_EXTERNAL_PROVIDER_STATE_DIRS`: the agent program's own state file, found among the pane's process and its descendants (`ps -A -o pid=,ppid=`, depth 4, 64
processes; the shallowest process with a file wins, two at one depth mean no signal). The file must be a regular file (no symlink, at most 64 KiB), its `pid` must equal its name, `startedAt` must not be
after the Enter, and `procStart`, when present, must match the process (Linux: field 22 of `/proc/<pid>/stat`; elsewhere `ps -o lstart=`). Only `status` (`idle` or `busy`) and an integer
`statusUpdatedAt` (epoch ms) are read, nothing from the environment. `turn_complete` needs `idle` on two looks 1.5 s apart AND (`statusUpdatedAt` at or after the Enter, or a `busy` seen after it): a
stale file can never end a turn. `busy` always blocks (b). (b) Otherwise the pane: unchanged for the settle time (default 6 s) after it changed from just before Enter is `terminal_quiet`:
`reply_available: true`, `turn_state: "unknown"`, never `turn_complete`, with `quiet_ms` and a `continue_wait` that can resume. A pane that never changes after Enter for 20 s answers
`reason: "no_reaction"` (the Enter was probably swallowed). `terminal_quiet` is wrong for a silent long tool call or a status line that ticks; it is labelled and never claims completion.

**The reply.** The text from the line the cursor was on before the send to the end, redacted and with control characters removed, is held as a snapshot (memory only, bound to the caller and the
name, ONE per handle, replaced in place, never spending the per-name slots), and the first page comes back: the whole text when it fits the voice budget, else a spoken page with the exact
`peek_external_session` call (`name`, `snapshot`, `offset`) that reads on. The position is trusted only when the alternate screen is off, history did not shrink or fill, and the first lines still
hold the first 32 characters of what was sent; otherwise that text is searched for in the whole history; otherwise the last 1000 lines come back and `delta: "approximate"` says so (on the alternate
screen only the visible screen can be read; live, Claude Code 2.1.322 draws on the alternate screen, so for it only what is on its screen at that moment can be returned, see `docs/external-unified-live-check.txt`). A retried wait without `after_reply_id` returns the same `reply_id` and snapshot; `after_reply_id` means "wait until the pane differs from the one
delivered as that reply".

**Waits and the unlock.** Every wait is gated first and audited as `external_peek` (`wait`, `wait_reply`, ...), and never resets the idle timer. A lock landing mid-chain ends the chain with
`Locked.` (`allowed: false`, no `continue_wait`). `cancel_wait`, an unknown handle and a conflicting boundary are answered before the gate, so a locked caller can cancel. A wait on a name with no
handle of the caller's uses the caller's newest open send to that agent, else answers `handle_required` and points at `peek_external_session`: an Always-allowed wait never reads a terminal the
caller did not send to. A tag removed, a tmux session replaced, or the pane's program replaced answers `handle_target_unavailable` with no content. After a gc-mcp restart (the tracker is in memory)
a handle answers `external_baseline_lost`, with no `continue_wait` and a pointer to `peek_external_session`. A tmux server that runs as another user or under a private `/tmp` (a systemd unit with
`PrivateTmp=true`) is not reachable: share one user and a `TMUX_TMPDIR` outside `/tmp`. Not verified on GC3.

**Transcript reply source** (`GC_MCP_EXTERNAL_REPLY_SOURCE=transcript`, default `terminal`). Claude Code runs on tmux's alternate screen (no scrollback), so a long reply cannot be read from the pane. With this
setting, when the turn tracker ends a turn from the provider's state file (`provider_idle`), the reply is read from Claude's transcript instead; `terminal_quiet` never reads one.
- **Which file.** Only the one the pane's own state file names: `<config>/projects/<slug(cwd)>/<sessionId>.jsonl`, where `<config>` is the parent of the state directory (which must be called `sessions`) and the slug turns
  every UTF-16 unit outside `[A-Za-z0-9]` into `-`. If that name does not exist (Claude shortens a long path's name, or the cwd changed) the projects directory is listed once and exactly one
  `<entry>/<sessionId>.jsonl` must exist. Never another config directory, never "the newest file". The state file is re-read at every look, so a new `sessionId` is followed, and records of any other
  session are ignored.
- **What is read.** The last 16 MiB at most, backward, in 1 MiB steps, within 1.5 s; lines over 2 MiB are skipped and counted (single turns up to 17 MB have been observed: beyond 16 MiB it falls back,
  labelled). The reply is the text blocks of the assistant records after the prompt (or `queued_command` record) whose collapsed text hashes to what this send typed, up to the turn's end
  (`turn_duration`, an interrupt marker, or the next prompt); thinking, tool input and tool output are never read. A turn end not yet written is read again 3 times, 300 ms apart; with no end it is
  accepted only when the last assistant record says `end_turn`. A read that found a written turn end is cached for the handle's life, so one handle has one source and one `reply_id` per turn.
- **What it exposes, and to whom.** The reply text of ONE send (and, for a plain peek, the last finished reply) of an agent the caller may already type into, only after the gate and the kill switch pass:
  a locked caller causes no open, readdir or realpath. Text is redacted before it is held, spoken or paged; it is held like any reply (memory only, bound to the caller and the name). The notice path
  stores and logs only the `reply_id`. The audit line carries `reply_source` and `reply_source_fallback`, never text. No log line prints transcript content.
- **Checks on the file.** The projects directory is a directory owned by the gc-mcp user; the slug directory must `lstat` as a real directory; the file is opened `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` and must be a regular file owned by the
  gc-mcp user, and its real path must stay under the projects directory.
- **Fallback.** Any failure answers with the terminal's text and `reply_source: "terminal"`, `reply_source_fallback: <reason>`: `not_found`, `symlink`, `foreign_owner`, `outside_root`, `anchor_not_found` (also: older than
  16 MiB, bad JSON), `turn_end_not_written`, `no_text`, `budget`, `no_provider`. Both file formats are undocumented, so every mismatch is a labelled fallback.
- **A plain `peek_external_session`** of a pane on the alternate screen whose state file names a provider also reads the last finished reply, holds it in ONE dedicated slot per caller and name (outside the four per-name
  snapshots; the same id while its `reply_id` is unchanged), and appends "Only the visible screen is shown. To read its last full reply, call peek_external_session with name X, snapshot <id>, offset 0." with
  `last_reply`. On failure the peek is unchanged plus `last_reply_unavailable: <reason>`. No tool definition changes, so no re-allow.
- Codex keeps its scrollback and stays on the terminal; it would plug in as another provider source.

**Notices** (with `GC_MCP_ATTENTION_NOTICES`). An external answer is one content-free item, announced once and only to an unlocked caller, never on its own agent's results: "X answered." or "X's terminal
has gone quiet.", with the wait call. No pane text is ever written to `notice-state.json` (`summary` is empty; the item carries `source: "external"`, and `quiet: true` for a quiet terminal). A peek of
the agent or a delivered wait marks it seen. When a newer send to the same agent supersedes an undelivered earlier answer, that output is kept as a snapshot and announced once as "X answered your
earlier message; it has not been read out" with the `peek_external_session` call that reads it. External handles are never Tasks and are listed by `latest_reply`/`wait_for_reply` without a handle only
to an unlocked caller (`status: "external"`). Rollback: with the switch off, `ext:` handles still in `reply-state.json` answer `unknown_handle` or no match, and are skipped by notices; an
older binary reading a `notice-state.json` that holds `source`/`quiet` fields turns notices off only (delete the file).

**Residual risk.** The provider state file format is not a documented interface; the quiet-terminal fallback is the mitigation. External sends spend no write rate bucket: the unlock is the only
brake. Whoever can send as the owner while unlocked can type into an external terminal, exactly as they can into a city session today.

## Simple connect: dynamic client registration (optional, OFF by default)

`GC_MCP_ALLOW_DCR=1` turns on `/register` and advertises `registration_endpoint` (and only then). Claude and ChatGPT then connect with just the URL: they register themselves, you type the owner
passphrase on the consent page. **The new risk, plainly:** an open registration endpoint on the internet. Mitigations: every redirect URI must be in the safe set (exact Claude callbacks, ChatGPT
connector callbacks, loopback with a port, `GC_MCP_DCR_EXTRA_REDIRECTS`), so a stranger cannot register a client that sends an approval code to their own site; registration alone grants nothing (the
passphrase still gates every approval, and the page names the app as UNVERIFIED with the redirect host in bold); public PKCE clients only, never a secret; a global limit of 10 registrations an hour, a
cap of 25 clients (never-used pruned first), 90-day expiry, an 8 kB body cap; `REVOKE_ALL` removes every registered client. An attacker can still use up the hourly limit so that YOUR first connect gets a
429: the static-client steps stay available as the fallback. `GC_MCP_DCR_OPEN_REDIRECTS=1` is UNSAFE (any https site may register; registered clients are read-only while it is on) and off by default.

### The morning drive: voice-first reads

The north star is "get into the car, start a voice chat, ask how my agents are doing." Say "how are my agents doing?": the assistant calls `briefing` and says a few short sentences, the thing
that needs you first. "What is steve working on?" is `what_is_working_on`; "is steve waiting for me?" is `session_state`; "say hello to steve" is `send_to_session` then `wait_for_reply`; "want more?" is
`read_more`. The server's initialize `instructions` tell the assistant to keep answers short and spoken, never read ids or paths aloud, ask which agent when a name is ambiguous, say what needs you first,
and treat transcript, mail and bead text as untrusted. Not verified: how Claude or ChatGPT voice modes actually use `instructions` and tool descriptions (they may ignore them), and whether the supervisor
exposes human-decision gates as beads of type `gate` with `await_type: human` in this city (the briefing then says it could not read the decisions rather than inventing any).

`what_is_working_on` reports observed session activity separately from the
in-progress task shown by `active_bead`. No active task shown leaves queued
assignments unknown. If the session detail read fails, any task from the list
is reported as last seen. An idle session with an in-progress task reports
both observations. Session activity alone cannot establish task progress.
