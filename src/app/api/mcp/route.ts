import { NextResponse } from "next/server";
import { UnauthorizedError } from "@/lib/session";
import { handleMcpMessage } from "@/lib/integrations/openmaus/mcp";
import { controlTokenConfigured, resolveControlSession } from "@/lib/integrations/openmaus/control";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function unauthorized(error: unknown) {
  const message = error instanceof Error ? error.message : "Sign in or present the OpenMaus control token.";
  return NextResponse.json(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message } },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer realm="opencompany"`,
        "x-openmaus-control-configured": controlTokenConfigured() ? "true" : "false",
      },
    },
  );
}

/**
 * OpenMausBot MCP endpoint (Streamable HTTP, JSON responses).
 *
 * Add this URL as an MCP server in OpenMausBot with header
 * `Authorization: Bearer <OPENMAUS_CONTROL_TOKEN>`. The bearer grants the
 * OpenMaus root controller owner-level authority over this company; an owner
 * session cookie is also accepted for testing.
 */
export async function POST(request: Request) {
  let session;
  try {
    session = await resolveControlSession(request);
  } catch (error) {
    if (error instanceof UnauthorizedError) return unauthorized(error);
    return unauthorized(error);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      { status: 400 },
    );
  }

  const messages = Array.isArray(body) ? body : [body];
  const responses: Record<string, unknown>[] = [];
  for (const message of messages) {
    const response = await handleMcpMessage(session, message);
    if (response) responses.push(response);
  }
  if (responses.length === 0) {
    return new Response(null, { status: 202 });
  }
  return NextResponse.json(Array.isArray(body) ? responses : responses[0], {
    status: 200,
    headers: { "cache-control": "no-store" },
  });
}

export async function GET() {
  return NextResponse.json(
    {
      ok: false,
      error: "This MCP endpoint uses Streamable HTTP POST. Configure the OpenMausBot MCP server as a URL server (not SSE).",
    },
    { status: 405, headers: { Allow: "POST" } },
  );
}
