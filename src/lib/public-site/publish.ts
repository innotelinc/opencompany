import { getConfig } from "@/lib/config";
import type { DeliverableVersion } from "@/lib/domain/types";
import {
  PUBLIC_SITE_ACTIVE_POLICY,
  PUBLIC_SITE_NAME,
  selectPublicSiteVersion,
} from "@/lib/domain/public-site-version";
import {
  addDeliverableVersion,
  createDeliverable,
  deletePolicy,
  getCompanyBySlug,
  getDeliverableByName,
  latestDeliverableVersion,
  listEmployees,
  recordActivity,
} from "@/lib/domain/repo";
import { persistFiles, readArtifactFiles } from "@/lib/engine/artifacts";
import { checksPassed, runChecks } from "@/lib/engine/checks";
import type { CheckResult } from "@/lib/domain/types";
import { renderPublicSite, type PublicSiteFacts } from "@/lib/public-site/site";

/**
 * The reviewed source site. A deploy renders these files, runs the deliverable
 * checks and publishes them as the public-site version, so the database version
 * cannot drift from `src/lib/public-site`.
 */
export const SOURCE_SITE_FACTS: PublicSiteFacts = {
  customer: "Innotel Labs",
  industry: "Applied AI, learning platforms and platform operations",
  contactEmail: "hello@innotel.us",
  primaryColor: "#5f3fe6",
  accentColor: "#baaaff",
  tone: "direct, calm, technically credible",
  notes: "Reviewed Innotel Labs React homepage.",
};

export const SOURCE_SITE_CHECKS = [
  "html_structure",
  "balanced_tags",
  "stylesheet_present",
  "accessibility_basics",
  "no_placeholder_text",
  "customer_requirements_covered",
];

export function sourcePublicSiteFiles(): Map<string, string> {
  return new Map(Object.entries(renderPublicSite(SOURCE_SITE_FACTS)));
}

export function sameFiles(left: Map<string, string>, right: Map<string, string>): boolean {
  if (left.size !== right.size) return false;
  for (const [name, contents] of left) {
    if (right.get(name) !== contents) return false;
  }
  return true;
}

function storedFiles(version: DeliverableVersion | null): Map<string, string> {
  if (!version) return new Map();
  return readArtifactFiles(version.artifactPath);
}

export type PublishSourceSiteResult =
  | {
      status: "current" | "published";
      version: number;
      created: boolean;
      releasedPin: boolean;
      checks: CheckResult[];
    }
  | { status: "checks_failed"; checks: CheckResult[] }
  | { status: "skipped"; reason: string; checks: CheckResult[] };

/**
 * Make the published public site match `src/lib/public-site`. Runs the same
 * checks as a normal deliverable publish. Publishing is idempotent: when the
 * served version already carries the source files, no new version is added.
 * When the source differs, an older owner pin is released so `/site` serves
 * the deployed source.
 */
export function publishSourcePublicSite(
  options: { companySlug?: string; allowMissingCompany?: boolean } = {},
): PublishSourceSiteResult {
  const files = sourcePublicSiteFiles();
  const checks = runChecks(files, [...SOURCE_SITE_CHECKS]);
  if (!checksPassed(checks)) return { status: "checks_failed", checks };

  const company = getCompanyBySlug(options.companySlug ?? getConfig().companySlug);
  if (!company) {
    if (options.allowMissingCompany) {
      return { status: "skipped", reason: "No company found; the public site was not published.", checks };
    }
    throw new Error("No company found. Run `npm run db:seed` first.");
  }

  const owner = listEmployees(company.id).find((employee) => /Public Site Developer/i.test(employee.title));
  const existing = getDeliverableByName(company.id, PUBLIC_SITE_NAME);
  const deliverable =
    existing ??
    createDeliverable({
      companyId: company.id,
      projectId: null,
      taskId: null,
      name: PUBLIC_SITE_NAME,
      kind: "website",
    });

  const selected = selectPublicSiteVersion(company.id, deliverable);
  if (selected.version && sameFiles(storedFiles(selected.version), files)) {
    return {
      status: "current",
      version: selected.version.version,
      created: false,
      releasedPin: false,
      checks,
    };
  }

  // If the newest passing version already matches the source, serve it without
  // creating a duplicate version.
  const latest = latestDeliverableVersion(company.id, deliverable.id);
  let target: DeliverableVersion;
  let created = false;
  if (latest?.checksPassed && sameFiles(storedFiles(latest), files)) {
    target = latest;
  } else {
    const versionNumber = (deliverable.currentVersion ?? 0) + 1;
    const persisted = persistFiles({
      companyId: company.id,
      deliverableId: deliverable.id,
      version: versionNumber,
      files,
    });
    target = addDeliverableVersion({
      companyId: company.id,
      deliverableId: deliverable.id,
      artifactPath: persisted.artifactPath,
      manifest: persisted.manifest,
      entryFile: "index.html",
      notes: "Published from src/lib/public-site/site.tsx after passing deliverable checks.",
      checks,
      checksPassed: true,
      createdByEmployeeId: owner?.id ?? "",
      runId: "",
    });
    created = true;
  }

  let releasedPin = false;
  if (selected.pinned) {
    deletePolicy(company.id, PUBLIC_SITE_ACTIVE_POLICY);
    recordActivity({
      companyId: company.id,
      actorType: "system",
      type: "site.version_released",
      summary: `Deploy sync returned the public site from pinned version v${selected.version?.version} to source version v${target.version}.`,
      payload: {
        deliverableId: deliverable.id,
        versionId: target.id,
        version: target.version,
        releasedVersionId: selected.version?.id ?? null,
      },
    });
    releasedPin = true;
  }

  return { status: "published", version: target.version, created, releasedPin, checks };
}
