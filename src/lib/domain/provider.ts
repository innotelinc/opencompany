import { getPolicies, setPolicy } from "@/lib/domain/repo";

/**
 * Model-provider health.
 *
 * When the gateway rate-limits us, returns 5xx or drops the connection, the
 * worker holds dispatch until the provider's own cooldown expires. That is
 * recorded as company policy so it survives restarts and the owner can see why
 * the company looks idle — a degraded provider is not the same as nothing to do.
 *
 * A rejected credential is different. A 401 or an expired OAuth connection will
 * never succeed on a retry, so cooling down and trying again just burns the same
 * window forever. That state is recorded as needing attention, dispatch holds,
 * and the owner picks a working gateway model instead.
 */

export const PROVIDER_COOLDOWN_POLICY = "provider.cooldown_until";
export const PROVIDER_LAST_OUTAGE_POLICY = "provider.last_outage";
const PROVIDER_OUTAGE_COUNT_POLICY = "provider.consecutive_outages";
/** The gateway model the owner chose in Administration → Model provider. */
export const PROVIDER_MODEL_POLICY = "provider.model";
/** A credential/model fault dispatch must not retry until the owner acts. */
export const PROVIDER_ATTENTION_POLICY = "provider.needs_attention";

export interface ProviderHealth {
  coolingDown: boolean;
  cooldownUntil: string | null;
  cooldownSeconds: number;
  lastOutageAt: string | null;
  lastOutageReason: string | null;
  consecutiveOutages: number;
  /** A 401/expired credential or a retired model: retrying cannot fix it. */
  needsAttention: boolean;
  attentionReason: string | null;
  /** The model the owner selected for the gateway, or null for OPENCOMPANY_MODEL. */
  model: string | null;
}

const HEALTHY: ProviderHealth = {
  coolingDown: false,
  cooldownUntil: null,
  cooldownSeconds: 0,
  lastOutageAt: null,
  lastOutageReason: null,
  consecutiveOutages: 0,
  needsAttention: false,
  attentionReason: null,
  model: null,
};

export function getProviderHealth(companyId: string): ProviderHealth {
  const policies = getPolicies(companyId);
  const rawCooldown = policies[PROVIDER_COOLDOWN_POLICY];
  const cooldownUntil = typeof rawCooldown === "string" && rawCooldown ? rawCooldown : null;
  const until = cooldownUntil ? Date.parse(cooldownUntil) : Number.NaN;
  const remainingMs = Number.isFinite(until) ? until - Date.now() : 0;

  const raw = policies[PROVIDER_LAST_OUTAGE_POLICY];
  const outage = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const rawAttention = policies[PROVIDER_ATTENTION_POLICY];
  const attention = rawAttention && typeof rawAttention === "object" ? (rawAttention as Record<string, unknown>) : null;

  const count = Number(policies[PROVIDER_OUTAGE_COUNT_POLICY] ?? 0);
  const model = typeof policies[PROVIDER_MODEL_POLICY] === "string" ? policies[PROVIDER_MODEL_POLICY] : null;

  if (!cooldownUntil && !outage && !attention) return { ...HEALTHY, model };

  return {
    coolingDown: remainingMs > 0,
    cooldownUntil,
    cooldownSeconds: remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0,
    lastOutageAt: typeof outage?.at === "string" ? outage.at : null,
    lastOutageReason: typeof outage?.reason === "string" ? outage.reason : null,
    consecutiveOutages: Number.isFinite(count) ? count : 0,
    needsAttention: Boolean(attention),
    attentionReason: typeof attention?.reason === "string" ? attention.reason : null,
    model,
  };
}

/** The gateway model the owner picked, or null to use OPENCOMPANY_MODEL. */
export function getProviderModel(companyId: string): string | null {
  const value = getPolicies(companyId)[PROVIDER_MODEL_POLICY];
  return typeof value === "string" && value.trim() ? value : null;
}

