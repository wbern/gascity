package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/beads/beadstest"
	"github.com/gastownhall/gascity/internal/events"
	"github.com/gastownhall/gascity/internal/mailnotify"
	"github.com/gastownhall/gascity/internal/nudgequeue"
	"github.com/gastownhall/gascity/internal/opjournal"
	"github.com/gastownhall/gascity/internal/reconcilekey"
	"github.com/gastownhall/gascity/internal/runtime"
	"github.com/gastownhall/gascity/internal/session"
)

// mailResultBody is a POST /mail or /reply response body as a client reads
// it.
type mailResultBody struct {
	ID          string   `json:"id"`
	To          string   `json:"to"`
	From        string   `json:"from"`
	Notified    bool     `json:"notified"`
	NotifyOpIDs []string `json:"notify_op_ids"`
	NotifyError string   `json:"notify_error"`
	Suppressed  bool     `json:"suppressed"`
}

// postMail POSTs body to url with idempotencyKey, if any, and decodes a 201.
func postMail(t *testing.T, srv http.Handler, url, idempotencyKey, body string) (*httptest.ResponseRecorder, mailResultBody) {
	t.Helper()
	req := newPostRequest(url, strings.NewReader(body))
	if idempotencyKey != "" {
		req.Header.Set("Idempotency-Key", idempotencyKey)
	}
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	var got mailResultBody
	if rec.Code == http.StatusCreated {
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatalf("decode POST %s body %q: %v", url, rec.Body.String(), err)
		}
	}
	return rec, got
}

// mailNudges are the nudges the fake runtime received for sessionName that
// carry a mail notice: a wait-idle notice is sent once the session is idle
// (NudgeNow), wrapped as a deferred reminder.
func mailNudges(sp *runtime.Fake, sessionName string) []string {
	var out []string
	for _, call := range sp.SnapshotCalls() {
		if (call.Method == "Nudge" || call.Method == "NudgeNow") && call.Name == sessionName && strings.Contains(call.Message, "You have mail from") {
			out = append(out, call.Message)
		}
	}
	return out
}

// createClaudeTestSession is a running Claude session: the provider the
// session layer types a wait-idle notice into live (other providers get it
// queued for the dispatcher).
func createClaudeTestSession(t *testing.T, store beads.Store, sp *runtime.Fake, title string) session.Info {
	t.Helper()
	mgr := session.NewManagerWithOptions(beadstest.Sessions(store), sp, session.WithCityPath(t.TempDir()))
	info, err := mgr.CreateSession(context.Background(), session.CreateOptions{Template: "default", Title: title, Command: "claude", WorkDir: t.TempDir(), Provider: "claude", ExtraMeta: map[string]string{"session_origin": "manual"}})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	// The fake reaches its idle boundary at once.
	sp.WaitForIdleErrors[info.SessionName] = nil
	return info
}

// noticeQueue is a NudgeQueue that takes queued notices (NoticeQueue) and
// records them.
type noticeQueue struct {
	recordingNudgeQueue
	mu         sync.Mutex
	enqueueErr error
	enqueued   []nudgequeue.Item
	rolledBack []string
}

func (q *noticeQueue) Enqueue(item nudgequeue.Item) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.enqueueErr != nil {
		return q.enqueueErr
	}
	q.enqueued = append(q.enqueued, item)
	return nil
}

func (q *noticeQueue) Rollback(item nudgequeue.Item, _ string) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.rolledBack = append(q.rolledBack, item.ID)
	return nil
}

func (q *noticeQueue) items() []nudgequeue.Item {
	q.mu.Lock()
	defer q.mu.Unlock()
	return append([]nudgequeue.Item(nil), q.enqueued...)
}

// wakingState is a fakeState whose nudge dispatcher wakes are counted
// (NudgeDispatcherWaker).
type wakingState struct {
	*fakeState
	mu    sync.Mutex
	wakes int
}

func (w *wakingState) WakeNudgeDispatcher() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.wakes++
}

