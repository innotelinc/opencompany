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
 * With ATHENIQ_SMOKE_PREFLIGHT_ONLY=1 it stops after the read-only preflight
 * (health, bridge snapshot, roster, bot models), which is the fast gate before
 * a deploy. When every enabled routine already has an open pass, the full check
 * verifies a completed staff operation instead of failing: with
 * ATHENIQ_SMOKE_SINCE (ISO time, set after the deploy) it waits for an event
 * recorded at or after that time; without it, the latest recent event is used.
 *
 * Required: OPENMAUS_CONTROL_TOKEN (same bearer as /api/openmaus/control).
 * Optional: OPENCOMPANY_URL, ATHENIQ_SMOKE_ROUTINE, ATHENIQ_SMOKE_TIMEOUT_MS,
 * ATHENIQ_SMOKE_POLL_MS, ATHENIQ_SMOKE_START_MS, ATHENIQ_SMOKE_PREFLIGHT_ONLY,
 * ATHENIQ_SMOKE_SINCE.
 * The preflight, run and completion-guard logic lives in atheniq-live-lib.mjs.
 */
import assert from "node:assert/strict";
import {
  DEFAULT_RUN_TIMEOUT_MS,
  DEFAULT_START_TIMEOUT_MS,
  createControlClient,
  modelLabel,
  preflightWithRetry,
  runAtheniqCycleWithHealthRetry,
  verifyRecentOperation,
  waitForFreshOperation,
} from "./atheniq-live-lib.mjs";

const BASE_URL = (process.env.OPENCOMPANY_URL?.trim() || "https://opencompany.innotel.site").replace(/\/+$/, "");
const TOKEN = (process.env.OPENMAUS_CONTROL_TOKEN ?? "").trim();
// Prefer the lightest staff routine for the gate; a smoke check should catch
// broken models or bridges quickly, not wait on the longest review pass.
const PREFERRED_ROUTINE = process.env.ATHENIQ_SMOKE_ROUTINE?.trim() || "AthenIQ: admissions decisions sweep";
// The budget defaults live in atheniq-live-lib.mjs: the worker runs agent turns
// inside one tick, routines.run_now only makes the routine due, and a routine
// pass can retry several times. Creation gets 30 min; creation plus completion
// share 70 min from the trigger. The workflow smoke steps allow 80 min.
const RUN_TIMEOUT_MS = Number(process.env.ATHENIQ_SMOKE_TIMEOUT_MS) || DEFAULT_RUN_TIMEOUT_MS;
const START_TIMEOUT_MS = Number(process.env.ATHENIQ_SMOKE_START_MS) || DEFAULT_START_TIMEOUT_MS;
const POLL_MS = Number(process.env.ATHENIQ_SMOKE_POLL_MS) || 5_000;
const PREFLIGHT_ONLY = ["1", "true", "yes"].includes(
  String(process.env.ATHENIQ_SMOKE_PREFLIGHT_ONLY ?? "")
    .trim()
    .toLowerCase(),
);
const SINCE = process.env.ATHENIQ_SMOKE_SINCE?.trim() || "";

if (!TOKEN) {
  console.error("AthenIQ live smoke failed: OPENMAUS_CONTROL_TOKEN is not set.");
  process.exit(1);
}

async function main() {
  const client = createControlClient(BASE_URL, TOKEN);
  if (PREFLIGHT_ONLY) {
    const { staff } = await preflightWithRetry(client);
    console.log("AthenIQ live preflight passed: " + JSON.stringify({ ok: true, preflight: true, staff: staff.length }));
    return;
  }
  const result = await runAtheniqCycleWithHealthRetry(client, {
    preferredRoutine: PREFERRED_ROUTINE,
    startTimeoutMs: START_TIMEOUT_MS,
    runTimeoutMs: RUN_TIMEOUT_MS,
    pollMs: POLL_MS,
  });
  if (result.status === "skipped" && result.code === "busy") {
    console.log(`${result.reason} Verifying a completed AthenIQ staff operation instead.`);
    const since = SINCE ? Date.parse(SINCE) : NaN;
    if (SINCE && !Number.isFinite(since)) assert.fail(`ATHENIQ_SMOKE_SINCE is not a valid timestamp: ${SINCE}`);
    const budgetMs = START_TIMEOUT_MS + RUN_TIMEOUT_MS;
    const verification = SINCE
      ? await waitForFreshOperation(client, { since, deadline: Date.now() + budgetMs, pollMs: POLL_MS })
      : await verifyRecentOperation(client);
    if (!verification) {
      assert.fail(
        `All AthenIQ staff routines are busy and no completed operation was recorded after ${SINCE} within ${Math.round(budgetMs / 60_000)} min.`,
      );
    }
    const { event, ageMs } = verification;
    console.log(
      "AthenIQ live smoke passed: " +
        JSON.stringify({
          ok: true,
          busy: true,
          fresh: Boolean(SINCE),
          activityId: event.id,
          taskId: event.taskId,
          ageMinutes: Math.round(ageMs / 60_000),
          courses: event.payload.summary.courses,
          programs: event.payload.summary.programs,
        }),
    );
    return;
  }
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
