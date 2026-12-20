import { getSession } from "@/lib/session";
import { activityToCsv, listAuditExport, parseAuditFilters } from "@/lib/domain/audit-export";
import { fail, unexpected } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Download the company audit trail.
 *
 *   GET /api/activity/export?format=csv            (default)
 *   GET /api/activity/export?format=json
 *   ...&from=<ISO>&to=<ISO>&type=<exact>&prefix=<type prefix>
 *
 * The download is scoped to the signed-in owner's company, runs oldest first
 * and is capped at 50,000 rows, with `truncated` in the JSON body when the cap
 * is reached. The CSV neutralises cells that look like spreadsheet formulas.
 */
export async function GET(request: Request) {
  try {
    const session = await getSession();
    const url = new URL(request.url);
    const format = (url.searchParams.get("format") ?? "csv").toLowerCase();
    if (format !== "csv" && format !== "json") {
      return fail("format must be csv or json.");
    }
    const parsed = parseAuditFilters(url.searchParams);
    if (!parsed.ok) return fail(parsed.error);

    const { events, truncated } = listAuditExport(session.company.id, parsed.filters);
    const exportedAt = new Date().toISOString();
    const stamp = exportedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const filename = `opencompany-audit-${stamp}.${format}`;
    const headers: Record<string, string> = {
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
    };

    if (format === "json") {
      return new Response(
        JSON.stringify(
          { ok: true, exportedAt, count: events.length, truncated, filters: parsed.filters, events },
          null,
          2,
        ),
        { headers: { ...headers, "content-type": "application/json; charset=utf-8" } },
      );
    }

    return new Response(activityToCsv(events), {
      headers: { ...headers, "content-type": "text/csv; charset=utf-8" },
    });
  } catch (error) {
    return unexpected(error);
  }
}
