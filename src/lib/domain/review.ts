import {
  getPolicies,
  latestDeliverableVersion,
  listDecisions,
  listDeliverableVersions,
  listDeliverables,
} from "@/lib/domain/repo";
import { PUBLIC_SITE_ACTIVE_POLICY, PUBLIC_SITE_NAME } from "@/lib/domain/public-site-version";
import { listShareLinks, type ShareLink } from "@/lib/domain/share-links";
import type { CheckResult } from "@/lib/domain/types";

export interface DeliverableReviewItem {
  id: string;
  name: string;
  kind: string;
  status: string;
  currentVersion: number;
  projectId: string | null;
  taskId: string | null;
  isPublicSite: boolean;
  latest: {
    id: string;
    version: number;
    entryFile: string;
    checksPassed: boolean;
    createdAt: string;
    notes: string;
    checks: CheckResult[];
  } | null;
  versions: { id: string; version: number; checksPassed: boolean; createdAt: string; notes: string }[];
  activeVersionId: string | null;
  pinnedVersionId: string | null;
  pendingDecision: {
    id: string;
    title: string;
    businessReason: string;
    risk: string;
    kind: string;
    actionJson: string;
  } | null;
  shareLinks: ShareLink[];
}

/** Everything the owner needs to review, share and roll back a deliverable. */
export function reviewDeliverables(companyId: string): DeliverableReviewItem[] {
  const deliverables = listDeliverables(companyId);
  const pending = listDecisions(companyId, "pending");
  const policies = getPolicies(companyId);
  const pinned = typeof policies[PUBLIC_SITE_ACTIVE_POLICY] === "string" ? (policies[PUBLIC_SITE_ACTIVE_POLICY] as string) : null;

  return deliverables.map((deliverable) => {
    const latest = latestDeliverableVersion(companyId, deliverable.id);
    const versions = listDeliverableVersions(companyId, deliverable.id);
    const isPublicSite = deliverable.name === PUBLIC_SITE_NAME;
    const passing = versions.filter((version) => version.checksPassed);
    const validPin = pinned && passing.some((version) => version.id === pinned) ? pinned : null;
    const activeVersionId = isPublicSite ? (validPin ?? passing[0]?.id ?? null) : null;

    const decision =
      pending.find((candidate) => {
        const action = candidate.action as Record<string, unknown>;
        // A decision that names a deliverable belongs only to that deliverable.
        // The project fallback is only for older public-site decisions that predate
        // deliverable ids; otherwise every public-deploy decision with no project
        // would show on the public site and on its own deliverable.
        if (typeof action.deliverableId === "string" && action.deliverableId) {
          return action.deliverableId === deliverable.id;
        }
        if (typeof action.deliverableName === "string" && action.deliverableName) {
          return action.deliverableName === deliverable.name;
        }
        return Boolean(isPublicSite && candidate.kind === "public_deploy" && candidate.projectId === deliverable.projectId);
      }) ?? null;

    return {
      id: deliverable.id,
      name: deliverable.name,
      kind: deliverable.kind,
      status: deliverable.status,
      currentVersion: deliverable.currentVersion,
      projectId: deliverable.projectId,
      taskId: deliverable.taskId,
      isPublicSite,
      latest: latest
        ? {
            id: latest.id,
            version: latest.version,
            entryFile: latest.entryFile,
            checksPassed: latest.checksPassed,
            createdAt: latest.createdAt,
            notes: latest.notes,
            checks: latest.checks,
          }
        : null,
      versions: versions.slice(0, 12).map((version) => ({
        id: version.id,
        version: version.version,
        checksPassed: version.checksPassed,
        createdAt: version.createdAt,
        notes: version.notes,
      })),
      activeVersionId,
      pinnedVersionId: isPublicSite ? validPin : null,
      pendingDecision: decision
        ? {
            id: decision.id,
            title: decision.title,
            businessReason: decision.businessReason,
            risk: decision.risk,
            kind: decision.kind,
            actionJson: JSON.stringify(decision.action),
          }
        : null,
      shareLinks: listShareLinks(companyId, deliverable.id),
    };
  });
}
