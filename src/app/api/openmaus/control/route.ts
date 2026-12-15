import { NextResponse } from "next/server";
import { fail, ok, readJson, unexpected } from "@/lib/api";
import { UnauthorizedError } from "@/lib/session";
import {
  controlTokenConfigured,
  openMausControlStatus,
  resolveControlSession,
  runControlAction,
  type ControlInput,
} from "@/lib/integrations/openmaus/control";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * OpenMaus control API: the same owner-level control surface as /api/mcp, as
 * plain JSON. Authenticate with `Authorization: Bearer <OPENMAUS_CONTROL_TOKEN>`
 * (or an owner session cookie).
 *
 * GET  /api/openmaus/control              → status snapshot
 * GET  /api/openmaus/control?action=...   → run a read action
 * POST /api/openmaus/control {action, ...input}
 */
export async function GET(request: Request) {
  try {
    const session = await resolveControlSession(request);
    const action = new URL(request.url).searchParams.get("action");
    if (!action) {
      return ok({
        ...openMausControlStatus(session),
        controlTokenConfigured: controlTokenConfigured(),
      });
    }
    const result = await runControlAction(session, action, {});
    return ok(result);
  } catch (error) {
    if (error instanceof UnauthorizedError) return fail(error.message, 401);
    if (error instanceof Error && /required/i.test(error.message)) return fail(error.message, 400);
    return unexpected(error);
  }
}

export async function POST(request: Request) {
  try {
    const session = await resolveControlSession(request);
    const body = await readJson<ControlInput & { action?: string; input?: ControlInput }>(request);
    const action = typeof body.action === "string" ? body.action.trim() : "";
    if (!action) return fail("action is required.");
    const input: ControlInput =
      body.input && typeof body.input === "object" && !Array.isArray(body.input)
        ? body.input
        : ({ ...body } as ControlInput);
    delete input.action;
    delete input.input;
    const result = await runControlAction(session, action, input);
    return ok(result);
  } catch (error) {
    if (error instanceof UnauthorizedError) return fail(error.message, 401);
    if (error instanceof Error && /required|unknown|not found|must be|invalid/i.test(error.message)) {
      return fail(error.message, 400);
    }
    return unexpected(error);
  }
}
