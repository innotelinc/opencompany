import "./helpers";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getConfig } from "../src/lib/config";
import { actionHash } from "../src/lib/db";
import {
  addDeliverableVersion,
  addLedgerEntry,
  createDeliverable,
  getExternalAction,
  listActivity,
  listActivityBefore,
  listDecisions,
  listExternalActions,
  listEmployees,
  recordActivity,
} from "../src/lib/domain/repo";
import { listShareLinks } from "../src/lib/domain/share-links";
import { proposeDecision, approveDecision, rejectDecision } from "../src/lib/domain/decisions";
import { canDispatch, quarterReview } from "../src/lib/domain/budget";
import { activityView } from "../src/lib/domain/activity-view";
import { evaluateAction } from "../src/lib/policy";
import { executeExternalAction } from "../src/lib/engine/external";
import { closeDb, getDb } from "../src/lib/db";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";

const companyId = seedCompany();
const employees = listEmployees(companyId);
const developer = employees.find((employee) => /Web Developer/.test(employee.title))!;
const researcher = employees.find((employee) => /Researcher/.test(employee.title))!;
const company = { ...getConfig(), limits: getConfig().limits } as any;
import { getCompanyBySlug } from "../src/lib/domain/repo";
const companyRow = getCompanyBySlug("test-studio")!;

test.after(() => {
  closeDb();
  cleanup();
});

test("authority is enforced: unlisted tools and observe-only employees are denied", () => {
  const config = getConfig();
  const base = {
    company: companyRow,
    employee: developer,
    config,
    committedCents: 0,
    action: { category: "internal_work" as const, tool: "terminal.exec", summary: "run tests" },
  };
  assert.equal(evaluateAction(base).outcome, "allow");

  const unlisted = evaluateAction({
    ...base,
    action: { category: "internal_work", tool: "browser.session", summary: "browse" },
  });
  assert.equal(unlisted.outcome, "deny");

  const observer = evaluateAction({
    ...base,
    employee: { ...researcher, authority: "observe", allowedTools: ["files.read"] },
    action: { category: "internal_work", tool: "files.write", summary: "write" },
  });
  assert.equal(observer.outcome, "deny");
  assert.match(observer.reason, /Observe-only|cannot perform/);
  void company;
});

test("restricted actions always ask the owner", () => {
  const config = getConfig();
  for (const category of ["public_deploy", "external_communication", "credential_use"] as const) {
    const outcome = evaluateAction({
      company: companyRow,
      employee: { ...developer, authority: "limited_external" },
      config,
      committedCents: 0,
      action: { category, summary: "restricted" },
    });
    assert.equal(outcome.outcome, "require_approval", category);
  }
});

test("real spending needs the owner; virtual budget never blocks", () => {
  const config = getConfig();
  const overLimit = evaluateAction({
    company: companyRow,
    employee: { ...developer, spendLimitCents: 10 },
    config,
    committedCents: 0,
    action: { category: "spend", summary: "buy", amountCents: 50 },
  });
  assert.equal(overLimit.outcome, "require_approval", "paying money is the owner's call at any limit");
  assert.match(overLimit.reason, /real money/);

  // Ledger cents are history, not a charge: the figure is reported, never enforced.
  const past = canDispatch(companyId, 10, { "budget.annual_limit_cents": 5 });
  assert.equal(past.ok, true);
  assert.deepEqual(past, { ok: true, snapshot: past.snapshot }, "a set figure must not add a warning or a block");
  assert.equal(past.snapshot.annualLimitCents, 5);
  assert.equal(past.snapshot.unlimited, false);

  // The owner may remove the figure entirely; history keeps being recorded.
  const removed = canDispatch(companyId, 10, { "budget.annual_limit_cents": 0 });
  assert.equal(removed.ok, true);
  assert.equal(removed.snapshot.unlimited, true);
  assert.equal(removed.snapshot.monthlyGuideCents, 0);
});

test("activity pages back through the trail without overlapping", () => {
  for (let index = 0; index < 5; index += 1) {
    recordActivity({ companyId, actorType: "system", type: "test.paging", summary: `paging ${index}` });
  }
  const first = listActivity(companyId, 2, 0).map((event) => event.summary);
  const second = listActivity(companyId, 2, 2).map((event) => event.summary);
  const third = listActivity(companyId, 2, 4).map((event) => event.summary);
  assert.equal(first.length, 2, "a page is as long as asked for");
  assert.equal(second.length, 2);
  assert.equal(new Set([...first, ...second, ...third]).size, 5, "pages walk back, never repeat an event");
});

