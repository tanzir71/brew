CREATE TABLE briefs (
  id TEXT PRIMARY KEY NOT NULL,
  brew_id INTEGER NOT NULL REFERENCES brews(id) ON DELETE CASCADE,
  section_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('byo','ollama','workers-ai','chrome-builtin')),
  model TEXT NOT NULL,
  content_md TEXT NOT NULL,
  citations_json TEXT NOT NULL CHECK(json_valid(citations_json)),
  created_at INTEGER NOT NULL
);
CREATE INDEX briefs_brew_id ON briefs(brew_id);
