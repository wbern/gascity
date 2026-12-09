package beads

// GetOverlayStore is a Store whose Get is answered by a caller-supplied
// function; every other method, writes included, is the wrapped Store's. A
// caller uses it to serve point reads from somewhere else (a pooled read
// handle, a per-invocation memo) while every write stays on the store it
// wraps.
//
// KNOWN DEBT — read before using it anywhere new (tracked in gcw-s16mn):
//
//   - It hides capabilities. It is not a class layer: As and the XFor
//     helpers do not see through it, so any optional capability of the
//     wrapped store is invisible to code handed the wrapper, which then takes
//     its no-capability fallback path. Hand it only to code that needs plain
//     Store methods, never to code that probes the store with As.
//   - Only CloseAll invalidates. beforeCloseAll runs before CloseAll; no other
//     write (Update, SetMetadata, Close, ...) touches the Get source, so a Get
//     after such a write through the wrapper can return the pre-write bead
//     when get serves from a memo.
//   - It exists to keep cmd/gc's hook claim path inside the typed-store
//     boundary (storeclass lint) without a redesign; its only callers are in
//     cmd/gc/cmd_hook_claim.go. It is fork-local and must not go upstream
//     as is: the fix is a layer As can unwrap, or ancestry reads that take a
//     read-only typed handle instead of a full Store.
type GetOverlayStore struct {
	Store
	get            func(id string) (Bead, error)
	beforeCloseAll func()
}

// NewGetOverlayStore wraps base so that Get calls get. beforeCloseAll, when
// non-nil, runs before each CloseAll reaches base, so whatever answers get
// can drop what the close is about to change.
func NewGetOverlayStore(base Store, get func(id string) (Bead, error), beforeCloseAll func()) *GetOverlayStore {
	return &GetOverlayStore{Store: base, get: get, beforeCloseAll: beforeCloseAll}
}

// Get reads one bead through the overlay's get function.
func (s *GetOverlayStore) Get(id string) (Bead, error) {
	return s.get(id)
}

// CloseAll runs the overlay's beforeCloseAll hook, then closes through the
// wrapped store.
func (s *GetOverlayStore) CloseAll(ids []string, metadata map[string]string) (int, error) {
	if s.beforeCloseAll != nil {
		s.beforeCloseAll()
	}
	return s.Store.CloseAll(ids, metadata)
}
