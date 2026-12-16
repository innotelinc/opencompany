import { fail, ok, readJson, unexpected } from "@/lib/api";
import {
  PUBLIC_SITE_NAME,
  selectPublicSiteVersion,
  setActivePublicSiteVersion,
} from "@/lib/domain/public-site-version";
import { getDeliverableByName } from "@/lib/domain/repo";
import { getSession } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Pin a checked public-site version (rollback), or clear the pin to serve the
 * newest passing version again.
 */
export async function POST(request: Request) {
  try {
    const session = await getSession();
    const body = await readJson<{ action?: "pin" | "latest"; versionId?: string | null }>(request);
    let versionId: string | null;
    if (body.action === "latest") versionId = null;
    else if (typeof body.versionId === "string" && body.versionId) versionId = body.versionId;
    else return fail("Send a versionId to pin, or action \"latest\" to serve the newest passing version.");

    const result = setActivePublicSiteVersion({
      companyId: session.company.id,
      actorId: session.owner.id,
      versionId,
    });
    if (!result.ok) return fail(result.reason, 400);

    const deliverable = getDeliverableByName(session.company.id, PUBLIC_SITE_NAME);
    const selected = deliverable ? selectPublicSiteVersion(session.company.id, deliverable) : null;
    return ok({
      activeVersionId: selected?.version?.id ?? null,
      activeVersion: selected?.version?.version ?? null,
      pinned: selected?.pinned ?? false,
    });
  } catch (error) {
    return unexpected(error);
  }
}
