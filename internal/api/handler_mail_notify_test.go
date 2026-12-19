package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gastownhall/gascity/internal/mail"
	"github.com/gastownhall/gascity/internal/opjournal"
	"github.com/gastownhall/gascity/internal/runtime"
)

// mailSendResultBody is POST /mail's response body as a client reads it.
type mailSendResultBody struct {
	ID          string `json:"id"`
	To          string `json:"to"`
	Notified    bool   `json:"notified"`
	NotifyError string `json:"notify_error"`
}

func postMailSend(t *testing.T, srv http.Handler, url, idempotencyKey, body string) (*httptest.ResponseRecorder, mailSendResultBody) {
	t.Helper()
	req := newPostRequest(url, strings.NewReader(body))
	if idempotencyKey != "" {
		req.Header.Set("Idempotency-Key", idempotencyKey)
	}
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	var got mailSendResultBody
	if rec.Code == http.StatusCreated {
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatalf("decode POST /mail body %q: %v", rec.Body.String(), err)
		}
	}
	return rec, got
}

// mailNudges are the nudges the fake runtime received for sessionName that
// carry the mail notice text.
func mailNudges(sp *runtime.Fake, sessionName string) []string {
	var out []string
	for _, call := range sp.SnapshotCalls() {
		if call.Method == "Nudge" && call.Name == sessionName && strings.Contains(call.Message, "You have mail from") {
			out = append(out, call.Message)
		}
	}
	return out
}

