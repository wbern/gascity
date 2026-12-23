package api

import (
	"github.com/gastownhall/gascity/internal/mail"
)

// Per-domain Huma input/output types for the mail handler
// group. Split out of the original huma_types.go; mirrors the layout
// of huma_handlers_mail.go.

// MailListBody is the response body for mail list and thread endpoints.
// Matches the JSON shape of ListBody[mail.Message] so the wire is
// unchanged; the dedicated Go type gives the spec a mail-specific schema
// name.
//
// Partial/PartialErrors signal that the aggregation swept over multiple
// rig providers and at least one of them failed. Callers then know the
// list is not authoritative without needing to re-issue the request. This
// mirrors ListBody's semantics so the all-rigs sweep fails open (partial
// list + errors) rather than fails closed (503 for any single provider).
type MailListBody struct {
	Items         []mail.Message `json:"items" doc:"The list of messages."`
	Total         int            `json:"total" doc:"Total number of messages matching the query."`
	NextCursor    string         `json:"next_cursor,omitempty" doc:"Cursor for the next page of results."`
	Partial       bool           `json:"partial,omitempty" doc:"True when one or more rig providers failed and the list is not authoritative."`
	PartialErrors []string       `json:"partial_errors,omitempty" doc:"Per-provider errors when partial is true."`
}

// MailListOutput is the response envelope for mail list and thread endpoints.
type MailListOutput struct {
	Index     uint64  `header:"X-GC-Index" doc:"City event sequence captured before this response's state was read. Resume or block after it to observe every change made through this server that the body does not reflect; a change another process writes directly to the city's stores is reflected once this server applies its event."`
	CacheAgeS float64 `header:"X-GC-Cache-Age-S" doc:"Seconds since the server's bead cache last took in fresh data from its store: a full re-scan, or a write, event or row re-read it applied. It is the cache's age, not each row's, so it grows between re-scans and while the city is suspended. An endpoint reports it only when its body is read from the cache, and not every such endpoint does; 0 when this one does not, the store it read has no cache, or the cache has never been primed."`
	CacheRefresh
	Body MailListBody
}

// --- Mail types ---

// MailListInput is the Huma input for GET /v0/city/{cityName}/mail.
type MailListInput struct {
	CityScope
	BlockingParam
	PaginationParam
	Agent  string `query:"agent" required:"false" doc:"Filter by agent name."`
	Status string `query:"status" required:"false" doc:"Filter by status (unread, all)."`
	Rig    string `query:"rig" required:"false" doc:"Filter by rig name."`
}

// MailGetInput is the Huma input for GET /v0/city/{cityName}/mail/{id}.
type MailGetInput struct {
	CityScope
	ID  string `path:"id" doc:"Message ID."`
	Rig string `query:"rig" required:"false" doc:"Rig hint for O(1) lookup."`
}

// MailSendInput is the Huma input for POST /v0/city/{cityName}/mail.
type MailSendInput struct {
	CityScope
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Idempotency key for safe retries."`
	Body           struct {
		Rig     string `json:"rig,omitempty" doc:"Rig name."`
		From    string `json:"from,omitempty" doc:"Sender: the operator (human, or the dashboard's wire alias DASHBOARD_OPERATOR_WIRE_ALIAS), a configured agent, a configured named session, or a live session of a configured agent. Optional in the schema, but an empty or unconfigured sender is refused (422 at body.from)."`
		To      string `json:"to" doc:"Recipient name." minLength:"1"`
		Subject string `json:"subject" doc:"Message subject." minLength:"1"`
		Body    string `json:"body,omitempty" doc:"Message body."`
		Notify  bool   `json:"notify,omitempty" doc:"Ask Gas City for a recipient turn about this message, as gc mail send --notify does: a notice delivered when the recipient's current turn ends, never interrupting it, that wakes a recipient session that is asleep (never over an operator's hold). It is sent once per message and withdrawn if the message is read or archived first. Without notify the mail waits in the inbox until the recipient next starts a turn. Ignored for the human recipient."`
		Dedup   string `json:"dedup,omitempty" doc:"Key for repeating alerts, as gc mail send --dedup: the send is skipped while an earlier message with this key is still unarchived in the recipient's mailbox. A skipped send stores nothing, emits no event and notifies no one; the response is the earlier message with suppressed true."`
	}
}

// MailSendResult is the response body for POST /v0/city/{cityName}/mail:
// the message (the earlier one when dedup suppressed the send) and what its
// notify did.
type MailSendResult struct {
	mail.Message
	Suppressed bool `json:"suppressed,omitempty" doc:"True when dedup skipped the send because an earlier message with the key is still unarchived; the message is that earlier one, and nothing was sent or notified."`
	MailNotifyResult
}

