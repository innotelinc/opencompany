import { getSession } from "@/lib/session";
import { listGatewayProviders } from "@/lib/engine/gateway-models";
import { probeModels, recordModelHealth } from "@/lib/engine/model-health";
import { isUnusable, sampleModels } from "@/lib/engine/model-status";
import { fail, ok, unexpected } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Check which gateway routes can answer, and remember the answers.
 *
 * The catalogue keeps listing routes whose credential expired, whose account is
 * out of quota, and whose bridge was never configured. One token per sampled
 * route is enough to tell them apart, and the picker then stops offering the
 * ones that cannot run.
 */
export async function POST() {
  try {
    const session = await getSession();
    const catalogue = await listGatewayProviders();
    if (!catalogue.ok) return fail(catalogue.error ?? "The gateway catalogue could not be read.");

    const samples = catalogue.providers.flatMap((provider) => sampleModels(provider.models, 3));
    if (samples.length === 0) return fail("The gateway listed no chat models to check.");

    const results = await probeModels(samples, 12);
    recordModelHealth(session.company.id, results);

    const answered = results.filter((result) => result.status === "live").length;
    const dropped = catalogue.providers.filter((provider) => {
      const probed = provider.models
        .map((model) => results.find((result) => result.model === model))
        .filter((result) => Boolean(result));
      return probed.length > 0 && probed.every((result) => result && isUnusable(result.status));
    }).length;

    return ok({ checked: results.length, live: answered, hidden: dropped });
  } catch (error) {
    return unexpected(error);
  }
}
