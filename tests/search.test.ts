import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb } from "../src/lib/db";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";
import { searchCompany } from "../src/lib/domain/search";
import {
  addKnowledge,
  createCompanyEmployee,
  createOwnerGoal,
} from "../src/lib/domain/commands";
import {
  createDecision,
  createDeliverable,
  createProject,
  createTask,
  getOwner,
  listEmployees,
} from "../src/lib/domain/repo";

const companyId = seedCompany();
const owner = getOwner(companyId);

test.after(() => {
  closeDb();
  cleanup();
});

test("company search finds records across every group with links and respects literal wildcards", () => {
  const employee = createCompanyEmployee({
    companyId,
    actorId: owner.id,
    name: "Zephyr Tester",
    title: "Zephyr Analyst",
    roleInstructions: "Analyse Zephyr work.",
    departmentId: null,
    managerId: null,
    backend: "deterministic",
    allowedTools: ["files.read"],
    authority: "internal",
    spendLimitCents: 1000,
  });
  const goalId = createOwnerGoal({
    companyId,
    actorId: owner.id,
    title: "Zephyr expansion",
    description: "Grow the Zephyr line.",
    budgetCents: 500,
  });
  const project = createProject({
    companyId,
    goalId,
    name: "Zephyr build",
    description: "Build the Zephyr site.",
    managerId: null,
  });
  createTask({
    companyId,
    projectId: project.id,
    title: "Zephyr landing page",
    description: "Write the Zephyr page.",
    assigneeId: employee.id,
  });
  const deliverable = createDeliverable({
    companyId,
    projectId: project.id,
    taskId: null,
    name: "Zephyr site",
    kind: "website",
  });
  addKnowledge({
    companyId,
    actorId: owner.id,
    title: "Zephyr brand notes",
    body: "Zephyr colours and voice.",
    accessScope: "company",
  });
  createDecision({
    companyId,
    requestedByEmployeeId: listEmployees(companyId)[0]?.id ?? null,
    taskId: null,
    projectId: project.id,
    kind: "spend",
    title: "Approve Zephyr spend",
    businessReason: "The Zephyr supplier invoice is due.",
    action: { amountCents: 500 },
    actionHash: "zephyr-decision-hash",
    risk: "low",
  });

  const results = searchCompany(companyId, "zephyr");
  assert.equal(results.hint, null);
  assert.ok(results.total >= 8, `expected at least 8 matches, got ${results.total}`);
  const byKey = new Map(results.groups.map((section) => [section.key, section]));
  for (const key of ["tasks", "goals", "projects", "deliverables", "knowledge", "decisions", "people", "activity"]) {
    assert.ok(byKey.get(key), `search returns a ${key} group`);
  }
  assert.equal(
    byKey.get("tasks")!.hits.some((hit) => hit.title === "Zephyr landing page" && hit.href === `/projects/${project.id}`),
    true,
    "a task links to its project",
  );
  assert.equal(
    byKey.get("deliverables")!.hits.some((hit) => hit.href === `/deliverables#deliverable-${deliverable.id}`),
    true,
    "a deliverable links to its card",
  );
  assert.equal(
    byKey.get("knowledge")!.hits.some((hit) => hit.href.startsWith("/knowledge#doc-")),
    true,
    "a knowledge document links to its card",
  );
  assert.equal(byKey.get("people")!.hits.some((hit) => hit.href === `/computers/${employee.id}`), true);
  assert.equal(byKey.get("goals")!.hits.some((hit) => hit.href === "/organization#goals"), true);
  assert.equal(byKey.get("activity")!.hits.some((hit) => hit.href === "/admin#audit"), true);

  // LIKE wildcards in the query are literal characters, not match-all patterns.
  createTask({ companyId, title: "Save 100% margin", description: "Literal percent sign test." });
  const percent = searchCompany(companyId, "100%");
  assert.equal(percent.groups.length, 1, "only the task group matches a literal percent query");
  assert.equal(percent.groups[0].key, "tasks");
  assert.equal(percent.groups[0].total, 1);
  assert.equal(percent.groups[0].hits[0].title, "Save 100% margin");

  // Short or blank queries do not return all records.
  for (const shortQuery of ["", " ", "a"]) {
    const short = searchCompany(companyId, shortQuery);
    assert.equal(short.total, 0);
    assert.ok(short.hint);
  }

  // No match is a clear hint, not an error.
  const none = searchCompany(companyId, "zzzz-no-such-record");
  assert.equal(none.total, 0);
  assert.equal(none.groups.length, 0);
  assert.match(none.hint ?? "", /No records match/);
});
