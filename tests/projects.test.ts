import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb } from "../src/lib/db";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";
import { createProject, listProjects } from "../src/lib/domain/repo";

const companyId = seedCompany();

test.after(() => {
  closeDb();
  cleanup();
});

test("creating a project with the same normalized name returns the existing project", () => {
  const first = createProject({
    companyId,
    goalId: null,
    name: "Modernize Northwind Studio Company Website",
    description: "first",
    managerId: null,
  });
  const again = createProject({
    companyId,
    goalId: null,
    name: "  modernize   northwind studio company website  ",
    description: "second",
    managerId: null,
  });
  assert.equal(again.id, first.id);
  assert.equal(again.name, "Modernize Northwind Studio Company Website");
  assert.equal(
    listProjects(companyId).filter((project) => project.name.toLowerCase() === first.name.toLowerCase()).length,
    1,
  );

  const other = createProject({
    companyId,
    goalId: null,
    name: "Different Project",
    description: "third",
    managerId: null,
  });
  assert.notEqual(other.id, first.id);
});