/** Record an outage and the window dispatch will wait before trying again. */
export function recordProviderOutage(input: {
  companyId: string;
  reason: string;
  cooldownMs: number;
}): ProviderHealth {
  const cooldownUntil = new Date(Date.now() + Math.max(0, input.cooldownMs)).toISOString();
  const previous = getProviderHealth(input.companyId);
  setPolicy(
    input.companyId,
    PROVIDER_COOLDOWN_POLICY,
    cooldownUntil,
    "Dispatch pauses until this time after the model provider reported a cooldown or outage.",
  );
  setPolicy(
    input.companyId,
    PROVIDER_LAST_OUTAGE_POLICY,
    { at: new Date().toISOString(), reason: input.reason.slice(0, 400), cooldownUntil },
    "Most recent model-provider outage and the wait it caused.",
  );
  setPolicy(
    input.companyId,
    PROVIDER_OUTAGE_COUNT_POLICY,
    previous.consecutiveOutages + 1,
    "Consecutive model-provider outages since the last successful run.",
  );
  return getProviderHealth(input.companyId);
}

/**
 * Record a fault that retrying cannot fix: an invalid key, an expired gateway
 * connection, or a model the gateway no longer serves.
 *
 * No cooldown is written. Dispatch holds until the owner chooses a working
 * model, because waiting out another window would only repeat the same rejection.
 */
export function recordProviderAuthFailure(input: { companyId: string; reason: string }): ProviderHealth {
  const previous = getProviderHealth(input.companyId);
  const at = new Date().toISOString();
  setPolicy(
    input.companyId,
    PROVIDER_COOLDOWN_POLICY,
    "",
    "No provider cooldown is in force.",
  );
  setPolicy(
    input.companyId,
    PROVIDER_ATTENTION_POLICY,
    { at, reason: input.reason.slice(0, 400) },
    "The model provider rejected the credential or model; choose a working gateway model.",
  );
  setPolicy(
    input.companyId,
    PROVIDER_LAST_OUTAGE_POLICY,
    { at, reason: input.reason.slice(0, 400), cooldownUntil: null },
    "Most recent model-provider fault and the wait it caused.",
  );
  setPolicy(
    input.companyId,
    PROVIDER_OUTAGE_COUNT_POLICY,
    previous.consecutiveOutages + 1,
    "Consecutive model-provider outages since the last successful run.",
  );
  return getProviderHealth(input.companyId);
}

/** Save the owner's gateway model choice and release the held dispatch. */
export function setProviderModel(input: { companyId: string; model: string | null }): ProviderHealth {
  setPolicy(
    input.companyId,
    PROVIDER_MODEL_POLICY,
    input.model ?? "",
    input.model
      ? "Gateway model chosen by the owner in Administration."
      : "No model chosen; OPENCOMPANY_MODEL is used.",
  );
  return clearProviderOutage(input.companyId);
}

/** A successful run clears the outage streak; the last reason stays for context. */
export function clearProviderOutage(companyId: string): ProviderHealth {
  setPolicy(companyId, PROVIDER_COOLDOWN_POLICY, "", "No provider cooldown is in force.");
  setPolicy(companyId, PROVIDER_OUTAGE_COUNT_POLICY, 0, "Consecutive model-provider outages since the last successful run.");
  setPolicy(companyId, PROVIDER_ATTENTION_POLICY, null, "No provider fault needs attention.");
  return getProviderHealth(companyId);
}

/** One-line, owner-facing description of the current provider state. */
export function describeProviderHealth(health: ProviderHealth): string {
  if (health.needsAttention) {
    return `Model provider needs attention — dispatch is held until a working model is chosen: ${health.attentionReason ?? "the provider rejected the credential"}.`;
  }
  if (health.coolingDown) {
    return `Model provider cooling down — dispatch resumes in ${health.cooldownSeconds}s.`;
  }
  if (health.lastOutageReason) {
    return "Model provider recovered; work can dispatch again.";
  }
  return "Model provider healthy.";
}
