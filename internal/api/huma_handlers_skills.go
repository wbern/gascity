package api

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/gastownhall/gascity/internal/api/apierr"
	"github.com/gastownhall/gascity/internal/config"
	"github.com/gastownhall/gascity/internal/materialize"
	"github.com/gastownhall/gascity/internal/pathutil"
)

const (
	// skillFileReadLimit caps the bytes of one skill file a response carries.
	skillFileReadLimit = 64 * 1024
	// skillFileListLimit caps the files listed for one skill directory.
	skillFileListLimit = 200
	// skillMarkdown is the file every skill directory holds.
	skillMarkdown = "SKILL.md"

	skillScopeCity        = "city"
	skillScopeRigPrefix   = "rig:"
	skillScopeAgentPrefix = "agent:"
)

// skillListDescription is the published contract of GET /skills.
const skillListDescription = "The skills the city's agents can receive, read from the skill directories on every request (never cached, so a SKILL.md edit shows at once). " +
	"Each row is a skill name as one scope sees it. A name every scope resolves to the same directory is one `city` row; " +
	"a rig whose own pack imports resolve a name to another directory, or that only they provide, adds a `rig:<rig>` row; " +
	"an agent's private skills are rows of scope `agent:<qualified agent name>`. " +
	"`agents` lists who receives each row, by the resolution the skill materializer uses: shared catalogs, then the agent's private skills, then skill_include/skill_exclude; an agent whose provider has no skill directory receives none. " +
	"With `agent`, only the rows that agent receives are listed. " +
	"Paths are relative to the skills directory the skill was found in, never absolute. A catalog that cannot be read leaves the list partial."

// skillGetDescription is the published contract of GET /skill/{name}.
const skillGetDescription = "One skill's SKILL.md, or with `file` another file of its directory, as UTF-8 text capped at 64 KiB (`truncated` marks a cut), " +
	"together with the files of its directory (at most 200, dotfiles left out). " +
	"`scope` picks the row when a name has several; without it the `city` row is read, or the name's only row, and a name in several non-city scopes is refused with 409 `ambiguous-reference`. " +
	"An absolute `file`, one that leaves the skill directory, or one whose symlink resolves outside it is refused with 400; a file that is missing, a directory or a dotfile is 404 `skill-file-not-found`; a file that is not UTF-8 text is 415 `skill-file-not-text`."

// skillKey identifies one catalog row: a skill name as one scope sees it.
type skillKey struct {
	name  string
	scope string
}

// skillCatalog is the city's skills as GET /skills projects them, computed
// from the config on every request. Every agent's set comes from
// materialize.ResolveAgentSkills, the resolution the materializer itself
// uses, so the catalog cannot disagree with what agents receive.
type skillCatalog struct {
	rows map[skillKey]*skillCatalogRow
	// agentRows maps a qualified agent name to the rows of the skills
	// that agent receives.
	agentRows map[string][]skillKey
	// partialErrors names the catalogs that could not be read. They are
	// sanitized: the full errors, which carry host paths, go to the log.
	partialErrors []string
}

type skillCatalogRow struct {
	key    skillKey
	entry  materialize.SkillEntry
	agents []string
}

