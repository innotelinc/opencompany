import { fail, ok, readJson, unexpected } from "@/lib/api";
import { createDeckCommand, listDeckCommands } from "@/lib/domain/deck";
import { workerStatus } from "@/lib/domain/ops";
import { getCompanyProfile } from "@/lib/domain/setup";
import { processDeckCommand } from "@/lib/engine/deck-runner";
import { getSession } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Read the persistent command deck for this company. */
export async function GET() {
  try {
    const session = await getSession();
    return ok({
      commands: listDeckCommands(session.company.id, 40),
      profile: getCompanyProfile(session.company.id),
      worker: workerStatus(),
    });
  } catch (error) {
    return unexpected(error);
  }
}

/** Save a direction and start it in the background. */
export async function POST(request: Request) {
  try {
    const session = await getSession();
    const body = await readJson<{ text?: string; direction?: string }>(request);
    const text = (body.text ?? body.direction ?? "").trim();
    if (!text) return fail("Write a direction first.");
    if (text.length > 4_000) return fail("Keep a direction under 4,000 characters.");
    const command = createDeckCommand({
      companyId: session.company.id,
      ownerId: session.owner.id,
      body: text,
    });
    // Process at once in this process; the worker also picks queued rows up.
    void processDeckCommand(command.id).catch((error) => {
      console.error("[opencompany:deck]", error);
    });
    return ok({ command });
  } catch (error) {
    return unexpected(error);
  }
}
