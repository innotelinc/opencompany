import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb } from "../src/lib/db";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";
import { createAdHocTask } from "../src/lib/domain/commands";
import {
  getOwner,
  getTask,
  listEmployees,
  listReadyTasks,
} from "../src/lib/domain/repo";

const companyId = seedCompany();
const owner = getOwner(companyId);

test.after(() => {
  closeDb();
  cleanup();
});

test("an owner task can set priority and due date, and the queue follows both", () => {
  const employee = listEmployees(companyId)[0];
  assert.ok(employee);

  const make = (title: string, priority: number, dueAt: string | null) =>
    createAdHocTask({
      companyId,
      actorId: owner.id,
      title,
      description: "Queue order test",
      acceptanceCriteria: "Delivered.",
      employeeId: employee!.id,
      priority,
      dueAt,
    });

  const normal = make("Priority queue normal", 60, null);
  const urgentLate = make("Priority queue urgent late", 10, "2030-01-02");
  const urgentEarly = make("Priority queue urgent early", 10, "2030-01-01");
  const urgentNoDate = make("Priority queue urgent no date", 10, null);

  const saved = getTask(companyId, urgentEarly)!;
  assert.equal(saved.priority, 10);
  assert.equal(saved.dueAt, "2030-01-01T23:59:59.000Z", "a date-only due date covers the end of that day in UTC");

  const readyIds = listReadyTasks(companyId).map((task) => task.id);
  const order = [urgentEarly, urgentLate, urgentNoDate, normal].map((id) => readyIds.indexOf(id));
  assert.ok(order.every((index) => index >= 0), "every new task is ready to run");
  assert.ok(
    order[0] < order[1] && order[1] < order[2] && order[2] < order[3],
    `expected lower priority first, then the nearest due date, then no date; got positions ${order.join(", ")}`,
  );

  assert.throws(
    () =>
      make("Bad priority", 0, null),
    /Priority must be a whole number between 1 and 100/,
  );
  assert.throws(
    () =>
      make("Bad priority high", 101, null),
    /Priority must be a whole number between 1 and 100/,
  );
  assert.throws(
    () =>
      make("Bad due date", 50, "not-a-date"),
    /Due date must be a valid date/,
  );
  assert.throws(
    () =>
      createAdHocTask({
        companyId,
        actorId: owner.id,
        title: "Bad priority fraction",
        description: "",
        acceptanceCriteria: "Delivered.",
        employeeId: employee!.id,
        priority: 10.5,
      }),
    /Priority must be a whole number between 1 and 100/,
  );
});
