> **North star (William):** "I want to get into the car in the morning, start a Claude voice chat, and converse with my agents on gc3 to see how they are doing; right up there with being able to talk to Slay CRM. I cannot emphasize enough that I want this to feel SIMPLE."

# gc-mcp — Gas City MCP server (voice control)

Fork-owned. MCP server (Streamable HTTP, stateless) in front of the
loopback Gas City supervisor API, protected by OAuth 2.1. Built on MCP TypeScript SDK v2 and serving both handshakes from one
endpoint: `initialize` (protocol 2025-11-25 and earlier; ChatGPT, Codex, older clients) and `server/discover` with the per-request
`_meta` envelope (2026-07-28; claude.ai). The OAuth authorization server is the SDK's v1 code, now in `@modelcontextprotocol/server-legacy`. Tools: `city_status`,
`list_sessions`, `peek_session`, `mail_inbox`, `ready_work`, `bead_show`,
`whats_new`, `read_session`, `list_skills`, `read_skill`, `agent_info` — all `readOnlyHint`, spoken-length answers plus structuredContent,
every string passed through `src/redact.ts`.
Optional writes (OFF by default): `GC_MCP_WRITES_ENABLED=1` adds seven WRITE tools (session input, mail send/reply/mark-read, bead creation and routing), behind the separate
scope `gc:write` (see "Write control" below). Without it the server is read-only exactly as before.

Safety properties (tested): upstream client restricted to loopback, with GET reads and a fixed POST allowlist;
binds 127.0.0.1; OAuth 2.1 auth-code + PKCE S256 with ONE static owner client (Claude) plus an
OPTIONAL second static client for ChatGPT (off by default, see below) and no
dynamic registration by default; audience-bound opaque tokens (hashes at rest),
rotating refresh tokens with reuse detection; consent approved by an owner passphrase
typed into a page outside the model (scrypt, per-request and global lockouts); output
redacted before clipping and labelled untrusted; Host check, size/time limits, kill-switch
files; per-client rate limit; rotated, redacted audit log. Write tools require explicit enablement and scope.

    npm ci && npm run gen:types && npm test && npm run build
    node scripts/hash-passphrase.mjs            # prints GC_MCP_OWNER_HASH value
    GC_MCP_OWNER_HASH=... GC_MCP_PORT=47811 node dist/main.js
    DEMO_PASSPHRASE=... DEMO_CLIENT_ID=... node scripts/oauth-demo.mjs http://127.0.0.1:47811

ChatGPT (optional, text first): `GC_MCP_CHATGPT_ENABLED=1` adds a second STATIC client with its own persisted id (`$GC_MCP_STATE_DIR/chatgpt-client-id`).
Its redirect URIs are per connection (`https://chatgpt.com/connector/oauth/<id>`) and only known after the owner creates the
connector, so set `GC_MCP_CHATGPT_REDIRECTS` (comma-separated EXACT `https://chatgpt.com/...` URIs, anything else stops startup) in a
second step; empty = the client cannot authorize. It is a public PKCE client unless `GC_MCP_CHATGPT_SECRET_HASH` (an `scrypt1$`
verifier made like the owner hash) is set, which makes `client_secret_post` mandatory at /token and /revoke. Tokens are bound to the client
that earned them (a Claude refresh token is useless to ChatGPT and the reverse). The consent page and audit log name the client.
No dynamic registration, no CIMD, no change to the owner passphrase gate.

Write control (Phase 4, `GC_MCP_WRITES_ENABLED=1`): `send_to_session(session, text, intent)` (intent `default|follow_up|interrupt_now`) and
`respond_to_session(session, action, text?, request_id?)` and `stop_turn(session)`, implemented with the supervisor's `submit-session`, `respond-session` and session `stop`
operations (the blessed way, not tmux). The client sends only the nine approved operations in the fixed table in `gc-client.ts`; tests exclude kill, reset, close, delete, config and
forced reassignment. `stop_turn` stops the current turn the provider's way (Escape for Claude); the session keeps running with its conversation and no message is sent.
A session with an open question refuses typed text (409 `pending_interaction`): `send_to_session` then answers `sent: false, reason: "waiting_for_answer"` with the
question's `pending {request_id, kind, prompt, options}`, never "could not be confirmed", and the refusal is neither cached nor journaled, so the same message sent after the
answer is a new send. A question is answered with `respond_to_session` action `select` and one option's label (or its number) as text; an option said as the action, or named in the
text with another word, is sent as `select` with that label and the open question's `request_id`. Anything else is refused before sending, with every option spoken; free text only
works in the terminal. `dismiss` goes to core unchanged with the open `request_id` and closes the question without choosing (like Esc); a supervisor without it
(409 `invalid_interaction` or `action_unavailable`) is reported as "This Gas City cannot dismiss questions yet; use stop_turn or answer an option." An approval keeps `allow`/`deny`. `invalid_interaction` and `no_pending` refusals are reported in full as `action_not_accepted` and `nothing_pending`. Rails: tokens hold `gc:read` only unless the client asks for `gc:write` (the consent page lists the scopes); write tools carry no `readOnlyHint` and are listed only to a
`gc:write` token and are annotated `destructiveHint: true`; text <= 4000 plain characters; 20 writes/minute per OAuth client (`GC_MCP_WRITE_PER_MINUTE`) under a global cap (`GC_MCP_WRITE_GLOBAL_PER_MINUTE`, default 20, so the unset total is unchanged); `GC_MCP_DOMAIN_WRITES=0` turns off the five mail and bead tools; `GC_MCP_PROVENANCE=1` labels sent text `[via gc-mcp · <client name> · <client tag>]`; the session must exist; NO session is denied by default (gc3 is the owner's machine: `gc:write` sends to any session, `gc:read` reads any session, and a session a person is attached to is treated like any other). The lists are OPTIONAL operator settings, empty by default: `GC_MCP_WRITE_DENY_SESSIONS`, `GC_MCP_WRITE_ALLOW_SESSIONS`, `GC_MCP_READ_DENY_SESSIONS`, `GC_MCP_PEEK_ALLOW`, and `GC_MCP_WRITE_ALLOW_ATTACHED=0` to refuse attached sessions (the write lists also guard the mail recipient and the `bead_sling` target); every attempt,
sent or refused, is audited (client name and client-id tag, target, intent, length, an 80-character redacted preview, outcome); `WRITES_DISABLED` in the state dir turns writes off for the next
request while reads keep working. `confirmWrite()` in `src/writes.ts` is the single place a later second factor (TOTP/push) slots in; it allows today.

`spawn_session(template, alias?, title?, message?)` (listed like every other write tool: for a `gc:write` token whenever writes are on) is transparent with
`gc session new`: it starts what `gc session new <template>` accepts (a configured agent's template, or a pool's name, never a pool instance) with the supervisor's
`create-session` (`kind: "agent"`; options, metadata and project are never sent). Every started or still-starting answer, including a `request_id` re-check, ends
with the command that does the same, after any FYI (`Same as: gc session new lab/helper --alias builder --no-attach`, structured `cli_equivalent`). What the person said
(typed or spoken, e.g. "lab slash helper") is resolved with `agent_info`'s matcher: an exact name or a unique part of one; an ambiguous name is refused with its
candidates, never offering one this server may not read, and a protected template reached by a partial name is refused in the words that were said. The owner can withhold templates with
`GC_MCP_SPAWN_DENY` (comma list of `*` patterns, empty by default). The alias must be one Gas City accepts, and the session it would start must pass the read lists
(`GC_MCP_READ_DENY_SESSIONS`, `GC_MCP_PEEK_ALLOW`) and the write lists. A suspended city is not
refused: the session is started and the answer carries an FYI that it will not work until the city is resumed (`city_suspended: true`; `city_suspended_unknown: true`
when `GET /status` could not be read). It goes through the same rails as `send_to_session`: step-up unlock, the confirmation hook, the same write buckets
(`GC_MCP_WRITE_PER_MINUTE`, `GC_MCP_WRITE_GLOBAL_PER_MINUTE`; no separate spawn bucket), the kill switch, and one audit line (client tag, template, alias, request id,
new session id, outcome). The rule for spawn_session and later write tools: a security condition (step-up, `GC_MCP_SPAWN_DENY`, the configured-agent check, the
read and write lists) refuses; any other condition succeeds and says what the caller should know in a short FYI. Each call has a fresh
Idempotency-Key kept in the private send journal. While a spawn's outcome is unconfirmed (a lost response, a 408 or 429, a 409 `idempotency-in-flight` or a 422
`idempotency-mismatch`), the same request again within 25 minutes (a margin under the supervisor's 30 minute key lifetime) re-sends that same key, so the
supervisor answers `replayed: true` instead of starting a second session. That key cache is in memory, so a supervisor or city restart in between can forget it;
the answer says so and suggests `list_sessions`. Every re-send passes the same rails as a first send (write buckets, step-up and confirmation hook, kill switch),
so a lock after a lost response stops it. After 25 minutes it is never re-sent blindly: the answer says to check `list_sessions` first. A retry of an accepted
spawn within 60 s only re-checks it. The create is asynchronous, so the tool then reads `get-request-outcome` for at most 12 s:
`request.result.session.create` returns the session id and alias, plus (when `message` was given) a send handle from before the POST, so `wait_for_reply` gets the first
answer; `request.failed` is one sentence with its redacted error message (and `error_code` in the structured output), and is forgotten so the same request again
starts fresh; still pending returns `request_id` and a continuation `spawn_session{request_id}` that only re-checks.

`briefing` answers "how are my agents doing?" in ONE call, in two shapes of the same facts. `format: "text"` (the default, for chat clients that read the answer) keeps full
names, full titles and ids, lists every working agent with its task id and title, every open human decision with its id, asker and full question, flagged mail with its id, and ends
with the tools that expand it (`bead_show`, `mail_inbox`, `what_is_working_on`, `list_sessions`); nothing is clipped or collapsed into "N more" below 50 lines per list, and past that an
explicit count says what was left out. structuredContent always carries `decisions[]` `{id, question_full, asker, created_at, refs: {repos, prs, beads}}`, `agents[]`
`{name, session_id, state, task?}` and `mail_items[]` `{id, from, subject_full, age_s, flagged}`. With step-up on, `briefing` and `city_status` end with the caller's unlock state
("Writes are locked; say unlock and your 6-digit code before asking for a change." or "Writes unlocked, 25 minutes idle left."), and the server instructions tell the model, when
step-up is on and the token can write, to check `unlock_status` or a result's lock line before its first change and to ask for the code only if locked. `format: "voice"` is the calm spoken briefing, at most 400 characters: what needs the owner FIRST (open human
decisions described by their question, never a raw gate title, newest first, with "many look stale, the oldest is N days old" past ten; agents waiting for input; stuck work; mail from the
mayor or marked for the owner), then who is working and on what (an agent in a turn, or holding a bead, is working; "nobody is working right now" when so), then what finished (real tasks by
title, never automation), then mail only if useful (a pile of notices is "nothing flagged for you", never a count). Default briefings omit bare identifiers; when requested, pair IDs with an authoritative short title and speak them. A source the supervisor
cannot give is named in one clause, never guessed. `what_is_working_on(session?)` answers "what is steve working on?" in a sentence or two. The server sends `instructions` in the
initialize result written for a spoken assistant, and every tool's title and description is plain spoken intent ("Ask how the agents are doing", "Say something to an agent").

