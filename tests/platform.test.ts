import "./helpers";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { closeDb, getDb } from "../src/lib/db";
import { seedCompany } from "../scripts/seed";
import { createCompanyEmployee } from "../src/lib/domain/commands";
import { buildDailyDigest } from "../src/lib/domain/digest";
import {
  DEFAULT_EMPLOYEE_SPEND_LIMIT_CENTS,
  MAX_EMPLOYEE_SPEND_LIMIT_CENTS,
  clampSpendLimitCents,
} from "../src/lib/domain/limits";
import {
  PUBLIC_SITE_NAME,
  selectPublicSiteVersion,
  setActivePublicSiteVersion,
} from "../src/lib/domain/public-site-version";
import {
  addDeliverableVersion,
  createDecision,
  createDeliverable,
  createTask,
  getCompanyBySlug,
  getDeliverable,
  getDeliverableByName,
  getEmployee,
  getOwner,
  listEmployees,
  updateEmployeeSpendLimit,
  updateTask,
} from "../src/lib/domain/repo";
import { employeeScorecards } from "../src/lib/domain/scorecards";
import { reviewDeliverables } from "../src/lib/domain/review";
import {
  createShareLink,
  listShareLinks,
  resolveShareLink,
  revokeShareLink,
} from "../src/lib/domain/share-links";
import { BRIEF_TEMPLATES } from "../src/lib/domain/templates";
import { UPSTREAM_TEMPLATES, upstreamCatalogue } from "../src/lib/domain/upstream";
import { rewritePublicUrls } from "../src/lib/public-site/rewrite-urls";
import { cleanup, testDir } from "./helpers";

const companyId = seedCompany();
const company = getCompanyBySlug("test-studio")!;
const owner = getOwner(companyId);
let counter = 0;

test.after(() => {
  closeDb();
  cleanup();
});

