import {
  CopilotRuntime,
  copilotRuntimeNextJSAppRouterEndpoint,
} from "@copilotkit/runtime";
import { getConfig } from "@/lib/config";
import { getSession } from "@/lib/session";
import { fail } from "@/lib/api";
import { OpenCompanyChatAdapter } from "@/lib/engine/copilotkit-adapter";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * CopilotKit runtime for the owner's assistant. The chat uses the OpenMaus
 * root controller (Dean) and the OpenCompany MCP tools first, with the
 * OpenCompany live gateway model selection as a fallback. Authoritative state
 * stays in SQLite; business rules are not trusted to the model.
 */
const copilot = new CopilotRuntime({});

export async function POST(request: Request) {
  const config = getConfig();
  if (!config.openai.apiKey && !config.integrations.openmaus.baseUrl) {
    return fail(
      "The owner chat needs OpenMausBot or an OpenAI-compatible model key. Set OPENMAUSBOT_URL or OPENAI_API_KEY, or use the forms and decision buttons which work without a model.",
      503,
    );
  }
  let session;
  try {
    session = await getSession();
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error), 503);
  }

  const serviceAdapter = new OpenCompanyChatAdapter(session.company.id);
  const { handleRequest } = copilotRuntimeNextJSAppRouterEndpoint({
    runtime: copilot,
    serviceAdapter,
    endpoint: "/api/copilotkit",
  });
  return handleRequest(request);
}
