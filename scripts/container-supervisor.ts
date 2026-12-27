/**
 * PID1 container supervisor for the rolling-update web-only standby mode.
 *
 * Without standby mode the Docker entrypoint runs web, worker, backup scheduler
 * and AthenIQ scheduler in every container. In a Coolify rolling update the old
 * and new containers overlap for at least the health check (start period plus
 * retries) and the drain time, so two copies would run two workers and two
 * schedulers, which breaks the "one copy" rule in docs/OPERATIONS.md.
 *
 * This script splits the container start into two groups:
 *   - Always: web server (npm start, one publish through prestart).
 *   - Background, optional: worker, backup scheduler, AthenIQ scheduler.
 *
 * A single-row lease in the existing `leases` table (name `background_owner`)
 * decides which container, if any, starts the background group. The active owner
 * holds the lease and renews it every 5 seconds. A new container starts web
 * first, then asks for the lease. While the old container holds it, the new one
 * retries every few seconds. When the old container gets SIGTERM it stops the
 * background group, releases the lease and exits. If the old container dies
 * abruptly, the lease expires within about 20 seconds and the new container then
 * starts the background group. Web keeps serving in the meantime either way.
 *
 * Today a single container takes the lease immediately.
 *
 * Opt-in: this mode only activates when OPENCOMPANY_STANDBY_MODE is set to 1
 * (or true/yes/on). Without it the container starts the web server and the
 * background group together, the same as the original entrypoint.
 *
 * This is one step of the rolling-update plan in docs/ROLLING-UPDATES.md.
 */

import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { getDb, nowIso } from "@/lib/db";
import { acquireLease } from "@/lib/domain/repo";

const STANDBY_MODE = /^(1|true|yes|on)$/i.test((process.env.OPENCOMPANY_STANDBY_MODE ?? "").trim());

const LEASE_NAME = "background_owner";
const LEASE_TTL_SECONDS = 20;
const LEASE_RENEW_SECONDS = 5;
const RESTART_DELAY_MS = 10_000;
const STOP_TIMEOUT_MS = 10_000;

type ExitListener = (code: number | null, signal: string | null) => void;

interface Child {
  readonly name: string;
  readonly started: boolean;
  stop: () => Promise<void>;
  onExit: (listener: ExitListener) => void;
}

const log = (message: string, ...args: unknown[]): void => {
  console.log(`[container-supervisor] ${message}`, ...args);
};

const spawnChild = (
  name: string,
  command: string,
  args: string[],
  options: { restart?: boolean; onExit?: ExitListener } = {},
): Child => {
  let child: ReturnType<typeof spawn> | null = null;
  let stopped = false;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let exitListener: ExitListener | null = options.onExit ?? null;
  let stopResolve: (() => void) | null = null;

  const start = (): void => {
    const proc = spawn(command, args, {
      stdio: ["inherit", "inherit", "inherit"],
      env: { ...process.env },
    });
    child = proc;

    proc.on("error", (error) => {
      console.error(`[container-supervisor] ${name} error: ${error.message}`);
    });

    proc.once("exit", (code, signal) => {
      if (child === proc) child = null;
      if (stopped) {
        stopResolve?.();
        stopResolve = null;
        return;
      }
      if (exitListener) exitListener(code, signal);
      if (options.restart) {
        log(
          "%s exited (code %s, signal %s); restarting in %ds",
          name,
          code ?? "-",
          signal ?? "-",
          RESTART_DELAY_MS / 1000,
        );
        restartTimer = setTimeout(() => {
          restartTimer = null;
          if (!stopped) start();
        }, RESTART_DELAY_MS);
      }
    });
  };

  start();

  const stop = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (stopped) {
        resolve();
        return;
      }
      stopped = true;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
        resolve();
        return;
      }
      if (!child || child.exitCode !== null) {
        resolve();
        return;
      }
      const proc = child;
      stopResolve = resolve;
      proc.kill("SIGTERM");
      const force = setTimeout(() => {
        if (proc.exitCode === null) proc.kill("SIGKILL");
      }, STOP_TIMEOUT_MS);
      force.unref();
      proc.once("exit", () => clearTimeout(force));
    });

  return {
    name,
    get started() {
      return !stopped && child !== null && child.exitCode === null;
    },
    stop,
    onExit(listener: ExitListener) {
      exitListener = listener;
    },
  };
};

const leaseIdentity = (): string => {
  const instance = process.env.HOSTNAME ?? process.env.NODE_UNIQUE_ID ?? "unknown";
  const pid = process.pid;
  return `${instance}:${pid}`;
};

const tryAcquireLease = (): boolean => {
  const owner = leaseIdentity();
  return acquireLease(LEASE_NAME, owner, LEASE_TTL_SECONDS);
};

const renewLease = (): void => {
  const owner = leaseIdentity();
  const acquired = acquireLease(LEASE_NAME, owner, LEASE_TTL_SECONDS);
  if (!acquired) {
    throw new Error(`lost the ${LEASE_NAME} lease; the background group should stop`);
  }
};

