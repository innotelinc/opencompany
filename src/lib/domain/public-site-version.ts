import {
  deletePolicy,
  getDeliverableByName,
  getDeliverableVersion,
  getPolicies,
  latestDeliverableVersion,
  listDeliverableVersions,
  recordActivity,
  setPolicy,
} from "@/lib/domain/repo";
import type { Deliverable, DeliverableVersion } from "@/lib/domain/types";

export const PUBLIC_SITE_NAME = "OPENco. public site";
export const PUBLIC_SITE_ACTIVE_POLICY = "public_site.active_version_id";

/**
 * Which public-site version is served right now.
 *
 * The owner can pin an older version that passed its checks. Without a valid
 * pin, the route serves the newest version that passed its checks, so a failed
 * improvement pass never takes the site down.
 */
export function selectPublicSiteVersion(
  companyId: string,
  deliverable: Deliverable,
): { version: DeliverableVersion | null; pinned: boolean } {
  const pinnedId = getPolicies(companyId)[PUBLIC_SITE_ACTIVE_POLICY];
  if (typeof pinnedId === "string" && pinnedId) {
    const pinned = getDeliverableVersion(companyId, pinnedId);
    if (pinned && pinned.deliverableId === deliverable.id && pinned.checksPassed) {
      return { version: pinned, pinned: true };
    }
  }
  const latest = latestDeliverableVersion(companyId, deliverable.id);
  if (latest?.checksPassed) return { version: latest, pinned: false };
  const passing = listDeliverableVersions(companyId, deliverable.id).find((candidate) => candidate.checksPassed);
  return { version: passing ?? null, pinned: false };
}

/** Pin a checked version, or clear the pin with null to serve the newest passing version. */
export function setActivePublicSiteVersion(input: {
  companyId: string;
  actorId: string;
  versionId: string | null;
}): { ok: true } | { ok: false; reason: string } {
  const deliverable = getDeliverableByName(input.companyId, PUBLIC_SITE_NAME);
  if (!deliverable) return { ok: false, reason: "The company has no public site yet." };

  if (input.versionId === null) {
    deletePolicy(input.companyId, PUBLIC_SITE_ACTIVE_POLICY);
    recordActivity({
      companyId: input.companyId,
      actorType: "human",
      actorId: input.actorId,
      type: "site.version_released",
      summary: "Owner returned the public site to the newest passing version.",
      payload: { deliverableId: deliverable.id },
    });
    return { ok: true };
  }

  const version = getDeliverableVersion(input.companyId, input.versionId);
  if (!version || version.deliverableId !== deliverable.id) {
    return { ok: false, reason: "That version does not belong to the public site." };
  }
  if (!version.checksPassed) {
    return { ok: false, reason: "Only a version that passed its checks can be served." };
  }

  setPolicy(
    input.companyId,
    PUBLIC_SITE_ACTIVE_POLICY,
    version.id,
    "Pinned public-site version chosen by the owner; clear it to serve the newest passing version.",
  );
  recordActivity({
    companyId: input.companyId,
    actorType: "human",
    actorId: input.actorId,
    type: "site.version_selected",
    summary: `Owner set the public site to serve version v${version.version}.`,
    payload: { deliverableId: deliverable.id, versionId: version.id, version: version.version },
  });
  return { ok: true };
}
