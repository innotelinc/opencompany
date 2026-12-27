#!/usr/bin/env node
/**
 * Live smoke check for the AthenIQ staff bots.
 *
 * Runs against the deployed OpenCompany app (not a local build): preflight
 * (public health with a fresh worker heartbeat, AthenIQ bridge snapshot, staff
 * roster, every active staff bot already on the live gateway model without
 * repairing it), then trigger one enabled AthenIQ staff routine through
 * OpenMausBot when a routine is idle. It passes only when a verified
 * `atheniq.operation` activity event with a real bot report was recorded at or
 * after ATHENIQ_SMOKE_SINCE (ISO time; the workflow sets it when the post-deploy
 * step starts, so the event came from the new container's worker) or, without
 * it, after this check started. The worker runs one task at a time: when every
 * routine is busy, or a backlog holds the triggered task behind older tasks, a
 * verified operation from another staff routine counts.
 *
 * With ATHENIQ_SMOKE_PREFLIGHT_ONLY=1 it stops after the read-only preflight
 * (health, bridge snapshot, roster, bot models), which is the fast gate before
 * a deploy. An unavailable AthenIQ snapshot or OpenMausBot bot-model read is
 * logged and does not block that gate; the full smoke still requires a working
 * AthenIQ staff path.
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
  preflightWithRetry,
  runAtheniqSmokeWithHealthRetry,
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
    const { staff, snapshotUnavailable, botModelsUnavailable } = await preflightWithRetry(client, {
      allowUnavailableSnapshot: true,
    });
    console.log(
      "AthenIQ live preflight passed: " +
        JSON.stringify({
          ok: true,
          preflight: true,
          staff: staff.length,
          snapshotUnavailable: Boolean(snapshotUnavailable),
          botModelsUnavailable: Boolean(botModelsUnavailable),
        }),
    );
    return;
  }
  const since = SINCE ? Date.parse(SINCE) : Date.now();
  if (SINCE && !Number.isFinite(since)) assert.fail(`ATHENIQ_SMOKE_SINCE is not a valid timestamp: ${SINCE}`);
  const result = await runAtheniqSmokeWithHealthRetry(client, {
    preferredRoutine: PREFERRED_ROUTINE,
    startTimeoutMs: START_TIMEOUT_MS,
    runTimeoutMs: RUN_TIMEOUT_MS,
    pollMs: POLL_MS,
    since,
  });
  if (result.status !== "ran") {
    assert.fail(result.reason ?? `unexpected cycle status: ${result.status}`);
  }
  const event = result.event;
  console.log(
    "AthenIQ live smoke passed: " +
      JSON.stringify({
        ok: true,
        busy: result.busy,
        triggered: result.triggered,
        routine: result.routine?.name ?? null,
        employee: result.member?.name ?? null,
        taskId: event.taskId,
        activityId: event.id,
        ageMinutes: Math.round(result.ageMs / 60_000),
        courses: event.payload.summary.courses,
        programs: event.payload.summary.programs,
      }),
  );
}

main().catch((error) => {
  console.error(`AthenIQ live smoke failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
