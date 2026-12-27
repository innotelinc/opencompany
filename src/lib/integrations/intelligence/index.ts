import { getConfig } from "@/lib/config";

/**
 * CopilotKit Intelligence (self-hosted).
 *
 * When the API address, the realtime gateway address and the project API key
 * are all set, the owner chat runs on the CopilotKit Intelligence v2 runtime:
 * threads, runs and memory live in Intelligence, and the OpenCompany agent
 * keeps its OpenMaus controller and gateway fallback. Without them the console
 * keeps the local single-endpoint runtime. No secret is ever returned here.
 */
export function intelligenceStatus() {
  const { url, wsUrl, apiKey, agentId } = getConfig().integrations.intelligence;
  return {
    configured: Boolean(url && wsUrl && apiKey),
    url: url || null,
    wsUrl: wsUrl || null,
    agentId,
    apiKeySet: Boolean(apiKey),
  };
}

interface EntitlementCacheEntry {
  value: boolean;
  at: number;
}

const CACHE_TTL_MS = 60_000;
const cacheHolder = globalThis as unknown as { __opencoIntelligenceEntitlement?: Map<string, EntitlementCacheEntry> };

function entitlementCache(): Map<string, EntitlementCacheEntry> {
  cacheHolder.__opencoIntelligenceEntitlement ??= new Map();
  return cacheHolder.__opencoIntelligenceEntitlement;
}

/** For tests: forget cached entitlement answers. */
export function resetIntelligenceEntitlementCache(): void {
  entitlementCache().clear();
}

/**
 * True only when the Intelligence runtime entitlements are active. A configured
 * but expired self-hosted license (or an unreachable API) answers false, so the
 * owner chat falls back to the local runtime instead of failing every message.
 * The answer is cached for a minute per endpoint and key.
 */
export async function intelligenceRuntimeReady(
  settings: { url: string; apiKey: string },
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<boolean> {
  if (!settings.url || !settings.apiKey) return false;
  const key = `${settings.url}|${settings.apiKey.length}`;
  const cached = entitlementCache().get(key);
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.value;

  let value = false;
  try {
    const response = await fetchImpl(`${settings.url.replace(/\/+$/, "")}/api/entitlements/runtime`, {
      headers: { authorization: `Bearer ${settings.apiKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
      cache: "no-store",
    });
    if (response.ok) {
      const body = (await response.json().catch(() => null)) as { status?: string; active?: boolean } | null;
      value = body?.status === "active" || body?.active === true;
    }
  } catch {
    value = false;
  }
  entitlementCache().set(key, { value, at: now });
  return value;
}
