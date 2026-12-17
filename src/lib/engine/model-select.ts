import { listGatewayProviders } from "@/lib/engine/gateway-models";
import { probeModels, recordModelHealth } from "@/lib/engine/model-health";
import { isUnusable, type ModelHealth } from "@/lib/engine/model-status";

/**
 * Choose the best gateway model for the work at hand.
 *
 * The gateway lists more routes than it can actually serve, and free routes can
 * disappear without notice. Auto routes are the stable first choice: they let
 * the gateway move between live backends, and the pro routes use the strongest
 * tool-capable model. A one-token probe confirms the route before it is saved.
 */

export type ModelPurpose = "coding" | "chat" | "vision";

const PREFERRED: Record<ModelPurpose, readonly string[]> = {
  coding: [
    "auto/pro-coding",
    "auto/pro-chat",
    "auto/best-reasoning",
    "auto/best-chat",
    "auto/coding:pro",
    "auto/coding:reliable",
    "auto/best-coding",
    "auto/coding",
  ],
  chat: [
    "auto/pro-chat",
    "auto/pro-coding",
    "auto/best-chat",
    "auto/best-reasoning",
    "auto/chat",
    "auto/reasoning",
  ],
  vision: [
    "auto/pro-vision",
    "auto/best-vision",
    "auto/pro-coding",
    "auto/pro-chat",
    "auto/vision",
    "auto/best-chat",
  ],
};

const AUTO_ORDER = [
  "auto/pro-coding",
  "auto/pro-chat",
  "auto/pro-reasoning",
  "auto/pro-vision",
  "auto/pro-fast",
  "auto/best-coding",
  "auto/best-reasoning",
  "auto/best-chat",
  "auto/best-fast",
  "auto/best-vision",
  "auto/coding:pro",
  "auto/coding:reliable",
  "auto/coding:fast",
  "auto/reasoning:pro",
  "auto/coding",
  "auto/chat",
  "auto/reasoning",
  "auto/vision",
];

const WEAK = /(free|chaos|thrifty|cheap|offline|best-free)/i;

function qualityScore(model: string, purpose: ModelPurpose): number {
  if (WEAK.test(model)) return 0;
  let score = 1;
  if (/pro|best|opus|sol|astra|gpt-6|claude|gemini.*(pro|flash)/i.test(model)) score += 4;
  if (purpose === "coding" && /coding|code|sol|astra|sonnet|gpt-5|gpt-6/i.test(model)) score += 3;
  if (purpose === "vision" && /vision|vl|multimodal/i.test(model)) score += 3;
  return score;
}

/** Rank the gateway's chat routes, best and most applicable first. */
export function rankModelsForPurpose(models: readonly string[], purpose: ModelPurpose = "coding"): string[] {
  const available = new Set(
    models
      .map((model) => String(model ?? "").trim())
      .filter((model) => Boolean(model)),
  );
  const ranked: string[] = [];
  const push = (model: string) => {
    if (available.has(model) && !ranked.includes(model)) ranked.push(model);
  };

  for (const model of PREFERRED[purpose]) push(model);
  for (const model of AUTO_ORDER) push(model);

  const rest = [...available]
    .filter((model) => !ranked.includes(model))
    .sort((a, b) => {
      const weak = Number(WEAK.test(a)) - Number(WEAK.test(b));
      if (weak !== 0) return weak;
      const auto = Number(!a.startsWith("auto/")) - Number(!b.startsWith("auto/"));
      if (auto !== 0) return auto;
      return (
        qualityScore(b, purpose) - qualityScore(a, purpose) ||
        a.length - b.length ||
        a.localeCompare(b)
      );
    });
  rest.forEach(push);
  return ranked;
}

/** Pick the model need for an employee task. Browser and build work needs coding. */
export function purposeForWork(input: {
  title?: string;
  description?: string;
  brief?: string;
  allowedTools?: readonly string[];
}): ModelPurpose {
  if (input.allowedTools?.includes("browser.session")) return "coding";
  const text = `${input.title ?? ""} ${input.description ?? ""} ${input.brief ?? ""}`;
  if (/\b(react|website|web site|redesign|build|preview|browser|frontend|front-end|code|coding|app|page|deploy|fix)\b/i.test(text)) {
    return "coding";
  }
  if (/\b(image|visual|screenshot|photo|diagram|thumbnail|illustration)\b/i.test(text)) return "vision";
  return "chat";
}

export interface ModelChoice {
  model: string;
  health: ModelHealth;
}

export interface PickBestModelOptions {
  purpose?: ModelPurpose;
  exclude?: readonly string[];
  companyId?: string;
  limit?: number;
  timeoutMs?: number;
}

/** Probe the top ranked available routes and return the first that answers. */
export async function pickBestModel(options: PickBestModelOptions = {}): Promise<ModelChoice | null> {
  const purpose = options.purpose ?? "coding";
  const catalogue = await listGatewayProviders();
  if (!catalogue.ok) return null;
  const available = catalogue.providers.flatMap((provider) => provider.models);
  const exclude = new Set(options.exclude ?? []);
  const candidates = rankModelsForPurpose(available, purpose)
    .filter((model) => !exclude.has(model))
    .slice(0, options.limit ?? 6);
  if (candidates.length === 0) return null;

  const probes = await probeModels(candidates, Math.min(4, candidates.length), options.timeoutMs ?? 20_000);
  if (options.companyId) recordModelHealth(options.companyId, probes);
  const byModel = new Map(probes.map((entry) => [entry.model, entry]));
  const live = candidates.find((model) => byModel.get(model)?.status === "live");
  if (live && byModel.get(live)) return { model: live, health: byModel.get(live)! };

  // If every probe timed out (the gateway is slow rather than absent), keep the
  // best-ranked route so the run can still try it instead of failing early.
  const transient = candidates.every((model) => byModel.get(model)?.status === "error");
  if (transient) return { model: candidates[0], health: byModel.get(candidates[0])! };
  return null;
}

/** Routes that are known not to answer and should not be chosen again. */
export function healthyLiveModels(
  candidates: readonly string[],
  probes: readonly ModelHealth[],
): string[] {
  const byModel = new Map(probes.map((entry) => [entry.model, entry]));
  return candidates.filter((model) => {
    const health = byModel.get(model);
    return !health || health.status === "live" || !isUnusable(health.status);
  });
}
