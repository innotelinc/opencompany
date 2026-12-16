import { fail, ok, readJson, unexpected } from "@/lib/api";
import { createShareLink, listShareLinks, revokeShareLink } from "@/lib/domain/share-links";
import { recordActivity } from "@/lib/domain/repo";
import { getSession } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const session = await getSession();
    const url = new URL(request.url);
    const deliverableId = url.searchParams.get("deliverableId") ?? undefined;
    return ok({ links: listShareLinks(session.company.id, deliverableId || undefined) });
  } catch (error) {
    return unexpected(error);
  }
}

export async function POST(request: Request) {
  try {
    const session = await getSession();
    const body = await readJson<{
      deliverableId?: string;
      versionId?: string | null;
      label?: string;
      expiresInDays?: number;
    }>(request);
    if (!body.deliverableId) return fail("Choose a deliverable to share.");
    const result = createShareLink({
      companyId: session.company.id,
      deliverableId: body.deliverableId,
      versionId: body.versionId ?? null,
      label: body.label,
      expiresInDays: body.expiresInDays,
      createdBy: session.owner.id,
    });
    if (!result.ok) return fail(result.reason, 400);
    recordActivity({
      companyId: session.company.id,
      actorType: "human",
      actorId: session.owner.id,
      type: "share.created",
      summary: `Owner created a read-only share link${result.link.label ? ` (${result.link.label})` : ""} until ${result.link.expiresAt.slice(0, 10)}.`,
      payload: { shareLinkId: result.link.id, deliverableId: result.link.deliverableId },
    });
    return ok({ link: result.link, url: result.url, token: result.token });
  } catch (error) {
    return unexpected(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const session = await getSession();
    const body = await readJson<{ id?: string }>(request);
    const url = new URL(request.url);
    const id = body.id ?? url.searchParams.get("id") ?? undefined;
    if (!id) return fail("Share link id is required.");
    if (!revokeShareLink(session.company.id, id)) return fail("Share link not found or already revoked.", 404);
    recordActivity({
      companyId: session.company.id,
      actorType: "human",
      actorId: session.owner.id,
      type: "share.revoked",
      summary: "Owner revoked a client share link.",
      payload: { shareLinkId: id },
    });
    return ok();
  } catch (error) {
    return unexpected(error);
  }
}
