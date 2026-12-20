package main

import (
	"path/filepath"
	"strings"

	"github.com/gastownhall/gascity/internal/runtime"
)

// runtimeCityProvenance says whether a runtime was started by this city, as
// read from the GC_CITY_PATH every gc-started session carries.
type runtimeCityProvenance int

const (
	// runtimeCityOurs: GC_CITY_PATH names this city.
	runtimeCityOurs runtimeCityProvenance = iota
	// runtimeCityUnreadable: GC_CITY_PATH is unset, empty, or cannot be read.
	runtimeCityUnreadable
	// runtimeCityForeign: GC_CITY_PATH names another city.
	runtimeCityForeign
)

// runtimeCityProvenanceOf reads name's GC_CITY_PATH and compares it with
// cityPath. Only runtimeCityOurs proves the runtime belongs to this city; a
// session started outside gc on the same server (e.g. a plain
// `tmux new-session` from inside an agent pane) reads unreadable.
func runtimeCityProvenanceOf(sp runtime.Provider, name, cityPath string) runtimeCityProvenance {
	city, err := sp.GetMeta(name, "GC_CITY_PATH")
	switch {
	case err != nil || strings.TrimSpace(city) == "":
		return runtimeCityUnreadable
	case filepath.Clean(strings.TrimSpace(city)) != filepath.Clean(cityPath):
		return runtimeCityForeign
	}
	return runtimeCityOurs
}
