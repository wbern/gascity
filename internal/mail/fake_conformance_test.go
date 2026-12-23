package mail_test

import (
	"errors"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/mail"
	"github.com/gastownhall/gascity/internal/mail/mailtest"
)

var _ mail.Provider = (*mail.Fake)(nil)

func TestFakeConformance(t *testing.T) {
	mailtest.RunProviderTests(t, func(_ *testing.T) mail.Provider {
		return mail.NewFake()
	})
}

func TestFakeUsesSuppliedClockAndThreadIDs(t *testing.T) {
	times := []time.Time{
		time.Date(2026, time.July, 16, 10, 0, 0, 0, time.UTC),
		time.Date(2026, time.July, 16, 10, 1, 0, 0, time.UTC),
		time.Date(2026, time.July, 16, 10, 2, 0, 0, time.UTC),
	}
	threadIDs := []string{"thread-first", "thread-second"}
	nextTime := 0
	nextThreadID := 0
	fake := mail.NewFakeWithOptions(mail.FakeOptions{
		Now: func() time.Time {
			value := times[nextTime]
			nextTime++
			return value
		},
		NewThreadID: func() string {
			value := threadIDs[nextThreadID]
			nextThreadID++
			return value
		},
	})

	first, err := fake.Send("alice", "bob", "first", "first body")
	if err != nil {
		t.Fatalf("Send first: %v", err)
	}
	reply, err := fake.Reply(first.ID, "bob", "reply", "reply body")
	if err != nil {
		t.Fatalf("Reply: %v", err)
	}
	second, err := fake.Send("alice", "bob", "second", "second body")
	if err != nil {
		t.Fatalf("Send second: %v", err)
	}

	if !first.CreatedAt.Equal(times[0]) || !reply.CreatedAt.Equal(times[1]) || !second.CreatedAt.Equal(times[2]) {
		t.Errorf("CreatedAt values = [%v %v %v], want %v", first.CreatedAt, reply.CreatedAt, second.CreatedAt, times)
	}
	if first.ThreadID != threadIDs[0] || reply.ThreadID != threadIDs[0] || second.ThreadID != threadIDs[1] {
		t.Errorf("ThreadID values = [%q %q %q], want [%q %q %q]", first.ThreadID, reply.ThreadID, second.ThreadID, threadIDs[0], threadIDs[0], threadIDs[1])
	}
}

var _ mail.ThreadSender = (*mail.Fake)(nil)

func TestFakeSendInThread(t *testing.T) {
	f := mail.NewFake()
	first, err := f.Send("devops", "human", "s", "b")
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.SendInThread("devops", "human", "s2", "b2", first.ID)
	if err != nil {
		t.Fatalf("SendInThread: %v", err)
	}
	if second.ThreadID != first.ThreadID || second.To != "human" {
		t.Fatalf("second = %+v, first = %+v", second, first)
	}
	if thread, _ := f.Thread(first.ID); len(thread) != 2 {
		t.Fatalf("thread has %d messages, want 2", len(thread))
	}
	if _, err := f.SendInThread("devops", "mayor", "s", "b", first.ID); !errors.Is(err, mail.ErrThreadRecipientMismatch) {
		t.Fatalf("different recipient err = %v", err)
	}
	if _, err := f.SendInThread("devops", "human", "s", "b", "nope"); !errors.Is(err, mail.ErrNotFound) {
		t.Fatalf("missing id err = %v", err)
	}
	if got := len(f.Messages()); got != 2 {
		t.Fatalf("fake has %d messages, want 2 (refusals send nothing)", got)
	}
}
