import { getConfig } from "@/lib/config";

/**
 * The origin the browser actually used, when it is a public one.
 *
 * The console is reachable under more than one name — the deployment's own domain and
 * the public front's — and a redirect has to go back to the name the person started
 * on. A fixed origin sends the callback (and the session cookie) to the other name, so
 * the browser arrives signed out of the site it came from. The proxy puts the name the
 * browser used in the forwarded headers; a loopback, private or bare service name means
 * there is no proxy in front of this request (local development, or a direct container
 * call), and the configured public URL is then the only sensible answer.
 *
 * Public names are served over TLS at the edge. An inner proxy that does not trust the
 * edge (for example Coolify's Traefik behind the NPM edge) rewrites
 * X-Forwarded-Proto to http, so a rejected proto is treated as no proto, and a
 * public origin is never downgraded to http: single sign-on registers https redirect
 * URIs with the identity provider.
 */
export function originFromHeaders(headers: Headers): string | null {
  const host = (headers.get("x-forwarded-host") ?? headers.get("host") ?? "").split(",")[0]?.trim();
  if (!host) return null;
  const forwardedProto = (headers.get("x-forwarded-proto") ?? "").split(",")[0]?.trim().toLowerCase();
  if (forwardedProto && forwardedProto !== "https" && forwardedProto !== "http") return null;
  const hostname = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || isPrivateHostname(hostname)) return null;
  return `https://${host}`;
}

function isPrivateHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) return true;
  if (hostname === "::1" || hostname === "0.0.0.0") return true;
  // A bare name with no dot is a container or service name, never a public domain.
  if (!hostname.includes(".") && !hostname.includes(":")) return true;
  if (/^127\./.test(hostname)) return true;
  if (/^10\./.test(hostname)) return true;
  if (/^192\.168\./.test(hostname)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(hostname)) return true;
  if (/^169\.254\./.test(hostname)) return true;
  return false;
}

/**
 * The public origin of a request for browser redirects: the public name the
 * browser used when there is one, otherwise the configured public URL.
 *
 * Never `request.url`: behind the deployment proxy that is the internal container
 * address (localhost:3000), which the browser cannot reach.
 */
export function publicOrigin(headers: Headers): string {
  return originFromHeaders(headers) ?? getConfig().publicUrl;
}
