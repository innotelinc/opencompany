import { getSession } from "@/lib/session";
import { pauseEmployee, terminateEmployee } from "@/lib/domain/commands";
import { clampSpendLimitCents } from "@/lib/domain/limits";
import { getEmployee, recordActivity, updateEmployeeSpendLimit } from "@/lib/domain/repo";
import { fail, ok, readJson, unexpected } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    const { id } = await context.params;
    const body = await readJson<{
      action?: "pause" | "resume" | "fire" | "spend_limit";
      reason?: string;
      spendLimitCents?: number;
    }>(request);
    const employee = getEmployee(session.company.id, id);
    if (!employee) return fail("Employee not found in this company.", 404);
    if (employee.terminatedAt) return fail("This employee has left the company.");

    if (body.action === "spend_limit") {
      if (body.spendLimitCents === undefined || !Number.isFinite(Number(body.spendLimitCents)) || Number(body.spendLimitCents) < 0) {
        return fail("Enter the spending limit as a whole number of cents (0 or more).");
      }
      const limit = clampSpendLimitCents(body.spendLimitCents);
      updateEmployeeSpendLimit(session.company.id, id, limit);
      recordActivity({
        companyId: session.company.id,
        actorType: "human",
        actorId: session.owner.id,
        type: "employee.spend_limit",
        summary: `Owner set ${employee.name}'s spending limit to $${(limit / 100).toFixed(2)} (${limit}¢).`,
        payload: { employeeId: employee.id, spendLimitCents: limit },
      });
      return ok({ spendLimitCents: limit });
    }

    if (body.action === "fire") {
      const result = terminateEmployee({
        companyId: session.company.id,
        employeeId: id,
        actorId: session.owner.id,
        reason: body.reason,
      });
      return ok(result);
    }
    if (body.action !== "pause" && body.action !== "resume") return fail("Unknown employee action.");
    pauseEmployee({
      companyId: session.company.id,
      employeeId: id,
      actorId: session.owner.id,
      paused: body.action === "pause",
    });
    return ok();
  } catch (error) {
    return unexpected(error);
  }
}
