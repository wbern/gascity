package session

import (
	"strings"

	"github.com/gastownhall/gascity/internal/beads"
)

// ExactMetadataSessionCandidates returns session beads matching any exact
// metadata filter. Each filter must contain exactly one key/value pair; empty
// filters are ignored. Results are deduplicated by bead ID in query order.
func ExactMetadataSessionCandidates(store beads.SessionStore, includeClosed bool, filters ...map[string]string) ([]beads.Bead, error) {
	return exactMetadataSessionCandidates(store, includeClosed, "", filters...)
}

// ExactMetadataSessionCandidatesWithStatus returns session beads matching any
// exact metadata filter and the requested bead status.
func ExactMetadataSessionCandidatesWithStatus(store beads.SessionStore, status string, filters ...map[string]string) ([]beads.Bead, error) {
	return exactMetadataSessionCandidates(store, false, strings.TrimSpace(status), filters...)
}

// ExactMetadataSessionCandidatesInfo is the session.Info-projecting sibling of
// ExactMetadataSessionCandidates: it returns the projected session.Info of each
// candidate bead, applying the codec once here at the store edge so no raw bead
// escapes. It shares the dedup / query order / IsSessionBeadOrRepairable
// semantics of ExactMetadataSessionCandidates. It is the typed feed for the
// named-session retire lane, which needs only Info fields per candidate.
func ExactMetadataSessionCandidatesInfo(store beads.SessionStore, includeClosed bool, filters ...map[string]string) ([]Info, error) {
	candidates, err := exactMetadataSessionCandidates(store, includeClosed, "", filters...)
	if err != nil {
		return nil, err
	}
	out := make([]Info, 0, len(candidates))
	for _, b := range candidates {
		out = append(out, infoFromPersistedBead(b))
	}
	return out, nil
}

func exactMetadataSessionCandidates(store beads.SessionStore, includeClosed bool, status string, filters ...map[string]string) ([]beads.Bead, error) {
	if store == (beads.SessionStore{}) {
		return nil, nil
	}
	seenQueries := make(map[string]bool, len(filters))
	seenBeads := make(map[string]bool)
	candidates := make([]beads.Bead, 0, len(filters))
	for _, filter := range filters {
		if len(filter) != 1 {
			continue
		}
		var key, value string
		for k, v := range filter {
			key = strings.TrimSpace(k)
			value = strings.TrimSpace(v)
		}
		if key == "" || value == "" {
			continue
		}
		queryKey := key + "\x00" + value
		if seenQueries[queryKey] {
			continue
		}
		seenQueries[queryKey] = true
		query := beads.ListQuery{
			Metadata: map[string]string{key: value},
		}
		if status != "" {
			query.Status = status
		} else {
			query.IncludeClosed = includeClosed
		}
		items, err := store.List(query)
		if err != nil {
			return nil, err
		}
		for _, b := range items {
			if seenBeads[b.ID] || !IsSessionBeadOrRepairable(b) {
				continue
			}
			RepairEmptyType(store, &b)
			seenBeads[b.ID] = true
			candidates = append(candidates, b)
		}
	}
	return candidates, nil
}

// SessionCandidateIndex answers several exact-metadata candidate lookups from
// ONE read of the session beads, instead of one store.List per metadata field.
//
// The store's ListQuery can only AND metadata fields, so "session_name = x OR
// alias = x OR agent_name = x ..." used to cost one store.List — a full scan
// of the issue metadata on bd/Dolt backends — per field. The candidate set
// those scans fed is, by construction, the session-shaped subset of the store
// (every row was filtered through IsSessionBeadOrRepairable). This index reads
// exactly that subset once, through ListAllSessionBeads' Type ∪ Label union
// (both legs are indexed, bounded reads), and matches the metadata fields in
// memory with the store's own exact-equality semantics.
//
// Exact reproduces ExactMetadataSessionCandidates' contract over the index:
// one result group per filter in argument order, duplicate filters and
// malformed filters skipped, rows deduplicated by ID in that group order, and
// RepairEmptyType applied to each returned row.
type SessionCandidateIndex struct {
	store beads.SessionStore
	rows  []beads.Bead
}

// LoadSessionCandidateIndex reads every session bead (closed ones too when
// includeClosed is set) with a single ListAllSessionBeads call. Any error,
// including a PartialResultError, fails the load: the per-field lookups it
// replaces returned no rows on any List error, and a partial row set must not
// be mistaken for "no collision".
func LoadSessionCandidateIndex(store beads.SessionStore, includeClosed bool) (*SessionCandidateIndex, error) {
	if store == (beads.SessionStore{}) {
		return &SessionCandidateIndex{}, nil
	}
	rows, err := ListAllSessionBeads(store, beads.ListQuery{IncludeClosed: includeClosed})
	if err != nil {
		return nil, err
	}
	return &SessionCandidateIndex{store: store, rows: rows}, nil
}