func (w *wakingState) wakeCount() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.wakes
}

// noticeEnv is a city whose nudge queue takes notices and whose dispatcher
// wakes are counted.
func noticeEnv(t *testing.T) (*wakingState, *noticeQueue, *Server) {
	t.Helper()
	fs := newSessionFakeState(t)
	q := &noticeQueue{}
	fs.nudgeQueue = q
	ws := &wakingState{fakeState: fs}
	srv := New(ws)
	t.Cleanup(srv.waitForBackground)
	return ws, q, srv
}

// putAsleep stops info's runtime and leaves its row asleep; held keeps the
// operator's hold the suspend set.
func putAsleep(t *testing.T, fs *fakeState, info session.Info, held bool) {
	t.Helper()
	mgr := session.NewManagerWithOptions(beadstest.Sessions(fs.cityBeadStore), fs.sp, session.WithCityPath(fs.cityPath))
	if err := mgr.Suspend(context.Background(), testOperatorIn(t, fs.cityPath), info.ID, false); err != nil {
		t.Fatalf("Suspend: %v", err)
	}
	if !held {
		if err := fs.cityBeadStore.SetMetadataBatch(info.ID, map[string]string{"state": "asleep", "suspended_at": "", "held_until": "", "sleep_intent": ""}); err != nil {
			t.Fatalf("release the hold: %v", err)
		}
	}
	if fs.sp.IsRunning(info.SessionName) {
		t.Fatalf("session %s still running after the suspend", info.SessionName)
	}
}

func pokedSession(fs *fakeState, id string) bool {
	fs.enqueueMu.Lock()
	defer fs.enqueueMu.Unlock()
	want := reconcilekey.Session(id).Normalize()
	for _, k := range fs.enqueued {
		if k == want {
			return true
		}
	}
	return false
}

func mailEvents(fs *fakeState, eventType string) int {
	n := 0
	for _, e := range fs.eventProv.(*events.Fake).Events {
		if e.Type == eventType {
			n++
		}
	}
	return n
}

