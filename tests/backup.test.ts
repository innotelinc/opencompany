import "./helpers";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { closeDb, getDb } from "../src/lib/db";
import {
  backupDir,
  createBackup,
  listBackups,
  pruneBackups,
  restoreBackup,
} from "../src/lib/db/backup";
import { seedCompany } from "../scripts/seed";
import { recordActivity } from "../src/lib/domain/repo";
import { cleanup } from "./helpers";

const companyId = seedCompany();

test.after(() => {
  closeDb();
  cleanup();
});

test("a backup is a consistent SQLite copy and restore brings old data back safely", async () => {
  recordActivity({
    companyId,
    actorType: "human",
    type: "backup.test_marker",
    summary: "Marker before the backup",
  });

  const backup = await createBackup();
  assert.ok(fs.existsSync(backup.path), "the backup file exists");
  assert.ok(backup.bytes > 0, "the backup file is not empty");
  assert.equal(listBackups()[0]?.name, backup.name, "the newest backup is listed first");

  // Change the live database after the backup.
  recordActivity({
    companyId,
    actorType: "human",
    type: "backup.test_after",
    summary: "Written after the backup",
  });
  const afterBackup = getDb()
    .prepare("SELECT COUNT(*) AS n FROM activity_events WHERE company_id = ? AND type = 'backup.test_after'")
    .get(companyId) as { n: number };
  assert.equal(afterBackup.n, 1);

  assert.throws(
    () => restoreBackup(backup.path),
    /pass --confirm/i,
    "restore refuses to run without an explicit confirm",
  );

  const restored = restoreBackup(backup.path, { confirm: true });
  assert.equal(restored.restored, path.resolve(backup.path));
  assert.ok(restored.safetyCopy && fs.existsSync(restored.safetyCopy), "the old database is kept as a safety copy");

  const marker = getDb()
    .prepare("SELECT COUNT(*) AS n FROM activity_events WHERE company_id = ? AND type = 'backup.test_marker'")
    .get(companyId) as { n: number };
  const after = getDb()
    .prepare("SELECT COUNT(*) AS n FROM activity_events WHERE company_id = ? AND type = 'backup.test_after'")
    .get(companyId) as { n: number };
  assert.equal(marker.n, 1, "restore brings back the data that was in the backup");
  assert.equal(after.n, 0, "restore removes data written after the backup");
});

test("retention keeps the newest backups and rejects invalid or damaged files", async () => {
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true });
  for (const stamp of ["2020-01-01T00-00-00-000Z", "2020-01-02T00-00-00-000Z", "2020-01-03T00-00-00-000Z"]) {
    fs.writeFileSync(path.join(dir, `opencompany-${stamp}.db`), "old backup placeholder");
  }
  const removed = pruneBackups(3, dir);
  assert.ok(removed.includes("opencompany-2020-01-01T00-00-00-000Z.db"), "the oldest backup beyond the limit is removed");
  assert.ok(fs.existsSync(path.join(dir, "opencompany-2020-01-03T00-00-00-000Z.db")), "newer backups stay");
  assert.throws(() => pruneBackups(0, dir), /1 or more/);

  const damaged = path.join(dir, "damaged.db");
  fs.writeFileSync(damaged, "this is not a sqlite database");
  assert.throws(() => restoreBackup(damaged, { confirm: true }), /SQLite check/);
  assert.throws(() => restoreBackup(path.join(dir, "missing.db"), { confirm: true }), /not found/);
});