// Exact returns the indexed session beads matching any exact metadata
// filter, in the same order and with the same deduplication and repair as
// ExactMetadataSessionCandidates would return them from per-filter queries.
func (idx *SessionCandidateIndex) Exact(filters ...map[string]string) []beads.Bead {
	if idx == nil {
		return nil
	}
	seenQueries := make(map[string]bool, len(filters))
	seenBeads := make(map[string]bool)
	candidates := make([]beads.Bead, 0, len(filters))
	for _, filter := range filters {
		key, value, ok := exactMetadataFilter(filter)
		if !ok {
			continue
		}
		queryKey := key + "\x00" + value
		if seenQueries[queryKey] {
			continue
		}
		seenQueries[queryKey] = true
		for i := range idx.rows {
			b := &idx.rows[i]
			if seenBeads[b.ID] || b.Metadata[key] != value {
				continue
			}
			RepairEmptyType(idx.store, b)
			seenBeads[b.ID] = true
			candidates = append(candidates, *b)
		}
	}
	return candidates
}

// WithLabel returns the indexed session beads carrying label, in index order.
// Unlike Exact it does not repair rows: it stands in for a raw
// store.List(ListQuery{Label: label}) whose callers repair what they select.
func (idx *SessionCandidateIndex) WithLabel(label string) []beads.Bead {
	if idx == nil || label == "" {
		return nil
	}
	var out []beads.Bead
	for _, b := range idx.rows {
		for _, l := range b.Labels {
			if l == label {
				out = append(out, b)
				break
			}
		}
	}
	return out
}

// exactMetadataSessionCandidatesOneRead is ExactMetadataSessionCandidates
// served from a single SessionCandidateIndex read instead of one store.List
// per filter. It issues no read at all when no filter is usable, as the
// per-filter form did.
func exactMetadataSessionCandidatesOneRead(store beads.SessionStore, includeClosed bool, filters ...map[string]string) ([]beads.Bead, error) {
	if store == (beads.SessionStore{}) {
		return nil, nil
	}
	usable := false
	for _, filter := range filters {
		if _, _, ok := exactMetadataFilter(filter); ok {
			usable = true
			break
		}
	}
	if !usable {
		return nil, nil
	}
	idx, err := LoadSessionCandidateIndex(store, includeClosed)
	if err != nil {
		return nil, err
	}
	return idx.Exact(filters...), nil
}

// sessionNameIdentityFields are the metadata fields a session name can collide
// with, in the order the availability checks judge them.
var sessionNameIdentityFields = []string{"session_name", "alias", "agent_name", "template", "common_name"}

func sessionNameIdentityFilters(name string, fields []string) []map[string]string {
	filters := make([]map[string]string, 0, len(fields))
	for _, field := range fields {
		filters = append(filters, map[string]string{field: name})
	}
	return filters
}

// sessionNameHolderCandidates returns the rows
// ensureSessionNameAvailableForSelfAndOwner judges for name: every session
// bead holding it as session_name, closed ones included (a session name is a
// permanent identity), followed by the OPEN session beads holding it as alias,
// agent_name, template or common_name.
//
// It is ExactMetadataSessionCandidates(store, true, <the five fields>) minus
// only the closed beads matched through a field other than session_name —
// rows that check skips unconditionally (a closed bead that does not hold the
// name as session_name never collides). It costs one targeted
// closed-inclusive metadata query instead of five, plus one read of the open
// session beads.
func sessionNameHolderCandidates(store beads.SessionStore, name string) ([]beads.Bead, error) {
	holders, err := ExactMetadataSessionCandidates(store, true, map[string]string{"session_name": name})
	if err != nil {
		return nil, err
	}
	live, err := exactMetadataSessionCandidatesOneRead(store, false, sessionNameIdentityFilters(name, sessionNameIdentityFields)...)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool, len(holders))
	for _, b := range holders {
		seen[b.ID] = true
	}
	for _, b := range live {
		if !seen[b.ID] {
			seen[b.ID] = true
			holders = append(holders, b)
		}
	}
	return holders, nil
}

// exactMetadataFilter unpacks a single-pair exact metadata filter the way
// exactMetadataSessionCandidates does: exactly one pair, key and value
// trimmed, neither empty.
func exactMetadataFilter(filter map[string]string) (string, string, bool) {
	if len(filter) != 1 {
		return "", "", false
	}
	var key, value string
	for k, v := range filter {
		key = strings.TrimSpace(k)
		value = strings.TrimSpace(v)
	}
	if key == "" || value == "" {
		return "", "", false
	}
	return key, value, true
}
