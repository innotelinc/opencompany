import { getSession } from "@/lib/session";
import {
  createRoutineForEmployee,
  deleteRoutineForOwner,
  runRoutineNow,
  setRoutineEnabled,
} from "@/lib/domain/commands";
import { listRoutines } from "@/lib/domain/repo";
import { fail, ok, readJson, unexpected } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const session = await getSession();
    return ok({ routines: listRoutines(session.company.id) });
  } catch (error) {
    return unexpected(error);
  }
}

/**
 * Create a routine, or act on one that already exists: pause, resume, run now
 * or delete. Every change is scoped to this company and written to the audit
 * trail by the domain command.
 */
export async function POST(request: Request) {
  try {
    const session = await getSession();
    const body = await readJson<{
      action?: string;
      id?: string;
      name?: string;
      instructions?: string;
      employeeId?: string;
      intervalMinutes?: number;
    }>(request);
    const companyId = session.company.id;
    const ownerId = session.owner.id;

    if (body.action) {
      if (!body.id) return fail("A routine id is required.");
      const routine = listRoutines(companyId).find((candidate) => candidate.id === body.id);
      if (!routine) return fail("Routine not found in this company.", 404);

      if (body.action === "pause" || body.action === "resume") {
        setRoutineEnabled({
          companyId,
          actorId: ownerId,
          routineId: routine.id,
          enabled: body.action === "resume",
        });
        return ok({ routine: { ...routine, enabled: body.action === "resume" } });
      }
      if (body.action === "run_now") {
        if (!routine.enabled) return fail("Enable the routine before running it.");
        if (!routine.assigneeId) return fail("Assign the routine to an employee before running it.");
        runRoutineNow({ companyId, actorId: ownerId, routineId: routine.id });
        return ok({ routine: { ...routine, nextRunAt: new Date().toISOString() } });
      }
      if (body.action === "delete") {
        deleteRoutineForOwner({ companyId, actorId: ownerId, routineId: routine.id });
        return ok({ deleted: routine.id });
      }
      return fail("Unknown routine action. Use pause, resume, run_now or delete.");
    }

    if (!body.name?.trim()) return fail("A routine name is required.");
    if (!body.instructions?.trim()) return fail("Routine instructions are required.");
    if (!body.employeeId) return fail("Choose an employee.");
    createRoutineForEmployee({
      companyId,
      actorId: ownerId,
      name: body.name,
      instructions: body.instructions,
      employeeId: body.employeeId,
      intervalMinutes: Number(body.intervalMinutes ?? 1440),
    });
    return ok();
  } catch (error) {
    return unexpected(error);
  }
}
