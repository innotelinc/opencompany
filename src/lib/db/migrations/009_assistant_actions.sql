-- One-time server-side confirmations for owner actions started from the
-- CopilotKit chat. Only the hash of the token is stored; the row is bound to
-- the company, owner, action name and arguments the owner confirmed.
CREATE TABLE IF NOT EXISTS assistant_action_confirmations (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  action TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  summary TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_assistant_action_confirmations_company
  ON assistant_action_confirmations (company_id, created_at);