const backgroundCommands = (): Array<{ name: string; command: string; args: string[] }> => {
  const commands: Array<{ name: string; command: string; args: string[] }> = [];

  commands.push({
    name: "worker",
    command: "npm",
    args: ["run", "worker"],
  });

  if (
    process.env.OPENCOMPANY_BACKUP_S3_ENDPOINT ||
    process.env.OPENCOMPANY_BACKUP_S3_BUCKET
  ) {
    commands.push({
      name: "backup-scheduler",
      command: "npx",
      args: ["tsx", "scripts/backup-scheduler.ts"],
    });
  }

  if (process.env.ATHENIQ_SCHEDULE_INTERVAL_MS) {
    commands.push({
      name: "atheniq-scheduler",
      command: "node",
      args: ["scripts/atheniq-staff-scheduler.mjs"],
    });
  }

  return commands;
};

const startWeb = (): Child => {
  return spawnChild("web", "npm", ["start"]);
};

const startBackground = async (): Promise<Child[]> => {
  const children: Child[] = [];

  for (const command of backgroundCommands()) {
    log("starting background %s", command.name);
    const child = spawnChild(command.name, command.command, command.args, { restart: true });
    children.push(child);
  }

  return children;
};

const stopChild = async (child: Child): Promise<void> => {
  if (!child.started) {
    // Still call stop() so a pending restart timer is cancelled.
    await child.stop();
    return;
  }
  log("stopping %s", child.name);
  await child.stop();
  log("%s stopped", child.name);
};

const stopBackground = async (children: Child[]): Promise<void> => {
  await Promise.all(children.map((child) => stopChild(child)));
};

// leases.owner is NOT NULL, so release by expiring the row. acquireLease takes an
// expired row at once, whichever owner it names.
const RELEASED_EXPIRES_AT = "1970-01-01T00:00:00.000Z";

const releaseLease = (): void => {
  const db = getDb();
  const result = db
    .prepare(
      `UPDATE leases SET expires_at = ?, updated_at = ? WHERE name = ? AND owner = ?`,
    )
    .run(RELEASED_EXPIRES_AT, nowIso(), LEASE_NAME, leaseIdentity());

  if (result.changes === 1) {
    log("released the %s lease", LEASE_NAME);
  } else {
    log("did not release the %s lease; it is not owned by this container", LEASE_NAME);
  }
};

const waitForLease = async (isStopping: () => boolean): Promise<boolean> => {
  while (!tryAcquireLease()) {
    if (isStopping()) return false;
    await sleep(2_000);
  }
  return true;
};

const run = async (): Promise<void> => {
  if (!STANDBY_MODE) {
    log("standby mode is off; starting the web server and the background group together");
    const web = startWeb();
    const background = await startBackground();
    let exiting = false;
    const stopAll = async (exitCode: number): Promise<void> => {
      if (exiting) return;
      exiting = true;
      await stopChild(web);
      await stopBackground(background);
      log("container supervisor exiting");
      process.exit(exitCode);
    };
    web.onExit((code, signal) => {
      console.error(
        `[container-supervisor] web exited (code ${code ?? "-"}, signal ${signal ?? "-"}); stopping`,
      );
      void stopAll(1);
    });
    await new Promise<void>((resolve) => {
      const handler = (): void => {
        for (const signal of ["SIGTERM", "SIGINT"]) {
          process.removeListener(signal, handler);
        }
        resolve();
      };

      for (const signal of ["SIGTERM", "SIGINT"]) {
        process.on(signal, handler);
      }
    });
    await stopAll(0);
    return;
  }

  log("standby mode is on; web starts now, background follows the %s lease", LEASE_NAME);

  const web = startWeb();
  log("web server started; waiting for the %s lease", LEASE_NAME);

  let stopping = false;
  let heldLease = false;
  let background: Child[] = [];
  let exiting = false;

  const shutdown = async (exitCode: number): Promise<void> => {
    if (exiting) return;
    exiting = true;
    const describe = (error: unknown): string =>
      error instanceof Error ? error.message : String(error);
    try {
      if (heldLease) {
        try {
          await stopBackground(background);
        } catch (error) {
          log("failed to stop the background group: %s", describe(error));
        }
        try {
          releaseLease();
        } catch (error) {
          log("failed to release the %s lease: %s", LEASE_NAME, describe(error));
        }
        heldLease = false;
      }
      try {
        await stopChild(web);
      } catch (error) {
        log("failed to stop web: %s", describe(error));
      }
    } finally {
      log("container supervisor exiting");
      process.exit(exitCode);
    }
  };

  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      stopping = true;
      void shutdown(0);
    });
  }

  web.onExit((code, signal) => {
    if (stopping) return;
    console.error(
      `[container-supervisor] web exited (code ${code ?? "-"}, signal ${signal ?? "-"}); stopping`,
    );
    stopping = true;
    void shutdown(1);
  });

  if (!(await waitForLease(() => stopping))) return;
  log("acquired the %s lease; starting the background group", LEASE_NAME);
  heldLease = true;
  background = await startBackground();

  const renew = async (): Promise<void> => {
    try {
      while (!stopping) {
        await sleep(LEASE_RENEW_SECONDS * 1000);
        if (stopping) break;
        renewLease();
      }
    } catch (error) {
      log("lease renewal failed: %s", error instanceof Error ? error.message : String(error));
      stopping = true;
      await shutdown(1);
    }
  };

  await renew();
};

run().catch((error) => {
  console.error("[container-supervisor] unhandled error:", error);
  process.exit(1);
});
