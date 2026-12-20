import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb } from "../src/lib/db";
import { seedCompany } from "../scripts/seed";
import {
  createRoutineForEmployee,
  deleteRoutineForOwner,
  runRoutineNow,
  setRoutineEnabled,
} from "../src/lib/domain/commands";
import {
  getOwner,
  listActivity,
  listEmployees,
  listRoutines,
  listTasks,
  rescheduleRoutine,
} from "../src/lib/domain/repo";
import { workerTick } from "../src/lib/engine/orchestrator";
import { cleanup } from "./helpers";

test("owner routine controls pause, resume, run now, delete and audit each change", async (t) => {
  const companyId = seedCompany();
  const owner = getOwner(companyId);
  const employee = listEmployees(companyId)[0];
  assert.ok(employee, "the seeded company has employees");

  t.after(() => {
    closeDb();
    cleanup();
  });

  const name = "Owner routine controls test";
  createRoutineForEmployee({
    companyId,
    actorId: owner.id,
    name,
    instructions: "Review open work and write a short status note.",
    employeeId: employee!.id,
    intervalMinutes: 120,
  });
  const routine = listRoutines(companyId).find((candidate) => candidate.name === name);
  assert.ok(routine, "the routine was created");
  assert.equal(routine!.enabled, true);
  assert.ok(Date.parse(routine!.nextRunAt) > Date.now(), "a new routine waits for its interval");

  // Pause: the routine is disabled, the change is audited, and a due cycle does not start.
  setRoutineEnabled({ companyId, actorId: owner.id, routineId: routine!.id, enabled: false });
  const paused = listRoutines(companyId).find((candidate) => candidate.id === routine!.id)!;
  assert.equal(paused.enabled, false);
  const pausedEvent = listActivity(companyId, 50).find((event) => event.type === "routine.paused" && event.payload.routineId === routine!.id);
  assert.ok(pausedEvent, "pausing a routine is recorded in the audit trail");
  assert.equal(pausedEvent!.actorType, "human");
  assert.equal(pausedEvent!.actorId, owner.id);

  rescheduleRoutine(companyId, routine!.id, new Date(Date.now() - 60_000).toISOString());
  await workerTick(companyId, "routine-control-worker");
  assert.equal(
    listTasks(companyId).filter((task) => (task.idempotencyKey ?? "").startsWith(`routine:${routine!.id}:`)).length,
    0,
    "a paused routine does not start a pass even when its next run is due",
  );
  assert.throws(
    () => runRoutineNow({ companyId, actorId: owner.id, routineId: routine!.id }),
    /Enable the routine before running it/,
    "a paused routine cannot be run now",
  );

  // Resume: enabled again and audited.
  setRoutineEnabled({ companyId, actorId: owner.id, routineId: routine!.id, enabled: true });
  const resumed = listRoutines(companyId).find((candidate) => candidate.id === routine!.id)!;
  assert.equal(resumed.enabled, true);
  assert.ok(listActivity(companyId, 50).some((event) => event.type === "routine.resumed" && event.payload.routineId === routine!.id));

  // Run now: next run moves to now and the request is audited.
  const before = Date.now();
  runRoutineNow({ companyId, actorId: owner.id, routineId: routine!.id });
  const due = listRoutines(companyId).find((candidate) => candidate.id === routine!.id)!;
  assert.ok(Date.parse(due.nextRunAt) >= before - 1000 && Date.parse(due.nextRunAt) <= Date.now() + 1000, "run now makes the routine due immediately");
  assert.ok(listActivity(companyId, 50).some((event) => event.type === "routine.run_requested" && event.payload.routineId === routine!.id));

  // Another company cannot touch this routine.
  assert.throws(
    () => setRoutineEnabled({ companyId: "cmp_other", actorId: owner.id, routineId: routine!.id, enabled: false }),
    /Routine not found in this company/,
  );

  // Delete: the schedule is gone and the deletion is audited.
  deleteRoutineForOwner({ companyId, actorId: owner.id, routineId: routine!.id });
  assert.equal(listRoutines(companyId).some((candidate) => candidate.id === routine!.id), false, "a deleted routine is removed");
  const deletedEvent = listActivity(companyId, 50).find((event) => event.type === "routine.deleted" && event.payload.routineId === routine!.id);
  assert.ok(deletedEvent, "deleting a routine is recorded in the audit trail");
  assert.match(deletedEvent!.summary, /Past passes and their tasks stay/);
  assert.throws(
    () => deleteRoutineForOwner({ companyId, actorId: owner.id, routineId: routine!.id }),
    /Routine not found in this company/,
  );
});