func TestMailSendWithoutNotifyDoesNotNudge(t *testing.T) {
	fs := newSessionFakeState(t)
	srv := New(fs)
	t.Cleanup(srv.waitForBackground)
	info := createTestSession(t, fs.cityBeadStore, fs.sp, "Recipient")

	rec, got := postMailSend(t, srv, cityURL(fs, "/mail"), "", `{"from":"human","to":"`+info.ID+`","subject":"hi","body":"plain"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
	srv.waitForBackground()
	if got.Notified || got.NotifyError != "" {
		t.Fatalf("plain send reported notified=%v notify_error=%q, want neither", got.Notified, got.NotifyError)
	}
	if n := mailNudges(fs.sp, info.SessionName); len(n) != 0 {
		t.Fatalf("plain send nudged the recipient: %q", n)
	}
}

func TestMailSendNotifyNudgesRecipientSession(t *testing.T) {
	fs := newSessionFakeState(t)
	srv := New(fs)
	t.Cleanup(srv.waitForBackground)
	info := createTestSession(t, fs.cityBeadStore, fs.sp, "Recipient")

	rec, got := postMailSend(t, srv, cityURL(fs, "/mail"), "", `{"from":"human","to":"`+info.ID+`","subject":"urgent","body":"now","notify":true}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
	if !got.Notified || got.NotifyError != "" {
		t.Fatalf("notified=%v notify_error=%q, want notified and no error", got.Notified, got.NotifyError)
	}
	if got.ID == "" {
		t.Fatal("response lost the sent message's id")
	}
	nudges := mailNudges(fs.sp, info.SessionName)
	if len(nudges) != 1 || nudges[0] != mail.NotifyText("human") {
		t.Fatalf("nudges = %q, want exactly [%q]", nudges, mail.NotifyText("human"))
	}
}

func TestMailSendNotifyToHumanIsSkipped(t *testing.T) {
	fs := newSessionFakeState(t)
	srv := New(fs)
	t.Cleanup(srv.waitForBackground)
	sender := createTestSession(t, fs.cityBeadStore, fs.sp, "Sender")

	rec, got := postMailSend(t, srv, cityURL(fs, "/mail"), "", `{"from":"human","to":"human","subject":"note","notify":true}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
	if got.Notified || got.NotifyError != "" {
		t.Fatalf("notify to human: notified=%v notify_error=%q, want a silent skip", got.Notified, got.NotifyError)
	}
	for _, call := range fs.sp.SnapshotCalls() {
		if call.Method == "Nudge" {
			t.Fatalf("notify to human nudged %q (sender session %q)", call.Name, sender.SessionName)
		}
	}
}

func TestMailSendNotifyFailureStillSendsAndReportsIt(t *testing.T) {
	fs := newSessionFakeState(t)
	srv := New(fs)
	t.Cleanup(srv.waitForBackground)
	info := createTestSession(t, fs.cityBeadStore, fs.sp, "Recipient")
	fs.sp.NudgeErrors = map[string]error{info.SessionName: errors.New("pane gone")}

	rec, got := postMailSend(t, srv, cityURL(fs, "/mail"), "", `{"from":"human","to":"`+info.ID+`","subject":"urgent","notify":true}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201 (the mail is sent even when the notify fails); body=%s", rec.Code, rec.Body.String())
	}
	if got.Notified {
		t.Fatal("notified = true after the nudge failed")
	}
	if !strings.Contains(got.NotifyError, "pane gone") {
		t.Fatalf("notify_error = %q, want the nudge failure", got.NotifyError)
	}
	msgs, err := fs.cityMailProv.Inbox(got.To)
	if err != nil || len(msgs) != 1 {
		t.Fatalf("Inbox(%q) = %d message(s), %v; want the sent mail", got.To, len(msgs), err)
	}
}

func TestMailSendNotifyReplayDoesNotNotifyAgain(t *testing.T) {
	fs := newSessionFakeState(t)
	srv := New(fs)
	t.Cleanup(srv.waitForBackground)
	info := createTestSession(t, fs.cityBeadStore, fs.sp, "Recipient")
	body := `{"from":"human","to":"` + info.ID + `","subject":"urgent","notify":true}`

	_, first := postMailSend(t, srv, cityURL(fs, "/mail"), "notify-replay-1", body)
	rec, replay := postMailSend(t, srv, cityURL(fs, "/mail"), "notify-replay-1", body)
	if rec.Code != http.StatusCreated {
		t.Fatalf("replay status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
	if replay.ID != first.ID || !replay.Notified {
		t.Fatalf("replay = %+v, want the first send's cached result %+v", replay, first)
	}
	if n := mailNudges(fs.sp, info.SessionName); len(n) != 1 {
		t.Fatalf("nudges after a replay = %d, want 1", len(n))
	}
}

// Under lane authority for message, a notify is a gc:mail lane notice whose
// causation is the sent message, so a read or archive of that message
// withdraws it, as it does for the CLI's --notify.
func TestMailSendNotifyUnderLaneProposesAMailNotice(t *testing.T) {
	e, st := laneMessageEnv(t, nil)
	info := e.session(t, "Recipient")
	rec := e.post(t, "/mail", "", `{"from":"human","to":"`+info.ID+`","subject":"urgent","notify":true}`)
	wantStatus(t, "mail send", rec, http.StatusCreated)
	var got mailSendResultBody
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !got.Notified {
		t.Fatalf("notified = false; body=%s", rec.Body.String())
	}
	open, err := st.ops.ListOpen(info.ID)
	if err != nil || len(open) != 1 {
		t.Fatalf("open ops = %+v, %v; want the mail notice", open, err)
	}
	op := open[0]
	if op.Executor != opjournal.ExecutorLane || op.Producer.Principal != mail.NoticePrincipal || op.Causation != got.ID ||
		op.Policy.Message.Role != opjournal.RoleNotice || op.Policy.Message.When != opjournal.WhenBoundary || op.Policy.Message.Wake != opjournal.WakeIfNeeded {
		t.Fatalf("op = %+v", op)
	}
	if op.Payload != mail.NotifyText("human") {
		t.Fatalf("payload = %q, want %q", op.Payload, mail.NotifyText("human"))
	}
	if delivered := deliveredCalls(e.fs.sp, info.SessionName); len(delivered) != 0 {
		t.Fatalf("the API delivered %+v itself", delivered)
	}
}

// A plain send to a configured named session that does not exist yet stores
// the mail without materializing it; notify, like the CLI's --notify,
// materializes it so it can take the turn.
func TestMailSendNotifyMaterializesConfiguredNamedRecipient(t *testing.T) {
	fs := newPhase0APINamedWorkerState(t)
	srv := New(fs)
	t.Cleanup(srv.waitForBackground)
	h := newTestCityHandlerWith(t, fs, srv)

	rec, got := postMailSend(t, h, cityURL(fs, "/mail"), "", `{"from":"human","to":"worker","subject":"urgent","notify":true}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
	if got.To != "myrig/worker" {
		t.Fatalf("To = %q, want the configured mailbox myrig/worker", got.To)
	}
	if !got.Notified || got.NotifyError != "" {
		t.Fatalf("notified=%v notify_error=%q, want the named session notified", got.Notified, got.NotifyError)
	}
	if count := phase0APISessionCount(t, fs.cityBeadStore); count != 1 {
		t.Fatalf("sessions after notify = %d, want the named session materialized", count)
	}
}