Every tool result carries the short text first and then its structuredContent serialized as a second text block, as the MCP spec recommends for clients that read only `content`.
A text-only chat client therefore sees the send `handle`, `continue_wait`, `reply_id`, `next_offset` and the `read_session` passages, not just the spoken summary. `latest_reply` lists
`recent_replies` (the last five answers by `reply_id`, newest first, with a short preview) and `read_more` reads any of them.

Reading is by scope only: `gc:read` reads ANY session, and nothing is protected by default. If an operator DOES configure a list and it refuses a read, the answer says why in one speakable
sentence with `{found:true, allowed:false, reason, name}` in structuredContent (`src/access.ts`): `denied_session` ("zachris gemini 2 is on the protected list, so I will not read or write it. Ask the
owner to change the list if you want that.") or `not_in_allow_list` ("... is not on the list of agents I may read. Ask the owner to add it."); it never blames "voice". `GC_MCP_READ_DENY_SESSIONS`
defaults to the write deny list; set it (even to empty) to differ for reads. The briefing hides no agent or task unless an operator protected that session.

Faithful to the Gas City API (not a lossy summary): the API's `tail` on a transcript counts compaction SEGMENTS, so the server asks for the last segment only and takes the last messages
from it (a segment can be hundreds of KB: it is read with an 8 MB cap, and anything larger is reported as "too large", never as "Gas City is down"); `wait_for_reply` polls the small
session record and reads the transcript only when something changed, at most three times per call; `latest_reply`, `read_more` and `wait_for_reply` send only the PAGE that was spoken (plus
`total_chars`, `next_offset` and a `reply_id`); `read_session` retrieves larger original passages independently of spoken length, and `read_more` is pinned to that `reply_id` so an offset never lands in a different message. Lists are read across pages and the API's
`total`, `partial` and `next_cursor` are passed through ("counted 200 of 900"; "at least 12 decisions"). Errors are told apart: not found, too large, timed out, Gas City not responding, refused.
Derived values say so (`derived`, `source`): agent state, "working", flagged mail and the finished-task filter are heuristics and the briefing's `structuredContent.derived` says how each was worked
out. Nothing names a person or a city in the code: `GC_MCP_OWNER_NAME` (optional) addresses the owner and `GC_MCP_CITY` is read from the environment or, when the supervisor runs exactly one city, from it.

Voice loop (vibe coding by voice): `GC_MCP_DEFAULT_SESSION` (for example `claude-william`) is what an omitted `session` means on EVERY tool, because nobody says session ids aloud.
A spoken name is resolved against the live session list (`src/sessions.ts`): exact match first, then a unique case-insensitive prefix, suffix or contains match
(`steve` is `crm/steve`; `crm slash steve` works); if more than one fits, the tool asks ("I found crm slash steve and crm slash bob, which one?") and sends nothing.
Read tools for the loop (all spoken text <= 280 characters, full text in structuredContent, replies redacted, links dropped and labelled untrusted): `session_state`
(working | idle | waiting for input | not running), `latest_reply`, `read_more(offset)` for the rest of a long reply, and `wait_for_reply(max_seconds <= 20, default 10)`, which polls the
transcript for candidate output after our own send (use its handle, or the legacy marker). Output never proves completion; repeat bounded checks within the agreed wait budget.
Transcript freshness: `read_session`, `peek_session` and `latest_reply` return `freshness` in
structuredContent: `stale` (an approval or question prompt is open, so the agent is waiting on
something its transcript does not show yet), `possibly_stale` (nothing is pending, but the session
was last active more than two minutes after the transcript was last written; `last_active` also
ticks on screen repaints, so this is never more than "possibly"), and the facts behind them:
`transcript_last_entry_at`, `provider_session_id` (the conversation the transcript was read under),
`pending_interaction` and `session_last_active`. `pending_unknown` means the open prompt could not be
read. A stale or possibly stale read also gets a one-sentence `freshness_hint`, appended to the text
when it fits. `wait_for_reply` already reports an open prompt as "waiting for input".
A reply that will not come is reported at once (gcw-d2qci), measured from the send: `agent_reported_error` when the transcript ends on a typed provider error
(`system_event.kind` error) and has been still for 15 s (60 s while the turn still shows running); `agent_not_running` when the session record says the process is gone (`running` false after delivery or after it was seen running, in this call or an earlier one of the same send handle, or a terminal state; a draining, creating or asleep session that is still running, or has not yet run, keeps waiting; a restart mid-turn ends a Task as not running); `no_transcript_after_send` when
the message was delivered (`last_nudge_delivered_at`) but the log has not moved for 60 s and the agent is not in a turn. A Task completes with that result,
including `agent_reported_error`: when the agent's program reports an error (`program_status` error) the Task completes with it at once and is not retried, with no settle window and no `continue_wait`;
`session_state` shows the same as an `observation` without changing the state, and reports a logged error only once it has settled (the same 15 s, or 60 s while the turn shows running), so a provider retry is not announced as a failure. An error with an empty message is reported with the turn's text, or as "the provider reported an error". A core older than `system_event` on conversation turns skips the error check only.

Chat-sized reads: `latest_reply`, `read_more` and `read_session` take `mode` (`voice`|`chat`, set by the model, never sniffed from the client) and `max_chars` (200 to 8000);
chat pages default to 3000 characters and every page keeps the untrusted framing; voice or no mode keeps each tool's default page (spoken length; `read_session` its byte budget). `send_to_session` takes `reply_words`
(5 to 500): one appended line asking the agent to answer in at most that many words, a request only. These are always on: `GC_MCP_CHAT_READS`, `GC_MCP_WAIT_DEFAULT_10S` and
`GC_MCP_REPLY_WORDS` are retired (see "Stable tool definitions" below).
Voice dialogue: a send with `reply_words` gets its final reply whole from `wait_for_reply` when it fits `reply_words`×8 characters (280 to 1200), with
"Speak this as-is", instead of a spoken page and `read_more`; a longer reply, a send without `reply_words` and interim progress keep the spoken page.
`send_to_session` takes `wait` (1 to 20 s): it sends, then waits on the new handle in the same call and answers as `wait_for_reply` does (`continue_wait`,
`turn_complete`, blockers), with the send's own result under `send`; a refused send is returned as it is. `send_to_session` takes `voice: true`: one standard
line asking for a short spoken answer (no lists, paths, code or markdown) and `reply_words` 60 unless given. `wait` and `voice` are always on (`GC_MCP_SEND_WAIT` and
`GC_MCP_VOICE_LINE` are retired); `GC_MCP_VOICE_REPLY_BUDGET` stays a switch, ON unless set to `0`, which only changes what `wait_for_reply` returns, never a definition.
Quiet long waits for a client without Tasks, both off by default: `GC_MCP_VOICE_HOLD_S` (21 to 120) lets one `wait_for_reply` be held that many seconds, and
the `continue_wait` that follows asks for the same (the tool definition never says N: it is a runtime cap, and the schema maximum is the constant 120);
`GC_MCP_VOICE_QUIET_FOLLOW=1` gives an empty wait window a directive to wait again without speaking. A Tasks-era request is never changed by either.
Anything back? `wait_for_reply` and `latest_reply` with no `session` and no `handle` answer over every open send handle in the caller's scope: per agent a
new final reply (turn ended) with a short untrusted preview and `reply_id`, still working, waiting for input, reporting an error, or nothing new, plus one
spoken summary ("helper answered; builder is still working"). Only session records are polled; a transcript is read only for an agent whose turn is
over and whose activity moved past the send. The answer carries `next_cursor` (opaque, client-held, at most 2048 characters): passing it back skips
replies already reported, the same cursor again repeats the same answer, and the server stores nothing about it. With no open handles both tools
answer exactly as before. This is always on (`GC_MCP_ANYTHING_BACK` is retired). Who counts as "you": the owner's static clients (the Claude client id and, when
enabled, the ChatGPT one) share one scope, so a send from either is news for both; every dynamically registered client is a scope of its own: it is an app approved once under an
unverified name, so two registered apps (even with the same name) never see each other's sends, and the owner's apps never see theirs.
A repeated identical send within 60 seconds from the same client is not sent twice (voice clients retry): the answer says so ("Already sent that ... Ask with
repeat to send it again"); `repeat: true` sends it again on purpose, but never resends a message whose earlier outcome is unknown. Each real send has its own
idempotency key. Follow-ups may go at any time (gcw-nlcd0): a `default` send to an agent whose turn is running goes as `follow_up` when the session supports it
(read from `GET /session/{id}`, 2 s, after the rate limit and step-up; queued for the turn's end) and the answer adds "FYI it looks busy, so this is queued
for when its current turn ends; one reply may answer both" (`requested_intent`, `queued_for_turn_end`, `reply_may_merge`): reply matching is by time, so two
queued messages answered in one turn resolve both handles to that one reply. A repeat is refused while any earlier send of the same message is in flight
or has an unknown outcome (in memory and in the durable journal). An explicit intent is never changed. A send is accepted (202) before Gas City delivers it, so send_to_session follows
`GET /request/{id}` for up to 3 s (reads 150 ms apart, at most 21) and says only what Gas City reported: "Sent to X." (`delivery: "confirmed"`), "Queued for X..." (`queued`),
"accepted ... still delivering" (`pending`: wait_for_reply reads the request once more and answers `reason: "not_delivered"` if it failed), or "delivery isn't confirmed" (`unconfirmed`:
a 404, a read error, no cursor or outcome_unknown). A request.failed that proves nothing landed (`resolve_failed`, `turn_interrupt_unsupported`, a runtime unavailable before any write) is
`sent: false, reason: "send_failed"` and the same message may be sent again; `timeout`, `internal_error` and an unknown interrupt outcome may have partly landed, so the journal
keeps them unknown and nothing resends them. respond_to_session is synchronous, except that a respond the conversation lane holds open past 20 s is answered provisionally "accepted": that case is not followed (known gap).
A confirmed send has no line saying a reply is pending or will be reported; an empty wait_for_reply window is silent and its structured continue_wait carries on. Any `gc:read` token reads any session's replies (the default session only fills in an omitted name).

Simple connect (optional, `GC_MCP_ALLOW_DCR=1`): the server accepts dynamic client registration (RFC 7591), so Claude or ChatGPT needs only the server URL, then you type the owner
passphrase: no client id, no redirect URI to copy. A registration is accepted ONLY if every redirect URI is an exact, canonical Claude callback, ChatGPT connector callback
(`https://chatgpt.com/connector/oauth/<id>` or `https://chatgpt.com/connector_platform_oauth_redirect`), a loopback `http://127.0.0.1|localhost:<port>/...` URL, or listed in
`GC_MCP_DCR_EXTRA_REDIRECTS`; anything else is `invalid_redirect_uri`. Registered clients are PUBLIC (a requested secret method is ignored, no secret is created or stored), PKCE-only.
Limits: registration rate limit 10 an hour for everyone (one shared address behind the NAT; only successful registrations count), 25 clients (the oldest never-used is pruned), unused
for 90 days = forgotten, 8 kB request cap, names sanitised. The consent page shows the name as UNVERIFIED, the redirect host in bold, first time or known, read-only or READ AND WRITE.
`REVOKE_ALL` also removes every registered client. `GC_MCP_DCR_OPEN_REDIRECTS=1` (UNSAFE, off) lets any https redirect register; registered clients are then read-only. The static Claude and
ChatGPT clients remain as a fallback.

MCP tasks (2026-07-28 clients that declare `io.modelcontextprotocol/tasks` in a request's `_meta`, such as claude.ai): `wait_for_reply` with
a handle answers with a task when one short look does not already hold the final answer. `send_to_session` always answers at once with the
send itself, never a task (gcw-nlcd0: a task held the send open until the reply arrived, which blocked follow-ups). `tasks/get` follows the reply with wait_for_reply's own logic and completes with the turn's final message;
`tasks/cancel` stops following it and never interrupts the agent; `tasks/update` is refused (no task asks for input). Every gate and step-up
decide before a task exists, and every other client gets exactly the old answers. Tasks belong to the OAuth grant, last 25 hours and are
kept in `<state dir>/tasks.json` (private, like reply state). `task_status` reports them to any client after it stops tracking one.

Patient replies (gcw-i4rq1): an agent's reply can take minutes, and a client without Tasks has nothing to carry the wait. So `send_to_session`'s `wait` is only a quick look
(at most 5 s used, so a send confirms within seconds), and every `wait_for_reply` result that is not final carries `keep_following` (`silent`, `until: turn_complete`, `budget_s: 300`
and an instruction) next to `continue_wait`: the model calls `continue_wait` again at once, says nothing, never says "timed out", and stops at the turn's final message, a blocker, an error
or 300 s after the send. `continue_wait` from a send waits as long as the send's `wait` asked (up to 20 s). A Tasks client gets a task from the first `wait_for_reply` that has no final
answer, and `tasks/get` completes it whenever the reply lands.
Every `tools/call` audit line records, as metadata only, `era` (`modern` = the 2026-07-28 `_meta` envelope, `legacy`), `protocol`, `tasks_declared`, `client_name`, `client_version` and
the declared `extensions` ids, never arguments or content: read it to see whether a real client declared Tasks.

Env uses `GC_MCP_*` names on purpose: agent sessions export `GC_CITY` as a path.
Security model, residual risks, hostname decision and phone setup: `docs/runbook.md`. Samples: `docs/oauth-demo.txt`, `docs/discovery-e2e.txt` (path-prefixed OAuth discovery through a real nginx),
`docs/recorded-run.txt` (scrubbed).

### Stable tool definitions: allow once, re-allow only when told
Clients ask "allow this tool?", and Claude is reported to reset an "Always allow" when a tool's description or argument descriptions change. So the 16 tools of the voice
loop are frozen: `briefing`, `session_state`, `what_is_working_on`, `latest_reply`, `read_more`, `wait_for_reply`, `whos_next`, `catch_up`, `send_to_session`,
`respond_to_session`, `stop_turn`, `unlock`, `lock_now`, `unlock_status`, `list_external_sessions` and `peek_external_session`. Each definition (name, title, description,
arguments with their descriptions, annotations) is a constant that reads no setting: a server flag, a duration, a redeploy or the protocol era (2025-11-25 or 2026-07-28)
never changes it, and the same list is served to every client (the MCP spec says a tool list must not vary per connection; presence may vary by the token's scope and by
which features are switched on). Nothing checks a client name. A release that does change one of them says `re-allow: <tool>@<digest>` in the re-allow log in `docs/runbook.md`,
and `test/frozen-tools.test.ts` fails until it does. Every tool states `readOnlyHint`, `destructiveHint` and `openWorldHint`; writes say `readOnlyHint: false`.
Seven switches that changed a definition when set to `0` are retired and always on: `GC_MCP_CHAT_READS`, `GC_MCP_WAIT_DEFAULT_10S`, `GC_MCP_REPLY_WORDS`, `GC_MCP_ANYTHING_BACK`,
`GC_MCP_SEND_WAIT`, `GC_MCP_VOICE_LINE` and `GC_MCP_MAIL_NOTIFY`. Set to `1` they log `is retired and always on; remove it` and start; set to `0` (or anything else) the service
refuses to start and names every one it found, so check the env file for those names before deploying. Details and per-client advice: `docs/runbook.md`, "Client permissions".

### Honest `whats_new` (`GC_MCP_WHATS_NEW_FULL`, off by default)
With `GC_MCP_WHATS_NEW_FULL=1`, `whats_new` counts the whole window (at most 10,000 events or 5 seconds) and never speaks the API's total; past the cap it says how far back it counted. Routine order and wisp events are one count, and each failing order is named with its count and reason; an order whose latest finished run succeeded after its last failure is left out. Unset, `whats_new` is unchanged. Details: `docs/runbook.md`.

### What did I miss? `catch_up` (`GC_MCP_CATCH_UP`, off by default)
With `GC_MCP_CATCH_UP=1`, `catch_up` answers "what did I miss", "how's it going" and "anything new" with a recap of what changed since the person last caught up, remembered per owner across their apps (the owner's static Claude and ChatGPT client ids share one bookmark; any other client id has its own). Four sections, always in this order, each from dated sources only: **needs you** (agents waiting for input, unseen notices, human decisions and unread mail dated inside the window; older ones are counts), **broken** (failing orders grouped with count and reason, minus any whose newest finished run succeeded after the last failure; agents that are stuck or reporting an error now), **landed** (task, bug, feature and epic beads closed in the window, never wisps or chores; "closed, PR N" when the bead carries one, and never "merged" or "live", because no deploy fact exists) and **moving** (running agents with dated assistant turns in the window, with the first line of the newest one).

`format: voice` gives a headline that is never cut, up to three items round-robin over the sections, the untrusted mark once before the first agent-written text, and "Want more? N more", within 400 characters. The default text format lists every item with its id and ISO time. `structuredContent` is identical for both. `page` (from the result) gives the next three items, `since` (like `2h`, from 1 minute to 7 days) sets the window, and `repeat` says the last recap again.

An answer never moves the bookmark when it is built. It leaves a pending window, which commits when a later tool result from the same owner proves the answer was heard (any later successful tool except `catch_up`, or a `catch_up` call with `page`) or, failing that, ten minutes later, recorded as unconfirmed; the next answer then opens with "Earlier recap may be unheard; say repeat." Everything is read up to a watermark taken first, so what arrives mid-answer belongs to the next recap. A leg that cannot be read (the event head, order failures, closed work, the sessions, decisions or mail) is named in the answer and nothing is left pending, so the same stretch is covered next time; a transcript that cannot be read leaves that one agent "not checked". Closed work is the only read that can overflow (8 seconds or 30 pages); what it did not reach is kept as a gap and read, as "earlier closed work", with the next answer.

Honest limits: delivery evidence is per owner, not per conversation, so a background call from the owner's other app can confirm an answer that was never heard; a repeat is the remedy. The page token is digits and dots only, because anything longer and mixed would be redacted on its way out as if it were a secret. The API lists events newest first and cannot start below a seq, so reading a gap pages past the newer events first. Off, tool results, the tool list and the instructions are byte-identical to before. Details and recovery: `docs/runbook.md`.

### Notice pacing (`GC_MCP_NOTICE_PACING`, `one` by default once `GC_MCP_ATTENTION_NOTICES=1`)
With attention notices on, other agents' updates reach a voice client one at a time, by name, at a closing point. The answer the person asked for is the first block of a result and is never touched; after it comes a short note (`Updates waiting, not part of this answer: devops and mayor. ...`) and `structuredContent.updates_waiting` (names, kinds, counts, no agent text). The content comes only when the person asks, one item per request, through `whos_next` (or by reading that agent). Nothing is marked seen by being mentioned, a blocked agent is named right after the current answer, and an update that was mentioned and then went away is reported once as `no_longer_waiting`. `GC_MCP_NOTICE_PACING=inline` restores the earlier behaviour exactly (an `Attention:` block first); `all` is not built and refuses to start. The ledger of what was mentioned is in memory: a restart mentions undelivered updates once more, never skips them. See `docs/runbook.md` for the full rules.

### Where will catch up start? `catch_up_status` (listed with `GC_MCP_CATCH_UP`)
A read-only tool for "how far back will you go" and "when did I last catch up". It says where `catch_up` would start now and why (from your last recap; from when you stepped away; first use, 12 hours; the 7-day limit), how long ago that is, what it would not cover, and whether the last recap still waits for confirmation: "Catch up would start from when you stepped away, 3 hours ago, so it includes the recap you got 4 minutes ago. After another question, or in 6 minutes, it starts from that recap instead." At recap level 2 or more it also names the agents you have heard, newest first ("You've heard devops up to 3 hours ago": the date of the newest words you were shown in full, not the time you heard them). Agents you may not read are neither named nor counted. It changes nothing (no bookmark, mark, notice or absence), and the start comes from the same function `catch_up` uses. Structured: `starts_at`, `source`, `committed_at`, `last_recap`, `pending`, `not_covered`, `capped`, `recap_level`, `degraded`, `agents`.

### Recap level (`GC_MCP_RECAP_LEVEL`, 0 by default) and the removed recap agent
`GC_MCP_RECAP_LEVEL` is 0 to 3 (anything else refuses to start; the start-up log says `recap level N`). At 0, `catch_up` results are what they always were. At 1 (recap S1), with `GC_MCP_CATCH_UP=1`: **needs you** lists only what the person must act on, a question or a permission an agent is waiting on (each with the `request_id` that answers it through `respond_to_session`, and its prompt and options, read from that session's own `/pending` because the city-wide one carries only ids and a kind; a session that is not in the session list, or that the caller may not read, is never read and is listed by id, unconfirmed) and an open human decision; answered notices and mail are never in it, and unread mail is a count beside the headline (`N unread mail`, also `needs_you.unread_mail`; left out when mail could not be read). A question a notice reported but `/pending` no longer shows is dropped; if `/pending` (or a session's own) cannot be read the item is kept and marked `unconfirmed` ("may need your permission", "may have a question"), and with `/pending` unreadable or partial the headline says it could not read who is waiting, never "nothing new needs you". Only the kinds `question` and `approval` are labelled; any other kind is "waiting for input", with no claim about permission. A **closed session's notices are retired** once, in the notice store, so `briefing`, `whos_next` and `catch_up` agree: only on positive evidence (the session's own read says closed or answers 404 with code `session-not-found`, or the session list or a closed-state read NAMES it closed, however partial that list is), never from absence in a partial list, a failed read, or another 404 (`city-not-found` also answers 404 while the city is restarting); the next level 1 `catch_up` by a caller who could have seen the notice reports how many as `notices_expired` (and says so in a note), including those the refresher retired earlier. At **2** (recap S2), `catch_up` starts the window where the person's newest absence began (a gap of 30 minutes or more between two of their tool calls, a task poll included) when that is later than the bookmark; a bookmark older than 12 hours with no absence on record starts 12 hours back; an absence that begins less than 30 minutes after the bookmark keeps the bookmark (and its seq). It reads by time, is capped at 7 days, and says what it covers and what it does not: `covers` (`complete: false` when any read failed or was cut), `not_covered` (every stretch left out: earlier absences, the time between the bookmark and the first call ever recorded, what lies past the week cap; spoken as one short sentence, each one in the text format) and `cut`; `since` ignores all of it, and a `repeat` says the same as the answer it repeats (after a restart it says it cannot tell what was left out). It needs `GC_MCP_CATCH_UP=1`; the marks are recorded at level 2 or more even when it is off (the start-up log says so). The marks live in `recap-marks.json`: one record per owner scope (the owner's static Claude and ChatGPT clients share one, any other client id has its own) with the last call, the last four absences (older ones merged into one range), when the scope was first seen, and up to 100 agents the person last heard (a session id and a time each: no names, no text, no arguments), at most 32 records, a few hundred KB at most. An agent counts as heard only over words shown in full. A corrupt or wrongly permissioned file turns the marks off (the file is left untouched, one log line, answers use the bookmark window and say "I couldn't read when you were last here"); a failed save keeps them in memory and logs once. Deleting the file is safe: the window then falls back to the bookmark rule and the marks start again. An older binary ignores the file. At **3** (recap S3; needs `GC_MCP_CATCH_UP=1`; the window is level 2's), `catch_up` answers as facts by category, in the agents' own words, as `shape: 2` in the structured result. Speaking order: a coverage line (one form for every source: "Covers since you left, Fri 27 Dec 17:45 UTC, 2 days ago."), needs you (questions and permissions with the prompt, human decisions), what broke (new, then orders it could not judge), landed work, agents, one "still failing from before" line, and last what it could not read and what it does not cover. There is no counts headline and no offer of more. **Broke:** a failing order is `new`, `ongoing` (a failure is on record in the 48 hours before the window and no success after it; `failing_since`, `since_at_least`, `reason_changed`) or `unknown` (the lookback failed, was cut or hit its 5,000-event cap, so the order cannot be called new: "failed N times; I couldn't check whether that is new"); a history that cannot be read (or was not asked for, past 12 orders) keeps the events verdict with `history_checked: false`, is named in `unavailable` ("the run history of failed orders"), makes the answer not `complete`, and is said for those orders ("I couldn't check whether a later success was recorded for ..."). Only the first 12 failing orders are asked about their history: the rest are `broke.unchecked` (neither new nor ongoing; "N more orders failed; I didn't check whether they recovered", named as far as they fit) and the answer is not `complete`. The history is read up to each order's first failure in the window, so an order that recovered and broke again is new, and without a success on record `failing_since` is always `since_at_least`, never earlier than the oldest run really read. With a read deny or allow list set, a close reason (and `landed.extra`) is given only when some copy of the close names a closer who may be read; a denied creator or worker session makes the bead disappear like a denied assignee. A partial or truncated session list is named too ("all of the agents") and `agents_quiet` is left out. `since` ignores the heard marks. Text carries the untrusted mark once; the voice and the text always fit their limits (names as many as fit and counts the rest: "and 12 more"), and a `c2` page carries a tie-breaker so beads closed in the same millisecond are never skipped. **Landed:** one entry per closed bead: `worker` only when the closing actor is a session of this city, `assignee`, `filed_by` (labelled, never the worker), what the bead records (`outcome`, `commit`, `branch`, `verification`, `pr` from `gc.*` keys, else `pr_number`), and the close reason, the agent's own words, redacted, clipped to 400 characters and untrusted; the bead's owner address is never read and "merged" or "live" is never said. `GC_MCP_RECAP_LANDED_KEYS` (a comma list of at most 8 metadata keys, validated at start-up, unset by default) adds those values to `landed.extra`. **Agents:** every session that is not closed and was active after its own window began (its heard mark, else the recap window), asleep ones included, at most 8 read; their turns in that window, newest first, whole, at most 3,000 characters each and 16,384 bytes in all, `more` pointing at `read_session` when something was cut. `agents_quiet` is only emitted when the session list was read in full. **Limits:** voice at most 2,000 characters (the never-cut lines are reserved first; prompts shorten before any item is dropped; each agent gets an equal share of what is left, at least 120 and at most 600 characters, cut at a sentence; landed work older than a day is a count per day, "say older"); text and structured each at most 24 KB in UTF-8 bytes, and what gave way is named (`size_cut`, `landed.not_listed`); a `c2` page (by time, downwards) reaches the rest, and a `c1` token is refused at this level. **Heard once:** a reply the recap said whole is marked seen when that recap commits confirmed (a later tool result); a timer commit and levels 0 to 2 mark nothing; the ids are kept in memory, so a restart can cost one repeat. Nothing of a read-denied agent is named, counted or quoted. Level 4 no longer exists and refuses to start.

### Recap before the reply (`GC_MCP_RECAP_BEFORE_REPLY`, off by default)
With `GC_MCP_RECAP_BEFORE_REPLY=1` at recap level 2 or more, a reply from `latest_reply`, `read_more` or `wait_for_reply` that comes 2 hours or more after the person last heard that agent carries `earlier_unheard` in its structured result: the agent's own earlier words the person never heard (after the later of the heard mark and the last confirmed recap, and before the reply's own turn). The server instructions add one line asking the assistant for one sentence on it, before the reply and never instead of it. Nothing else changes: the reply and its text are as they were, and with the switch off, or when nothing was unheard, results are byte-identical. See docs/runbook.md for the limits.

`GC_MCP_RECAP_AGENT` and the tool `ask_for_recap` (and "Want <agent> to dig deeper?") are **removed**: a host that still sets the variable logs `GC_MCP_RECAP_AGENT is removed and ignored; remove it` and starts normally. To ask an agent for more, the person's own words go to it with `send_to_session` and `wait_for_reply`. On every host (level 0 included), `whats_new`'s description now says it counts raw events by type and is not a recap (use `catch_up`, or `briefing` without it), and the routing lines in the server instructions send "what's new" (with or without a time) to `catch_up`, or to `briefing` when `catch_up` is not listed. `whats_new` is not a frozen tool; Claude may reset its "Always allow" once.

### One send and one wait for city and external agents (`GC_MCP_EXTERNAL_UNIFIED`, off by default)
With `GC_MCP_EXTERNAL_UNIFIED=1` (needs `GC_MCP_EXTERNAL_TMUX_SOCKETS`, so also step-up), the person says an agent's name as they always do: `send_to_session` types into one of their external tmux
agents and answers with a handle, and `wait_for_reply` on it says when the agent is done and returns what it printed, paged through `peek_external_session`; only the detection differs underneath
(the agent program's own state file when `GC_MCP_EXTERNAL_PROVIDER_STATE_DIRS` names where it is, else a terminal that stopped changing for `GC_MCP_EXTERNAL_SETTLE_MS`, 6000 by default, which is
labelled as a guess and never as completion). Everything is gated by the unlock, audited, and a wait never keeps the unlock alive. Off (the default), nothing changes, byte for byte; on or off, no tool
definition changes and nothing needs re-allowing. See `docs/runbook.md`, "Unified send and wait".

Long replies from Claude Code panes: Claude Code draws on tmux's alternate screen, which keeps no scrollback, so the terminal can only give what is on screen. With `GC_MCP_EXTERNAL_REPLY_SOURCE=transcript`
(needs `GC_MCP_EXTERNAL_UNIFIED=1` and `GC_MCP_EXTERNAL_PROVIDER_STATE_DIRS`; default `terminal`, byte for byte as before) a finished turn's reply is read from Claude's own transcript for exactly that
pane's session, text blocks only (no thinking, no tool input or output), and a plain `peek_external_session` of such a pane also offers its last finished reply. Any failure falls back to the terminal
and says why (`reply_source`, `reply_source_fallback`). No tool definition changes.

### Skills catalog (`GC_MCP_CATALOG`, on by default)

`list_skills(agent?)` answers "which skills exist?" and "which skills does builder get?": a spoken count naming a few, and in structuredContent
every row as the city resolves it (`name`, `description`, `origin`, `scope` of `city`, `rig:<rig>` or `agent:<qualified name>`, `agents` that
receive it) with the catalog's `total`, `partial` and `partial_errors`. `read_skill(name, scope?, file?)` reads a skill's SKILL.md, or another
file of its directory, as untrusted text: redacted, labelled, with `files`, `truncated` (the file is longer than 64 KiB and only its start is
read) and `files_truncated`. Voice (the default) gives spoken pages of the cleaned text; `mode: "chat"` and `max_chars` give pages of the text as
written after secret redaction, markdown kept, that join back to it exactly. Each page carries `continue_read` (the next `offset` plus a
`content_id`, so a file that changed between pages is said, never spliced). A name in several scopes is answered with the list of its scopes; a
missing skill or file, a file that is not text and a path outside the skill each get their own sentence. `agent_info(name)` answers "tell me about
builder": description, provider and model, state, the work it holds (by title), its skills and `prompt_template`; `skills_partial` says a
skill catalog it draws from could not be read, and then the answer says its skill list may be incomplete, never that it has none. Agent names resolve like session
names (exact, then a unique part); a protected agent is never offered as a candidate (`hidden_candidates` counts them). The read lists apply to
agents as to sessions, matched against the qualified name and pool (from `GET /agents`; with a deny list set, an agent missing from an incomplete
agent list counts as protected) and, in `agent_info`, also the session name the record carries and, with a deny list set, the names of the agent's
sessions from `GET /sessions` (its alias lives there; an incomplete session list refuses): a protected agent
is refused, its private skills are refused, and in `list_skills` its name, private skills and any partial error naming it are left out and counted
(`hidden_agents`, `hidden_skills`, `hidden_partial_errors`), never silently. With a read list set, `read_skill` without `scope` picks the row from the
catalog first (the city row, else the only readable row): a name only a protected agent has gets the same answer as a name that does not exist, and
its files are never read or confirmed; a response without a scope is not read, and is said as such (`scope_unknown`). `rig:<rig>` skills are not an agent's and stay visible even when
every agent of that rig is protected. A `content_id` also covers the page mode and size, so a continuation in another mode is refused, not spliced.
`read_skill` always takes `mode` and `max_chars`. `GC_MCP_CATALOG=0` lists none of the three, so tools/list is exactly as before. `gc_api_read` does not admit the skills routes: these
three tools are their interface.

### Tool manifest: every answer says how to do it with gc (gcw-uut2h.1)

`src/tool-manifest.ts` is one checked-in table with an entry for every registered tool: `cli` (the `gc` command that does the same, as a template, or `null` with a
one-line `reason` when no gc command does), and `api` (the OpenAPI operationIds the tool calls). `test/tool-manifest.test.ts` registers every tool with every
switch on (writes, step-up, shell, external tmux) and fails when a tool has no entry, when an entry names a tool that does not exist, or when an `api`
operationId is not in `internal/api/openapi.json`. **Rule: a new or renamed tool, or a renamed API operation, changes the manifest in the same PR.**

A tool with a `cli` answers with it: one short clause appended to the text (`Same as: gc mail send gas-city-wbern/architect -s <subject>`) and the same string in
`structured.cli_equivalent`. A refusal or failure carries neither, and a tool whose `cli` is `null` answers exactly as before. In a template, `{arg}` is the tool's own
argument of that name, `<word>` stays as written, and `[ ... ]` is kept only when every `{arg}` in it was given. Values are redacted, then single-quoted unless plainly safe, and a
value that is over 120 characters or has a control character is shown as `<arg>` instead. Mail subjects and bodies and the text sent to a session are never rendered: they are `<subject>`, `<body>` and `<message>`.
A flag the tool was asked for is shown (`--notify` when `notify` is true, `--dedup <key>` when `dedup` is given, never the key); one not asked for is left out. Only the template's own spacing is
normalised: a value keeps its spaces inside its quotes.
A spoken answer keeps its cap (`SPOKEN_MAX`): when the clause would not fit, it is left out of the spoken text and stays in `structured.cli_equivalent`. The manifest adds
answer content only: tool names, arguments and tools/list are unchanged.

### Transparent reads (audit Batch 2)

`gc_api_list_operations` discovers the supported city GET operations by subject,
with path/query parameter schemas and paged catalogue output. `gc_api_read` calls
one operation by its OpenAPI id. It accepts only declared parameters, supports
repeated query values, and optionally selects top-level response fields. No raw
URL, configuration, patches, provider settings, external messages or streams are
exposed. The generated catalogue imports the generated `operations` type; run
`node scripts/gen-read-catalog.mjs` after updating the OpenAPI specification.
Contract tests reject drift.

Read data is labelled untrusted and redacted before paging. Each structured
result is at most 4096 UTF-8 JSON bytes. Join `page` fragments until `done` to
reconstruct the response. The outer `next_cursor` continues a fragment; the
response's own `next_cursor` continues an API list via `query.cursor`. API cursors
are held server-side and represented by client/operation-bound handles so
credential redaction cannot destroy them. Both kinds expire after five minutes,
are bounded in memory, and disappear on restart. Upstream totals and partial
flags remain data, without inferred summaries. With optional session read lists
configured, raw reads fail closed; use the session-aware spoken tools instead.

`docs/recorded-batch2.txt` records actual loopback supervisor reads on clodcod;
it does not claim that this source has been deployed.


### Mail and work actions (audit Batch 3)

The read catalogue includes mail bodies and threads, bead lists, dependencies and
work graphs, convoys, order details/history and run details/steps. Discover the
matching read by subject, then pass its declared parameters. These reads do not
mark mail as read.

With writes enabled and `gc:write` granted, `mail_send`, `mail_reply` and
`mail_mark_read` operate on mail; sends and replies identify the sender as
`human`. `mail_send` takes `notify` and `dedup`, and `mail_reply` takes `notify`:
Gas City's own options (`gc mail send --notify`/`--dedup`), passed to the API as
they are. `notify: true` asks for a recipient turn about the message at the end
of its current turn, waking it if asleep and never interrupting it; `dedup` skips
a repeat while an earlier unarchived message with that key sits in the mailbox.
The result says whether the recipient was notified, or that the send was
skipped. `GC_MCP_MAIL_NOTIFY` is retired: `notify` and `dedup` are always there. `bead_create` requires a named rig. `bead_sling` routes an existing bead
to a named target in a named rig, optionally using a formula. Creation and routing
are separate calls, so a failed route leaves the created bead visible. No force,
reassign, close, archive, delete, configuration or lifecycle action is exposed.
The optional session deny/allow lists also guard who these actions reach (deny
wins): the mail recipient and the `bead_sling` target.

All five actions enter `WriteGate.run`, share its rate limit and kill switch,
validate strict input schemas, audit attempts without mail/task bodies, and call
the existing confirmation hook. Bodies are capped at 8000 UTF-8 bytes and text
fields at 4000 characters. Responses contain short acknowledgements and selected
identifiers. Simultaneous identical calls share one attempt; an identical retry
within 60 seconds returns the cached result. A lost response is reported as
`outcome_unknown` and cached too. Verify state before repeating: this in-memory
protection does not survive server restart or the replay window, and the API does
not offer durable idempotency for every action. No production mutations were used
in author validation; live deployment and verification remain with crm/steve.

Session-name resolution requires a complete list. If the supervisor reports
partial data, an unread next page, or a total larger than the fetched rows,
spoken session reads and submit/respond return `incomplete_sessions`. A visible
unique name is insufficient: an unseen session may have the same name.
The HTTP regressions cover two DCR clients with the same display name through
PKCE, OAuth and MCP, including cursor and send-marker isolation.

### Operational orientation (overnight Batch A)

Initialization carries compact first-contact operating rules. `city_guide`
provides bounded deeper guidance for overview, roles, work, communication,
operations and capabilities. The trusted curated rules have a version and
public source-file SHA-256 provenance from the core boot/claim/mail/dispatch
standards and this connector contract. Run `npm run gen:guide` after reviewing
guidance against a changed source; drift tests require matching provenance.
Runtime tools never open those files or arbitrary paths, and never project raw
private prompts, environment variables or credentials.

Roles can read the installed agent directory and optionally resolve one name.
Only names, reported pool membership, running/state and explicit unknown-purpose
markers are projected. Names do not establish role powers or persistence.
Incomplete directory reads do not authorize a guessed match. Capabilities can
probe one named/default session and its turn endpoint; missing installed routes
and missing completion signals stay explicit. When the turn route is present,
capabilities report its source, observation and declared start/end/link/lossless
axes; unknown values stay unknown. Recorded turn ends, even with an exact or
correlated delivery link, do not establish accepted-task completion. Curated standards and untrusted
runtime observations are separate fields, with observation time and a bounded
4096-byte structured response. No write is added or gated by a new approval.

Mail stored, submit accepted, receipt, execution, reply and completed work are
separate claims. First-contact guidance forbids inferring completion from active
state, unchanged text or absent status. The owner can request a longer check-back
budget across bounded calls without a repeated permission question; timing out
never authorizes resending the original message.

Send acknowledgements include a connection-bound `handle`. Pass it alone to
`wait_for_reply` to retain that send's target and timestamp boundary even after
another send. Unknown/other-client handles fail closed; old `marker`/`since`
clients remain supported. After receiving a candidate, pass its `reply_id` as
`after_reply_id` on the next wait to suppress that unchanged candidate and wait
boundedly for different output. Keep arguments unchanged when retrying a lost
response: reading never consumes or advances a server-side acknowledgement.
A pending window returns exact `continue_wait.arguments`; callers can use them
without asking the user again until the original total deadline. A continuity
gap, reported blocker, cancellation or access denial stops automatic waiting.
Use the returned arguments as a read-only check in a scheduled task when the
host supports connected-app scheduling and uses the original authenticated
principal. Save the arguments in the task prompt so the check does not depend
on voice chat context. A scheduled check reports a reply candidate, a blocker,
or that the reply is still pending. Confirm task creation through the host.
Scheduling and notification delivery belong to the host client.

A single deadline starts before session lookup and is carried through every
lookup page, status read, transcript read and sleep. Each transport read aborts
at its remaining budget; `waited_ms` includes lookup. No background read races
continue after a timeout.
The polled session record decides what a candidate is. While the agent's turn
is still running, its text is interim progress (often the first block before
tool calls): it is never returned as the answer and never pinned. At the
deadline it comes back marked `interim: true, turn_complete: false` with the
same `continue_wait` boundary. Once the turn has ended, the LAST message after
the boundary is the answer, marked `turn_complete: true`. While the turn runs, one
transcript read is held back so that the final answer can be read when the turn ends.
Only a final answer is pinned to a handle. A handle-only retry returns it, or
`reply_candidate_unavailable` if it was removed. It never silently substitutes a
later segment's output. `after_reply_id` selects the final answer after that
fingerprint. If the record gives no turn signal (`turn_state: "unknown"`), the
earlier rule applies: the handle pins the first candidate and `after_reply_id`
selects the next one. If compaction or editing
removes the fingerprint, `reply_cursor_unavailable` reports unknown continuity;
check the latest output before explicitly resetting the cursor. This is not a
causal completion signal or a guarantee of history beyond the available segment.

Production startup stores bounded handle metadata in `reply-state.json` inside
`GC_MCP_STATE_DIR` (maximum 500 handles, 24-hour logical expiry). The atomic,
owner-private file contains only client/session IDs, send boundaries, expiry,
first-candidate fingerprints and local cancellation state; it contains no
request/reply bodies or credentials.
Handles and candidate pins survive restart. Expiry, eviction or unavailable
history remain explicit and never authorize resending. Corrupt/incompatible or
nonprivate state refuses startup (a LOAD still fails closed). A failed SAVE does not:
the handle stays in memory, the last good file stays on disk, and the next save that
works catches the disk up, with no restart. While it is memory-only, results say
`handle_persistence: "process_memory"` and `reply_tracking: { saved: false, reason }`
(for example "the disk is full"), the server logs one `reply state is memory-only` line
and, on recovery, one `reply state is saved again` line. A restart while memory-only
loses the handles made meanwhile and may bring back ones removed meanwhile (bounded by
their expiry); neither ever causes a send. `handle_persistence` otherwise distinguishes
private-file from memory-only embedding/testing.

Production startup also uses private `send-journal.json` for **session submit and
respond only**. Before POST it saves the OAuth-principal-bound intent digest,
original handle/key/target/boundary and expiry. A restart retry inside the
configured replay window (default 60 seconds, including its boundary) replays a
known acceptance or reports an unresolved outcome; it never blindly reposts a
pending attempt. An alias or default moving to another session does not retarget
that retry. At 200 unexpired entries new submits refuse rather than evict live
guards. A journal save that fails BEFORE the POST refuses the send (`reason:
"state_unsaved"`, "Nothing was sent: I couldn't save the send record because the disk is
full"): the journal is the only cross-restart resend guard, so it is never degraded to
memory. The next call after the fault clears works, with no restart. A journal save that
fails AFTER the POST never replaces the real outcome: the result carries
`journal_unsaved: true`, and a restart answers the same send "outcome unknown, not
resent". A whole state directory that is full or unwritable therefore refuses sends with
the reason; reply state failing alone (its own file) leaves sends working in memory. These files have one server-process owner and contain no raw messages.

This is bounded replay protection, **not indefinite or global exactly-once
execution**. Expiry permits a fresh attempt; check results before sending again.
Different explicit intents remain distinct. Memory-only embedding and the five
domain writes retain process-local resend caches.

`wait_for_reply(handle, cancel_wait:true)` cancels only that handle's tracking
interest. It sends no supervisor mutation, aborts pending lookup/status/transcript
reads, and stops further polling. Other handles and the agent's work continue
independently. The cancellation flag persists until the handle's original expiry;
reads and cancellation do not renew TTL. Repeated waits stay cancelled, including
after restart. Use `latest_reply` / `read_more` to inspect later output without
resending the original command. At most 16 concurrent wait subscriptions per
handle are allowed and subscriptions are released when a call ends.
`read_more(reply_id, offset)` continues that selected reply anywhere in the
available segment, even when newer replies exist. Without `reply_id` it retains
the legacy newest-reply default. Missing/edited/compacted selected replies return
`reply_unavailable`; offsets are never applied to another reply, and missing
history is never reported as the end of a reply.
Transcript output is a **temporal candidate**, not causal attribution or task
completion: `complete:false`, `completion:not_proven`, and `reply_available`
are explicit. Active/idle state and unchanged text never prove completion.
Concurrent identical sends share one backend attempt; an unconfirmed attempt is
cached for the configured replay window (default 60 seconds) to avoid retrying an
uncertain side effect. Outside that window, check before sending again.
The first-contact guide names that limitation explicitly.

### Verified role standards snapshots

`GC_MCP_GUIDE_PROFILE=gc3-2026-11-22` explicitly enables the included standards
snapshot for clodcod's `gc2` city. It is off by default; an unknown profile or a
wrong host/city stops startup. No write authority is added or restricted.
`city_guide` roles then returns a verified default-role purpose and bounded
standards for matched configured identities: CRM developer, CRM architecture,
infra operations, CRM code-review pool and the registered implementation profile. A familiar name alone is insufficient;
configuration-derived identity and expected pool/pack metadata must match. A pool
query describes the configured target without choosing a member for a send.

The trusted curated `role_contract` is separate from untrusted observations.
It includes immutable tracked-source revisions/digests, installed-template digest,
verification time, host/city and the precise verification scope. Three installed
named-agent templates differ from their tracked source: only selected clauses
verified in both are summarized, explicitly not the full effective instructions.
The reviewer template matched exactly. Current assignment, later human authority,
private additions and lifecycle policy are not inferred from a default contract.

The author/operator verifies this snapshot with fixed declared inputs only:

    npm run gen:role-contracts -- --infra-root <existing-infra-task-tree> --city-root <city>
    npm run gen:role-contracts -- --infra-root <existing-infra-task-tree> --city-root <city> --check

The verifier reads only selected public fields from `gc config explain`, checks
complete installed agent identities and verifies curated clauses against known
tracked/installed templates. It emits summaries and hashes, never raw prompts,
verification anchors, environment fields or private additions. Recheck immediately
before deploying an enabled profile; drift requires review and regeneration.
The runtime reads only the compiled snapshot and public agent directory, with no
local prompt/config file access. Add new contracts through the same verified,
reviewed path; unmatched identities remain explicitly unknown.

With the profile enabled, `city_guide` roles without a name first returns a
bounded catalogue of verified role purposes and configured targets, so names need
not be known beforehand. Query one target to read its standards/provenance. Only
contracts matching currently observed allowed identities enter that catalogue.


### Connection identity and installed city policy

With the matching verified deployment profile, `city_guide` distinguishes the
operator label GC3, connector host clodcod, and shared API city name gc2.
The name gc2 alone does not identify the Mac or GC3. Without a matching profile,
connection identity and installed policy stay unverified.

The work topic separates core mechanics from the city-policy snapshot. Optional
`repository` and `review_context` select committed review-lane ownership; unknown
pairs have no guessed fallback. Code and UX reviews keep distinct owning orders.
Current holds, runtime admission and concrete claim/publication still need fresh
reads; a policy owner is not evidence that work was claimed or merged.

City implementation guidance names the configured `worker-level-sling.py`
selector and preserves level/provider and capacity-refusal constraints. The core
`bead_sling` transport does not run that external selector. Source/installed
selector or routing drift is explicit; this snapshot does not teach unverified
provider defaults. No raw config, prompts or secrets enter runtime guidance, and
runtime code never opens these author-side files.

Author verification uses Python 3.11+ and fixed public source inputs:

```
python3 scripts/gen-city-policy.py --infra-root /path/to/gas-city-infra --city-root /path/to/city --check
```

The generated snapshot records immutable per-file revisions/digests and verified
curated clauses. Drift requires review before regeneration. The live operator
checks are separate from a model/phone evaluation, which remains not run.

Wait transcript reads use conversation text, not structured tool/metadata blocks.
Within one wait call, when the installed API supplies unique entry IDs, later
reads use a fixed `after` anchor before the earliest relevant output (retaining
one preceding entry). The anchor never advances while polling, so mutable tail
text and all candidate successors are re-read. No cursor or text is shared
between calls/clients; retries begin with a fresh snapshot. Missing IDs retain
legacy snapshot reads. Cursor invalidation or an inconsistent cursor response
reports unknown continuity without falling back to a newer reply. The first
snapshot still reads one compaction segment, not a bounded number of messages;
the existing byte cap, three-read ceiling, total wait deadline and cancellation
remain in force. This reduces repeated transfer, not core parsing cost or
provider history loss; it does not establish lossless reply correlation.

Session observations distinguish an active/running registry record from observed
activity. With no activity/turn/program report, state is unknown rather than idle.
An explicit program error is reported as such; it does not establish that the
accepted task failed (the core may still treat it as an input boundary). Briefings
keep unknown and reported-error counts separate from idle and completed work.

A wait returns early on a current explicit program input blocker or error,
after checking for available candidate text. Candidate text retains priority
and carries that concurrent observation separately. No new supervisor read or
mutation is added; absence of a program report stays unknown. Early return
does not cancel the handle or agent work, prove a request-specific failure,
or prevent a later authorized wait after the blocker is resolved.

### Faithful transcript reading and explicit continuation

`read_session` is the detailed reading path. `peek_session` is explicitly a
clipped, whitespace-normalized preview. `latest_reply`, `read_more` and candidate
wait results expose `read_original` arguments selecting that reply, even when a
newer reply exists. A changed/compacted selected reply reports unavailable, never
a silent substitution. Agent confidence remains quoted agent text, not a new
confidence field or a synthesized report. Pair requested PR/gate/bead/epic IDs
with an authoritative short title; say the title is unavailable when unknown.

The reader defaults to the last ten conversation entries (`last:1` for the latest
message), with 16 KiB **structured-content** pages. `page_bytes` may select 8 or
32 KiB for measurement or client needs. These are application budgets, not MCP
or proven phone-client limits; JSON-RPC framing and the short text introduction
are additional bytes. Messages remain whole when they fit. An oversized message
is split on Unicode-safe boundaries, with UTF-16 string offsets, `message_end`
and executable `continue_read` arguments. Message end describes only that projected text; `completion:not_proven` remains explicit. Preserve the retrieved page in context
when speaking it over several turns; its end is independent of spoken length.
Paragraphs, lists, code, links and text remain as the **conversation API** emitted
them, except credential redaction before splitting. This projection is not
byte-for-byte provider-native frames: the core may transform tool blocks and
omit thinking. Explicit raw/structured API reads remain separately discoverable
through `gc_api_list_operations` and `gc_api_read`.

Cursor pages refer to an immutable redacted snapshot, so transcript growth or
compaction cannot change the next passage or a cursor retry. `snapshot_end` means
the selected window ended, not that the whole conversation ended or work
completed. `history.older_omitted_in_segment` counts excluded older entries;
`newer_omitted_in_segment` counts excluded newer entries. `omitted_in_segment`
is their neutral total, not an older-history count;
`older_read` starts a fresh observed snapshot before a native entry reference.
Missing native IDs, expired history and uncertain source coverage remain explicit.
New reads/older reads are fresh observations; only continuation within a snapshot
is pinned. `source_entry_id`, timestamp, session identity and terminal argv connect
the passage to `gc session logs SESSION --tail 0` (or `--json` / `--follow`) on the
connector host. The terminal command opens the current GC session view, not an archived provider-generation snapshot; history can rotate or disappear. Oversized/secret-looking native IDs may be absent/redacted in
public metadata; opaque `entry_ref` retains the server-side history cursor.

Snapshots expire for access after five minutes without renewal (pruned on the next reader call), are private to the actual
OAuth client ID, and disappear on restart. Only redacted text is cached, never
persisted. Each dependency context retains at most 16 snapshots / 16 MB of
serialized snapshot entries, excluding in-flight transport buffers; each snapshot
has at most 2048 continuation positions. Eviction/expiry requests a fresh read
explicitly. Every continuation rechecks current read policy and the exact session;
an alias replacement cannot return another agent's output. Initial retrieval is
still one compaction segment with the existing 8 MB transport cap. No unbounded
history scan, background task, notification or new mutation is introduced.

A candidate wait result supplies `continue_wait`: those arguments acknowledge
the received candidate and seek later output. Repeating the original wait is a
lost-response retry and deliberately replays the original candidate. Neither
path resends. Acceptance, notification, receipt, observed output, turn ending
and verified task success are distinct evidence; an unchanged reply never
proves completion. The existing aggregate deadline/cancellation contract stays.

Research informing this boundary: [Slack history](https://docs.slack.dev/reference/methods/conversations.history/)
preserves identifiable messages and history cursors; [Kubernetes API concepts](https://kubernetes.io/docs/reference/using-api/api-concepts/)
separate snapshot continuation and expired-history handling; [MCP tools](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)
support structured results/resources, but list pagination does not paginate an
arbitrary tool result. Resource links/streams/mobile behavior are not assumed.
Tests measure 8/16/32 KiB reconstruction and calls, OAuth isolation, mutation of
source history, TTL/eviction, access revocation and retry fidelity. A phone/model
trial remains separate evidence and is not claimed by deterministic tests.

Run `npm run bench:reading` to reproduce synthetic call/byte comparisons (not
phone/model latency evidence). On the included fixtures, a 4,560-byte report
requires 15 legacy voice calls versus one faithful read at all three budgets.
A 32,960-byte report takes 161 legacy voice calls versus 5/3/2 faithful calls
at 8/16/32 KiB; a 20,800-byte Unicode report takes 71 versus 4/2/1. These support
16 KiB as a measured middle default while retaining both alternatives for actual
client trials. Cursor continuations perform an access lookup, not another full
transcript fetch.

The loopback transport also enforces actual byte limits while consuming chunked
responses, before buffering the remainder. Unicode is decoded incrementally.
Deadline/cancellation cancels a body that stalls after headers, not only the
initial fetch. Declared-size refusal and observed-byte overflow cancel the body
and remain `too_large`, distinct from deadline/availability errors.

The faithful reader requires explicit upstream `format:conversation` provenance.
The core's `format:text` terminal-pane fallback (up to 100 pane lines) is refused
with `conversation_unavailable`, not labelled as original transcript/history.
Missing and unsupported formats are also refused; `peek_session` remains an
explicit preview path.

Whole-document redaction produces an immutable private document. Only slices
minted from that document carry an unforgeable in-process identity that the
response guard unwraps without re-redacting at a new fragment boundary. Final
JSON serialization is used for byte measurement. Metadata, errors and ordinary
objects still undergo normal redaction; arbitrary serialization hooks and forged
redaction markers cannot bypass it. This preserves legitimate context-sensitive
text (including very long URLs) without retaining credentials split across pages.
