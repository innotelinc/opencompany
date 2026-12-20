import { getSession } from "@/lib/session";
import { searchCompany } from "@/lib/domain/search";
import { fail, ok, unexpected } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** One text search across this company's records. `?q=` is required. */
export async function GET(request: Request) {
  try {
    const session = await getSession();
    const query = new URL(request.url).searchParams.get("q");
    if (query === null) return fail("q is required.");
    const results = searchCompany(session.company.id, query);
    return ok({
      query: results.query,
      total: results.total,
      hint: results.hint,
      groups: results.groups,
    });
  } catch (error) {
    return unexpected(error);
  }
}
