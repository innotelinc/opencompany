import { getConfig } from "@/lib/config";

/**
 * The model catalogue the gateway actually serves.
 *
 * The owner chooses a provider and a model from this list instead of typing a
 * model name from memory. A name that the gateway has retired (an `agy/…` route
 * whose OAuth connection is gone, for example) never appears, and a chosen model
 * is picked up by the next run without a redeploy.
 */

export interface GatewayProvider {
  /** The prefix before the slash, e.g. `gemini`, `codex`, `openrouter`. */
  id: string;
  label: string;
  /** Chat-capable model ids, the prefix included. */
  models: string[];
}

const PROVIDER_LABELS: Record<string, string> = {
  auto: "Auto (gateway router)",
  cx: "Codex",
  codex: "Codex (direct)",
  cxa: "Codex (alternate)",
  gemini: "Google Gemini",
  openrouter: "OpenRouter",
  zai: "Z.ai",
  xai: "xAI",
  nvidia: "NVIDIA",
  cf: "Cloudflare Workers AI",
  "cloudflare-ai": "Cloudflare Workers AI",
  cfp: "Cloudflare (public)",
  kg: "Kilo",
  "kilo-gateway": "Kilo",
  mmcode: "MiniMax",
  dva: "Devin",
  ddgw: "DuckDuckGo",
  "duckduckgo-web": "DuckDuckGo",
  ovh: "OVHcloud",
  ovhcloud: "OVHcloud",
  deepgram: "Deepgram",
  dg: "Deepgram",
  agy: "Antigravity",
};

/**
 * Models that are not a chat completion. Image, speech, music, video, embedding
 * and rerank routes share the catalogue but cannot answer an agent turn.
 */
const NOT_CHAT =
  /(embedding|embed-|rerank|whisper|transcri|\btts\b|lyria|aura-|veo|sora|kling|seedance|hailuo|wan-|runway|gen-4|flux|image|parakeet|chirp|\basr\b|fastpitch|tacotron|nvclip|aihorde|stable_diffusion|nova-2|nova-3)/i;

/** Group a flat `/v1/models` list into providers, chat models only. */
export function groupGatewayModels(ids: readonly string[], selected?: string | null): GatewayProvider[] {
  const groups = new Map<string, string[]>();
  for (const raw of ids) {
    const id = String(raw ?? "").trim();
    if (!id.includes("/") || NOT_CHAT.test(id)) continue;
    const provider = id.slice(0, id.indexOf("/"));
    const models = groups.get(provider) ?? [];
    if (!models.includes(id)) models.push(id);
    groups.set(provider, models);
  }

  // The currently chosen model stays listed even if the heuristic above would
  // hide it, so the picker never shows a blank selection.
  if (selected && selected.includes("/")) {
    const provider = selected.slice(0, selected.indexOf("/"));
    const models = groups.get(provider) ?? [];
    if (!models.includes(selected)) models.unshift(selected);
    groups.set(provider, models);
  }

  const rank = (id: string) => (id === "auto" ? 0 : id === "codex" ? 1 : id === "cx" ? 2 : 3);
  return [...groups.entries()]
    .map(([id, models]) => {
      const sorted = [...models].sort((a, b) => a.localeCompare(b));
      // The active choice leads its group, so the select never opens on a
      // different model than the one that runs.
      if (selected && sorted.includes(selected)) {
        sorted.splice(sorted.indexOf(selected), 1);
        sorted.unshift(selected);
      }
      return { id, label: PROVIDER_LABELS[id] ?? id, models: sorted };
    })
    .sort((a, b) => rank(a.id) - rank(b.id) || a.label.localeCompare(b.label));
}

export interface GatewayCatalogue {
  ok: boolean;
  baseUrl: string;
  providers: GatewayProvider[];
  error?: string;
}

/** Fetch the live catalogue from the configured gateway. */
export async function listGatewayProviders(selected?: string | null): Promise<GatewayCatalogue> {
  const config = getConfig();
  if (!config.openai.apiKey) {
    return { ok: false, baseUrl: config.openai.baseUrl, providers: [], error: "No gateway key is configured on the server." };
  }
  try {
    const response = await fetch(`${config.openai.baseUrl}/models`, {
      headers: { authorization: `Bearer ${config.openai.apiKey}` },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return {
        ok: false,
        baseUrl: config.openai.baseUrl,
        providers: [],
        error: `The gateway answered ${response.status}${body ? `: ${body.slice(0, 160)}` : ""}.`,
      };
    }
    const payload = (await response.json().catch(() => ({}))) as { data?: { id?: string }[] };
    const ids = (payload.data ?? []).map((entry) => entry.id ?? "").filter(Boolean);
    return { ok: true, baseUrl: config.openai.baseUrl, providers: groupGatewayModels(ids, selected) };
  } catch (error) {
    return {
      ok: false,
      baseUrl: config.openai.baseUrl,
      providers: [],
      error: `The gateway could not be reached: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