// buildSkillCatalog reads every skill catalog cfg declares: the city's
// shared catalog, each rig's shared catalog where the rig's own pack
// imports make it differ, and each agent's private skills directory.
//
// A name whose source directory is the same in a rig's catalog as in the
// city's is a city row: a rig row appears only for a name the rig's
// imports resolve to a different directory, or that only they provide.
// An agent's private skills are rows of scope agent:<qualified name>, so
// two agents can hold private skills of the same name.
func buildSkillCatalog(cfg *config.City) *skillCatalog {
	cat := &skillCatalog{
		rows:      make(map[skillKey]*skillCatalogRow),
		agentRows: make(map[string][]skillKey),
	}
	if cfg == nil {
		return cat
	}

	city, err := materialize.LoadSharedCatalog(cfg, "")
	if err != nil {
		cat.fail("city shared skill catalog", err)
	}
	cityByName := make(map[string]string, len(city.Entries))
	for _, e := range city.Entries {
		cityByName[e.Name] = e.Source
		cat.add(skillKey{e.Name, skillScopeCity}, e)
	}

	shared := map[string]*materialize.CityCatalog{"": &city}
	for _, rig := range cfg.Rigs {
		if len(cfg.RigPackSkills[rig.Name]) == 0 {
			shared[rig.Name] = &city
			continue
		}
		rc, err := materialize.LoadSharedCatalog(cfg, rig.Name)
		if err != nil {
			cat.fail("rig "+rig.Name+" shared skill catalog", err)
		}
		shared[rig.Name] = &rc
		for _, e := range rc.Entries {
			if src, ok := cityByName[e.Name]; ok && src == e.Source {
				continue
			}
			cat.add(skillKey{e.Name, skillScopeRigPrefix + rig.Name}, e)
		}
	}

	for i := range cfg.Agents {
		agent := &cfg.Agents[i]
		qn := agent.QualifiedName()
		agentScope := skillScopeAgentPrefix + qn
		localByName := make(map[string]string)
		var localErr error
		if agent.SkillsDir != "" {
			var local materialize.AgentCatalog
			local, localErr = materialize.LoadAgentCatalog(agent.SkillsDir)
			for _, e := range local.Entries {
				localByName[e.Name] = e.Source
				cat.add(skillKey{e.Name, agentScope}, e)
			}
		}

		rig := materialize.AgentRigScope(agent, cfg.Rigs)
		var warn strings.Builder
		resolved := materialize.ResolveAgentSkills(shared[rig], agent, cfg.Workspace.Provider, cfg.Providers, &warn)
		// The resolver reports an unreadable private catalog itself; the
		// load above reports it only for an agent the resolver skips (a
		// provider without a skill directory), so it is recorded once.
		switch {
		case warn.Len() > 0:
			cat.fail("agent "+qn+" private skills", errors.New(strings.TrimSpace(warn.String())))
		case localErr != nil:
			cat.fail("agent "+qn+" private skills", localErr)
		}
		for _, e := range resolved {
			key := skillKey{e.Name, skillScopeCity}
			switch {
			case localByName[e.Name] == e.Source:
				key.scope = agentScope
			case rig != "":
				if src, ok := cityByName[e.Name]; !ok || src != e.Source {
					key.scope = skillScopeRigPrefix + rig
				}
			}
			row := cat.add(key, e)
			row.agents = append(row.agents, qn)
			cat.agentRows[qn] = append(cat.agentRows[qn], key)
		}
	}
	return cat
}

// add returns the row for key, creating it from e when absent.
func (c *skillCatalog) add(key skillKey, e materialize.SkillEntry) *skillCatalogRow {
	if row, ok := c.rows[key]; ok {
		return row
	}
	row := &skillCatalogRow{key: key, entry: e}
	c.rows[key] = row
	return row
}

func (c *skillCatalog) fail(what string, err error) {
	log.Printf("api: skills catalog: reading %s: %v", what, err)
	c.partialErrors = append(c.partialErrors, "reading "+what+" failed; the supervisor log has the error")
}

// sortedRows returns rows ordered by name, then city before rig scopes
// before agent scopes, then scope.
func sortedRows(rows []*skillCatalogRow) []*skillCatalogRow {
	sort.Slice(rows, func(i, j int) bool {
		a, b := rows[i].key, rows[j].key
		if a.name != b.name {
			return a.name < b.name
		}
		if ra, rb := skillScopeRank(a.scope), skillScopeRank(b.scope); ra != rb {
			return ra < rb
		}
		return a.scope < b.scope
	})
	return rows
}

func skillScopeRank(scope string) int {
	switch {
	case scope == skillScopeCity:
		return 0
	case strings.HasPrefix(scope, skillScopeRigPrefix):
		return 1
	default:
		return 2
	}
}

// skillRelPath is the skill directory relative to the skills directory
// it was found in. Every catalog lists its skills as direct children of
// its root, so that is the directory's own name.
func skillRelPath(e materialize.SkillEntry) string {
	return filepath.Base(e.Source)
}

func (r *skillCatalogRow) response() skillResponse {
	agents := slices.Clone(r.agents)
	if agents == nil {
		agents = []string{}
	}
	sort.Strings(agents)
	return skillResponse{
		Name:        r.key.name,
		Description: r.entry.Description,
		Origin:      r.entry.Origin,
		Scope:       r.key.scope,
		Path:        skillRelPath(r.entry),
		Agents:      agents,
	}
}

// humaHandleSkillList is the Huma-typed handler for
// GET /v0/city/{cityName}/skills.
func (s *Server) humaHandleSkillList(_ context.Context, input *SkillListInput) (*ListOutput[skillResponse], error) {
	index := s.latestIndex()
	cfg := s.state.Config()

	var filterAgent string
	if input.Agent != "" {
		a, ok := findAgent(cfg, input.Agent)
		if !ok {
			return nil, apierr.AgentNotFound.Msg("agent " + input.Agent + " not found")
		}
		filterAgent = a.QualifiedName()
	}

	cat := buildSkillCatalog(cfg)
	var rows []*skillCatalogRow
	if filterAgent != "" {
		for _, key := range cat.agentRows[filterAgent] {
			rows = append(rows, cat.rows[key])
		}
	} else {
		for _, row := range cat.rows {
			rows = append(rows, row)
		}
	}
	items := make([]skillResponse, 0, len(rows))
	for _, row := range sortedRows(rows) {
		items = append(items, row.response())
	}
	return &ListOutput[skillResponse]{
		Index: index,
		Body: ListBody[skillResponse]{
			Items:         items,
			Total:         len(items),
			Partial:       len(cat.partialErrors) > 0,
			PartialErrors: cat.partialErrors,
		},
	}, nil
}

