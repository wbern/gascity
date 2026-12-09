package beads

// GetOverlayStore is a Store whose Get is answered by a caller-supplied
// function; every other method, writes included, is the wrapped Store's. A
// caller uses it to serve point reads from somewhere else (a pooled read
// handle, a per-invocation memo) while every write stays on the store it
// wraps.
//
// It is not a class layer: As and the XFor helpers do not see through it, so
// the wrapped store's optional capabilities are hidden behind it, as they are
// behind any wrapper that embeds the Store interface.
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
