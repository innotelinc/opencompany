import { closeDb, getDb, nowIso } from "@/lib/db";
import { getConfig } from "@/lib/config";
import { listCompanies } from "@/lib/domain/repo";
import { workerTick } from "@/lib/engine/orchestrator";
import { ensureOpenMausRoot } from "@/lib/integrations/openmaus/controller";
import { ensureAthenIQStaffBots } from "@/lib/integrations/atheniq/staff";
import { syncOpenMausBotModels } from "@/lib/integrations/openmaus/models";
import { escalatePendingApprovals } from "@/lib/domain/approvals";
import { processDeckCompanyTick } from "@/lib/engine/deck-runner";

/**
 * Durable background worker. Runs outside the browser and outside Next.js:
 * closing the app does not stop authorized work. Leases in SQLite make a
 * crashed worker's work recoverable without re-running its side effects.
 */

const workerId = `worker-${process.pid}-${Date.now().toString(36)}`;
const once = process.argv.includes("--once");
let stopping = false;

function heartbeat() {
  const db = getDb();
  const now = nowIso();
  const expires = new Date(Date.now() + 60_000).toISOString();
  db.prepare(
    `INSERT INTO leases (name, owner, expires_at, updated_at) VALUES ('worker', ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
  ).run(workerId, expires, now);
}

function log(message: string) {
  console.log(`[worker ${new Date().toISOString()}] ${message}`);
}

async function tickOnce(): Promise<boolean> {
  const companies = listCompanies();
  let didWork = false;
  for (const company of companies) {
    if (stopping) break;
    try {
      const result = await workerTick(company.id, workerId);
      const interesting =
        result.dispatched.length ||
        result.recovered ||
        result.external.length ||
        result.reports.length ||
        result.blocked.length;
      if (interesting) {
        log(
          JSON.stringify({
            company: company.slug,
            recovered: result.recovered,
            dispatched: result.dispatched.length,
            completed: result.completed.length,
            blocked: result.blocked.length,
            external: result.external,
            reports: result.reports.length,
          }),
        );
      }
      // The worker is the durable channel: it runs whether or not a tab is open,
      // so it is where a decision the owner has not seen becomes an email.
      const escalation = await escalatePendingApprovals(company.id);
      if (escalation.sent > 0) log(`emailed ${escalation.sent} approval request(s) for ${company.slug}`);

      // The command deck continues in the background whether or not a browser is open.
      try {
        if (await processDeckCompanyTick(company.id)) didWork = true;
      } catch (error) {
        log(`deck tick failed for ${company.slug}: ${error instanceof Error ? error.message : String(error)}`);
      }

      didWork = didWork || Boolean(result.dispatched.length);
    } catch (error) {
      log(`tick failed for ${company.slug}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    }
  }
  return didWork;
}

async function main() {
  heartbeat();
  getDb();
  log(
    `started ${workerId} (poll ${getConfig().limits.workerPollMs}ms, backend ${getConfig().agentBackend}, ` +
      `model ${getConfig().model}, fallbacks ${getConfig().modelFallbacks.join(", ") || "none"})`,
  );

  // Keep the lease fresh from the start: the startup syncs below and a tick can
  // each take minutes, and the health check reads a worker with a heartbeat older
  // than 20s as offline. A timer (not the loop) keeps the heartbeat alive during
  // that work.
  const beat = setInterval(() => {
    try {
      heartbeat();
    } catch (error) {
      log(`heartbeat failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, 5_000);

  // Idempotent: on every worker start, keep the OpenMaus root controller grant in
  // place (root authority, host control, full standing approval, auto plans).
  if (getConfig().integrations.openmaus.rootEnabled) {
    for (const company of listCompanies()) {
      try {
        const root = ensureOpenMausRoot(company.id);
        if (root.changed) log(`OpenMaus root controller ready for ${company.slug} (${root.employeeId})`);
      } catch (error) {
        log(`could not prepare the OpenMaus root controller for ${company.slug}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // Idempotent: ensure the AthenIQ Institute staff roster and link each office
  // to its OpenMausBot bot before the model sync so new bots get a live model.
  if (getConfig().integrations.atheniq.staffEnabled) {
    for (const company of listCompanies()) {
      try {
        const staff = await ensureAthenIQStaffBots(company.id);
        if (staff.changed || staff.bots.linked.length || staff.bots.errors.length) {
          log(
            `AthenIQ staff ready for ${company.slug}: ${staff.staff.length} office(s), ` +
              `${staff.bots.linked.length} bot(s) linked` +
              (staff.bots.errors.length ? `, ${staff.bots.errors.length} link error(s): ${staff.bots.errors.join("; ")}` : ""),
          );
        }
      } catch (error) {
        log(`could not prepare AthenIQ staff for ${company.slug}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // Keep OpenMausBot's bots on the best live gateway model. This repairs bots
  // pinned to retired routes such as auto/best-free without a manual step.
  if (getConfig().integrations.openmaus.baseUrl) {
    try {
      const sync = await syncOpenMausBotModels();
      if (sync.updated.length) {
        log(`OpenMausBot models updated: ${sync.updated.map((entry) => `${entry.name} ${entry.from} -> ${entry.to}`).join(", ")}`);
      } else if (!sync.ok) {
        log(`OpenMausBot model sync skipped: ${sync.error ?? "no live model answered"}`);
      }
    } catch (error) {
      log(`OpenMausBot model sync failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (once) {
    clearInterval(beat);
    await tickOnce();
    closeDb();
    return;
  }

  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    clearInterval(beat);
    log(`${signal} received; finishing the current tick and exiting.`);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  while (!stopping) {
    try {
      await tickOnce();
    } catch (error) {
      // A transient database error must not kill the worker; log it and retry
      // on the next poll. The container supervisor also restarts a dead worker.
      log(`tick loop error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    }
    if (stopping) break;
    await new Promise((resolve) => setTimeout(resolve, getConfig().limits.workerPollMs));
  }
  clearInterval(beat);
  closeDb();
  log("stopped.");
}

main().catch((error) => {
  console.error(error);
  // The heartbeat timer is already running by now. Exit the process so the
  // container supervisor restarts the worker instead of leaving a live timer
  // behind a worker that never ticks again.
  process.exit(1);
});
