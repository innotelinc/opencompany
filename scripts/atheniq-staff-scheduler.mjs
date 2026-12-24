#!/usr/bin/env node
/**
 * Production scheduler for AthenIQ staff routines.
 *
 * Runs enabled AthenIQ staff routines on a configurable interval.
 * Uses the shared logic in atheniq-live-lib.mjs: the same preflight, runs and
 * completion guards as the live smoke check, and a brief retry of the cycle
 * while the public health preflight fails during the container boot window.
 *
 * Environment variables (all optional):
 *   ATHENIQ_SCHEDULE_INTERVAL_MS     = polling interval (default: 300000 = 5m)
 *   ATHENIQ_SCHEDULE_START_TIMEOUT_MS = time to wait for task creation (default: 1800000 = 30m)
 *   ATHENIQ_SCHEDULE_RUN_TIMEOUT_MS  = time to wait for task completion; creation and
 *                                      completion share 2400000 + 1800000 = 70m from the
 *                                      run_now trigger (default: 2400000 = 40m)
 *   ATHENIQ_SMOKE_ROUTINE            = preferred routine name (default: "AthenIQ: admissions decisions sweep")
 *   ATHENIQ_SMOKE_POLL_MS            = poll interval (default: 5000 = 5s)
 */

import {
  DEFAULT_RUN_TIMEOUT_MS,
  DEFAULT_START_TIMEOUT_MS,
  createControlClient,
  runAtheniqCycleWithHealthRetry,
  sleep,
} from "./atheniq-live-lib.mjs";

const BASE_URL = (process.env.OPENCOMPANY_URL?.trim() || "https://opencompany.innotel.site").replace(/\/+$/, "");
const TOKEN = (process.env.OPENMAUS_CONTROL_TOKEN ?? "").trim();

// Configurable timeouts (drive the scheduler and are also used by the smoke check)
const SCHEDULE_INTERVAL_MS = Number(process.env.ATHENIQ_SCHEDULE_INTERVAL_MS) || 300_000; // 5m
const START_TIMEOUT_MS = Number(process.env.ATHENIQ_SCHEDULE_START_TIMEOUT_MS) || DEFAULT_START_TIMEOUT_MS;
const RUN_TIMEOUT_MS = Number(process.env.ATHENIQ_SCHEDULE_RUN_TIMEOUT_MS) || DEFAULT_RUN_TIMEOUT_MS;
const POLL_MS = Number(process.env.ATHENIQ_SMOKE_POLL_MS) || 5_000;

// Preferred routine name (matches the smoke check default)
const PREFERRED_ROUTINE = process.env.ATHENIQ_SMOKE_ROUTINE?.trim() || "AthenIQ: admissions decisions sweep";

if (!TOKEN) {
  console.error("AthenIQ staff scheduler failed: OPENMAUS_CONTROL_TOKEN is not set.");
  process.exit(1);
}

const CYCLE_OPTIONS = {
  preferredRoutine: PREFERRED_ROUTINE,
  startTimeoutMs: START_TIMEOUT_MS,
  runTimeoutMs: RUN_TIMEOUT_MS,
  pollMs: POLL_MS,
};

async function main() {
  console.log(`AthenIQ staff scheduler started (interval=${Math.round(SCHEDULE_INTERVAL_MS / 1000)}s)`);
  const client = createControlClient(BASE_URL, TOKEN);
  for (;;) {
    try {
      const result = await runAtheniqCycleWithHealthRetry(client, CYCLE_OPTIONS);
      if (result.status === "skipped") console.log(result.reason);
    } catch (error) {
      console.error(`AthenIQ staff scheduler cycle error: ${error instanceof Error ? error.message : String(error)}`);
    }
    await sleep(SCHEDULE_INTERVAL_MS);
  }
}

main().catch((error) => {
  console.error(`AthenIQ staff scheduler failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