test("a before cursor keeps its place when new events arrive", () => {
  for (let index = 0; index < 3; index += 1) {
    recordActivity({ companyId, actorType: "system", type: "test.paging", summary: `cursor ${index}` });
  }
  const first = listActivity(companyId, 2, 0);
  const anchor = first[1];

  // An event lands between the two pages; a cursor must not shift under it.
  recordActivity({ companyId, actorType: "system", type: "test.paging", summary: "cursor newest" });

  const second = listActivityBefore(companyId, anchor.createdAt, anchor.id, 10);
  assert.ok(second.length > 0, "there is older history behind the cursor");
  assert.ok(!second.some((event) => event.id === anchor.id), "the cursor row is not repeated");
  assert.ok(
    !second.some((event) => event.summary === "cursor newest"),
    "events newer than the cursor are not pulled in",
  );
  const ids = new Set([...first.map((event) => event.id), ...second.map((event) => event.id)]);
  assert.equal(ids.size, first.length + second.length, "pages do not overlap");
});

test("an activity view carries the byline and the formatted policy values", () => {
  const view = activityView({
    id: "evt_test",
    companyId,
    actorType: "system",
    actorId: null,
    type: "policy.updated",
    summary: "Policy set outside the app: budget.annual_limit_cents = 1200000",
    payload: { key: "budget.annual_limit_cents", from: null, to: 1200000, note: "confirmed" },
    taskId: null,
    projectId: null,
    createdAt: new Date().toISOString(),
  });
  assert.equal(view.text, "budget.annual_limit_cents", "a policy row is titled by its key");
  assert.equal(view.policy?.from, "not set");
  assert.equal(view.policy?.to, "$12,000.00 (1200000¢)");
  assert.equal(view.policy?.note, "confirmed");
  assert.match(view.byline, /· system$/);

  const plain = activityView({
    id: "evt_plain",
    companyId,
    actorType: "employee",
    actorId: developer.id,
    type: "task.completed",
    summary: "A task finished.",
    payload: {},
    taskId: null,
    projectId: null,
    createdAt: new Date().toISOString(),
  });
  assert.equal(plain.policy, null);
  assert.equal(plain.text, "A task finished.");
});

test("the quarterly review compares each quarter with a quarter of the yearly budget", () => {
  const midMay = new Date(Date.UTC(2026, 4, 15, 12));
  const review = quarterReview(companyId, { "budget.annual_limit_cents": 40000 }, midMay);
  assert.equal(review.year, 2026);
  assert.equal(review.quarterGuideCents, 10000, "a quarter is a quarter of the yearly budget");
  assert.deepEqual(
    review.quarters.map((line) => line.state),
    ["closed", "current", "upcoming", "upcoming"],
  );
  assert.equal(review.quarters[3].spentCents, 0, "a quarter that has not started records nothing");
  assert.ok(
    review.paceToDateCents > 14000 && review.paceToDateCents < 15000,
    `one closed quarter plus most of this one, got ${review.paceToDateCents}`,
  );

  const removed = quarterReview(companyId, { "budget.annual_limit_cents": 0 }, midMay);
  assert.equal(removed.unlimited, true);
  assert.equal(removed.quarterGuideCents, 0);
});

