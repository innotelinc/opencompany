import { getSession } from "@/lib/session";
import { setProviderModel } from "@/lib/domain/provider";
import { recordActivity } from "@/lib/domain/repo";
import { fail, ok, readJson, unexpected } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Save the gateway model the owner chose in Administration → Model provider. */
export async function POST(request: Request) {
  try {
    const session = await getSession();
    const body = await readJson<{ model?: string }>(request);
    const model = (body.model ?? "").trim();

    if (!model) return fail("Choose a model from the gateway catalogue.");
    if (model.length > 200 || !/^[A-Za-z0-9._:\/-]+$/.test(model)) return fail("That model name is not valid.");

    // A model that still carries a provider's dead credential would put dispatch
    // straight back into the 401 loop, so the save does not unhold anything else
    // that is waiting: the next run reports the fault if it is still there.
    setProviderModel({ companyId: session.company.id, model });

    recordActivity({
      companyId: session.company.id,
      actorType: "human",
      actorId: session.owner.id,
      type: "provider.model_changed",
      summary: `Model provider set to ${model}; dispatch is released.`,
    });

    return ok({ model });
  } catch (error) {
    return unexpected(error);
  }
}
