import fs from "node:fs";
import { getConfig } from "@/lib/config";
import {
  backupDir,
  createBackup,
  listBackups,
  pruneBackups,
  verifyBackupFile,
  type BackupInfo,
} from "@/lib/db/backup";
import {
  OffsiteConfigError,
  OffsiteCycleInProgressError,
  OffsiteTransportError,
  acquireOffsiteLock,
  getOffsiteConfig,
  readOffsiteState,
  startOffsiteBackupCycle,
  type OffsiteBackupResult,
  type OffsiteBackupState,
} from "@/lib/db/offsite";
import { recordActivity } from "@/lib/domain/repo";

export interface OffsiteOverview {
  configured: boolean;
  configError: string | null;
  endpoint: string | null;
  bucket: string | null;
  prefix: string | null;
  keep: number | null;
  scheduleHours: number | null;
  retryMinutes: number | null;
  timeoutMs: number | null;
  state: OffsiteBackupState;
}

export interface BackupOverview {
  localDir: string;
  localBackups: BackupInfo[];
  localKeep: number;
  databaseBytes: number;
  walBytes: number;
  offsite: OffsiteOverview;
}

/** An expected refusal from a backup action, with the HTTP status to answer. */
export class BackupActionError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "BackupActionError";
    this.status = status;
  }
}