// MailReplyResult is the response body for POST
// /v0/city/{cityName}/mail/{id}/reply: the reply and what its notify did.
type MailReplyResult struct {
	mail.Message
	MailNotifyResult
}

// MailNotifyResult is what a mail request's notify did. A notify that fails
// does not fail the request, since the message is already stored.
type MailNotifyResult struct {
	Notified    bool     `json:"notified,omitempty" doc:"True when notify was requested and the recipient's notice was delivered, queued or proposed."`
	NotifyOpIDs []string `json:"notify_op_ids,omitempty" doc:"Ids of the ops recording the notice, when the operation journal recorded it."`
	NotifyError string   `json:"notify_error,omitempty" doc:"Why a requested notify did not reach the recipient; empty when it did or was not requested. The message itself was sent."`
}

// MailReadInput is the Huma input for POST /v0/city/{cityName}/mail/{id}/read.
type MailReadInput struct {
	CityScope
	ID  string `path:"id" doc:"Message ID."`
	Rig string `query:"rig" required:"false" doc:"Rig hint."`
}

// MailMarkUnreadInput is the Huma input for POST /v0/city/{cityName}/mail/{id}/mark-unread.
type MailMarkUnreadInput struct {
	CityScope
	ID  string `path:"id" doc:"Message ID."`
	Rig string `query:"rig" required:"false" doc:"Rig hint."`
}

// MailArchiveInput is the Huma input for POST /v0/city/{cityName}/mail/{id}/archive.
type MailArchiveInput struct {
	CityScope
	ID  string `path:"id" doc:"Message ID."`
	Rig string `query:"rig" required:"false" doc:"Rig hint."`
}

// MailReplyInput is the Huma input for POST /v0/city/{cityName}/mail/{id}/reply.
type MailReplyInput struct {
	CityScope
	ID             string `path:"id" doc:"Message ID."`
	Rig            string `query:"rig" required:"false" doc:"Rig hint."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Idempotency key for safe retries."`
	Body           struct {
		From    string `json:"from,omitempty" doc:"Sender: the operator (human, or the dashboard's wire alias DASHBOARD_OPERATOR_WIRE_ALIAS), a configured agent, a configured named session, or a live session of a configured agent. Optional in the schema, but an empty or unconfigured sender is refused (422 at body.from)."`
		Subject string `json:"subject,omitempty" doc:"Reply subject."`
		Body    string `json:"body,omitempty" doc:"Reply body."`
		Notify  bool   `json:"notify,omitempty" doc:"Ask Gas City for a recipient turn about this message, as gc mail reply --notify does: a notice delivered when the recipient's current turn ends, never interrupting it, that wakes a recipient session that is asleep (never over an operator's hold). It is sent once per message and withdrawn if the message is read or archived first. Without notify the mail waits in the inbox until the recipient next starts a turn. Ignored for the human recipient."`
	}
}

// MailDeleteInput is the Huma input for DELETE /v0/city/{cityName}/mail/{id}.
type MailDeleteInput struct {
	CityScope
	ID  string `path:"id" doc:"Message ID."`
	Rig string `query:"rig" required:"false" doc:"Rig hint."`
}

// MailThreadInput is the Huma input for GET /v0/city/{cityName}/mail/thread/{id}.
type MailThreadInput struct {
	CityScope
	ID  string `path:"id" doc:"Thread ID, or any message ID in the thread."`
	Rig string `query:"rig" required:"false" doc:"Filter by rig."`
}

// MailCountInput is the Huma input for GET /v0/city/{cityName}/mail/count.
type MailCountInput struct {
	CityScope
	Agent string `query:"agent" required:"false" doc:"Filter by agent name."`
	Rig   string `query:"rig" required:"false" doc:"Filter by rig name."`
}

// MailCountOutput is the response body for GET /v0/mail/count.
// Partial/PartialErrors mirror MailListBody: when one rig provider
// fails but others succeed, we return the partial counts and flag
// the shortfall rather than returning 500 and losing the count
// entirely.
type MailCountOutput struct {
	CacheAgeS float64 `header:"X-GC-Cache-Age-S" doc:"Seconds since the server's bead cache last took in fresh data from its store: a full re-scan, or a write, event or row re-read it applied. It is the cache's age, not each row's, so it grows between re-scans and while the city is suspended. An endpoint reports it only when its body is read from the cache, and not every such endpoint does; 0 when this one does not, the store it read has no cache, or the cache has never been primed."`
	CacheRefresh
	Body struct {
		Total         int      `json:"total" doc:"Total message count."`
		Unread        int      `json:"unread" doc:"Unread message count."`
		Partial       bool     `json:"partial,omitempty" doc:"True when one or more rig providers failed and the counts are not authoritative."`
		PartialErrors []string `json:"partial_errors,omitempty" doc:"Per-provider errors when partial is true."`
	}
}
