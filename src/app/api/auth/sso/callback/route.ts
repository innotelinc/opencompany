import { NextResponse, type NextRequest } from "next/server";
import { createSession, SESSION_COOKIE, SESSION_TTL_MS } from "@/lib/auth";
import { getConfig } from "@/lib/config";
import { getCompanyBySlug, getHumanMemberByEmail, listHumanMembers } from "@/lib/domain/repo";
import {
  decodeState,
  discover,
  exchangeCode,
  getSsoConfig,
  isAllowedIdentity,
  loadJwks,
  originFromHeaders,
  SSO_STATE_COOKIE,
  verifyIdToken,
} from "@/lib/sso";
import { publicOrigin } from "@/lib/origin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Back to the console's own sign-in page. The public origin is used rather than the
 * request's, because behind the deployment proxy the request arrives as an internal
 * host and a redirect to it would send the browser to a name that only exists here.
 */
function back(base: string, reason: string) {
  return NextResponse.redirect(new URL(`/signin?error=${reason}`, base));
}

/**
 * The return leg from Authentik: swap the one-time code for tokens, check the identity
 * token, and only then open a session — against the member this application already
 * knows. An identity that Authentik has but this console was not told about is
 * refused instead of being given an owner session.
 */
export async function GET(request: NextRequest) {
  const config = getSsoConfig();
  if (!config) {
    return NextResponse.redirect(new URL("/signin?error=not_configured", publicOrigin(request.headers)));
  }

  // The browser has to land back on the name it started on: the deployment answers on
  // more than one public name, and a cookie set on the other one leaves it signed out.
  const origin = originFromHeaders(request.headers) ?? config.publicUrl;

  const stored = decodeState(request.cookies.get(SSO_STATE_COOKIE)?.value);
  if (!stored) return back(origin, "expired");

  const { searchParams } = request.nextUrl;
  if (searchParams.get("error")) {
    // The provider's own words, in the server log only: the browser gets a plain reason.
    console.warn(
      "[opencompany:sso] provider returned",
      searchParams.get("error"),
      (searchParams.get("error_description") ?? "").slice(0, 200),
    );
    return back(origin, "denied");
  }

  const state = searchParams.get("state") ?? "";
  const code = searchParams.get("code") ?? "";
  if (!code || state !== stored.state) return back(origin, "expired");

  try {
    const discovery = await discover(config);
    const tokens = await exchangeCode(config, discovery, code, stored.verifier, origin);
    if (!tokens.id_token) return back(origin, "provider");

    const claims = await verifyIdToken(tokens.id_token, {
      issuer: discovery.issuer,
      clientId: config.clientId,
      nonce: stored.nonce,
      jwks: await loadJwks(discovery.jwks_uri),
    });

    const email = (claims.email ?? "").trim().toLowerCase();
    if (!email) return back(origin, "no_email");

    const company = getCompanyBySlug(getConfig().companySlug);
    if (!company) return back(origin, "not_allowed");

    // The owner's address in this application, or an address the operator named in
    // OPENCO_SSO_ALLOWED_EMAILS for a single-owner company.
    let member = getHumanMemberByEmail(company.id, email);
    if (!member && isAllowedIdentity(config, email)) {
      const members = listHumanMembers(company.id);
      if (members.length === 1) member = members[0];
    }
    if (!member) {
      console.warn("[opencompany:sso] identity is not allowed to sign in");
      return back(origin, "not_allowed");
    }

    const session = createSession({
      companyId: member.companyId,
      memberId: member.id,
      userAgent: request.headers.get("user-agent"),
      // Kept so signing out can also end the session this token came from.
      idToken: tokens.id_token,
    });

    const response = NextResponse.redirect(new URL(stored.next, origin));
    response.cookies.set(SESSION_COOKIE, session.token, {
      httpOnly: true,
      sameSite: "lax",
      secure: origin.startsWith("https://"),
      path: "/",
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
    });
    // The key material for this attempt has done its job.
    response.cookies.set(SSO_STATE_COOKIE, "", { path: "/api/auth/sso", maxAge: 0 });
    return response;
  } catch (error) {
    console.error("[opencompany:sso]", error);
    return back(origin, "provider");
  }
}
