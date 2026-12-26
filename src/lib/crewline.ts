/**
 * Crewline-only mode helpers.
 *
 * When CREWLINE_HOST is set the console runs as Crewline Company OS: Crewline
 * branding, links on the Crewline host, and only Crewline may frame the pages.
 * Sign-in follows Authentik SSO when it is configured; otherwise the local
 * owner password is used. These helpers stay free of database and config
 * imports so the request proxy can use them too.
 */

/** "https://OpenCompany.innotel.tech/path" -> "opencompany.innotel.tech" */
export function crewlineHostFrom(raw: string | undefined): string {
  return String(raw ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .split("/")[0]
    .trim()
    .toLowerCase();
}

/** Origins allowed to frame the console. Only plain http(s) origins are kept. */
export function parseFrameAncestors(raw: string | undefined): string[] {
  const origins = new Set<string>();
  for (const piece of String(raw ?? "").split(/[\s,]+/)) {
    const value = piece.trim();
    if (!value) continue;
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" && url.protocol !== "http:") continue;
      if (url.username || url.password) continue;
      if (!/^[a-z0-9.-]+$/i.test(url.hostname)) continue;
      origins.add(url.origin);
    } catch {
      // Not an origin (for example javascript: or a bare word); ignore it.
    }
  }
  return [...origins];
}

/** The Content-Security-Policy header value, or null when nothing may frame the console. */
export function frameAncestorsHeader(ancestors: string[]): string | null {
  if (ancestors.length === 0) return null;
  return `frame-ancestors 'self' ${ancestors.join(" ")}`;
}
