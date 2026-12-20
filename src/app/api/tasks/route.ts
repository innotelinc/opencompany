import { getSession } from "@/lib/session";
import { createAdHocTask } from "@/lib/domain/commands";
import { listTasks } from "@/lib/domain/repo";
import { fail, ok, readJson, unexpected } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const session = await getSession();
    return ok({ tasks: listTasks(session.company.id) });
  } catch (error) {
    return unexpected(error);
  }
}

/**
 * The owner assigns work directly to one employee, outside the CEO's planning
 * loop. The task lands in the same durable queue the planners use, so it gets
 * the same checks, review and recovery once the worker picks it up.
 */
export async function POST(request: Request) {
  try {
    const session = await getSession();
    const body = await readJson<{
      title?: string;
      description?: string;
      acceptanceCriteria?: string;
      employeeId?: string;
      projectId?: string | null;
      priority?: number | string;
      dueAt?: string | null;
    }>(request);

    if (!body.title?.trim()) return fail("A task title is required.");
    if (!body.employeeId) return fail("Choose the employee who owns this task.");

    let priority: number | undefined;
    if (body.priority !== undefined && body.priority !== null && String(body.priority).trim() !== "") {
      priority = Number(body.priority);
      if (!Number.isInteger(priority) || priority < 1 || priority > 100) {
        return fail("Priority must be a whole number between 1 and 100 (lower runs first).");
      }
    }
    let dueAt: string | null = null;
    if (body.dueAt !== undefined && body.dueAt !== null && String(body.dueAt).trim() !== "") {
      const raw = String(body.dueAt).trim();
      const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T23:59:59.000Z` : raw;
      if (!Number.isFinite(Date.parse(normalized))) {
        return fail("Due date must be a valid date, for example 2026-12-31.");
      }
      dueAt = new Date(Date.parse(normalized)).toISOString();
    }

    const taskId = createAdHocTask({
      companyId: session.company.id,
      actorId: session.owner.id,
      title: body.title.trim(),
      description: body.description?.trim() ?? "",
      acceptanceCriteria: body.acceptanceCriteria?.trim() || "The requested work is delivered and passes its checks.",
      employeeId: body.employeeId,
      projectId: body.projectId ?? null,
      priority,
      dueAt,
    });

    return ok({ taskId });
  } catch (error) {
    return unexpected(error);
  }
}