// humaHandleSkillGet is the Huma-typed handler for
// GET /v0/city/{cityName}/skill/{name}.
func (s *Server) humaHandleSkillGet(_ context.Context, input *SkillGetInput) (*IndexOutput[skillDetailResponse], error) {
	index := s.latestIndex()
	if input.Scope != "" && !validSkillScope(input.Scope) {
		return nil, apierr.InvalidRequest.Msg("scope " + input.Scope + " is not city, rig:<rig> or agent:<agent>")
	}
	file := skillMarkdown
	if input.File != "" {
		file = input.File
	}
	rel, err := localSkillFilePath(file)
	if err != nil {
		return nil, err
	}

	row, err := buildSkillCatalog(s.state.Config()).lookup(input.Name, input.Scope)
	if err != nil {
		return nil, err
	}
	content, truncated, err := readSkillFile(row.entry.Source, rel)
	if err != nil {
		return nil, err
	}
	files, filesTruncated := listSkillFiles(row.entry.Source)
	return &IndexOutput[skillDetailResponse]{
		Index: index,
		Body: skillDetailResponse{
			Name:           row.key.name,
			Description:    row.entry.Description,
			Origin:         row.entry.Origin,
			Scope:          row.key.scope,
			Path:           skillRelPath(row.entry),
			File:           filepath.ToSlash(rel),
			Content:        content,
			Truncated:      truncated,
			Files:          files,
			FilesTruncated: filesTruncated,
		},
	}, nil
}

func validSkillScope(scope string) bool {
	if scope == skillScopeCity {
		return true
	}
	for _, prefix := range []string{skillScopeRigPrefix, skillScopeAgentPrefix} {
		if rest, ok := strings.CutPrefix(scope, prefix); ok && strings.TrimSpace(rest) != "" {
			return true
		}
	}
	return false
}

// lookup finds the row for name in scope. Without a scope it takes the
// city row, else the name's only row; a name in several non-city scopes
// is ambiguous.
func (c *skillCatalog) lookup(name, scope string) (*skillCatalogRow, error) {
	if scope != "" {
		row, ok := c.rows[skillKey{name, scope}]
		if !ok {
			return nil, apierr.SkillNotFound.Msg("skill " + name + " not found in scope " + scope)
		}
		return row, nil
	}
	if row, ok := c.rows[skillKey{name, skillScopeCity}]; ok {
		return row, nil
	}
	var matches []*skillCatalogRow
	for key, row := range c.rows {
		if key.name == name {
			matches = append(matches, row)
		}
	}
	switch len(matches) {
	case 0:
		return nil, apierr.SkillNotFound.Msg("skill " + name + " not found")
	case 1:
		return matches[0], nil
	}
	scopes := make([]string, 0, len(matches))
	for _, row := range sortedRows(matches) {
		scopes = append(scopes, row.key.scope)
	}
	return nil, apierr.AmbiguousReference.Msg("skill " + name + " exists in scopes " + strings.Join(scopes, ", ") + "; pass scope")
}

// localSkillFilePath validates a requested file path and returns it in
// host form. A path that is absolute or leaves its directory is refused
// (400); a dotfile, or a file under a dot directory, is not found (404),
// as the file list leaves them out.
func localSkillFilePath(file string) (string, error) {
	rel := filepath.FromSlash(file)
	if filepath.IsAbs(rel) || !filepath.IsLocal(rel) {
		// The path is not echoed: an absolute one is a host path.
		return "", apierr.InvalidRequest.Msg("file must be a relative path inside the skill directory")
	}
	rel = filepath.Clean(rel)
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if strings.HasPrefix(part, ".") {
			return "", apierr.SkillFileNotFound.Msg("skill file " + file + " not found")
		}
	}
	return rel, nil
}

