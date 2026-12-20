import { getDb, parseJson } from "@/lib/db";
import type { ActivityEvent } from "@/lib/domain/types";

export interface AuditFilters {
  /** ISO timestamp, inclusive lower bound. */
  from: string | null;
  /** ISO timestamp, inclusive upper bound. */
  to: string | null;
  /** Exact event type, e.g. `company.halted`. */
  type: string | null;
  /** Event type prefix, e.g. `assistant.` for every assistant action event. */
  prefix: string | null;
}

export const AUDIT_EXPORT_MAX_ROWS = 50_000;

function isoParam(params: URLSearchParams, name: string): { ok: true; value: string | null } | { ok: false; error: string } {
  const raw = params.get(name);
  if (raw === null || raw.trim() === "") return { ok: true, value: null };
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return { ok: false, error: `${name} must be an ISO timestamp.` };
  return { ok: true, value: new Date(at).toISOString() };
}

/**
 * Read the export filters from a query string. Invalid input is a 400-style
 * error, not an empty download, so a bad date range is never mistaken for "no
 * events in this range".
 */
export function parseAuditFilters(
  params: URLSearchParams,
): { ok: true; filters: AuditFilters } | { ok: false; error: string } {
  const from = isoParam(params, "from");
  if (!from.ok) return from;
  const to = isoParam(params, "to");
  if (!to.ok) return to;
  if (from.value && to.value && from.value > to.value) {
    return { ok: false, error: "from must be before to." };
  }
  const clean = (value: string | null) => {
    const trimmed = value?.trim();
    return trimmed ? trimmed.slice(0, 120) : null;
  };
  return {
    ok: true,
    filters: {
      from: from.value,
      to: to.value,
      type: clean(params.get("type")),
      prefix: clean(params.get("prefix")),
    },
  };
}

/**
 * Every matching audit event for one company, oldest first so a downloaded
 * trail reads in the order things happened. The list is capped; `truncated`
 * says that older rows exist beyond the cap.
 */
export function listAuditExport(
  companyId: string,
  filters: AuditFilters,
): { events: ActivityEvent[]; truncated: boolean } {
  const where = ["company_id = ?"];
  const values: unknown[] = [companyId];
  if (filters.from) {
    where.push("created_at >= ?");
    values.push(filters.from);
  }
  if (filters.to) {
    where.push("created_at <= ?");
    values.push(filters.to);
  }
  if (filters.type) {
    where.push("type = ?");
    values.push(filters.type);
  }
  if (filters.prefix) {
    const escaped = filters.prefix.replace(/[\\%_]/g, (character) => `\\${character}`);
    where.push("type LIKE ? ESCAPE '\\'");
    values.push(`${escaped}%`);
  }

  const rows = getDb()
    .prepare(
      `SELECT * FROM activity_events WHERE ${where.join(" AND ")}
       ORDER BY created_at ASC, rowid ASC LIMIT ?`,
    )
    .all(...values, AUDIT_EXPORT_MAX_ROWS + 1) as any[];
  const truncated = rows.length > AUDIT_EXPORT_MAX_ROWS;
  const events = rows.slice(0, AUDIT_EXPORT_MAX_ROWS).map((r: any) => ({
    id: r.id,
    companyId: r.company_id,
    actorType: r.actor_type,
    actorId: r.actor_id,
    type: r.type,
    summary: r.summary,
    payload: parseJson(r.payload, {}),
    taskId: r.task_id,
    projectId: r.project_id,
    createdAt: r.created_at,
  })) as ActivityEvent[];
  return { events, truncated };
}

const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * One CSV cell. Quotes, commas and newlines are escaped the standard way. A
 * cell that starts like a spreadsheet formula is prefixed with a quote so an
 * audit export cannot run code when opened in Excel or Sheets.
 */
export function csvCell(value: unknown): string {
  let text =
    value === null || value === undefined
      ? ""
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  if (FORMULA_START.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

export const AUDIT_CSV_COLUMNS = [
  "id",
  "created_at",
  "actor_type",
  "actor_id",
  "type",
  "summary",
  "task_id",
  "project_id",
  "payload",
] as const;

export function activityToCsv(events: ActivityEvent[]): string {
  const lines = [AUDIT_CSV_COLUMNS.join(",")];
  for (const event of events) {
    lines.push(
      [
        event.id,
        event.createdAt,
        event.actorType,
        event.actorId ?? "",
        event.type,
        event.summary,
        event.taskId ?? "",
        event.projectId ?? "",
        event.payload ?? {},
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}
