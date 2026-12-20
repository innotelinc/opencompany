import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, getDb } from "../src/lib/db";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";
import {
  activityToCsv,
  AUDIT_CSV_COLUMNS,
  csvCell,
  listAuditExport,
  parseAuditFilters,
} from "../src/lib/domain/audit-export";

const companyId = seedCompany();

test.after(() => {
  closeDb();
  cleanup();
});

function insertEvent(id: string, type: string, summary: string, createdAt: string, payload: Record<string, unknown> = {}) {
  getDb()
    .prepare(
      `INSERT INTO activity_events (id, company_id, actor_type, actor_id, type, summary, payload, task_id, project_id, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(id, companyId, "human", "owner_test", type, summary, JSON.stringify(payload), null, null, createdAt);
}

test("audit export filters by date range, exact type and type prefix, oldest first", () => {
  insertEvent("evt_export_1", "assistant.action", "First assistant action", "2026-01-01T10:00:00.000Z", { action: "stop_the_company" });
  insertEvent("evt_export_2", "company.halted", "Company halted", "2026-01-02T10:00:00.000Z");
  insertEvent("evt_export_3", "assistant.action_blocked", "Blocked assistant action", "2026-01-03T10:00:00.000Z", { reason: "expired" });
  insertEvent("evt_export_4", "policy.updated", "Policy changed", "2026-01-04T10:00:00.000Z", { key: "budget.annual_limit_cents", from: 1, to: 2 });

  const all = listAuditExport(companyId, { from: null, to: null, type: null, prefix: null });
  const exportRows = all.events.filter((event) => event.id.startsWith("evt_export_"));
  assert.deepEqual(
    exportRows.map((event) => event.id),
    ["evt_export_1", "evt_export_2", "evt_export_3", "evt_export_4"],
    "exports read oldest first",
  );
  assert.equal(all.truncated, false);

  const assistant = listAuditExport(companyId, { from: null, to: null, type: null, prefix: "assistant." });
  assert.deepEqual(
    assistant.events.filter((event) => event.id.startsWith("evt_export_")).map((event) => event.id),
    ["evt_export_1", "evt_export_3"],
    "a prefix filter covers every assistant event type",
  );

  const exact = listAuditExport(companyId, { from: null, to: null, type: "company.halted", prefix: null });
  assert.deepEqual(
    exact.events.filter((event) => event.id.startsWith("evt_export_")).map((event) => event.id),
    ["evt_export_2"],
    "an exact type filter returns only that type",
  );

  const ranged = listAuditExport(companyId, {
    from: "2026-01-02T00:00:00.000Z",
    to: "2026-01-03T23:59:59.000Z",
    type: null,
    prefix: null,
  });
  assert.deepEqual(
    ranged.events.filter((event) => event.id.startsWith("evt_export_")).map((event) => event.id),
    ["evt_export_2", "evt_export_3"],
    "date bounds include both ends",
  );
});

test("audit export parameters reject bad dates and bad order", () => {
  const good = parseAuditFilters(new URLSearchParams("from=2026-01-01&to=2026-02-01T00:00:00Z&prefix=assistant."));
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.filters.from, "2026-01-01T00:00:00.000Z");
    assert.equal(good.filters.to, "2026-02-01T00:00:00.000Z");
    assert.equal(good.filters.prefix, "assistant.");
    assert.equal(good.filters.type, null);
  }

  const badDate = parseAuditFilters(new URLSearchParams("from=not-a-date"));
  assert.equal(badDate.ok, false);

  const reversed = parseAuditFilters(new URLSearchParams("from=2026-03-01&to=2026-01-01"));
  assert.equal(reversed.ok, false);
  if (!reversed.ok) assert.match(reversed.error, /from must be before to/);
});

test("CSV export escapes quotes, commas and newlines and neutralises spreadsheet formulas", () => {
  assert.equal(csvCell("plain"), "plain");
  assert.equal(csvCell('He said "hello", then left'), '"He said ""hello"", then left"');
  assert.equal(csvCell("line one\nline two"), '"line one\nline two"');
  assert.equal(csvCell("=1+1"), "'=1+1");
  assert.equal(csvCell("+SUM(A1)"), "'+SUM(A1)");
  assert.equal(csvCell("-2"), "'-2");
  assert.equal(csvCell("@cmd"), "'@cmd");
  assert.equal(csvCell(null), "");

  const csv = activityToCsv([
    {
      id: "evt_csv_1",
      companyId,
      actorType: "human",
      actorId: "owner_test",
      type: "assistant.action",
      summary: 'Owner ran "stop", then =1+1',
      payload: { action: "stop_the_company", note: "a,b" },
      taskId: null,
      projectId: null,
      createdAt: "2026-01-01T10:00:00.000Z",
    },
  ]);
  const lines = csv.split("\r\n");
  assert.equal(lines[0], AUDIT_CSV_COLUMNS.join(","));
  assert.equal(csv.endsWith("\r\n"), true, "CSV ends with a line break");
  assert.match(lines[1], /^evt_csv_1,2026-01-01T10:00:00\.000Z,human,owner_test,assistant\.action,/);
  assert.match(lines[1], /"Owner ran ""stop"", then =1\+1"/);
  assert.match(lines[1], /"\{""action"":""stop_the_company"",""note"":""a,b""\}"/);

  const formulaCsv = activityToCsv([
    {
      id: "evt_csv_2",
      companyId,
      actorType: "system",
      actorId: null,
      type: "note",
      summary: "=HYPERLINK(\"http://example.test\")",
      payload: {},
      taskId: null,
      projectId: null,
      createdAt: "2026-01-01T10:00:00.000Z",
    },
  ]);
  assert.match(formulaCsv, /"'=HYPERLINK\(""http:\/\/example\.test""\)"/, "a formula-like cell is quoted and prefixed");
});
