import crypto from "node:crypto";
import { getDb, newId, nowIso, sha256 } from "@/lib/db";
import {
  getDeliverable,
  getDeliverableVersion,
  latestDeliverableVersion,
  listDeliverableVersions,
} from "@/lib/domain/repo";

/**
 * Read-only client links to a checked deliverable version.
 *
 * The raw token is shown once, when it is created. Only its hash is stored. A
 * link stops working when it expires or the owner revokes it, and it can only
 * point at a version that passed its checks.
 */
export interface ShareLink {
  id: string;
  companyId: string;
  deliverableId: string;
  versionId: string;
  label: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  lastViewedAt: string | null;
  viewCount: number;
}

interface ShareLinkRow {
  id: string;
  company_id: string;
  deliverable_id: string;
  version_id: string;
  label: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_viewed_at: string | null;
  view_count: number;
}

function mapRow(row: ShareLinkRow): ShareLink {
  return {
    id: row.id,
    companyId: row.company_id,
    deliverableId: row.deliverable_id,
    versionId: row.version_id,
    label: row.label,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastViewedAt: row.last_viewed_at,
    viewCount: row.view_count,
  };
}

function tokenHash(token: string): string {
  return sha256(`opencompany-share:${token}`);
}

function newestPassingVersion(companyId: string, deliverableId: string) {
  const latest = latestDeliverableVersion(companyId, deliverableId);
  if (latest?.checksPassed) return latest;
  return listDeliverableVersions(companyId, deliverableId).find((candidate) => candidate.checksPassed) ?? null;
}

export function listShareLinks(companyId: string, deliverableId?: string): ShareLink[] {
  const rows = deliverableId
    ? getDb()
        .prepare(
          "SELECT * FROM share_links WHERE company_id = ? AND deliverable_id = ? ORDER BY created_at DESC",
        )
        .all(companyId, deliverableId)
    : getDb().prepare("SELECT * FROM share_links WHERE company_id = ? ORDER BY created_at DESC").all(companyId);
  return (rows as ShareLinkRow[]).map(mapRow);
}

export function createShareLink(input: {
  companyId: string;
  deliverableId: string;
  versionId?: string | null;
  label?: string;
  expiresInDays?: number;
  createdBy: string;
}):
  | { ok: true; link: ShareLink; token: string; url: string }
  | { ok: false; reason: string } {
  const deliverable = getDeliverable(input.companyId, input.deliverableId);
  if (!deliverable) return { ok: false, reason: "Deliverable not found in this company." };

  const version = input.versionId
    ? getDeliverableVersion(input.companyId, input.versionId)
    : newestPassingVersion(input.companyId, deliverable.id);
  if (!version || version.deliverableId !== deliverable.id) {
    return { ok: false, reason: "That version does not belong to this deliverable." };
  }
  if (!version.checksPassed) {
    return { ok: false, reason: "Only a version that passed its checks can be shared." };
  }

  const requestedDays = Number(input.expiresInDays ?? 14);
  const days = Number.isFinite(requestedDays)
    ? Math.max(1, Math.min(365, Math.round(requestedDays)))
    : 14;
  const token = crypto.randomBytes(24).toString("base64url");
  const id = newId("shr");
  const createdAt = nowIso();
  const expiresAt = new Date(Date.parse(createdAt) + days * 86_400_000).toISOString();
  const label = (input.label ?? "").trim().slice(0, 120);

  getDb()
    .prepare(
      `INSERT INTO share_links (id, company_id, deliverable_id, version_id, label, token_hash, created_by,
        created_at, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      input.companyId,
      deliverable.id,
      version.id,
      label,
      tokenHash(token),
      input.createdBy,
      createdAt,
      expiresAt,
    );

  const row = getDb().prepare("SELECT * FROM share_links WHERE id = ?").get(id) as ShareLinkRow;
  return { ok: true, link: mapRow(row), token, url: `/share/${token}` };
}

export function resolveShareLink(token: string): {
  link: ShareLink;
  deliverable: ReturnType<typeof getDeliverable>;
  version: ReturnType<typeof getDeliverableVersion>;
} | null {
  if (!token || token.length > 200) return null;
  const row = getDb()
    .prepare("SELECT * FROM share_links WHERE token_hash = ?")
    .get(tokenHash(token)) as ShareLinkRow | undefined;
  if (!row || row.revoked_at) return null;
  if (Date.parse(row.expires_at) <= Date.now()) return null;

  const version = getDeliverableVersion(row.company_id, row.version_id);
  const deliverable = getDeliverable(row.company_id, row.deliverable_id);
  if (!version || !deliverable || !version.checksPassed) return null;

  const seenAt = nowIso();
  getDb()
    .prepare("UPDATE share_links SET last_viewed_at = ?, view_count = view_count + 1 WHERE id = ?")
    .run(seenAt, row.id);

  return {
    link: mapRow({ ...row, last_viewed_at: seenAt, view_count: row.view_count + 1 }),
    deliverable,
    version,
  };
}

export function revokeShareLink(companyId: string, id: string): boolean {
  const result = getDb()
    .prepare("UPDATE share_links SET revoked_at = ? WHERE company_id = ? AND id = ? AND revoked_at IS NULL")
    .run(nowIso(), companyId, id);
  return result.changes === 1;
}