test("an owner decision binds to the exact action and changes invalidate it", () => {
  const decision = proposeDecision({
    companyId,
    requestedByEmployeeId: developer.id,
    taskId: null,
    projectId: null,
    kind: "public_deploy",
    title: "Publish to customer.example.test",
    businessReason: "Test",
    action: {
      kind: "public_deploy",
      externalKind: "deployment_package",
      target: "customer.example.test",
      deliverableId: "dlv_test",
      manifest: [{ path: "index.html", sha256: "abc" }],
    },
    risk: "high",
  });

  const tampered = approveDecision({
    companyId,
    decisionId: decision.id,
    actor: { type: "human", id: "owner" },
    submittedAction: { ...decision.action, target: "somewhere-else.example.test" },
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.decision.status, "invalidated");
  assert.match(tampered.reason ?? "", /changed/i);
  assert.equal(listExternalActions(companyId).filter((action) => action.decisionId === decision.id).length, 0);
});

test("employees cannot approve anything, including their own requests", () => {
  const decision = proposeDecision({
    companyId,
    requestedByEmployeeId: developer.id,
    taskId: null,
    projectId: null,
    kind: "spend",
    title: "Buy a font licence",
    businessReason: "Test",
    action: { kind: "spend", target: "font-provider" },
  });
  const result = approveDecision({
    companyId,
    decisionId: decision.id,
    actor: { type: "employee", id: developer.id },
  });
  assert.equal(result.ok, false);
  assert.equal(listDecisions(companyId).find((item) => item.id === decision.id)!.status, "pending");
  const rejected = rejectDecision({ companyId, decisionId: decision.id, actor: { type: "human", id: "owner" } });
  assert.equal(rejected.ok, true);
});

test("an approved external action is blocked when its details were altered after approval", async () => {
  const decision = proposeDecision({
    companyId,
    requestedByEmployeeId: developer.id,
    taskId: null,
    projectId: null,
    kind: "public_deploy",
    title: "Publish tampered deliverable",
    businessReason: "Test",
    action: {
      kind: "public_deploy",
      externalKind: "deployment_package",
      target: "tampered.example.test",
      deliverableId: "dlv_missing",
    },
    risk: "high",
  });
  const approved = approveDecision({ companyId, decisionId: decision.id, actor: { type: "human", id: "owner" } });
  assert.equal(approved.ok, true);

  const created = listExternalActions(companyId).find((action) => action.decisionId === decision.id)!;
  assert.ok(created);
  getDb()
    .prepare("UPDATE external_actions SET action_hash = ? WHERE id = ?")
    .run(actionHash({ target: "different" }), created.id);

  const outcome = await executeExternalAction(companyId, created.id, "test-worker");
  assert.equal(outcome?.status, "blocked");
  const stored = getExternalAction(companyId, created.id)!;
  assert.equal(stored.status, "blocked");
  assert.equal(listDecisions(companyId).find((item) => item.id === decision.id)!.status, "invalidated");
});

test("an approved deployment is published through Coolify as a read-only share link", async () => {
  const keys = [
    "OPENCOMPANY_DEPLOY_PROVIDER",
    "COOLIFY_BASE_URL",
    "COOLIFY_URL",
    "COOLIFY_TOKEN",
    "COOLIFY_APP_UUID",
    "OPENCO_PUBLIC_URL",
  ] as const;
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  const artifact = fs.mkdtempSync(path.join(os.tmpdir(), "oc-coolify-publish-"));
  try {
    fs.writeFileSync(path.join(artifact, "index.html"), "<!doctype html><title>Published</title>");
    process.env.OPENCOMPANY_DEPLOY_PROVIDER = "coolify";
    process.env.COOLIFY_BASE_URL = "http://192.0.2.10:8000";
    process.env.COOLIFY_TOKEN = "test-token-value";
    process.env.COOLIFY_APP_UUID = "app_uuid_test";
    // A closed local port makes the reachability probe fail fast while the
    // publication itself still succeeds and records the URL.
    process.env.OPENCO_PUBLIC_URL = "http://127.0.0.1:1";

    const deliverable = createDeliverable({
      companyId,
      projectId: null,
      taskId: null,
      name: "Coolify test site",
      kind: "website",
    });
    addDeliverableVersion({
      companyId,
      deliverableId: deliverable.id,
      artifactPath: artifact,
      manifest: [{ path: "index.html", bytes: 38 }],
      entryFile: "index.html",
      notes: "",
      checks: [{ id: "structure", passed: true }],
      checksPassed: true,
      createdByEmployeeId: developer.id,
      runId: "run_coolify_publish_test",
    });
    const decision = proposeDecision({
      companyId,
      requestedByEmployeeId: developer.id,
      taskId: null,
      projectId: null,
      kind: "public_deploy",
      title: "Publish the Coolify test site",
      businessReason: "Test",
      action: {
        kind: "public_deploy",
        externalKind: "deployment_package",
        target: "the coolify deployment",
        deliverableId: deliverable.id,
      },
      risk: "high",
    });
    const approved = approveDecision({ companyId, decisionId: decision.id, actor: { type: "human", id: "owner" } });
    assert.equal(approved.ok, true);
    const action = listExternalActions(companyId).find((item) => item.decisionId === decision.id)!;
    const outcome = await executeExternalAction(companyId, action.id, "test-worker");
    assert.equal(outcome?.status, "succeeded");
    const stored = getExternalAction(companyId, action.id)!;
    assert.equal(stored.result?.published, true);
    assert.equal(stored.result?.provider, "coolify");
    assert.match(String(stored.result?.url), /^http:\/\/127\.0\.0\.1:1\/share\//);
    const link = listShareLinks(companyId, deliverable.id)[0];
    assert.ok(link, "a public read-only share link is stored for the deliverable");
    assert.equal(stored.result?.shareLinkId, link.id);
  } finally {
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(artifact, { recursive: true, force: true });
  }
});

test("ledger entries can be recorded without inventing provider charges", () => {
  const entry = addLedgerEntry({
    companyId,
    kind: "recorded",
    category: "other",
    amountCents: 0,
    description: "Tokens recorded; pricing not configured.",
  });
  assert.equal(entry.amountCents, 0);
});
