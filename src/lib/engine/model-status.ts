/**
 * What a gateway route answered, and which routes are worth offering.
 *
 * Deliberately free of server imports: the picker is a client component, so the
 * rules that hide a dead route travel to the browser while the probe and the
 * stored answers stay on the server.
 */

export type ModelStatus = "live" | "dead" | "blocked" | "busy" | "unavailable" | "error";

export interface ModelHealth {
  model: string;
  status: ModelStatus;
  at: string;
  /** What the gateway said, in its own words, for the owner. */
  detail: string;
}

/** Map the HTTP answer to what it means when choosing this route. */
export function classifyModelStatus(status: number): ModelStatus {
  if (status >= 200 && status < 300) return "live";
  // The route is gone from the provider's live catalogue; a retry never helps.
  if (status === 404) return "dead";
  // The provider rejected its own credential or has no credits.
  if (status === 401 || status === 402 || status === 403) return "blocked";
  // Quota or rate limit: the window resets, so the route comes back on its own.
  if (status === 429) return "busy";
  if (status === 502 || status === 503) return "unavailable";
  return "error";
}

/** Routes the picker stops offering: waiting does not make them answer. */
export function isUnusable(status: ModelStatus): boolean {
  return status === "dead" || status === "unavailable";
}

/** One clause the owner can read after a model name. */
export function describeModelStatus(health: ModelHealth): string {
  switch (health.status) {
    case "live":
      return "answered a one-token check";
    case "dead":
      return "is not in the gateway's live catalogue";
    case "blocked":
      return "has no usable credential or credits";
    case "busy":
      return "is out of quota or rate limited right now";
    case "unavailable":
      return "is not configured on the gateway";
    default:
      return "did not answer the check";
  }
}

/**
 * The order dispatch tries models in.
 *
 * The owner's choice stays first, but a route the last check proved gone is
 * skipped instead of spending a request on a `404`. An answer older than
 * `ttlMs` is not evidence: the route may have come back. Nothing is skipped
 * when that would leave no model at all, so a run still surfaces the gateway's
 * answer instead of failing with an empty list.
 */
export function orderDispatchModels(
  models: readonly string[],
  health: Record<string, ModelHealth>,
  ttlMs: number,
  now = Date.now(),
): string[] {
  const fresh = models.filter((model) => {
    const entry = health[model];
    if (!entry || !isUnusable(entry.status)) return true;
    const at = Date.parse(entry.at);
    return !Number.isFinite(at) || now - at > ttlMs;
  });
  return fresh.length ? fresh : [...models];
}

/** The cheapest-looking routes of a provider: what a liveness check tries first. */
export function sampleModels(models: readonly string[], count = 3): string[] {
  const cheap = /(flash|mini|lite|small|haiku|nano|instant)/i;
  return [...new Set(models)]
    .sort(
      (a, b) =>
        Number(!cheap.test(a)) - Number(!cheap.test(b)) || a.length - b.length || a.localeCompare(b),
    )
    .slice(0, count);
}

/** Live routes found by a fresh gateway check, in provider order, skipping models already tried. */
export function liveCandidates(
  providers: readonly ProviderRoutes[],
  health: Record<string, ModelHealth>,
  exclude: readonly string[] = [],
): string[] {
  const skip = new Set(exclude);
  const live: string[] = [];
  for (const provider of providers) {
    const models = sampleModels(
      provider.models.filter((model) => !skip.has(model)),
      3,
    );
    for (const model of models) {
      if (health[model]?.status === "live" && !live.includes(model)) live.push(model);
    }
  }
  return live;
}

export interface HiddenProvider {
  id: string;
  label: string;
  /** What the gateway answered when the route was checked. */
  reason: string;
}

/** The shape the picker needs; kept structural so this module imports nothing. */
export interface ProviderRoutes {
  id: string;
  label: string;
  models: string[];
}

/**
 * Drop the routes a check proved cannot answer.
 *
 *
 * A route is hidden when it was probed and the gateway said it is gone (`404`)
 * or was never configured (`503`). Quota (`429`) and credit (`401`/`402`) answers
 * keep the route: those windows reset, and hiding a provider over them would make
 * a working gateway look empty. A provider is dropped when every route the check
 * tried failed, even if it offers models nobody tried yet: that is the case the
 * catalogue keeps listing (110 Devin routes behind an unconfigured bridge).
 * Routes nobody checked are not evidence either way, so an unchecked provider
 * stays offered. The selected model is never hidden, so the picker cannot open
 * on a blank selection.
 */
export function splitProvidersByHealth<P extends ProviderRoutes>(
  providers: readonly P[],
  health: Record<string, ModelHealth>,
  selected?: string | null,
): { visible: P[]; hidden: HiddenProvider[] } {
  const visible: P[] = [];
  const hidden: HiddenProvider[] = [];
  for (const provider of providers) {
    const keepsSelected = Boolean(selected && provider.models.includes(selected));
    const probed = provider.models
      .map((model) => health[model])
      .filter((entry): entry is ModelHealth => Boolean(entry));
    const models = provider.models.filter((model) => {
      if (model === selected) return true;
      const status = health[model]?.status;
      return !status || !isUnusable(status);
    });

    if (!keepsSelected && (models.length === 0 || (probed.length > 0 && probed.every((entry) => isUnusable(entry.status))))) {
      hidden.push({
        id: provider.id,
        label: provider.label,
        reason: probed[0]?.detail ?? "no route answered the check",
      });
      continue;
    }

    visible.push(models.length === provider.models.length ? provider : { ...provider, models });
  }
  return { visible, hidden };
}
