package api

import "github.com/gastownhall/gascity/internal/nudgequeue"

// NoticeQueue is the optional NudgeQueue extension a queued notice writes
// through: Enqueue queues an item durably, saving its shadow first, and
// Rollback dead-letters an item after the action that queued it failed (a
// managed wake, say). The controller's queue implements it; a NudgeQueue that
// does not cannot take a notice the API queues.
type NoticeQueue interface {
	Enqueue(item nudgequeue.Item) error
	Rollback(item nudgequeue.Item, reason string) error
}

// NudgeDispatcherWaker is the optional State extension through which the API
// wakes the controller's nudge dispatcher after a durable enqueue, so a queued
// notice is delivered within the second instead of at the next patrol tick.
// The wake is best effort: the patrol tick delivers a notice whose wake is
// lost.
type NudgeDispatcherWaker interface {
	WakeNudgeDispatcher()
}
