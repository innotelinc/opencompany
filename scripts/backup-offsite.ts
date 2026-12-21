/**
 * Runs one off-site backup cycle now: local SQLite backup, upload to the
 * S3-compatible bucket, restore test from the uploaded copy, then retention
 * cleanup. The container entrypoint runs the same cycle on a schedule through
 * scripts/backup-scheduler.ts.
 *
 *   npm run db:backup:offsite
 */
import { closeDb } from "../src/lib/db";
import { runOffsiteBackupCycle } from "../src/lib/db/offsite";

async function main() {
  try {
    const result = await runOffsiteBackupCycle();
    console.log(`Local backup written: ${result.localBackup.path} (${result.localBackup.bytes} bytes)`);
    console.log(`Off-site backup uploaded: ${result.key}`);
    console.log(
      `Restore test passed: downloaded ${result.restoreTest.bytes} bytes and recovered ${result.restoreTest.companies} company row(s).`,
    );
    if (result.removed.length) {
      console.log(`Removed ${result.removed.length} old off-site backup(s).`);
    }
    for (const warning of result.warnings) console.warn(`Warning: ${warning}`);
  } finally {
    closeDb();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