// readSkillFile reads at most skillFileReadLimit bytes of rel under
// skillDir. The containment check resolves symlinks, so a link that
// points out of the skill directory is refused; the read itself goes
// through os.Root, which refuses an escape a concurrent rename could
// open between the check and the read.
func readSkillFile(skillDir, rel string) (string, bool, error) {
	candidate := filepath.Join(skillDir, rel)
	info, err := os.Stat(candidate)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", false, apierr.SkillFileNotFound.Msg("skill file " + filepath.ToSlash(rel) + " not found")
		}
		return "", false, skillReadError(rel, err)
	}
	if !pathutil.PathWithin(skillDir, candidate) {
		return "", false, apierr.InvalidRequest.Msg("file " + filepath.ToSlash(rel) + " resolves outside the skill directory")
	}
	if !info.Mode().IsRegular() {
		return "", false, apierr.SkillFileNotFound.Msg("skill file " + filepath.ToSlash(rel) + " is not a regular file")
	}

	root, err := os.OpenRoot(skillDir)
	if err != nil {
		return "", false, skillReadError(rel, err)
	}
	defer root.Close() //nolint:errcheck // read-only handle
	f, err := root.Open(rel)
	if err != nil {
		return "", false, skillReadError(rel, err)
	}
	defer f.Close() //nolint:errcheck // read-only handle
	data, err := io.ReadAll(io.LimitReader(f, skillFileReadLimit+1))
	if err != nil {
		return "", false, skillReadError(rel, err)
	}
	truncated := len(data) > skillFileReadLimit
	if truncated {
		data = trimPartialRune(data[:skillFileReadLimit])
	}
	if !utf8.Valid(data) {
		return "", false, apierr.SkillFileNotText.Msg("skill file " + filepath.ToSlash(rel) + " is not UTF-8 text")
	}
	return string(data), truncated, nil
}

func skillReadError(rel string, err error) error {
	log.Printf("api: reading skill file %s: %v", rel, err)
	return apierr.Internal.Msg("reading skill file " + filepath.ToSlash(rel) + " failed")
}

// trimPartialRune drops an incomplete UTF-8 sequence that a byte cap cut
// off the end of data.
func trimPartialRune(data []byte) []byte {
	start := len(data) - 1
	for start > 0 && len(data)-start < utf8.UTFMax && !utf8.RuneStart(data[start]) {
		start--
	}
	if start >= 0 && !utf8.FullRune(data[start:]) {
		return data[:start]
	}
	return data
}

// listSkillFiles returns the regular files under skillDir relative to it,
// sorted, without dotfiles, dot directories, or symlinks that leave the
// directory, and at most skillFileListLimit of them. WalkDir does not
// descend into a symlinked directory.
func listSkillFiles(skillDir string) ([]string, bool) {
	files := []string{}
	truncated := false
	err := filepath.WalkDir(skillDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			if path == skillDir {
				return err
			}
			return nil
		}
		if path == skillDir {
			return nil
		}
		if strings.HasPrefix(d.Name(), ".") {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			info, statErr := os.Stat(path)
			if statErr != nil || !info.Mode().IsRegular() || !pathutil.PathWithin(skillDir, path) {
				return nil
			}
		} else if !d.Type().IsRegular() {
			return nil
		}
		if len(files) == skillFileListLimit {
			truncated = true
			return filepath.SkipAll
		}
		rel, relErr := filepath.Rel(skillDir, path)
		if relErr != nil {
			return nil
		}
		files = append(files, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		log.Printf("api: listing skill directory %s: %v", skillDir, err)
	}
	sort.Strings(files)
	return files, truncated
}

// agentSkillNames returns the sorted names of the skills agent receives,
// from the same resolution the materializer uses. A catalog read error,
// the resolver's warning included, goes to the supervisor log, and the
// skills that could be read are returned.
func agentSkillNames(cfg *config.City, agent *config.Agent) []string {
	if cfg == nil || agent == nil {
		return nil
	}
	shared, err := materialize.LoadSharedCatalog(cfg, materialize.AgentRigScope(agent, cfg.Rigs))
	if err != nil {
		log.Printf("api: agent %s: reading shared skill catalog: %v", agent.QualifiedName(), err)
	}
	var warn strings.Builder
	resolved := materialize.ResolveAgentSkills(&shared, agent, cfg.Workspace.Provider, cfg.Providers, &warn)
	if warn.Len() > 0 {
		log.Printf("api: agent %s: %s", agent.QualifiedName(), strings.TrimSpace(warn.String()))
	}
	names := make([]string, 0, len(resolved))
	for _, e := range resolved {
		names = append(names, e.Name)
	}
	sort.Strings(names)
	return names
}

// agentPromptTemplatePath returns the agent's prompt template path for the
// wire, never absolute: relative to the city root when the template is in
// the city directory, else relative to the directory that declares the
// agent (a pack outside the city), else the file name alone.
func agentPromptTemplatePath(agent config.Agent, cityPath string) string {
	tmpl := strings.TrimSpace(agent.PromptTemplate)
	if tmpl == "" {
		return ""
	}
	abs := tmpl
	if !filepath.IsAbs(abs) {
		abs = filepath.Join(cityPath, abs)
	}
	for _, root := range []string{cityPath, agent.SourceDir} {
		if root == "" {
			continue
		}
		if rel, err := filepath.Rel(root, abs); err == nil && filepath.IsLocal(rel) {
			return filepath.ToSlash(rel)
		}
	}
	return filepath.Base(abs)
}
