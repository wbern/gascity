package session

import "time"

// StampLastNudgeDelivered records t as the last time a nudge was delivered
// live to session id (MetadataLastNudgeDeliveredAt), best effort: the
// delivery already landed, so a write that fails must not make its caller
// deliver again. A nil or unbacked store, or an empty id, records nothing.
func (s *Store) StampLastNudgeDelivered(id string, t time.Time) {
	if !s.Backed() || id == "" {
		return
	}
	_ = s.SetMarker(id, MetadataLastNudgeDeliveredAt, t.UTC().Format(time.RFC3339))
}
