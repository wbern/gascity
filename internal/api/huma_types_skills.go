package api

// Per-domain Huma input/output types for the skills catalog handler
// group; mirrors the layout of huma_handlers_skills.go.

// --- Skill response body types ---

// skillResponse is one row of GET /v0/city/{cityName}/skills: a skill as
// one scope sees it. A name resolved to the same source directory in every
// scope is one city row; a rig whose own pack imports put a different
// directory under that name gets its own rig row, and an agent's private
// skill is a row of its own agent scope.
type skillResponse struct {
	Name        string   `json:"name" doc:"Skill name. A skill imported under a pack binding carries the binding as a prefix (core.gc-work)."`
	Description string   `json:"description,omitempty" doc:"The description field of the SKILL.md frontmatter, when present."`
	Origin      string   `json:"origin" doc:"Catalog the skill comes from: city (the city pack's skills directory), the pack binding or bootstrap pack name that imported it, or agent (the agent's private skills directory)."`
	Scope       string   `json:"scope" doc:"Scope the row belongs to: city, rig:<rig> for a skill a rig's pack imports resolve differently from the city, or agent:<qualified agent name> for an agent's private skill. With the name it identifies the row, and GET /skill/{name}?scope= takes it as is."`
	Path        string   `json:"path" doc:"The skill's directory relative to the skills directory it was found in. Never an absolute host path."`
	Agents      []string `json:"agents" doc:"Qualified names of the configured agents that receive this skill, after skill_include/skill_exclude and the provider's skill support are applied. Sorted; empty when no agent receives it."`
}

// skillDetailResponse is the body of GET /v0/city/{cityName}/skill/{name}.
type skillDetailResponse struct {
	Name           string   `json:"name" doc:"Skill name."`
	Description    string   `json:"description,omitempty" doc:"The description field of the SKILL.md frontmatter, when present."`
	Origin         string   `json:"origin" doc:"Catalog the skill comes from, as in the skills list."`
	Scope          string   `json:"scope" doc:"Scope of the skill that was read, as in the skills list."`
	Path           string   `json:"path" doc:"The skill's directory relative to the skills directory it was found in."`
	File           string   `json:"file" doc:"Path of the file in content, relative to the skill directory: SKILL.md unless the file query parameter named another."`
	Content        string   `json:"content" doc:"The file's text, at most 64 KiB of it."`
	Truncated      bool     `json:"truncated" doc:"True when the file is longer than 64 KiB and content holds only its start."`
	Files          []string `json:"files" doc:"Regular files under the skill directory, SKILL.md included, relative to it and sorted. Dotfiles and dot directories are left out, and so is a symlink whose target is outside the skill directory. At most 200 entries."`
	FilesTruncated bool     `json:"files_truncated" doc:"True when the skill directory holds more files than files lists."`
}

// --- Skill input types ---

// SkillListInput is the Huma input for GET /v0/city/{cityName}/skills.
type SkillListInput struct {
	CityScope
	Agent string `query:"agent" required:"false" doc:"Qualified agent name. When set, only the skills that agent receives are listed."`
}

// SkillGetInput is the Huma input for GET /v0/city/{cityName}/skill/{name}.
type SkillGetInput struct {
	CityScope
	Name  string `path:"name" minLength:"1" pattern:"\\S" doc:"Skill name, as listed by GET /skills."`
	Scope string `query:"scope" required:"false" doc:"Scope of the skill to read (city, rig:<rig> or agent:<qualified agent name>). Without it the city skill of that name is read; a name that has no city skill is read from its only scope, and a name in several other scopes is refused as ambiguous."`
	File  string `query:"file" required:"false" doc:"Path of a file to read instead of SKILL.md, relative to the skill directory and with / separators. A dotfile or a file under a dot directory reads as not found; a path that leaves the skill directory, directly or through a symlink, is refused."`
}
