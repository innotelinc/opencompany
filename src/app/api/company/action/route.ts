import { fail, ok, readJson, unexpected } from "@/lib/api";
import { resolveControlSession, runControlAction } from "@/lib/integrations/openmaus/control";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Compatibility action for atheniq-mcp's design brief bridge. It assigns one
 * task to an employee through the same owner-level control surface, using the
 * OpenMaus control bearer or an owner session cookie.
 */
export async function POST(request: Request) {
  try {
    const session = await resolveControlSession(request);
    const body = await readJson<{
      action?: string;
      employeeId?: string;
      title?: string;
      description?: string;
      acceptanceCriteria?: string;
    }>(request);
    if (body.action !== "assign_task") {
      return fail("Unknown action. This endpoint accepts assign_task.");
    }
    const employeeId = typeof body.employeeId === "string" ? body.employeeId.trim() : "";
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!employeeId || !title) return fail("employeeId and title are required.");
    const result = await runControlAction(session, "tasks.create", {
      employeeId,
      title,
      description: typeof body.description === "string" ? body.description : "",
      acceptanceCriteria:
        typeof body.acceptanceCriteria === "string" && body.acceptanceCriteria.trim()
          ? body.acceptanceCriteria
          : "The requested work is delivered, checked and reviewed to completion.",
    });
    return ok({ result });
  } catch (error) {
    return unexpected(error);
  }
}
