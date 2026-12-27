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