function writeArtifact(): string {
  const dir = path.join(testDir, "artifacts", `platform-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "index.html"),
    '<!doctype html><html lang="en"><head><title>Hello</title><link rel="stylesheet" href="styles.css"></head><body><h1>Hello</h1><a href="about.html">About</a></body></html>',
  );
  fs.writeFileSync(
    path.join(dir, "about.html"),
    '<!doctype html><html lang="en"><head><title>About</title></head><body><h1>About</h1></body></html>',
  );
  fs.writeFileSync(path.join(dir, "styles.css"), "body { font-family: sans-serif; }");
  return dir;
}

function addVersion(deliverableId: string, checksPassed: boolean) {
  return addDeliverableVersion({
    companyId,
    deliverableId,
    artifactPath: writeArtifact(),
    manifest: [{ path: "index.html", bytes: 10, sha256: "abc" }],
    entryFile: "index.html",
    notes: "platform test version",
    checks: [{ id: `chk_${counter}`, name: "html_structure", passed: checksPassed, detail: checksPassed ? "ok" : "failed" }],
    checksPassed,
    createdByEmployeeId: listEmployees(companyId)[0]?.id ?? "emp_test",
    runId: `run_platform_${counter}`,
  });
}

test("client share links point only at passing versions and can expire or be revoked", () => {
  const deliverable = createDeliverable({
    companyId,
    projectId: null,
    taskId: null,
    name: "Client growth report",
    kind: "report",
  });
  const passing = addVersion(deliverable.id, true);
  const failed = addVersion(deliverable.id, false);

  const rejected = createShareLink({
    companyId,
    deliverableId: deliverable.id,
    versionId: failed.id,
    createdBy: owner.id,
  });
  assert.equal(rejected.ok, false, "a version that failed checks cannot be shared");

  const created = createShareLink({
    companyId,
    deliverableId: deliverable.id,
    label: "Client review",
    expiresInDays: 7,
    createdBy: owner.id,
  });
  assert.equal(created.ok, true, "a passing version can be shared");
  if (!created.ok) return;

  assert.ok(created.token.length >= 20);
  assert.equal(created.url, `/share/${created.token}`);
  const stored = getDb().prepare("SELECT token_hash FROM share_links WHERE id = ?").get(created.link.id) as {
    token_hash: string;
  };
  assert.notEqual(stored.token_hash, created.token, "only the token hash is stored");

  const resolved = resolveShareLink(created.token);
  assert.ok(resolved);
  assert.equal(resolved!.version?.id, passing.id);
  assert.equal(resolved!.deliverable?.id, deliverable.id);
  assert.equal(listShareLinks(companyId, deliverable.id).some((link) => link.id === created.link.id), true);

  getDb()
    .prepare("UPDATE share_links SET expires_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 1000).toISOString(), created.link.id);
  assert.equal(resolveShareLink(created.token), null, "an expired link stops working");

  getDb()
    .prepare("UPDATE share_links SET expires_at = ? WHERE id = ?")
    .run(new Date(Date.now() + 86_400_000).toISOString(), created.link.id);
  assert.equal(revokeShareLink(companyId, created.link.id), true);
  assert.equal(resolveShareLink(created.token), null, "a revoked link stops working");
  assert.equal(resolveShareLink("not-a-real-token"), null);
});

test("the public site can roll back to an older checked version and return to latest passing", () => {
  const existing = getDeliverableByName(companyId, PUBLIC_SITE_NAME);
  const deliverable =
    existing ??
    createDeliverable({
      companyId,
      projectId: null,
      taskId: null,
      name: PUBLIC_SITE_NAME,
      kind: "website",
    });
  const older = addVersion(deliverable.id, true);
  const newer = addVersion(deliverable.id, true);
  const failed = addVersion(deliverable.id, false);

  const before = selectPublicSiteVersion(companyId, getDeliverable(companyId, deliverable.id)!);
  assert.equal(before.version?.id, newer.id, "a failed latest pass falls back to the newest passing version");
  assert.equal(before.pinned, false);

  const pinned = setActivePublicSiteVersion({ companyId, actorId: owner.id, versionId: older.id });
  assert.equal(pinned.ok, true);
  const afterPin = selectPublicSiteVersion(companyId, getDeliverable(companyId, deliverable.id)!);
  assert.equal(afterPin.version?.id, older.id);
  assert.equal(afterPin.pinned, true);

  const refused = setActivePublicSiteVersion({ companyId, actorId: owner.id, versionId: failed.id });
  assert.equal(refused.ok, false, "a failed version cannot be served");

  const cleared = setActivePublicSiteVersion({ companyId, actorId: owner.id, versionId: null });
  assert.equal(cleared.ok, true);
  const afterClear = selectPublicSiteVersion(companyId, getDeliverable(companyId, deliverable.id)!);
  assert.equal(afterClear.version?.id, newer.id);
  assert.equal(afterClear.pinned, false);
});

test("the daily digest is built from recorded tasks, decisions and spending", () => {
  const employee = listEmployees(companyId)[0];
  assert.ok(employee, "seed creates employees");
  const task = createTask({
    companyId,
    title: "Digest blocked task",
    description: "Waits on a vendor",
    status: "blocked",
    blockedReason: "Waiting for vendor reply",
    assigneeId: employee.id,
  });
  createDecision({
    companyId,
    requestedByEmployeeId: employee.id,
    taskId: task.id,
    projectId: null,
    kind: "spend",
    title: "Approve digest test purchase",
    businessReason: "Needed for the digest test",
    action: { amountCents: 100 },
    actionHash: "digest-test-hash",
    risk: "medium",
  });

  const digest = buildDailyDigest(companyId);
  assert.match(digest.bodyMd, /Daily digest/);
  assert.ok(digest.bodyMd.includes(company.name));
  assert.match(digest.bodyMd, /Waiting for vendor reply/);
  assert.match(digest.bodyMd, /Approve digest test purchase/);
  assert.match(digest.bodyMd, /Spending/);
  assert.ok(digest.metrics.pendingDecisions >= 1);
  assert.ok(digest.metrics.blockedTasks >= 1);
});

test("employee scorecards count completed work from recorded tasks", () => {
  const employee = listEmployees(companyId)[0];
  assert.ok(employee);
  const before = employeeScorecards(companyId).find((row) => row.id === employee.id);
  assert.ok(before);
  const task = createTask({ companyId, title: "Scorecard task", assigneeId: employee.id });
  updateTask(companyId, task.id, { status: "completed" });
  const after = employeeScorecards(companyId).find((row) => row.id === employee.id);
  assert.ok(after);
  assert.ok(after!.completedTasks >= before!.completedTasks + 1);
  assert.ok(after!.totalTasks >= before!.totalTasks + 1);
});

test("new employees start with a 100K-cent spending limit that can be edited", () => {
  assert.equal(DEFAULT_EMPLOYEE_SPEND_LIMIT_CENTS, 100_000);
  assert.equal(clampSpendLimitCents(undefined), 100_000);
  assert.equal(clampSpendLimitCents(250), 250);
  assert.equal(clampSpendLimitCents(-5), 0);
  assert.equal(clampSpendLimitCents(MAX_EMPLOYEE_SPEND_LIMIT_CENTS + 1), MAX_EMPLOYEE_SPEND_LIMIT_CENTS);

  const created = createCompanyEmployee({
    companyId,
    actorId: owner.id,
    name: "Limit Tester",
    title: "Analyst",
    roleInstructions: "",
    departmentId: null,
    managerId: null,
    backend: "deterministic",
    allowedTools: ["files.read"],
    authority: "internal",
    spendLimitCents: clampSpendLimitCents(undefined),
  });
  assert.equal(getEmployee(companyId, created.id)?.spendLimitCents, 100_000);

  updateEmployeeSpendLimit(companyId, created.id, 250_000);
  assert.equal(getEmployee(companyId, created.id)?.spendLimitCents, 250_000);
});

test("a pending decision appears only on the deliverable it targets", () => {
  const employee = listEmployees(companyId)[0];
  assert.ok(employee);
  const target = createDeliverable({
    companyId,
    projectId: null,
    taskId: null,
    name: "Decision target deliverable",
    kind: "report",
  });
  createDecision({
    companyId,
    requestedByEmployeeId: employee.id,
    taskId: null,
    projectId: null,
    kind: "public_deploy",
    title: "Only my deliverable",
    businessReason: "Checks that a null project does not attach the decision to the public site too.",
    action: { deliverableId: target.id },
    actionHash: "decision-target-hash",
    risk: "medium",
  });
  const items = reviewDeliverables(companyId);
  const siteItem = items.find((item) => item.isPublicSite);
  const targetItem = items.find((item) => item.id === target.id);
  assert.ok(siteItem, "the public site deliverable exists");
  assert.equal(targetItem?.pendingDecision?.title, "Only my deliverable");
  assert.equal(siteItem.pendingDecision, null, "the public site must not show another deliverable's decision");
});

test("the template marketplace lists every pinned upstream repository with its license", () => {
  assert.equal(UPSTREAM_TEMPLATES.length, 5);
  const catalogue = upstreamCatalogue();
  assert.equal(catalogue.templates.length, 5);
  // A fresh CI checkout may not initialize submodules; counts must still add up.
  assert.equal(catalogue.checkedOut, catalogue.templates.filter((template) => template.checkedOut).length);
  for (const template of catalogue.templates) {
    assert.match(template.repo, /^https:\/\/github\.com\//);
    assert.ok(["MIT", "Apache-2.0"].includes(template.license));
    assert.match(template.revision, /^[0-9a-f]{40}$/);
    assert.ok(template.path.startsWith("upstream/"));
    assert.equal(typeof template.checkedOut, "boolean");
    if (template.checkedOut) {
      assert.equal(template.hasLicense, true, `${template.name} keeps its own LICENSE file`);
    }
    assert.ok(template.description.length > 20);
    assert.ok(template.usedFor.length > 20);
  }
});

test("brief templates are complete starting points and share URLs use their own mount", () => {
  assert.ok(BRIEF_TEMPLATES.length >= 5);
  for (const template of BRIEF_TEMPLATES) {
    assert.ok(template.title.trim().length > 0);
    assert.ok(template.brief.trim().length > 0);
    assert.ok(template.requirements.trim().length > 0);
    assert.ok(template.budgetCents > 0);
  }
  const rewritten = rewritePublicUrls(
    '<link rel="stylesheet" href="styles.css"><a href="about.html">About</a>',
    "index.html",
    "/share/token123",
  );
  assert.match(rewritten, /href="\/share\/token123\/styles\.css"/);
  assert.match(rewritten, /href="\/share\/token123\/about\.html"/);
});
