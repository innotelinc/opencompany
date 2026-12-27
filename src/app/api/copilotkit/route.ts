import {
  CopilotRuntime as LegacyCopilotRuntime,
  copilotRuntimeNextJSAppRouterEndpoint,
} from "@copilotkit/runtime";
import {
  CopilotKitIntelligence,
  CopilotRuntime as IntelligenceRuntime,
  createCopilotRuntimeHandler,
} from "@copilotkit/runtime/v2";
import { getConfig } from "@/lib/config";
import { getSession, type Session } from "@/lib/session";
import { fail } from "@/lib/api";
import { getCompany, getHumanMember } from "@/lib/domain/repo";
import { resolveSessionToken, SESSION_COOKIE } from "@/lib/auth";
import { OpenCompanyChatAdapter } from "@/lib/engine/copilotkit-adapter";
import { OpenCompanyAgent } from "@/lib/engine/copilotkit-agent";
import { intelligenceRuntimeReady } from "@/lib/integrations/intelligence";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * CopilotKit runtime for the owner's assistant. The chat uses the OpenMaus
 * root controller (Dean) and the OpenCompany MCP tools first, with the
 * OpenCompany live gateway model selection as a fallback. Authoritative state
 * stays in SQLite; business rules are not trusted to the model.
 *
 * When CopilotKit Intelligence is configured (INTELLIGENCE_API_URL,
 * INTELLIGENCE_GATEWAY_WS_URL, CPK_INTELLIGENCE_API_KEY), the same chat runs on
 * the Intelligence v2 runtime: Intelligence owns durable threads, runs and
 * memory, and OpenCompany supplies the `opencompany` AG-UI agent. Without those
 * values the route keeps the local single-endpoint runtime.
 */
const legacyCopilot = new LegacyCopilotRuntime({});

type IntelligenceBundle = { key: string; handler: (request: Request) => Promise<Response> };
const holder = globalThis as unknown as { __opencoIntelligenceRuntime?: IntelligenceBundle };

/** The owner session read from a Request, independent of next/headers. */
async function sessionFromRequest(request: Request): Promise<Session | null> {
  const header = request.headers.get("cookie") ?? "";
  const prefix = `${SESSION_COOKIE}=`;
  const raw = header
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length);
  if (!raw) return null;
  let token = raw;
  try {
    token = decodeURIComponent(raw);
  } catch {
    // Keep the raw value when it is not percent-encoded.
  }
  const resolved = resolveSessionToken(token);
  if (!resolved) return null;
  const company = getCompany(resolved.companyId);
  const owner = getHumanMember(resolved.memberId);
  if (!company || !owner) return null;
  return { company, owner, sessionId: resolved.id, expiresAt: resolved.expiresAt };
}

function intelligenceHandler(): (request: Request) => Promise<Response> {
  const config = getConfig();
  const intel = config.integrations.intelligence;
  const key = `${intel.url}|${intel.wsUrl}|${intel.apiKey}|${intel.agentId}`;
  const existing = holder.__opencoIntelligenceRuntime;
  if (existing && existing.key === key) return existing.handler;

  const intelligence = new CopilotKitIntelligence({
    apiKey: intel.apiKey,
    apiUrl: intel.url,
    wsUrl: intel.wsUrl,
  });
  const agent = new OpenCompanyAgent(intel.agentId);
  const runtime = new IntelligenceRuntime({
    // The single-endpoint client does not send an agent id, so "default" and
    // the configured agent id both point at the OpenCompany agent.
    agents: intel.agentId === "default" ? { default: agent } : { default: agent, [intel.agentId]: agent },
    intelligence,
    identifyUser: async (request) => {
      const session = await sessionFromRequest(request);
      if (!session) throw new Error("Sign in to continue.");
      const owner = session.owner as { id: string; email: string; name?: string; displayName?: string };
      return { id: owner.id, name: owner.name ?? owner.displayName ?? owner.email };
    },
  });
  const handler = createCopilotRuntimeHandler({
    runtime,
    basePath: "/api/copilotkit",
    mode: "single-route",
  });
  holder.__opencoIntelligenceRuntime = { key, handler };
  return handler;
}

export async function POST(request: Request) {
  const config = getConfig();
  if (!config.openai.apiKey && !config.integrations.openmaus.baseUrl) {
    return fail(
      "The owner chat needs OpenMausBot or an OpenAI-compatible model key. Set OPENMAUSBOT_URL or OPENAI_API_KEY, or use the forms and decision buttons which work without a model.",
      503,
    );
  }

  const intel = config.integrations.intelligence;
  const configured = Boolean(intel.url && intel.wsUrl && intel.apiKey);
  // A configured but expired license (or an unreachable API) falls back to the
  // local runtime so the owner chat keeps working until entitlements are active.
  const intelligenceOn = configured && (await intelligenceRuntimeReady({ url: intel.url, apiKey: intel.apiKey }));
  if (intelligenceOn) {
    const session = await sessionFromRequest(request);
    if (!session) return fail("Sign in to continue.", 401);
    try {
      return await intelligenceHandler()(request);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), 502);
    }
  }

  let session;
  try {
    session = await getSession();
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error), 503);
  }

  const serviceAdapter = new OpenCompanyChatAdapter(session.company.id);
  const { handleRequest } = copilotRuntimeNextJSAppRouterEndpoint({
    runtime: legacyCopilot,
    serviceAdapter,
    endpoint: "/api/copilotkit",
  });
  return handleRequest(request);
}
