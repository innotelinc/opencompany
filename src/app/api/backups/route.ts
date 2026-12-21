import { NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { fail, ok, readJson, unexpected } from "@/lib/api";
import type { OffsiteBackupResult } from "@/lib/db/offsite";
import {
  BackupActionError,
  backupOverview,
  runLocalBackup,
  startOffsiteBackup,
  verifyNewestLocalBackup,
} from "@/lib/domain/backups";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** How long the off-site action waits before answering 202 and finishing in the background. */
const OFFSITE_WAIT_MS = 20_000;

type OffsiteOutcome =
  | { state: "done"; result: OffsiteBackupResult }
  | { state: "error"; error: unknown }
  | { state: "pending" };

async function waitForOffsite(
  done: Promise<OffsiteBackupResult>,
  ms: number,
): Promise<OffsiteOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<OffsiteOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ state: "pending" }), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      done.then(
        (result): OffsiteOutcome => ({ state: "done", result }),
        (error): OffsiteOutcome => ({ state: "error", error }),
      ),
      pending,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Owner-only backup status: local copies, database size and off-site state. */
export async function GET() {
  try {
    await getSession();
    return ok({ backups: backupOverview() });
  } catch (error) {
    return unexpected(error);
  }
}

/**
 * Owner actions from Administration → Backups:
 *   local   write a local SQLite backup and prune old local copies
 *   verify  restore the newest local backup into a temporary database
 *   offsite run one full off-site cycle (upload, checksum, restore test, prune)
 * The domain functions take the shared backup lock and audit every outcome.
 * The off-site action answers 202 when the cycle is still running after 20
 * seconds, so a large database cannot outlast a proxy timeout.
 */
export async function POST(request: Request) {
  try {
    const session = await getSession();
    const input = { companyId: session.company.id, actorId: session.owner.id };
    const body = await readJson<{ action?: string }>(request);

    if (body.action === "local") {
      const result = await runLocalBackup(input);
      return ok({ action: "local", ...result });
    }

    if (body.action === "verify") {
      return ok({ action: "verify", verified: verifyNewestLocalBackup(input) });
    }

    if (body.action === "offsite") {
      const { done } = startOffsiteBackup(input);
      const outcome = await waitForOffsite(done, OFFSITE_WAIT_MS);
      if (outcome.state === "pending") {
        return NextResponse.json(
          { ok: true, action: "offsite", started: true, pending: true },
          { status: 202 },
        );
      }
      if (outcome.state === "error") throw outcome.error;
      const result = outcome.result;
      return ok({
        action: "offsite",
        started: true,
        key: result.key,
        restoreTest: result.restoreTest,
        removed: result.removed,
        warnings: result.warnings,
      });
    }

    return fail("Unknown backup action. Use local, verify or offsite.");
  } catch (error) {
    if (error instanceof BackupActionError) return fail(error.message, error.status);
    return unexpected(error);
  }
}
