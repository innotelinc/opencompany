/**
 * Long-running off-site backup scheduler. The container entrypoint starts it
 * beside the web app and worker when the S3 backup settings are present, and
 * restarts it if it exits. State lives in `.data/backups/offsite-state.json` so
 * a restart does not repeat a recent backup or skip a failed retry. An
 * in-memory next-attempt time backs that state up, so a state file that cannot
 * be written still cannot cause a tight retry loop.
 */
import { closeDb } from "../src/lib/db";
import {
  OffsiteCycleInProgressError,
  nextOffsiteDelayMs,
  readOffsiteState,
  requireOffsiteConfig,
  runOffsiteBackupCycle,
} from "../src/lib/db/offsite";

function log(message: string): void {
  console.log(`[backup-offsite ${new Date().toISOString()}] ${message}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const config = requireOffsiteConfig();
  log(
    `scheduler started (every ${config.scheduleHours}h, retry ${config.retryMinutes}m, prefix ${config.prefix || "(none)"})`,
  );

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`${signal} received; stopping after the current step.`);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  /** Sleep in short steps so a stop signal is seen within seconds. */
  const pause = async (ms: number) => {
    const until = Date.now() + ms;
    while (!stopping) {
      const left = until - Date.now();
      if (left <= 0) break;
      await sleep(Math.min(left, 5_000));
    }
  };

  // The next attempt this process must make, even if the state file could not
  // be updated. Zero means "ask the state file".
  let nextAttemptAt = 0;
  const initialDelay = nextOffsiteDelayMs(readOffsiteState(), Date.now(), config);
  log(
    initialDelay > 0
      ? `next cycle in ${Math.ceil(initialDelay / 60_000)}m`
      : "a cycle is due now",
  );

  while (!stopping) {
    const now = Date.now();
    const waitMs = Math.max(
      nextOffsiteDelayMs(readOffsiteState(), now, config),
      nextAttemptAt - now,
    );
    if (waitMs > 0) {
      await pause(Math.min(waitMs, 5_000));
      continue;
    }
    try {
      const result = await runOffsiteBackupCycle();
      nextAttemptAt = Date.now() + config.scheduleHours * 3_600_000;
      log(
        `uploaded ${result.key}; restore test passed (${result.restoreTest.companies} company row(s))` +
          (result.removed.length ? `; removed ${result.removed.length} old backup(s)` : "") +
          (result.warnings.length ? `; warnings: ${result.warnings.join(" ")}` : ""),
      );
    } catch (error) {
      if (error instanceof OffsiteCycleInProgressError) {
        nextAttemptAt = Date.now() + 60_000;
        log("another cycle is running; checking again in 1m");
      } else {
        nextAttemptAt = Date.now() + config.retryMinutes * 60_000;
        log(
          `cycle failed: ${error instanceof Error ? error.message : String(error)}; retrying in ${config.retryMinutes}m`,
        );
      }
    } finally {
      closeDb();
    }
  }
  closeDb();
  log("stopped.");
}

main().catch((error) => {
  console.error(`[backup-offsite] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
