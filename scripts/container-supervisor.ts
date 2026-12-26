/**
 * PID1 container supervisor for the rolling-update web-only standby mode.
 *
 * Today the Docker entrypoint runs web, worker, backup scheduler and AthenIQ
 * scheduler in every container. In a Coolify rolling update the old and new
 * containers overlap for at least the health check (start period plus retries)
 * and the drain time, so two copies would run two workers and two schedulers,
 * which breaks the "one copy" rule in docs/OPERATIONS.md.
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
 * Opt-in: this mode only activates when OPENCOMPANY_STANDBY_MODE is a truthy
 * value. Without it the container starts the web server and the background group
 * together, the same as the current entrypoint.
 *
 * This is one step of the rolling-update plan in docs/ROLLING-UPDATES.md. It does
 * not change the proxy, the port mapping, or the public front.
 */

import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { getDb, nowIso } from "@/lib/db";
import { acquireLease } from "@/lib/domain/repo";
import { addSeconds } from "@/lib/db";

const STANDBY_MODE = Boolean(process.env.OPENCOMPANY_STANDBY_MODE);

const LEASE_NAME = "background_owner";
const LEASE_TTL_SECONDS = 20;
const LEASE_RENEW_SECONDS = 5;

interface Child {
  process: ReturnType<typeof spawn>;
  name: string;
  stop: () => Promise<void>;
  started: boolean;
}

const spawnChild = (
  name: string,
  command: string,
  args: string[],
): Child => {
  const child = spawn(command, args, {
    stdio: ["inherit", "inherit", "inherit"],
    env: { ...process.env },
  });

  let stopped = false;

  const stop = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (stopped) {
        resolve();
        return;
      }
      stopped = true;
      child.once("exit", () => resolve());
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!child.killed) child.kill("SIGKILL");
      }, 10_000).unref();
    });

  return {
    process: child,
    name,
    stop,
    get started() {
      return !stopped && child.exitCode === null;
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

const renewLease = async (): Promise<void> => {
  const owner = leaseIdentity();
  const acquired = acquireLease(LEASE_NAME, owner, LEASE_TTL_SECONDS);
  if (!acquired) {
    throw new Error(
      `lost the ${LEASE_NAME} lease; the background group should stop`,
    );
  }
};

const waitForLease = async (): Promise<void> => {
  while (!tryAcquireLease()) {
    await sleep(2_000);
  }
};

const log = (message: string, ...args: unknown[]): void => {
  console.log(`[container-supervisor] ${message}`, ...args);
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
  return spawnChild(
    "web",
    "npm",
    ["start"],
  );
};

const startBackground = async (): Promise<Child[]> => {
  const children: Child[] = [];

  for (const command of backgroundCommands()) {
    log("starting background %s", command.name);
    const child = spawnChild(command.name, command.command, command.args);
    children.push(child);
  }

  return children;
};

const stopChild = async (child: Child): Promise<void> => {
  if (!child.started) {
    return;
  }
  log("stopping %s", child.name);
  await child.stop();
  log("%s stopped", child.name);
};

const stopBackground = async (children: Child[]): Promise<void> => {
  for (const child of children) {
    await stopChild(child);
  }
};

const releaseLease = async (): Promise<void> => {
  const db = getDb();
  const row = db
    .prepare("SELECT owner FROM leases WHERE name = ?")
    .get(LEASE_NAME) as { owner: string } | undefined;

  if (!row || row.owner !== leaseIdentity()) {
    return;
  }

  db.prepare(
    `UPDATE leases SET owner = NULL, expires_at = ?, updated_at = ? WHERE name = ?`,
  ).run(nowIso(), nowIso(), LEASE_NAME);

  log("released the %s lease", LEASE_NAME);
};

const renewLoop = async (): Promise<void> => {
  while (true) {
    await sleep(LEASE_RENEW_SECONDS * 1000);
    await renewLease();
  }
};

const exitGracefully = async (
  web: Child,
  background: Child[],
  heldLease: boolean,
): Promise<never> => {
  log("received stop signal");

  if (heldLease) {
    await stopBackground(background);
    await releaseLease();
  }

  await stopChild(web);

  log("container supervisor exiting");
  process.exit(0);
};

const run = async (): Promise<void> => {
  if (!STANDBY_MODE) {
    log("standby mode is off; starting the web server and the background group together");
    const web = startWeb();
    const background = await startBackground();
    await new Promise<void>((resolve) => {
      const handler = async (): Promise<void> => {
        for (const signal of ["SIGTERM", "SIGINT"]) {
          process.removeListener(signal, handler);
        }
        await stopChild(web);
        await stopBackground(background);
        resolve();
      };

      for (const signal of ["SIGTERM", "SIGINT"]) {
        process.on(signal, handler);
      }
    });
    return;
  }

  log("standby mode is on; web starts now, background follows the %s lease", LEASE_NAME);

  const web = startWeb();
  log("web server started; waiting for the %s lease", LEASE_NAME);

  await waitForLease();
  log("acquired the %s lease; starting the background group", LEASE_NAME);

  const background = await startBackground();

  const heldLease = true;
  const stop = async (): Promise<void> => {
    await exitGracefully(web, background, heldLease);
  };

  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, stop);
  }

  const renew = async (): Promise<void> => {
    try {
      await renewLoop();
    } catch (error) {
      log("lease renewal failed: %s", error instanceof Error ? error.message : String(error));
      await stop();
    }
  };

  await renew();
};

run().catch((error) => {
  console.error("[container-supervisor] unhandled error:", error);
  process.exit(1);
});
