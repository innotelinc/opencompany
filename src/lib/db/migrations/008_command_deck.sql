-- Persistent command deck: owner directions, their state and background updates.
-- Rows stay after the owner closes the screen, and the worker finishes them.
CREATE TABLE IF NOT EXISTS deck_commands (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id),
  owner_id TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  mode TEXT NOT NULL DEFAULT 'pending',
  response TEXT NOT NULL DEFAULT '',
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_activity_at TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_deck_commands_company ON deck_commands(company_id, created_at);

CREATE TABLE IF NOT EXISTS deck_updates (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  command_id TEXT NOT NULL REFERENCES deck_commands(id),
  kind TEXT NOT NULL DEFAULT 'update',
  message TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deck_updates_command ON deck_updates(command_id, created_at);
