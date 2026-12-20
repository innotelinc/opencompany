/**
 * Replaces the database with a backup file.
 *
 *   npm run db:restore -- --file .data/backups/opencompany-2026-12-20T08-00-00-000Z.db --confirm
 *
 * Stop the web app and worker first so no process keeps writing during the
 * swap. The current database is saved beside it as a `.pre-restore-*.bak`.
 */
import { closeDb } from "../src/lib/db";
import { restoreBackup } from "../src/lib/db/backup";

function argument(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function main() {
  try {
    const file = argument("--file") ?? process.argv.slice(2).find((arg) => !arg.startsWith("--"));
    if (!file) {
      throw new Error("Usage: npm run db:restore -- --file <backup.db> --confirm");
    }
    const result = restoreBackup(file, { confirm: process.argv.includes("--confirm") });
    console.log(`Database restored from ${result.restored}.`);
    if (result.safetyCopy) console.log(`Previous database saved at ${result.safetyCopy}.`);
    console.log("Start the web app and worker again so they open the restored database.");
  } finally {
    closeDb();
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
