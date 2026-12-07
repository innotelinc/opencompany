import { getSession } from "@/lib/session";
import { setProviderModel } from "@/lib/domain/provider";
import { recordActivity } from "@/lib/domain/repo";
import { probeModel, recordModelHealth } from "@/lib/engine/model-health";
import { describeModelStatus } from "@/lib/engine/model-status";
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

    // The catalogue lists routes the gateway can no longer serve, so the choice is
    // checked before it is stored: a route that answers 404 or 503 would put
    // dispatch straight back into a fault. A quota or credit answer is saved with
    // the warning attached, because that window resets on its own.
    const health = await probeModel(model);
    recordModelHealth(session.company.id, [health]);
    if (health.status === "dead" || health.status === "unavailable") {
      return fail(`${model} ${describeModelStatus(health)}: ${health.detail} Choose another model.`);
    }

    setProviderModel({ companyId: session.company.id, model });

    recordActivity({
      companyId: session.company.id,
      actorType: "human",
      actorId: session.owner.id,
      type: "provider.model_changed",
      summary: `Model provider set to ${model} (${describeModelStatus(health)}). Dispatch is released.`,
    });

    return ok({ model, status: health.status, detail: health.detail });
  } catch (error) {
    return unexpected(error);
  }
}
