import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb } from "../src/lib/db";
import { publishSourcePublicSite, sourcePublicSiteFiles } from "../src/lib/public-site/publish";
import {
  PUBLIC_SITE_ACTIVE_POLICY,
  PUBLIC_SITE_NAME,
  selectPublicSiteVersion,
  setActivePublicSiteVersion,
} from "../src/lib/domain/public-site-version";
import {
  addDeliverableVersion,
  createDeliverable,
  getCompanyBySlug,
  getDeliverable,
  getDeliverableByName,
  getOwner,
  getPolicies,
  listDeliverableVersions,
  listEmployees,
} from "../src/lib/domain/repo";
import { readArtifactFiles } from "../src/lib/engine/artifacts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { seedCompany } from "../scripts/seed";

const companyId = seedCompany();
const company = getCompanyBySlug("test-studio")!;
const owner = getOwner(companyId);

function extraVersion(name: string, html: string): ReturnType<typeof addDeliverableVersion> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencompany-site-publish-"));
  fs.writeFileSync(path.join(dir, "index.html"), html);
  const deliverable =
    getDeliverableByName(companyId, PUBLIC_SITE_NAME) ??
    createDeliverable({
      companyId,
      projectId: null,
      taskId: null,
      name: PUBLIC_SITE_NAME,
      kind: "website",
    });
  return addDeliverableVersion({
    companyId,
    deliverableId: deliverable.id,
    artifactPath: dir,
    manifest: [{ path: "index.html", bytes: html.length, sha256: name }],
    entryFile: "index.html",
    notes: name,
    checks: [{ id: `chk_${name}`, name: "html_structure", passed: true, detail: "ok" }],
    checksPassed: true,
    createdByEmployeeId: listEmployees(companyId)[0]?.id ?? "",
    runId: "",
  });
}

test.after(() => {
  closeDb();
});

test("a deploy publish writes the source once and skips when it already matches", () => {
  const first = publishSourcePublicSite();
  assert.notEqual(first.status, "checks_failed");
  assert.equal(first.status, "published");
  if (first.status !== "published") return;
  assert.equal(first.created, true);

  const deliverable = getDeliverableByName(companyId, PUBLIC_SITE_NAME)!;
  const selected = selectPublicSiteVersion(companyId, deliverable);
  const stored = readArtifactFiles(selected.version!.artifactPath);
  const source = sourcePublicSiteFiles();
  assert.deepEqual([...stored.keys()].sort(), [...source.keys()].sort());
  for (const [name, contents] of source) assert.equal(stored.get(name), contents);

  const versionsBefore = listDeliverableVersions(companyId, deliverable.id).length;
  const second = publishSourcePublicSite();
  assert.equal(second.status, "current");
  if (second.status === "current") assert.equal(second.created, false);
  assert.equal(
    listDeliverableVersions(companyId, deliverable.id).length,
    versionsBefore,
    "a restart with the same source must not add a version",
  );
});

test("a deploy publish repairs drift and releases an older pin", () => {
  const deliverable = getDeliverableByName(companyId, PUBLIC_SITE_NAME)!;
  const current = selectPublicSiteVersion(companyId, deliverable).version!;

  // An improvement pass writes a different version: the live site drifts.
  const drifted = extraVersion("DRIFTED-BY-ROUTINE", "<!doctype html><html lang=\"en\"><head><title>Drift</title></head><body><h1>Drift</h1></body></html>");
  assert.equal(selectPublicSiteVersion(companyId, deliverable).version!.id, drifted.id);

  const repaired = publishSourcePublicSite();
  assert.equal(repaired.status, "published");
  if (repaired.status !== "published") return;
  const afterRepair = getDeliverable(companyId, deliverable.id)!;
  const servedAfterRepair = selectPublicSiteVersion(companyId, afterRepair).version!;
  const source = sourcePublicSiteFiles();
  const stored = readArtifactFiles(servedAfterRepair.artifactPath);
  for (const [name, contents] of source) assert.equal(stored.get(name), contents);

  // Pin the drifted version, then publish again: the pin is released so the source is live.
  const sourceVersionId = servedAfterRepair.id;
  const pin = setActivePublicSiteVersion({ companyId, actorId: owner.id, versionId: drifted.id });
  assert.equal(pin.ok, true);
  assert.equal(selectPublicSiteVersion(companyId, getDeliverable(companyId, deliverable.id)!).pinned, true);
  const repairedPin = publishSourcePublicSite();
  assert.equal(repairedPin.status, "published");
  if (repairedPin.status === "published") assert.equal(repairedPin.releasedPin, true);
  assert.equal(getPolicies(companyId)[PUBLIC_SITE_ACTIVE_POLICY], undefined);
  const servedAfterPin = selectPublicSiteVersion(companyId, getDeliverable(companyId, deliverable.id)!).version!;
  assert.equal(servedAfterPin.id, sourceVersionId, "the source version is served again");
  assert.ok(current.id);
});

test("an unseeded deploy can skip without failing", () => {
  const result = publishSourcePublicSite({ companySlug: "missing-company", allowMissingCompany: true });
  assert.equal(result.status, "skipped");
  assert.throws(
    () => publishSourcePublicSite({ companySlug: "missing-company" }),
    /No company found/,
  );
});
