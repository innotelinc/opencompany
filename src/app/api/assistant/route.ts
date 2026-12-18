import { getSession } from "@/lib/session";
import { fail, ok, readJson, unexpected } from "@/lib/api";
import {
  executeOwnerAction,
  OwnerActionError,
  prepareOwnerAction,
} from "@/lib/assistant/owner-actions";
import { VoiceNotConfigured } from "@/lib/integrations/voice";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Owner actions from the CopilotKit chat, in two server-checked steps.
 *
 * Call 1 sends `{ action, args }` and gets back a summary and a short-lived
 * confirmation token. Call 2 sends the same action and args with that token;
 * only then does the action run, once. The token is stored hashed, bound to the
 * signed-in owner, action and arguments, and every block or run is audited.
 */
export async function POST(request: Request) {
  try {
    const session = await getSession();
    const body = await readJson<{ action?: string; args?: unknown; confirmationToken?: string }>(request);
    const action = typeof body.action === "string" ? body.action.trim() : "";
    if (!action) return fail("action is required.");

    const confirmationToken = typeof body.confirmationToken === "string" ? body.confirmationToken.trim() : "";
    if (confirmationToken) {
      const result = await executeOwnerAction({
        session,
        action,
        args: body.args,
        confirmationToken,
      });
      return ok({ ...result });
    }

    const prepared = prepareOwnerAction({ session, action, args: body.args });
    return ok({ ...prepared, needsConfirmation: true });
  } catch (error) {
    if (error instanceof OwnerActionError) return fail(error.message, error.status);
    if (error instanceof VoiceNotConfigured) return fail(error.message, 503);
    return unexpected(error);
  }
}
