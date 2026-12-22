import { NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { fail } from "@/lib/api";
import { upstreamCatalogue } from "@/lib/domain/upstream";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Pinned upstream application templates in the marketplace. No secret is returned. */
export async function GET() {
  try {
    await getSession();
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Sign in to read the template marketplace.", 401);
  }
  return NextResponse.json({ ok: true, ...upstreamCatalogue() });
}
