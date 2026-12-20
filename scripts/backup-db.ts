/**
 * Writes a consistent SQLite backup into `<data dir>/backups` and prunes old
 * backups. Safe to run while the web app and worker are working.
 *
 *   npm run db:backup
 *   npm run db:backup -- --keep 7
 *   OPENCOMPANY_BACKUP_KEEP=30 npm run db:backup
 */
import { closeDb } from "../src/lib/db";
import { createBackup, pruneBackups } from "../src/lib/db/backup";

function keepCount(): number {
  const index = process.argv.indexOf("--keep");
  const raw = index >= 0 ? process.argv[index + 1] : process.env.OPENCOMPANY_BACKUP_KEEP;
  const parsed = raw === undefined || raw === "" ? 14 : Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error("--keep must be a whole number, 1 or more.");
  }
  return parsed;
}

async function main() {
  try {
    const keep = keepCount();
    const backup = await createBackup();
    const removed = pruneBackups(keep);
    console.log(`Backup written: ${backup.path} (${backup.bytes} bytes)`);
    if (removed.length) console.log(`Removed ${removed.length} old backup(s); keeping the newest ${keep}.`);
  } finally {
    closeDb();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
