-- Client share links: read-only, expiring links to a checked deliverable version.
-- Only a hash of the token is stored, so a copy of the database cannot open a link.
CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  deliverable_id TEXT NOT NULL REFERENCES deliverables(id),
  version_id TEXT NOT NULL REFERENCES deliverable_versions(id),
  label TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_viewed_at TEXT,
  view_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_share_links_company ON share_links(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_share_links_deliverable ON share_links(deliverable_id);
