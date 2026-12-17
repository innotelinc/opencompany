import { addSeconds, getDb, newId, nowIso } from "@/lib/db";

/**
 * Persistent command deck.
 *
 * Every direction the owner gives is stored with its state, its background
 * updates and the assistant's reply. The browser only reads this table; the
 * worker and the API route move commands forward, so closing the screen does
 * not stop the work.
 */

export type DeckCommandStatus = "queued" | "working" | "waiting" | "done" | "failed";
export type DeckUpdateKind = "update" | "response" | "error" | "activity";

export interface DeckUpdate {
  id: string;
  commandId: string;
  kind: string;
  message: string;
  createdAt: string;
}

export interface DeckCommand {
  id: string;
  companyId: string;
  ownerId: string;
  body: string;
  status: DeckCommandStatus;
  mode: string;
  response: string;
  error: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  lastActivityAt: string | null;
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  updates: DeckUpdate[];
}

interface DeckRow {
  id: string;
  company_id: string;
  owner_id: string;
  body: string;
  status: DeckCommandStatus;
  mode: string;
  response: string;
  error: string | null;
  attempts: number;
  next_attempt_at: string | null;
  last_activity_at: string | null;
  sent_at: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

function mapUpdate(row: any): DeckUpdate {
  return {
    id: row.id,
    commandId: row.command_id,
    kind: row.kind,
    message: row.message,
    createdAt: row.created_at,
  };
}

function listUpdates(commandId: string): DeckUpdate[] {
  const rows = getDb()
    .prepare("SELECT * FROM deck_updates WHERE command_id = ? ORDER BY created_at ASC, rowid ASC")
    .all(commandId) as any[];
  return rows.map(mapUpdate);
}

function mapRow(row: DeckRow): DeckCommand {
  return {
    id: row.id,
    companyId: row.company_id,
    ownerId: row.owner_id,
    body: row.body,
    status: row.status,
    mode: row.mode,
    response: row.response,
    error: row.error,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastActivityAt: row.last_activity_at,
    sentAt: row.sent_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    updates: [],
  };
}

export function getDeckCommand(commandId: string): DeckCommand | null {
  const row = getDb().prepare("SELECT * FROM deck_commands WHERE id = ?").get(commandId) as DeckRow | undefined;
  if (!row) return null;
  return { ...mapRow(row), updates: listUpdates(row.id) };
}

export function listDeckCommands(companyId: string, limit = 40): DeckCommand[] {
  const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
  const rows = getDb()
    .prepare(
      `SELECT * FROM (
         SELECT rowid AS _rowid, * FROM deck_commands WHERE company_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
       ) ORDER BY created_at ASC, _rowid ASC`,
    )
    .all(companyId, safeLimit) as DeckRow[];
  return rows.map((row) => ({ ...mapRow(row), updates: listUpdates(row.id) }));
}

export function addDeckUpdate(companyId: string, commandId: string, kind: DeckUpdateKind, message: string): void {
  const db = getDb();
  const now = nowIso();
  const text = message.trim().slice(0, 8_000);
  if (!text) return;
  db.prepare(
    "INSERT INTO deck_updates (id, company_id, command_id, kind, message, created_at) VALUES (?,?,?,?,?,?)",
  ).run(newId("dupd"), companyId, commandId, kind, text, now);
  db.prepare("UPDATE deck_commands SET updated_at = ? WHERE id = ? AND company_id = ?").run(now, commandId, companyId);
}

export function createDeckCommand(input: { companyId: string; ownerId: string; body: string }): DeckCommand {
  const body = input.body.trim();
  if (!body) throw new Error("Write a direction first.");
  if (body.length > 4_000) throw new Error("Keep a direction under 4,000 characters.");
  const id = newId("deck");
  const now = nowIso();
  getDb()
    .prepare(
      `INSERT INTO deck_commands (id, company_id, owner_id, body, status, mode, created_at, updated_at)
       VALUES (?,?,?,?,'queued','pending',?,?)`,
    )
    .run(id, input.companyId, input.ownerId, body, now, now);
  addDeckUpdate(
    input.companyId,
    id,
    "update",
    "Direction saved. It keeps running in the background even if you leave this screen.",
  );
  return getDeckCommand(id)!;
}

/** Claim one specific queued command (used right after the browser posts it). */
export function claimDeckCommandById(commandId: string): DeckCommand | null {
  const db = getDb();
  const now = nowIso();
  const lease = addSeconds(now, 300);
  const result = db
    .prepare(
      `UPDATE deck_commands
       SET status = 'working', attempts = attempts + 1, error = NULL, next_attempt_at = ?, updated_at = ?
       WHERE id = ? AND status = 'queued'`,
    )
    .run(lease, now, commandId);
  if (result.changes !== 1) return null;
  return getDeckCommand(commandId);
}

export function claimNextQueuedDeckCommand(companyId: string): DeckCommand | null {
  const db = getDb();
  const now = nowIso();
  const row = db
    .prepare(
      `SELECT id FROM deck_commands
       WHERE company_id = ? AND status = 'queued'
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY created_at ASC, rowid ASC LIMIT 1`,
    )
    .get(companyId, now) as { id: string } | undefined;
  if (!row) return null;
  const lease = addSeconds(now, 300);
  const result = db
    .prepare(
      `UPDATE deck_commands
       SET status = 'working', attempts = attempts + 1, error = NULL, next_attempt_at = ?, updated_at = ?
       WHERE id = ? AND status = 'queued'`,
    )
    .run(lease, now, row.id);
  return result.changes === 1 ? getDeckCommand(row.id) : null;
}

export function claimNextWaitingDeckCommand(companyId: string): DeckCommand | null {
  const db = getDb();
  const now = nowIso();
  const row = db
    .prepare(
      `SELECT id FROM deck_commands
       WHERE company_id = ? AND status = 'waiting'
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY updated_at ASC, rowid ASC LIMIT 1`,
    )
    .get(companyId, now) as { id: string } | undefined;
  if (!row) return null;
  const lease = addSeconds(now, 300);
  const result = db
    .prepare(
      `UPDATE deck_commands
       SET status = 'working', attempts = attempts + 1, next_attempt_at = ?, updated_at = ?
       WHERE id = ? AND status = 'waiting'`,
    )
    .run(lease, now, row.id);
  return result.changes === 1 ? getDeckCommand(row.id) : null;
}

export function markDeckCommandSent(companyId: string, commandId: string, mode: string): void {
  const now = nowIso();
  getDb()
    .prepare(
      `UPDATE deck_commands
       SET status = 'working', mode = ?, sent_at = ?, last_activity_at = ?, next_attempt_at = ?, updated_at = ?
       WHERE id = ? AND company_id = ?`,
    )
    .run(mode, now, now, addSeconds(now, 300), now, commandId, companyId);
}

export function deferDeckCommand(input: {
  companyId: string;
  commandId: string;
  status: "queued" | "waiting";
  mode: string;
  nextAttemptAt: string;
  message?: string;
}): void {
  const now = nowIso();
  getDb()
    .prepare(
      `UPDATE deck_commands
       SET status = ?, mode = ?, error = NULL, next_attempt_at = ?, updated_at = ?
       WHERE id = ? AND company_id = ?`,
    )
    .run(input.status, input.mode, input.nextAttemptAt, now, input.commandId, input.companyId);
  if (input.message) addDeckUpdate(input.companyId, input.commandId, "update", input.message);
}

export function completeDeckCommand(input: {
  companyId: string;
  commandId: string;
  response: string;
  mode?: string;
}): void {
  const now = nowIso();
  const response = input.response.trim().slice(0, 12_000) || "Done.";
  getDb()
    .prepare(
      `UPDATE deck_commands
       SET status = 'done', mode = COALESCE(?, mode), response = ?, error = NULL,
           next_attempt_at = NULL, completed_at = ?, updated_at = ?
       WHERE id = ? AND company_id = ?`,
    )
    .run(input.mode ?? null, response, now, now, input.commandId, input.companyId);
  addDeckUpdate(input.companyId, input.commandId, "response", response);
}

export function failDeckCommand(input: { companyId: string; commandId: string; error: string }): void {
  const now = nowIso();
  const message = input.error.trim().slice(0, 2_000) || "The direction could not be finished.";
  getDb()
    .prepare(
      `UPDATE deck_commands
       SET status = 'failed', error = ?, next_attempt_at = NULL, completed_at = ?, updated_at = ?
       WHERE id = ? AND company_id = ?`,
    )
    .run(message, now, now, input.commandId, input.companyId);
  addDeckUpdate(input.companyId, input.commandId, "error", message);
}

/**
 * Copy new company activity onto open commands, so a direction that started
 * real work shows what happened even while the assistant is still replying.
 */
export function syncDeckActivity(companyId: string): void {
  const db = getDb();
  const open = db
    .prepare(
      "SELECT id, last_activity_at, created_at FROM deck_commands WHERE company_id = ? AND status IN ('queued','working','waiting') ORDER BY created_at ASC",
    )
    .all(companyId) as { id: string; last_activity_at: string | null; created_at: string }[];
  const eventsStmt = db.prepare(
    `SELECT id, summary, created_at FROM activity_events
     WHERE company_id = ? AND created_at > ? AND type NOT LIKE 'deck.%'
     ORDER BY created_at ASC, rowid ASC LIMIT 5`,
  );
  const touchStmt = db.prepare("UPDATE deck_commands SET last_activity_at = ? WHERE id = ? AND company_id = ?");
  for (const command of open) {
    const since = command.last_activity_at ?? command.created_at;
    const events = eventsStmt.all(companyId, since) as { id: string; summary: string; created_at: string }[];
    if (!events.length) continue;
    for (const event of events) {
      addDeckUpdate(companyId, command.id, "activity", event.summary.slice(0, 500));
    }
    touchStmt.run(events[events.length - 1].created_at, command.id, companyId);
  }
}

/** A command whose processing process stopped without finishing goes back in the queue. */
export function recoverStaleDeckCommands(companyId: string): number {
  const db = getDb();
  const now = nowIso();
  const stale = db
    .prepare(
      `SELECT id FROM deck_commands
       WHERE company_id = ? AND status = 'working' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?`,
    )
    .all(companyId, now) as { id: string }[];
  for (const row of stale) {
    db.prepare(
      `UPDATE deck_commands
       SET status = 'queued', mode = 'pending', next_attempt_at = NULL, error = ?, updated_at = ?
       WHERE id = ? AND company_id = ?`,
    ).run("The previous attempt stopped before it finished. It will retry.", now, row.id, companyId);
    addDeckUpdate(companyId, row.id, "update", "The previous attempt stopped before it finished. Retrying.");
  }
  return stale.length;
}