interface BackupActor {
  companyId: string;
  actorId: string;
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function audit(
  input: BackupActor & { type: string; summary: string; payload: Record<string, unknown> },
): void {
  try {
    recordActivity({
      companyId: input.companyId,
      actorType: "human",
      actorId: input.actorId,
      type: input.type,
      summary: input.summary,
      payload: input.payload,
    });
  } catch (error) {
    // The audit trail matters, but a failed insert must not hide the result of
    // a backup that already finished.
    console.error("[opencompany:backups] audit write failed:", error);
  }
}

/**
 * Owner-facing backup status. It reads the local backup folder and the
 * off-site state file; credentials never leave the server config and are not
 * part of this shape.
 */
export function backupOverview(): BackupOverview {
  const config = getConfig();
  const state = readOffsiteState();
  let offsiteConfig = null;
  let configError: string | null = null;
  try {
    offsiteConfig = getOffsiteConfig();
  } catch (error) {
    configError = messageOf(error);
  }
  return {
    localDir: backupDir(),
    localBackups: listBackups(),
    localKeep: config.backup.keep,
    databaseBytes: fileSize(config.dbPath),
    walBytes: fileSize(`${config.dbPath}-wal`),
    offsite: {
      configured: offsiteConfig !== null,
      configError,
      endpoint: offsiteConfig?.endpoint ?? null,
      bucket: offsiteConfig?.bucket ?? null,
      prefix: offsiteConfig?.prefix ?? null,
      keep: offsiteConfig?.keep ?? null,
      scheduleHours: offsiteConfig?.scheduleHours ?? null,
      retryMinutes: offsiteConfig?.retryMinutes ?? null,
      timeoutMs: offsiteConfig?.timeoutMs ?? null,
      state,
    },
  };
}

/**
 * Compact backup health for the health route: whether off-site backups are
 * configured, a setup error when they are not, and the newest success, error
 * and warning. It carries no credentials or bucket names.
 */
export function backupHealth(): {
  offsiteConfigured: boolean;
  configError: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastWarning: string | null;
} {
  const state = readOffsiteState();
  let offsiteConfigured = false;
  let configError: string | null = null;
  try {
    offsiteConfigured = getOffsiteConfig() !== null;
  } catch (error) {
    configError = messageOf(error);
  }
  return {
    offsiteConfigured,
    configError,
    lastSuccessAt: state.lastSuccessAt ?? null,
    lastError: state.lastError ?? null,
    lastWarning: state.lastWarning ?? null,
  };
}

/**
 * Take the shared backup lock for a local action. A cycle already in progress
 * is an expected 409, not a failure of this action. The lock is the same file
 * the off-site scheduler uses, so a manual action cannot prune a backup that a
 * cycle is still uploading or verifying.
 */
function takeLock(input: BackupActor, action: string, label: string): () => void {
  try {
    return acquireOffsiteLock();
  } catch (error) {
    if (error instanceof OffsiteCycleInProgressError) {
      audit({
        ...input,
        type: "backup.failed",
        summary: `${label} skipped: ${error.message}`,
        payload: { action, error: error.message },
      });
      throw new BackupActionError(error.message, 409);
    }
    throw error;
  }
}

/** Write a local backup, prune old copies and audit the result. */
export async function runLocalBackup(input: BackupActor): Promise<{
  backup: { name: string; bytes: number; createdAt: string };
  removed: string[];
}> {
  const release = takeLock(input, "local", "Local backup");
  try {
    const backup = await createBackup();
    const removed = pruneBackups(getConfig().backup.keep);
    audit({
      ...input,
      type: "backup.created",
      summary: `Local database backup created: ${backup.name} (${backup.bytes} bytes).`,
      payload: { action: "local", name: backup.name, bytes: backup.bytes, removed: removed.length },
    });
    return {
      backup: { name: backup.name, bytes: backup.bytes, createdAt: backup.createdAt },
      removed,
    };
  } catch (error) {
    const message = messageOf(error);
    audit({
      ...input,
      type: "backup.failed",
      summary: `Local backup failed: ${message}`,
      payload: { action: "local", error: message },
    });
    throw error;
  } finally {
    release();
  }
}

/** Restore the newest local backup into a temporary database and audit it. */
export function verifyNewestLocalBackup(input: BackupActor): {
  name: string;
  bytes: number;
  companies: number;
} {
  const release = takeLock(input, "verify", "Backup verification");
  try {
    const newest = listBackups()[0];
    if (!newest) {
      throw new BackupActionError("No local backup exists yet. Run a local backup first.", 404);
    }
    const verified = verifyBackupFile(newest.path);
    audit({
      ...input,
      type: "backup.verified",
      summary: `Restore test passed for ${newest.name}: ${verified.companies} company row(s).`,
      payload: {
        action: "verify",
        name: newest.name,
        bytes: verified.bytes,
        companies: verified.companies,
      },
    });
    return { name: newest.name, ...verified };
  } catch (error) {
    const message = messageOf(error);
    audit({
      ...input,
      type: "backup.failed",
      summary: `Backup verification failed: ${message}`,
      payload: { action: "verify", error: message },
    });
    throw error;
  } finally {
    release();
  }
}

/**
 * Start one off-site cycle in the background and audit its outcome. The lock
 * is taken before this returns, so a busy cycle is an immediate 409; a setup
 * problem is also 409, and a bucket failure becomes 502. The returned promise
 * settles when the cycle finishes.
 */
export function startOffsiteBackup(input: BackupActor): { done: Promise<OffsiteBackupResult> } {
  let started: { done: Promise<OffsiteBackupResult> };
  try {
    started = startOffsiteBackupCycle();
  } catch (error) {
    const message = messageOf(error);
    audit({
      ...input,
      type: "backup.failed",
      summary: `Off-site backup refused: ${message}`,
      payload: { action: "offsite", error: message },
    });
    if (error instanceof OffsiteCycleInProgressError || error instanceof OffsiteConfigError) {
      throw new BackupActionError(message, 409);
    }
    throw error;
  }
  const done = started.done.then(
    (result) => {
      audit({
        ...input,
        type: "backup.offsite",
        summary: `Off-site backup completed: ${result.key}; restore test passed (${result.restoreTest.companies} company row(s)).`,
        payload: {
          action: "offsite",
          key: result.key,
          bytes: result.restoreTest.bytes,
          companies: result.restoreTest.companies,
          removed: result.removed.length,
          warnings: result.warnings,
        },
      });
      return result;
    },
    (error) => {
      const message = messageOf(error);
      audit({
        ...input,
        type: "backup.failed",
        summary: `Off-site backup failed: ${message}`,
        payload: { action: "offsite", error: message },
      });
      if (error instanceof OffsiteTransportError) throw new BackupActionError(message, 502);
      throw error;
    },
  );
  // Quiet handler so a cycle that outlives the HTTP request cannot become an
  // unhandled rejection; awaiting callers still receive the rejection.
  done.catch(() => undefined);
  return { done };
}
