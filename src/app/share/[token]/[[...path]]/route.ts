import fs from "node:fs";
import path from "node:path";
import { resolveArtifactFile } from "@/lib/engine/artifacts";
import { resolveShareLink } from "@/lib/domain/share-links";
import { contentSecurityPolicy } from "@/lib/public-site/csp";
import { rewritePublicUrls } from "@/lib/public-site/rewrite-urls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const UNAVAILABLE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Link unavailable</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0a0e14;color:#edf1f5;font-family:ui-sans-serif,system-ui,sans-serif}main{max-width:32rem;padding:2rem}h1{font-size:1.5rem;margin:0 0 .75rem}p{color:#a7b0bd;line-height:1.6}</style>
</head><body><main><h1>This link is not available.</h1>
<p>It may have expired or the owner may have revoked it. Ask the owner for a new link.</p></main></body></html>`;

/**
 * A read-only client link. The token is the credential; no session is needed.
 * Only a version that passed its checks can be resolved, and file access stays
 * inside that version's artifact directory.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ token: string; path?: string[] }> },
) {
  const { token, path: segments } = await context.params;
  const resolved = resolveShareLink(token);
  if (!resolved?.version || !resolved.deliverable) {
    return new Response(UNAVAILABLE, {
      status: 404,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "robots": "noindex, nofollow",
      },
    });
  }

  const relative = (segments ?? []).join("/") || resolved.version.entryFile;
  const target = resolveArtifactFile(resolved.version.artifactPath, relative);
  if (!target) return new Response("Not found", { status: 404 });
  const ext = path.extname(target).toLowerCase();
  const isHtml = ext === ".html";
  const body = isHtml
    ? rewritePublicUrls(fs.readFileSync(target, "utf8"), relative, `/share/${token}`)
    : fs.readFileSync(target);

  return new Response(body, {
    headers: {
      "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream",
      "cache-control": "private, no-store",
      "content-security-policy": isHtml
        ? contentSecurityPolicy(typeof body === "string" ? body : undefined)
        : "default-src 'none'; style-src 'unsafe-inline' 'self'; img-src 'self' data:; font-src 'self'; form-action 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff",
      "robots": "noindex, nofollow",
      "referrer-policy": "no-referrer",
    },
  });
}
