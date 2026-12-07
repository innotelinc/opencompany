import { getConfig } from "@/lib/config";
import { getPolicies, setPolicy } from "@/lib/domain/repo";
import { classifyModelStatus, type ModelHealth } from "@/lib/engine/model-status";

/**
 * Ask a gateway route whether it can actually answer a turn.
 *
 * `/v1/models` is a catalogue, not a health check. It keeps listing routes whose
 * credential expired (`404 model_not_found`), whose account is out of quota
 * (`429`), and whose bridge was never configured (`503`), so a picker built from
 * that list alone offers the owner models that cannot run. The only honest check
 * is a one-token completion, and because it costs a request the answer is cached.
 */

/** The cached probe results, kept with the company so a restart does not forget. */
export const MODEL_HEALTH_POLICY = "provider.model_health";
/** A route's answer is worth trusting for this long before it is checked again. */
export const LIVENESS_TTL_MS = 10 * 60 * 1000;
const HEALTH_LIMIT = 400;

function isHealth(value: unknown): value is ModelHealth {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.model === "string" &&
    typeof entry.at === "string" &&
    typeof entry.detail === "string" &&
    typeof entry.status === "string" &&
    ["live", "dead", "blocked", "busy", "unavailable", "error"].includes(entry.status)
  );
}

/** The last recorded answer for each route, newest first when trimmed. */
export function getStoredModelHealth(companyId: string): Record<string, ModelHealth> {
  const raw = getPolicies(companyId)[MODEL_HEALTH_POLICY];
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, ModelHealth> = {};
  for (const [model, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (isHealth(entry)) out[model] = entry;
  }
  return out;
}

/** Merge probe results into the stored map, dropping the oldest past the cap. */
export function recordModelHealth(companyId: string, entries: readonly ModelHealth[]): void {
  const merged = { ...getStoredModelHealth(companyId) };
  for (const entry of entries) merged[entry.model] = entry;
  const trimmed = Object.fromEntries(
    Object.entries(merged)
      .sort(([, a], [, b]) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, HEALTH_LIMIT),
  );
  setPolicy(
    companyId,
    MODEL_HEALTH_POLICY,
    trimmed,
    "Most recent one-token availability check of each gateway model route.",
  );
}

/** What the gateway said, preferring its error message over the raw body. */
function gatewayDetail(body: string, status: number): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string };
    const message = typeof parsed.error === "string" ? parsed.error : parsed.error?.message;
    if (typeof message === "string" && message.trim()) return message.trim().slice(0, 240);
  } catch {
    // Not JSON; fall through to the body itself.
  }
  const text = body.trim();
  return text ? text.slice(0, 240) : `The gateway answered ${status}.`;
}

/**
 * Ask a route for one token. Nothing is persisted here: the caller decides
 * whether to record the answer, so a probe can also be a dry run.
 */
export async function probeModel(model: string, timeoutMs = 20_000): Promise<ModelHealth> {
  const config = getConfig();
  const at = new Date().toISOString();
  if (!config.openai.apiKey) {
    return { model, status: "error", at, detail: "No gateway key is configured on the server." };
  }
  const started = Date.now();
  try {
    const response = await fetch(`${config.openai.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.openai.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
        stream: false,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.text().catch(() => "");
    const status = classifyModelStatus(response.status);
    return {
      model,
      status,
      at,
      detail:
        status === "live"
          ? `Answered a one-token completion in ${Date.now() - started}ms.`
          : gatewayDetail(body, response.status),
    };
  } catch (error) {
    return {
      model,
      status: "error",
      at,
      detail: `The gateway could not be reached: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Probe several routes with a small worker pool, so a check does not hammer the gateway. */
export async function probeModels(
  models: readonly string[],
  concurrency = 12,
  timeoutMs = 12_000,
): Promise<ModelHealth[]> {
  const queue = [...models];
  const results: ModelHealth[] = [];
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), queue.length) }, async () => {
    for (;;) {
      const model = queue.shift();
      if (!model) return;
      results.push(await probeModel(model, timeoutMs));
    }
  });
  await Promise.all(workers);
  return results;
}
