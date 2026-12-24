#!/usr/bin/env node
/**
 * Live smoke check for the AthenIQ staff bots.
 *
 * Runs against the deployed OpenCompany app (not a local build): it checks the
 * AthenIQ bridge snapshot, reads the staff roster and confirms every active
 * AthenIQ staff bot is already on the live gateway model without repairing it,
 * triggers one enabled AthenIQ staff routine through OpenMausBot, waits for the
 * task to finish, and verifies that the run recorded an `atheniq.operation`
 * activity event with a real bot report.
 *
 * Required: OPENMAUS_CONTROL_TOKEN (same bearer as /api/openmaus/control).
 * Optional: OPENCOMPANY_URL, ATHENIQ_SMOKE_ROUTINE, ATHENIQ_SMOKE_TIMEOUT_MS,
 * ATHENIQ_SMOKE_POLL_MS, ATHENIQ_SMOKE_START_MS.
 * The preflight, run and completion-guard logic lives in atheniq-live-lib.mjs.
 */
import assert from "node:assert/strict";
import { createControlClient, modelLabel, runAtheniqCycle } from "./atheniq-live-lib.mjs";

const BASE_URL = (process.env.OPENCOMPANY_URL?.trim() || "https://opencompany.innotel.site").replace(/\/+$/, "");
const TOKEN = (process.env.OPENMAUS_CONTROL_TOKEN ?? "").trim();
// Prefer the lightest staff routine for the gate; a smoke check should catch
// broken models or bridges quickly, not wait on the longest review pass.
const PREFERRED_ROUTINE = process.env.ATHENIQ_SMOKE_ROUTINE?.trim() || "AthenIQ: admissions decisions sweep";
// The worker runs agent turns inside one tick (up to 2 runs, 10 min each) and
// routines.run_now only makes the routine due: the task is created at the start
// of the next tick. Task creation can therefore take up to ~25 min while the
// worker is busy, and a heavy routine pass (for example enrollment and records
// sweep) can take ~20 min to finish. Budget: 30 min for task creation plus
// 25 min for completion, 55 min in total. The workflow smoke steps allow 65 min.
const RUN_TIMEOUT_MS = Number(process.env.ATHENIQ_SMOKE_TIMEOUT_MS) || 1_500_000;
const START_TIMEOUT_MS = Number(process.env.ATHENIQ_SMOKE_START_MS) || 1_800_000;
const POLL_MS = Number(process.env.ATHENIQ_SMOKE_POLL_MS) || 5_000;

if (!TOKEN) {
  console.error("AthenIQ live smoke failed: OPENMAUS_CONTROL_TOKEN is not set.");
  process.exit(1);
}

async function main() {
  const client = createControlClient(BASE_URL, TOKEN);
  const result = await runAtheniqCycle(client, {
    preferredRoutine: PREFERRED_ROUTINE,
    startTimeoutMs: START_TIMEOUT_MS,
    runTimeoutMs: RUN_TIMEOUT_MS,
    pollMs: POLL_MS,
  });
  if (result.status !== "ran") {
    assert.fail(result.reason ?? `unexpected cycle status: ${result.status}`);
  }
  console.log(
    "AthenIQ live smoke passed: " +
      JSON.stringify({
        ok: true,
        routine: result.routine.name,
        employee: result.member.name,
        botId: result.member.botId,
        taskId: result.task.id,
        activityId: result.event.id,
        model: modelLabel(result.bot),
        courses: result.event.payload.summary.courses,
        programs: result.event.payload.summary.programs,
      }),
  );
}

main().catch((error) => {
  console.error(`AthenIQ live smoke failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