func TestMailSendWithoutNotifyDoesNotNotify(t *testing.T) {
	ws, q, srv := noticeEnv(t)
	info := createTestSession(t, ws.cityBeadStore, ws.sp, "Recipient")

	rec, got := postMail(t, srv, cityURL(ws, "/mail"), "", `{"from":"human","to":"`+info.ID+`","subject":"hi","body":"plain"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
	if got.Notified || got.NotifyError != "" || len(got.NotifyOpIDs) != 0 || got.Suppressed {
		t.Fatalf("plain send = %+v, want no notify outcome", got)
	}
	if n := mailNudges(ws.sp, info.SessionName); len(n) != 0 || len(q.items()) != 0 {
		t.Fatalf("plain send notified the recipient: nudges %q, queued %+v", n, q.items())
	}
}

// A running recipient gets the notice typed in at its next idle boundary,
// never interrupting its turn, and nothing is queued.
func TestMailSendNotifyDeliversToARunningRecipientAtItsBoundary(t *testing.T) {
	ws, q, srv := noticeEnv(t)
	info := createClaudeTestSession(t, ws.cityBeadStore, ws.sp, "Recipient")

	rec, got := postMail(t, srv, cityURL(ws, "/mail"), "", `{"from":"human","to":"`+info.ID+`","subject":"urgent","body":"now","notify":true}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
	if !got.Notified || got.NotifyError != "" || got.ID == "" {
		t.Fatalf("result = %+v, want the sent message notified", got)
	}
	nudges := mailNudges(ws.sp, info.SessionName)
	if len(nudges) != 1 || !strings.Contains(nudges[0], mailnotify.Text("human")) {
		t.Fatalf("nudges = %q, want exactly one carrying %q", nudges, mailnotify.Text("human"))
	}
	if len(q.items()) != 0 {
		t.Fatalf("queued %+v for a running recipient", q.items())
	}
	stamped, err := session.NewStore(beadstest.Sessions(ws.cityBeadStore)).Get(info.ID)
	if err != nil || stamped.LastNudgeDeliveredAt.IsZero() {
		t.Fatalf("session after the live notice = %+v, %v; want last_nudge_delivered_at stamped", stamped.LastNudgeDeliveredAt, err)
	}
}

// A running recipient whose provider takes no live wait-idle notice gets it
// queued for the dispatcher, which is woken; a running session needs no
// managed wake and no poke.
func TestMailSendNotifyQueuesForARunningRecipientWithoutLiveDelivery(t *testing.T) {
	ws, q, srv := noticeEnv(t)
	info := createTestSession(t, ws.cityBeadStore, ws.sp, "Recipient")

	rec, got := postMail(t, srv, cityURL(ws, "/mail"), "", `{"from":"human","to":"`+info.ID+`","subject":"urgent","notify":true}`)
	if rec.Code != http.StatusCreated || !got.Notified {
		t.Fatalf("status = %d, result = %+v; want 201 and notified; body=%s", rec.Code, got, rec.Body.String())
	}
	if items := q.items(); len(items) != 1 || items[0].Reference == nil || items[0].Reference.ID != got.ID {
		t.Fatalf("queued %+v, want the notice referring to %s", items, got.ID)
	}
	if ws.wakeCount() != 1 {
		t.Fatalf("dispatcher wakes = %d, want 1", ws.wakeCount())
	}
	if pokedSession(ws.fakeState, info.ID) {
		t.Fatalf("poked the controller for running session %s", info.ID)
	}
	row, err := ws.cityBeadStore.Get(info.ID)
	if err != nil || row.Metadata["wake_request"] != "" {
		t.Fatalf("session after the notify = %v, %v; want no managed wake for a running session", row.Metadata, err)
	}
}

// An asleep recipient gets the notice queued against the message, so a read
// withdraws it, with a managed wake and a controller poke; the dispatcher is
// woken for it.
func TestMailSendNotifyQueuesAndWakesAnAsleepRecipient(t *testing.T) {
	ws, q, srv := noticeEnv(t)
	info := createTestSession(t, ws.cityBeadStore, ws.sp, "Recipient")
	putAsleep(t, ws.fakeState, info, false)

	rec, got := postMail(t, srv, cityURL(ws, "/mail"), "", `{"from":"human","to":"`+info.ID+`","subject":"urgent","notify":true}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
	if !got.Notified || got.NotifyError != "" {
		t.Fatalf("result = %+v, want notified", got)
	}
	items := q.items()
	if len(items) != 1 {
		t.Fatalf("queued %+v, want the one notice", items)
	}
	item := items[0]
	if item.SessionID != info.ID || item.Source != mailnotify.Source || item.Message != mailnotify.Text("human") ||
		item.Reference == nil || *item.Reference != (nudgequeue.Reference{Kind: mailnotify.ReferenceKind, ID: got.ID}) {
		t.Fatalf("queued item = %+v, want the notice for session %s referring to message %s", item, info.ID, got.ID)
	}
	if !pokedSession(ws.fakeState, info.ID) {
		t.Fatalf("controller not poked for session %s; enqueued %v", info.ID, ws.enqueued)
	}
	row, err := ws.cityBeadStore.Get(info.ID)
	if err != nil || row.Metadata["wake_request"] != string(session.WakeCauseExplicit) || row.Metadata["wake_requested_at"] == "" {
		t.Fatalf("session after the notify = %v, %v; want its managed wake recorded", row.Metadata, err)
	}
	if ws.wakeCount() != 1 {
		t.Fatalf("dispatcher wakes = %d, want 1", ws.wakeCount())
	}
	if n := mailNudges(ws.sp, info.SessionName); len(n) != 0 {
		t.Fatalf("typed %q into an asleep session", n)
	}
}

// An operator's hold keeps the notice queued for the next run: no wake over
// the hold and no poke.
func TestMailSendNotifyKeepsAHeldRecipientsNoticeQueued(t *testing.T) {
	ws, q, srv := noticeEnv(t)
	info := createTestSession(t, ws.cityBeadStore, ws.sp, "Recipient")
	putAsleep(t, ws.fakeState, info, true)

	rec, got := postMail(t, srv, cityURL(ws, "/mail"), "", `{"from":"human","to":"`+info.ID+`","subject":"urgent","notify":true}`)
	if rec.Code != http.StatusCreated || !got.Notified {
		t.Fatalf("status = %d, result = %+v; want 201 and notified; body=%s", rec.Code, got, rec.Body.String())
	}
	if len(q.items()) != 1 || len(q.rolledBack) != 0 {
		t.Fatalf("queued %+v rolled back %v, want the notice kept queued", q.items(), q.rolledBack)
	}
	if pokedSession(ws.fakeState, info.ID) {
		t.Fatalf("poked the controller for held session %s", info.ID)
	}
}

func TestMailSendNotifyToHumanIsSkipped(t *testing.T) {
	ws, q, srv := noticeEnv(t)
	createTestSession(t, ws.cityBeadStore, ws.sp, "Bystander")

	rec, got := postMail(t, srv, cityURL(ws, "/mail"), "", `{"from":"human","to":"human","subject":"note","notify":true}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
	if got.Notified || got.NotifyError != "" {
		t.Fatalf("notify to human = %+v, want a silent skip", got)
	}
	for _, call := range ws.sp.SnapshotCalls() {
		if call.Method == "Nudge" {
			t.Fatalf("notify to human nudged %q", call.Name)
		}
	}
	if len(q.items()) != 0 {
		t.Fatalf("notify to human queued %+v", q.items())
	}
}

// A notify that fails does not fail the send: the message is stored, and the
// failure is reported.
func TestMailSendNotifyFailureStillSendsAndReportsIt(t *testing.T) {
	ws, q, srv := noticeEnv(t)
	info := createTestSession(t, ws.cityBeadStore, ws.sp, "Recipient")
	putAsleep(t, ws.fakeState, info, false)
	q.enqueueErr = errors.New("queue down")

	rec, got := postMail(t, srv, cityURL(ws, "/mail"), "", `{"from":"human","to":"`+info.ID+`","subject":"urgent","notify":true}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201 (the mail is sent even when the notify fails); body=%s", rec.Code, rec.Body.String())
	}
	if got.Notified || !strings.Contains(got.NotifyError, "queue down") {
		t.Fatalf("result = %+v, want not notified and the queue's failure reported", got)
	}
	msgs, err := ws.cityMailProv.Inbox(got.To)
	if err != nil || len(msgs) != 1 {
		t.Fatalf("Inbox(%q) = %d message(s), %v; want the sent mail", got.To, len(msgs), err)
	}
}

// An Idempotency-Key replay answers the cached result and notifies no one
// again.
func TestMailSendNotifyReplayDoesNotNotifyAgain(t *testing.T) {
	ws, _, srv := noticeEnv(t)
	info := createClaudeTestSession(t, ws.cityBeadStore, ws.sp, "Recipient")
	body := `{"from":"human","to":"` + info.ID + `","subject":"urgent","notify":true}`

	_, first := postMail(t, srv, cityURL(ws, "/mail"), "notify-replay-1", body)
	rec, replay := postMail(t, srv, cityURL(ws, "/mail"), "notify-replay-1", body)
	if rec.Code != http.StatusCreated {
		t.Fatalf("replay status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
	if replay.ID != first.ID || !replay.Notified {
		t.Fatalf("replay = %+v, want the first send's cached result %+v", replay, first)
	}
	if n := mailNudges(ws.sp, info.SessionName); len(n) != 1 {
		t.Fatalf("nudges after a replay = %d, want 1", len(n))
	}
}

// Under the ops.content gate the notice is a message{role: notice} op keyed
// mail:<message id> and caused by the message, as the CLI's --notify
// records it, closed from the delivery, and its id is in the response.
func TestMailSendNotifyRecordsTheNoticeOp(t *testing.T) {
	e := newOpsEnv(t, "auto")
	e.fs.nudgeQueue = &noticeQueue{}
	info := createClaudeTestSession(t, e.store, e.fs.sp, "Recipient")

	rec := e.post(t, "/mail", "", `{"from":"human","to":"`+info.ID+`","subject":"urgent","notify":true}`)
	wantStatus(t, "mail send", rec, http.StatusCreated)
	var got mailResultBody
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !got.Notified || len(got.NotifyOpIDs) != 1 {
		t.Fatalf("result = %+v, want notified with the notice's op id", got)
	}
	op := e.waitClosed(t, got.NotifyOpIDs[0])
	if op.Conversation != info.ID || op.Kind != opjournal.KindMessage || op.Causation != got.ID || op.Payload != mailnotify.Text("human") {
		t.Fatalf("op = %+v, want the notice to %s caused by %s", op, info.ID, got.ID)
	}
	if m := op.Policy.Message; m.Role != opjournal.RoleNotice || m.When != opjournal.WhenBoundary || m.Wake != opjournal.WakeIfNeeded {
		t.Fatalf("op policy = %+v, want a boundary notice waking if needed", op.Policy)
	}
	if arm, _ := op.Outcome.Effective(); arm != opjournal.ArmSucceeded {
		t.Fatalf("op outcome = %+v, want succeeded", op.Outcome)
	}
	if !strings.HasSuffix(op.ClientKey, mailnotify.OpKey(got.ID)) {
		t.Fatalf("op client key = %q, want the key %q", op.ClientKey, mailnotify.OpKey(got.ID))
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
	var got mailResultBody
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	open, err := st.ops.ListOpen(info.ID)
	if err != nil || len(open) != 1 {
		t.Fatalf("open ops = %+v, %v; want the mail notice", open, err)
	}
	op := open[0]
	if !got.Notified || len(got.NotifyOpIDs) != 1 || got.NotifyOpIDs[0] != op.ID {
		t.Fatalf("result = %+v, want notified with lane op %s", got, op.ID)
	}
	if op.Executor != opjournal.ExecutorLane || op.Producer.Principal != mailnotify.Principal || op.Causation != got.ID ||
		op.Policy.Message.Role != opjournal.RoleNotice || op.Policy.Message.When != opjournal.WhenBoundary || op.Policy.Message.Wake != opjournal.WakeIfNeeded {
		t.Fatalf("op = %+v", op)
	}
	if op.Payload != mailnotify.Text("human") {
		t.Fatalf("payload = %q, want %q", op.Payload, mailnotify.Text("human"))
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
	fs.nudgeQueue = &noticeQueue{}
	srv := New(fs)
	t.Cleanup(srv.waitForBackground)
	h := newTestCityHandlerWith(t, fs, srv)

	rec, got := postMail(t, h, cityURL(fs, "/mail"), "", `{"from":"human","to":"worker","subject":"urgent","notify":true}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
	if got.To != "myrig/worker" {
		t.Fatalf("To = %q, want the configured mailbox myrig/worker", got.To)
	}
	if !got.Notified || got.NotifyError != "" {
		t.Fatalf("result = %+v, want the named session notified", got)
	}
	if count := phase0APISessionCount(t, fs.cityBeadStore); count != 1 {
		t.Fatalf("sessions after notify = %d, want the named session materialized", count)
	}
}

// A reply with notify notifies the reply's recipient, the original sender.
func TestMailReplyNotifyNotifiesTheOriginalSender(t *testing.T) {
	ws, _, srv := noticeEnv(t)
	info := createClaudeTestSession(t, ws.cityBeadStore, ws.sp, "Asker")
	original, err := ws.cityMailProv.Send(info.ID, "human", "question", "?")
	if err != nil {
		t.Fatalf("seed the original message: %v", err)
	}

	rec, got := postMail(t, srv, cityURL(ws, "/mail/")+original.ID+"/reply", "", `{"from":"human","body":"answer","notify":true}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
	if got.To != info.ID || !got.Notified || got.NotifyError != "" {
		t.Fatalf("reply = %+v, want it sent to %s and notified", got, info.ID)
	}
	nudges := mailNudges(ws.sp, info.SessionName)
	if len(nudges) != 1 || !strings.Contains(nudges[0], mailnotify.Text("human")) {
		t.Fatalf("nudges = %q, want exactly one carrying %q", nudges, mailnotify.Text("human"))
	}
}

func TestMailReplyWithoutNotifyDoesNotNotify(t *testing.T) {
	ws, _, srv := noticeEnv(t)
	info := createTestSession(t, ws.cityBeadStore, ws.sp, "Asker")
	original, err := ws.cityMailProv.Send(info.ID, "human", "question", "?")
	if err != nil {
		t.Fatalf("seed the original message: %v", err)
	}

	rec, got := postMail(t, srv, cityURL(ws, "/mail/")+original.ID+"/reply", "", `{"from":"human","body":"answer"}`)
	if rec.Code != http.StatusCreated || got.Notified {
		t.Fatalf("status = %d, reply = %+v; want 201 and not notified", rec.Code, got)
	}
	if n := mailNudges(ws.sp, info.SessionName); len(n) != 0 {
		t.Fatalf("plain reply nudged %q", n)
	}
}

// A dedup repeat, while the first message is unarchived, stores nothing,
// emits no mail.sent event and notifies no one: it answers the first message
// with suppressed true, as gc mail send --dedup does.
func TestMailSendDedupSuppressesARepeatWithoutEventOrNotice(t *testing.T) {
	ws, _, srv := noticeEnv(t)
	info := createClaudeTestSession(t, ws.cityBeadStore, ws.sp, "Recipient")
	body := `{"from":"human","to":"` + info.ID + `","subject":"disk full","notify":true,"dedup":"disk-alert"}`

	_, first := postMail(t, srv, cityURL(ws, "/mail"), "", body)
	if first.Suppressed || !first.Notified {
		t.Fatalf("first send = %+v, want sent and notified", first)
	}
	sentEvents := mailEvents(ws.fakeState, events.MailSent)

	rec, repeat := postMail(t, srv, cityURL(ws, "/mail"), "", body)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
	if !repeat.Suppressed || repeat.ID != first.ID || repeat.Notified {
		t.Fatalf("repeat = %+v, want suppressed, answering %s, not notified", repeat, first.ID)
	}
	if got := mailEvents(ws.fakeState, events.MailSent); got != sentEvents {
		t.Fatalf("mail.sent events = %d after the repeat, want %d", got, sentEvents)
	}
	if n := mailNudges(ws.sp, info.SessionName); len(n) != 1 {
		t.Fatalf("nudges = %d, want only the first send's", len(n))
	}
	msgs, err := ws.cityMailProv.Inbox(first.To)
	if err != nil || len(msgs) != 1 {
		t.Fatalf("Inbox = %d message(s), %v; want only the first", len(msgs), err)
	}
}

// Archiving the first message ends the dedup: the next send is new.
func TestMailSendDedupSendsAgainOnceTheFirstIsArchived(t *testing.T) {
	ws, _, srv := noticeEnv(t)
	info := createTestSession(t, ws.cityBeadStore, ws.sp, "Recipient")
	body := `{"from":"human","to":"` + info.ID + `","subject":"disk full","dedup":"disk-alert"}`

	_, first := postMail(t, srv, cityURL(ws, "/mail"), "", body)
	if err := ws.cityMailProv.Archive(first.ID); err != nil {
		t.Fatalf("archive: %v", err)
	}
	_, second := postMail(t, srv, cityURL(ws, "/mail"), "", body)
	if second.Suppressed || second.ID == first.ID || second.ID == "" {
		t.Fatalf("second = %+v, want a new message after %s was archived", second, first.ID)
	}
}
