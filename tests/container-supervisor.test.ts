import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import test from "node:test";

const ROOT = process.cwd();

function read(rel: string): string {
  return fs
    .readFileSync(path.join(ROOT, rel), "utf8")
    .replace(/\r\n/g, "\n");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const HEALTHCHECK_SCRIPT = path.join(ROOT, "deploy", "healthcheck.mjs");

interface AppProcess {
  port: number;
  stop(): Promise<void>;
}

async function appProcess(): Promise<AppProcess> {
  const server = http.createServer((request, response) => {
    if (request.url === "/api/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ok: true,
          time: new Date().toISOString(),
          company: "test-studio",
          authenticated: false,
          backend: "deterministic",
          liveModel: false,
          worker: { alive: false, lastHeartbeatAt: null },
          approvals: { links: false, email: false },
          backups: { offsiteConfigured: false, configError: null },
          provider: null,
        }),
      );
      return;
    }

    response.writeHead(404);
    response.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;

  return {
    port,
    stop() {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

async function runHealthcheck(
  env: Record<string, string>,
  timeoutMs = 8000,
): Promise<{ exitCode: number | null; output: string }> {
  const child = spawn(process.execPath, [HEALTHCHECK_SCRIPT], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
  });

  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];

  child.stdout?.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
  child.stderr?.on("data", (chunk) => stderr.push(Buffer.from(chunk)));

  let exitCode: number | null = null;
  const deadline = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  deadline.unref();

  await new Promise<void>((resolve) => {
    child.on("exit", (code) => {
      clearTimeout(deadline);
      exitCode = code;
      resolve();
    });
  });

  child.kill();
  return {
    exitCode,
    output: Buffer.concat([...stdout, ...stderr]).toString("utf8"),
  };
}

test("the healthcheck script exits 0 when the application answers /api/health with ok: true", async () => {
  const app = await appProcess();
  try {
    const result = await runHealthcheck({
      HEALTHCHECK_PORT: String(app.port),
      HEALTHCHECK_TIMEOUT_MS: "3000",
    });

    assert.equal(result.exitCode, 0);
  } finally {
    await app.stop();
  }
});

test("the healthcheck script exits 1 when /api/health does not return 200", async () => {
  const server = http.createServer((request, response) => {
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;

  try {
    const result = await runHealthcheck({
      HEALTHCHECK_PORT: String(port),
      HEALTHCHECK_TIMEOUT_MS: "3000",
    });

    assert.equal(result.exitCode, 1);
    assert.match(result.output, /returned 500/);
  } finally {
    server.close();
  }
});

test("the healthcheck script exits 1 when /api/health ok is not true", async () => {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: false }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;

  try {
    const result = await runHealthcheck({
      HEALTHCHECK_PORT: String(port),
      HEALTHCHECK_TIMEOUT_MS: "3000",
    });

    assert.equal(result.exitCode, 1);
    assert.match(result.output, /ok is not true/);
  } finally {
    server.close();
  }
});

test("the healthcheck script exits 1 when /api/health does not return JSON", async () => {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("not json");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;

  try {
    const result = await runHealthcheck({
      HEALTHCHECK_PORT: String(port),
      HEALTHCHECK_TIMEOUT_MS: "3000",
    });

    assert.equal(result.exitCode, 1);
    assert.match(result.output, /did not return JSON/);
  } finally {
    server.close();
  }
});

test("the healthcheck script exits 1 when /api/health does not answer in time", async () => {
  const server = http.createServer((request, response) => {
    // Do not answer; the script's own timeout should clean up.
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;

  try {
    const result = await runHealthcheck({
      HEALTHCHECK_PORT: String(port),
      HEALTHCHECK_TIMEOUT_MS: "400",
    });

    assert.equal(result.exitCode, 1);
    assert.match(result.output, /timed out|could not reach/);
  } finally {
    server.close();
  }
});

test("the healthcheck script honors a custom timeout", async () => {
  const server = http.createServer((request, response) => {
    // Do not answer.
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;

  try {
    const started = Date.now();
    const result = await runHealthcheck({
      HEALTHCHECK_PORT: String(port),
      HEALTHCHECK_TIMEOUT_MS: "250",
    });
    const elapsed = Date.now() - started;

    assert.equal(result.exitCode, 1);
    assert.ok(elapsed >= 200, `gave up too early (${elapsed}ms)`);
    assert.ok(elapsed < 1500, `did not give up near its timeout (${elapsed}ms)`);
  } finally {
    server.close();
  }
});

test("the healthcheck script is a standalone file the image can bundle", () => {
  const source = read("deploy/healthcheck.mjs");

  assert.match(source, /process\.exit\(0\)/);
  assert.match(source, /process\.exit\(1\)/);
  assert.match(source, / HEALTHCHECK_PORT /);
  assert.match(source, / HEALTHCHECK_TIMEOUT_MS /);
  assert.match(source, /^import http from "node:http";/m);
});

test("the container supervisor reads the standby flag from the environment", () => {
  const source = read("scripts/container-supervisor.ts");

  assert.match(source, /OPENCOMPANY_STANDBY_MODE/);
  assert.match(source, /STANDBY_MODE/);
});

test("the container supervisor uses the existing leases table for the background lease", () => {
  const source = read("scripts/container-supervisor.ts");

  assert.match(source, /background_owner/);
  assert.match(source, /acquireLease/);
});

test("the container supervisor renews the background lease and releases it on stop", () => {
  const source = read("scripts/container-supervisor.ts");

  assert.match(source, /LEASE_RENEW_SECONDS/);
  assert.match(source, /releaseLease/);
  assert.ok(
    source.includes(
      `UPDATE leases SET expires_at = ?, updated_at = ? WHERE name = ? AND owner = ?`,
    ),
    "the supervisor must expire its own background lease row on release (leases.owner is NOT NULL)",
  );
  assert.doesNotMatch(
    source,
    /SET owner = NULL/,
    "leases.owner is NOT NULL; release must not try to clear the owner",
  );
});

test("the entrypoint runs the supervisor directly under node so SIGTERM reaches it", () => {
  const entrypoint = read("deploy/docker-entrypoint.sh");

  assert.match(entrypoint, /exec node --import tsx scripts\/container-supervisor\.ts/);
  assert.doesNotMatch(entrypoint, /exec npx tsx scripts\/container-supervisor\.ts/);
});

test("the container supervisor starts web first and only starts the background group after it holds the lease in standby mode", () => {
  const source = read("scripts/container-supervisor.ts");

  assert.match(source, /startWeb/);
  assert.match(source, /waitForLease/);
  assert.match(source, /await startBackground/);
});

test("the container supervisor does not gate web startup on the lease", () => {
  const source = read("scripts/container-supervisor.ts");

  const webThenLease = /const web = startWeb\(\);[\s\S]*?waitForLease/;
  assert.match(source, webThenLease);
});

test("the container supervisor keeps the background group out when standby mode is off", () => {
  const source = read("scripts/container-supervisor.ts");

  // The non-standby path starts both groups together. The standby-only lease
  // path begins after `await waitForLease()` in standby mode, so it must not
  // appear on the path from the "off" log through the first `await startBackground()`.
  const nonStandbyBlock = source.match(
    /standby mode is off; starting the web server and the background group together[\s\S]*?await startBackground[\s\S]*?\};[\s\S]*?return;/,
  );

  assert.ok(nonStandbyBlock, "the non-standby path must be present");
  if (!nonStandbyBlock) {
    throw new Error("the non-standby path must be present");
  }
  assert.doesNotMatch(nonStandbyBlock[0], /await waitForLease/);
});

test("the container supervisor treats worker, backup scheduler and AthenIQ scheduler as the background group", () => {
  const source = read("scripts/container-supervisor.ts");

  assert.match(source, /name: "worker"/);
  assert.match(source, /name: "backup-scheduler"/);
  assert.match(source, /name: "atheniq-scheduler"/);
});

test("the container supervisor respects the existing opt-in env var for off-site backups when building the background group", () => {
  const source = read("scripts/container-supervisor.ts");

  assert.match(source, /OPENCOMPANY_BACKUP_S3_ENDPOINT/);
  assert.match(source, /OPENCOMPANY_BACKUP_S3_BUCKET/);
  assert.match(source, /OPENCOMPANY_STANDBY_MODE/);
});

test("the container supervisor uses a PID1-like identity for the lease owner", () => {
  const source = read("scripts/container-supervisor.ts");

  assert.match(source, /leaseIdentity/);
  assert.match(source, /process\.pid/);
});

test("the container supervisor inherits the application's existing healthcheck port convention", () => {
  const source = read("scripts/container-supervisor.ts");

  assert.doesNotMatch(source, /HEALTHCHECK_PORT/);
});
