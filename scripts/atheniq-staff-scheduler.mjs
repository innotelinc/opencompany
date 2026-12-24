#!/usr/bin/env node
/**\
 * Production scheduler for AthenIQ staff routines.
 *
 * Runs enabled AthenIQ staff routines on a configurable interval.
 * Uses the same completion guards as the live smoke check (reply + acknowledged
 * successful digest) and live gateway models (openaiCompat / auto-pro-coding).
 *
 * Triggers via `node scripts/atheniq-staff-scheduler.mjs` or from a CI/GitHub
 * Actions workflow. Manual `routines.run_now` calls continue to work alongside
 * the scheduler.
 *
 * Environment variables (all optional, all documented):
 *   ATHENIQ_SCHEDULE_INTERVAL_MS   = polling interval (default: 300000 = 5m)
 *   ATHENIQ_SCHEDULE_START_TIMEOUT_MS = time to wait for task creation (default: 600000 = 10m)
 *   ATHENIQ_SCHEDULE_RUN_TIMEOUT_MS = time to wait for task completion (default: 900000 = 15m)
 *   ATHENIQ_SMOKE_ROUTINE          = preferred routine name (default: "AthenIQ: admissions decisions sweep")
 *   ATHENIQ_SMOKE_TIMEOUT_MS       = per-turn timeout for the gateway turn (default: 900000 = 15m, matches smoke)
 *   ATHENIQ_SMOKE_POLL_MS          = poll interval (default: 5000 = 5s)
 */

import {
  createControlClient,
  isHealthPreflightError,
  runAtheniqCycle,
  sleep,
} from "./atheniq-live-lib.mjs";

const BASE_URL = (process.env.OPENCOMPANY_URL?.trim() || "https://opencompany.innotel.site").replace(/\/+$/, "");
const TOKEN = (process.env.OPENMAUS_CONTROL_TOKEN ?? "").trim();

// Configurable timeouts (drive the scheduler and are also used by the smoke check)
const SCHEDULE_INTERVAL_MS = Number(process.env.ATHENIQ_SCHEDULE_INTERVAL_MS) || 300_000; // 5m
const START_TIMEOUT_MS = Number(process.env.ATHENIQ_SCHEDULE_START_TIMEOUT_MS) || 600_000; // 10m
const RUN_TIMEOUT_MS = Number(process.env.ATHENIQ_SCHEDULE_RUN_TIMEOUT_MS) || 900_000; // 15m
const POLL_MS = Number(process.env.ATHENIQ_SMOKE_POLL_MS) || 5_000;

// Preferred routine name (matches the smoke check default)
const PREFERRED_ROUTINE = process.env.ATHENIQ_SMOKE_ROUTINE?.trim() || "AthenIQ: admissions decisions sweep";

// If no control token, exit gracefully (smoke check + scheduler both require it)
if (!TOKEN) {
  console.error("AthenIQ staff scheduler failed: OPENMAUS_CONTROL_TOKEN is not set.");
  process.exit(1);
}

// Brief retry for the container boot window: while the public health check
// answers with the proxy HTML (or fails), retry the cycle quickly instead of
// waiting for the full schedule interval.
const HEALTH_RETRY_DELAY_MS = 5_000;
const MAX_HEALTH_RETRIES = 10;

async function runCycle() {
  const client = createControlClient(BASE_URL, TOKEN);
  const result = await runAtheniqCycle(client, {
    preferredRoutine: PREFERRED_ROUTINE,
    startTimeoutMs: START_TIMEOUT_MS,
    runTimeoutMs: RUN_TIMEOUT_MS,
    pollMs: POLL_MS,
  });
  if (result.status === "skipped") {
    console.log(result.reason);
  }
}

async function main() {
  console.log(`AthenIQ staff scheduler started (interval=${Math.round(SCHEDULE_INTERVAL_MS / 1000)}s)`);

  let healthRetries = 0;
  while (true) {
    try {
      await runCycle();
      healthRetries = 0;
    } catch (error) {
      if (isHealthPreflightError(error) && healthRetries < MAX_HEALTH_RETRIES) {
        healthRetries += 1;
        console.log(`Health preflight not ready yet; retrying in ${HEALTH_RETRY_DELAY_MS / 1000}s (attempt ${healthRetries}/${MAX_HEALTH_RETRIES}).`);
        await sleep(HEALTH_RETRY_DELAY_MS);
        continue;
      }
      console.error(`AthenIQ staff scheduler cycle error: ${error instanceof Error ? error.message : String(error)}`);
    }
    await sleep(SCHEDULE_INTERVAL_MS);
  }
}

main().catch((error) => {
  console.error(`AthenIQ staff scheduler failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
