import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { getConfig } from "@/lib/config";
import { closeDb, getDb } from "@/lib/db";

export interface BackupInfo {
  name: string;
  path: string;
  bytes: number;
  createdAt: string;
}

const BACKUP_PATTERN = /^opencompany-.*\.db$/;

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/** Where database backups live: `<data dir>/backups`. */
export function backupDir(): string {
  return path.join(getConfig().dataDir, "backups");
}

/** Backup files, newest first, read from disk. */
export function listBackups(dir = backupDir()): BackupInfo[] {
  if (!fs.existsSync(dir)) return [];
  const backups: BackupInfo[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!BACKUP_PATTERN.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      backups.push({ name, path: file, bytes: stat.size, createdAt: stat.mtime.toISOString() });
    } catch {
      // The file vanished between readdir and stat (another prune); skip it.
    }
  }
  return backups.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
}

/**
 * Write a consistent copy of the live SQLite database using SQLite's online
 * backup API, so the web app and worker can keep running while it copies.
 * WAL contents are included in the copy.
 */
export async function createBackup(options: { dir?: string } = {}): Promise<BackupInfo> {
  const dir = path.resolve(options.dir ?? backupDir());
  fs.mkdirSync(dir, { recursive: true });
  const stamp = timestamp();
  let file = path.join(dir, `opencompany-${stamp}.db`);
  // Two backups written in the same millisecond must never share one target.
  for (let attempt = 0; fs.existsSync(file) && attempt < 5; attempt += 1) {
    file = path.join(dir, `opencompany-${stamp}-${crypto.randomBytes(3).toString("hex")}.db`);
  }
  if (fs.existsSync(file)) throw new Error(`Could not choose a new backup file name in ${dir}.`);
  try {
    await getDb().backup(file);
    const stat = fs.statSync(file);
    if (stat.size === 0) throw new Error(`Backup file is empty: ${file}`);
    return { name: path.basename(file), path: file, bytes: stat.size, createdAt: stat.mtime.toISOString() };
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
}

/**
 * Keep the newest `keep` backups and delete older ones. Returns the names it
 * removed. Refuses a keep count below 1 so a typo cannot erase every backup.
 */
export function pruneBackups(keep: number, dir = backupDir()): string[] {
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error("Backup retention must be a whole number, 1 or more.");
  }
  const backups = listBackups(dir);
  const removed: string[] = [];
  for (const backup of backups.slice(keep)) {
    fs.rmSync(backup.path, { force: true });
    removed.push(backup.name);
  }
  return removed;
}

/**
 * Replace the database with a backup file. The web app and worker must be
 * stopped first; this script only handles the files. The current database is
 * copied to `<db>.pre-restore-<stamp>.bak` before the swap, and an explicit
 * confirm flag is required so a mistaken command cannot overwrite data.
 */
export function restoreBackup(
  file: string,
  options: { confirm?: boolean; targetDbPath?: string } = {},
): { restored: string; safetyCopy: string | null } {
  if (!options.confirm) {
    throw new Error("Restoring replaces the current database. Stop the web app and worker, then pass --confirm.");
  }
  const source = path.resolve(file);
  if (!fs.existsSync(source)) throw new Error(`Backup file not found: ${source}`);

  let check: Database.Database | null = null;
  try {
    check = new Database(source, { readonly: true, fileMustExist: true });
    const row = check.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
    const result = row ? String(Object.values(row)[0]) : "no result";
    if (result !== "ok") throw new Error(`integrity check returned ${result}`);
  } catch (error) {
    throw new Error(
      `Backup failed its SQLite check: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    check?.close();
  }

  const config = getConfig();
  const target = path.resolve(options.targetDbPath ?? config.dbPath);
  // Only the live database needs the shared connection closed; a restore test
  // writes into a temporary file beside it.
  if (target === path.resolve(config.dbPath)) closeDb();
  let safetyCopy: string | null = null;
  if (fs.existsSync(target)) {
    safetyCopy = `${target}.pre-restore-${timestamp()}.bak`;
    fs.copyFileSync(target, safetyCopy);
  }
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${target}${suffix}`;
    if (fs.existsSync(sidecar)) fs.rmSync(sidecar, { force: true });
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  return { restored: source, safetyCopy };
}

/**
 * Restore a backup file into a temporary database and read the company table.
 * The live database is never touched. This is the local counterpart of the
 * off-site restore test.
 */
export function verifyBackupFile(file: string): { bytes: number; companies: number } {
  const source = path.resolve(file);
  if (!fs.existsSync(source)) throw new Error(`Backup file not found: ${source}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencompany-backup-verify-"));
  try {
    const restored = path.join(dir, "restored.db");
    restoreBackup(source, { confirm: true, targetDbPath: restored });
    const check = new Database(restored, { readonly: true, fileMustExist: true });
    try {
      const row = check.prepare("SELECT COUNT(*) AS n FROM companies").get() as { n: number };
      return { bytes: fs.statSync(source).size, companies: row.n };
    } finally {
      check.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
