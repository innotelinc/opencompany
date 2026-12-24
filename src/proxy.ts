import { NextResponse, type NextRequest } from "next/server";
import { frameAncestorsHeader, parseFrameAncestors } from "@/lib/crewline";

/**
 * First gate for every request: does the browser even claim a session, and is a
 * state-changing request coming from this origin?
 *
 * Next.js 16 runs this file (formerly `middleware.ts`) on the Node.js runtime.
 * It deliberately does not import the session module: it only reads the
 * cookie's presence; the
 * session itself is verified against the database by getSession() inside each
 * route and page, which fails closed on its own. A forged cookie therefore gets
 * past this check and is rejected there.
 */
const SESSION_COOKIE = "oc_session";

const PUBLIC_PATHS = [
  "/signin",
  "/site",
  // An emailed approval link has to work without a session: the owner may be
  // reading the message on a phone. The token is the credential, and the page
  // it opens still requires an explicit press to approve.
  "/approvals",
  "/api/approvals/consume",
  "/api/public-site/health",
  "/api/health",
  "/api/auth/",
  // OpenMausBot calls these with a bearer token (or an owner session). The routes
  // verify the token themselves; middleware only has to let the request reach them.
  "/api/mcp",
  "/api/openmaus",
  // atheniq-mcp calls the company snapshot and assign_task with the OpenMaus
  // control bearer; the routes verify the token themselves.
  "/api/company",
  // Read-only client links carry their own token and need no console session.
  "/share",
  // Phone alert files: the manifest, service worker and icon are static and public.
  "/manifest.webmanifest",
  "/sw.js",
  "/icon.svg",
];
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function isPublic(pathname: string): boolean {
  if (PUBLIC_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`) || pathname === path.replace(/\/$/, ""))) {
    return true;
  }
  return pathname.startsWith("/api/auth/");
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  // In Crewline-only mode only Crewline (and this console itself) may frame
  // the pages. Without CREWLINE_FRAME_ANCESTORS the console sets no policy, as before.
  const framePolicy = frameAncestorsHeader(parseFrameAncestors(process.env.CREWLINE_FRAME_ANCESTORS));
  const pass = () => {
    const response = NextResponse.next();
    if (framePolicy) response.headers.set("Content-Security-Policy", framePolicy);
    return response;
  };

  // Same-origin is checked before anything is treated as public: signing in is a
  // POST too, and it must not be possible to drive it from another site.
  if (MUTATING.has(request.method)) {
    const origin = request.headers.get("origin");
    if (origin) {
      const host = request.headers.get("host");
      let originHost = "";
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = "";
      }
      if (!originHost || originHost !== host) {
        return NextResponse.json(
          { ok: false, error: "Cross-origin request refused." },
          { status: 403 },
        );
      }
    }
  }

  // /login is the address people and links use for the sign-in page. It is an
  // alias of /signin, so a sign-in never lands back on a missing page.
  if (pathname === "/login") {
    const url = request.nextUrl.clone();
    url.pathname = "/signin";
    url.search = "";
    return NextResponse.redirect(url);
  }

  if (isPublic(pathname)) {
    // A signed-in visitor has no business on the sign-in form.
    if (pathname === "/signin" && request.cookies.get(SESSION_COOKIE)?.value) {
      const url = request.nextUrl.clone();
      url.pathname = "/";
      url.search = "";
      return NextResponse.redirect(url);
    }
    return pass();
  }

  if (request.cookies.get(SESSION_COOKIE)?.value) return pass();

  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ ok: false, error: "Sign in to continue." }, { status: 401 });
  }

  const url = request.nextUrl.clone();
  url.pathname = "/signin";
  url.search = "";
  if (pathname !== "/") url.searchParams.set("next", pathname);
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
