/**
 * Long-running off-site backup scheduler. The container entrypoint starts it
 * beside the web app and worker when the S3 backup settings are present.
 * State lives in `.data/backups/offsite-state.json` so a restart does not
 * repeat a recent backup or skip a failed retry.
 */
import { closeDb } from "../src/lib/db";
import {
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

  while (!stopping) {
    const delay = nextOffsiteDelayMs(readOffsiteState(), Date.now(), config);
    if (delay > 0) {
      await sleep(Math.min(delay, 5_000));
      continue;
    }
    try {
      const result = await runOffsiteBackupCycle();
      log(
        `uploaded ${result.key}; restore test passed (${result.restoreTest.companies} company row(s))` +
          (result.removed.length ? `; removed ${result.removed.length} old backup(s)` : ""),
      );
    } catch (error) {
      log(
        `cycle failed: ${error instanceof Error ? error.message : String(error)}; retrying in ${config.retryMinutes}m`,
      );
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
