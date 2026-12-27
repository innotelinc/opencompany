import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_RUN_TIMEOUT_MS,
  DEFAULT_START_TIMEOUT_MS,
  createControlClient,
  isHealthPreflightError,
  pollUntil,
  preflight,
  runAtheniqCycle,
  runAtheniqCycleWithHealthRetry,
  runAtheniqSmoke,
  waitForFreshOperation,
} from "../scripts/atheniq-live-lib.mjs";

// The shared AthenIQ lib is plain .mjs; its inferred types are loose, so the
// tests compare plain records where a union would block narrowing.
type Rec = Record<string, any>;
type Reply = { status?: number; json?: unknown; text?: string };
type Handler = (input: Rec) => Reply | Promise<Reply>;

const PREFERRED = "AthenIQ: admissions decisions sweep";
const FALLBACK = "AthenIQ: enrollment and records sweep";
const HEALTH_OK = { ok: true, backend: "openmaus", liveModel: true, worker: { alive: true } };
const LIVE_MODEL = { instanceId: "openaiCompat", model: "auto/pro-coding" };

const json = (value: unknown, status = 200): Reply => ({ status, json: value });

/** Clock whose time only moves when the code under test sleeps. */
function fakeClock(start = 0) {
  let current = start;
  return {
    now: () => current,
    sleep: async (ms: number) => {
      current += ms;
    },
  };
}
type Clock = ReturnType<typeof fakeClock>;

interface MockState {
  now: () => number;
  routines: Rec[];
  extraTasks: Rec[];
  bots: Rec[];
  activity: Rec | null;
  taskCreatedAfterMs: number;
  taskCompletesAfterMs: number;
  runAt: number | null;
  runRoutineId: string | null;
  runRequests: string[];
}

interface MockApp {
  url: string;
  state: MockState;
  handlers: Record<string, Handler>;
  requests: string[];
  close: () => Promise<void>;
}

function operationEvent(): Rec {
  return {
    id: "act_1",
    type: "atheniq.operation",
    taskId: "task_1",
    createdAt: "2026-12-24T00:00:00.000Z",
    summary: "AthenIQ operation for admissions decisions sweep verified against the live institute snapshot.",
    payload: {
      report: "Admissions decisions were reviewed against the live institute snapshot and every check passed.",
      at: "2026-12-24T00:00:00.000Z",
      summary: { courses: 12, programs: 3 },
    },
  };
}

/** The task the fake worker creates after routines.run_now, once it is due. */
function lifecycleTasks(state: MockState): Rec[] {
  if (state.runAt === null) return [];
  const created = state.runAt + state.taskCreatedAfterMs;
  if (state.now() < created) return [];
  const routine = state.routines.find((candidate) => candidate.id === state.runRoutineId);
  const finished = state.now() >= created + state.taskCompletesAfterMs;
  return [
    {
      id: "task_1",
      title: routine?.name,
      assigneeId: routine?.assigneeId,
      status: finished ? "completed" : "running",
      idempotencyKey: `routine:${routine?.id}:${state.runAt}`,
    },
  ];
}

/** Local HTTP mock of the OpenCompany public health route and control API. */
async function startMock(now: () => number): Promise<MockApp> {
  const state: MockState = {
    now,
    routines: [
      { id: "rtn_enroll", name: FALLBACK, assigneeId: "emp_1", enabled: true },
      { id: "rtn_admit", name: PREFERRED, assigneeId: "emp_1", enabled: true },
    ],
    extraTasks: [],
    bots: [
      { id: "bot_1", modelSelection: { ...LIVE_MODEL } },
      { id: "bot_2", modelSelection: { ...LIVE_MODEL } },
    ],
    activity: null,
    taskCreatedAfterMs: 0,
    taskCompletesAfterMs: 0,
    runAt: null,
    runRoutineId: null,
    runRequests: [],
  };

  const handlers: Record<string, Handler> = {
    health: () => json(HEALTH_OK),
    status: () => json({ ok: true, atheniq: { configured: true, staffEnabled: true } }),
    "atheniq.status": () =>
      json({
        ok: true,
        atheniq: { configured: true },
        snapshot: { ok: true, configured: true, summary: { courses: 12, programs: 3 } },
      }),
    "employees.list": () => json({ ok: true, employees: [{ id: "emp_1" }, { id: "emp_2" }] }),
    "policies.list": () =>
      json({
        ok: true,
        policies: {
          "atheniq.staff": {
            staff: [
              { employeeId: "emp_1", name: "Provost" },
              { employeeId: "emp_2", name: "Registrar" },
              { employeeId: "emp_3", name: "Former Dean" },
            ],
          },
          "openmaus.bot_binding.emp_1": { botId: "bot_1", botName: "ProvostBot" },
          "openmaus.bot_binding.emp_2": { botId: "bot_2", botName: "RegistrarBot" },
        },
      }),
    "openmaus.bots": () => json({ ok: true, bots: state.bots }),
    "routines.list": () => json({ ok: true, routines: state.routines }),
    "routines.run_now": (input) => {
      state.runAt = state.now();
      state.runRoutineId = String(input.routineId);
      state.runRequests.push(String(input.routineId));
      return json({ ok: true, runRequested: true, routineId: input.routineId });
    },
    "tasks.list": () => json({ ok: true, tasks: [...state.extraTasks, ...lifecycleTasks(state)] }),
    "activity.list": () => json({ ok: true, activities: [state.activity ?? operationEvent()] }),
  };

  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", async () => {
      const send = (reply: Reply) => {
        if (reply.text !== undefined) {
          res.writeHead(reply.status ?? 200, { "content-type": "text/html" });
          res.end(reply.text);
          return;
        }
        res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.json ?? {}));
      };
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname === "/api/health") {
          requests.push("health");
          return send(await handlers.health({}));
        }
        if (url.pathname !== "/api/openmaus/control") return send(json({ error: "not found" }, 404));
        if (req.method === "GET") {
          requests.push("status");
          return send(await handlers.status({}));
        }
        const body = JSON.parse(raw) as Rec;
        const action = typeof body.action === "string" ? body.action : "";
        requests.push(action);
        const handler = handlers[action];
        if (!handler) return send(json({ ok: false, error: `unknown action ${action}` }, 400));
        return send(await handler(body));
      } catch (error) {
        return send(json({ error: error instanceof Error ? error.message : String(error) }, 500));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    handlers,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Run a test body against a fresh mock app and a shared fake clock. */
async function withMock(run: (app: MockApp, clock: Clock) => Promise<void>): Promise<void> {
  const clock = fakeClock(0);
  const app = await startMock(clock.now);
  try {
    await run(app, clock);
  } finally {
    await app.close();
  }
}

/** Cycle options for a fast fake-clock test; `overrides` replace any of them. */
function options(clock: Clock, overrides: Rec = {}): Rec {
  return {
    startTimeoutMs: 5_000,
    runTimeoutMs: 5_000,
    pollMs: 100,
    now: clock.now,
    sleep: clock.sleep,
    log: () => {},
    ...overrides,
  };
}

const clientFor = (app: MockApp) => createControlClient(app.url, "test-token");

// ---------------------------------------------------------------------------
// Shared preflight
// ---------------------------------------------------------------------------

test("preflight checks health, bridge status, snapshot, roster and live bot models", () =>
  withMock(async (app) => {
    const { staff } = (await preflight(clientFor(app))) as { staff: Rec[] };
    // emp_3 is on the roster but not an active employee, so it is filtered out.
    assert.deepEqual(
      staff.map((member) => [member.employeeId, member.name, member.botId, member.botName]),
      [
        ["emp_1", "Provost", "bot_1", "ProvostBot"],
        ["emp_2", "Registrar", "bot_2", "RegistrarBot"],
      ],
    );
    assert.deepEqual(app.requests, [
      "health",
      "status",
      "atheniq.status",
      "employees.list",
      "policies.list",
      "openmaus.bots",
    ]);
  }));

test("preflight rejects a health answer without a live model or worker heartbeat", () =>
  withMock(async (app) => {
    const client = clientFor(app);
    app.handlers.health = () => json({ ...HEALTH_OK, liveModel: false });
    await assert.rejects(preflight(client), /OpenMaus reports a live model/);
    app.handlers.health = () => json({ ...HEALTH_OK, worker: { alive: false } });
    await assert.rejects(preflight(client), /worker heartbeat is fresh/);
  }));

test("preflight treats a non-JSON health page as a health-preflight error", () =>
  withMock(async (app) => {
    app.handlers.health = () => ({ status: 200, text: "<!doctype html><html><body>proxy boot</body></html>" });
    const error = await preflight(clientFor(app)).then(
      () => null,
      (reason: unknown) => reason,
    );
    assert.ok(error instanceof Error);
    assert.equal(isHealthPreflightError(error), true);
  }));

test("preflight rejects a staff bot that is not on the live gateway model", () =>
  withMock(async (app) => {
    app.state.bots = [
      { id: "bot_1", modelSelection: { instanceId: "retired", model: "auto/best-free" } },
      { id: "bot_2", modelSelection: { ...LIVE_MODEL } },
    ];
    await assert.rejects(
      preflight(clientFor(app)),
      /preflight: bot Provost uses the live gateway instance, got retired\/auto\/best-free/,
    );
  }));

test("preflight rejects an AthenIQ snapshot without course counts", () =>
  withMock(async (app) => {
    app.handlers["atheniq.status"] = () =>
      json({ ok: true, atheniq: { configured: true }, snapshot: { ok: true, summary: { programs: 3 } } });
    await assert.rejects(preflight(clientFor(app)), /AthenIQ snapshot has course counts/);
  }));

test("the deploy preflight continues when the AthenIQ institution API is unavailable", () =>
  withMock(async (app) => {
    const logs: string[] = [];
    app.handlers["atheniq.status"] = () =>
      json({ ok: false, error: "The institution API answered HTTP 502." }, 500);
    const client = createControlClient(app.url, "test-token", { maxTransientRetries: 0, retryDelayMs: 0 });
    const result = (await preflight(client, {
      allowUnavailableSnapshot: true,
      log: (line: string) => logs.push(line),
    })) as Rec;
    assert.equal(result.snapshotUnavailable, true);
    assert.equal(result.staff.length, 2);
    assert.ok(logs.some((line) => line.includes("The institution API answered HTTP 502.")));
    assert.ok(app.requests.includes("employees.list"));
    assert.ok(app.requests.includes("openmaus.bots"));
  }));

test("the routine preflight still fails when the AthenIQ institution API is unavailable", () =>
  withMock(async (app) => {
    app.handlers["atheniq.status"] = () =>
      json({ ok: false, error: "The institution API answered HTTP 502." }, 500);
    const client = createControlClient(app.url, "test-token", { maxTransientRetries: 0, retryDelayMs: 0 });
    await assert.rejects(preflight(client), /institution API answered HTTP 502/);
  }));

test("the deploy preflight continues when the AthenIQ bridge itself answers 502", () =>
  withMock(async (app) => {
    const logs: string[] = [];
    app.handlers["atheniq.status"] = () =>
      json({ ok: false, error: "The AthenIQ bridge answered HTTP 502 for GET /atheniq." }, 500);
    const client = createControlClient(app.url, "test-token", { maxTransientRetries: 0, retryDelayMs: 0 });
    const result = (await preflight(client, {
      allowUnavailableSnapshot: true,
      log: (line: string) => logs.push(line),
    })) as Rec;
    assert.equal(result.snapshotUnavailable, true);
    assert.equal(result.botModelsUnavailable, false);
    assert.equal(result.staff.length, 2);
    assert.ok(logs.some((line) => line.includes("The AthenIQ bridge answered HTTP 502 for GET /atheniq.")));
  }));

test("the deploy preflight continues when OpenMausBot answers 502 for the bot models", () =>
  withMock(async (app) => {
    const logs: string[] = [];
    app.handlers["openmaus.bots"] = () =>
      json(
        {
          ok: false,
          error: "OpenMausBot answered 502 for GET /api/bots?messages=0: <html>502 Bad Gateway</html>",
        },
        500,
      );
    const client = createControlClient(app.url, "test-token", { maxTransientRetries: 0, retryDelayMs: 0 });
    const result = (await preflight(client, {
      allowUnavailableSnapshot: true,
      log: (line: string) => logs.push(line),
    })) as Rec;
    assert.equal(result.botModelsUnavailable, true);
    assert.equal(result.snapshotUnavailable, false);
    assert.equal(result.staff.length, 2);
    assert.ok(
      logs.some(
        (line) => line.includes("OpenMausBot bot models are unavailable") && line.includes("OpenMausBot answered 502"),
      ),
    );
    await assert.rejects(preflight(client), /OpenMausBot answered 502/);
  }));

test("the deploy preflight still fails on a wrapped 4xx or a local control error", () =>
  withMock(async (app) => {
    const client = createControlClient(app.url, "test-token", { maxTransientRetries: 0, retryDelayMs: 0 });
    const tolerant = { allowUnavailableSnapshot: true, log: () => {} };
    app.handlers["atheniq.status"] = () =>
      json({ ok: false, error: "The AthenIQ bridge answered HTTP 401 for GET /atheniq." }, 500);
    await assert.rejects(
      preflight(client, tolerant),
      /The AthenIQ bridge answered HTTP 401/,
    );
    app.handlers["atheniq.status"] = () =>
      json({
        ok: true,
        atheniq: { configured: true },
        snapshot: { ok: true, configured: true, summary: { courses: 12, programs: 3 } },
      });
    app.handlers["openmaus.bots"] = () =>
      json({ ok: false, error: "OpenMausBot answered 401 for GET /api/bots?messages=0: Unauthorized" }, 500);
    await assert.rejects(preflight(client, tolerant), /OpenMausBot answered 401/);
    app.handlers["openmaus.bots"] = () =>
      json({ ok: false, error: "OpenMausBot is not configured. Set OPENMAUSBOT_URL to its harness address." }, 500);
    await assert.rejects(preflight(client, tolerant), /OpenMausBot is not configured/);
    app.handlers["openmaus.bots"] = () => json({ ok: false, error: "database is locked" }, 500);
    await assert.rejects(preflight(client, tolerant), /database is locked/);
  }));

test("the deploy preflight still fails on a wrong bot model or a missing binding", () =>
  withMock(async (app) => {
    const client = createControlClient(app.url, "test-token", { maxTransientRetries: 0, retryDelayMs: 0 });
    const tolerant = { allowUnavailableSnapshot: true, log: () => {} };
    app.state.bots = [
      { id: "bot_1", modelSelection: { instanceId: "retired", model: "auto/best-free" } },
      { id: "bot_2", modelSelection: { ...LIVE_MODEL } },
    ];
    await assert.rejects(
      preflight(client, tolerant),
      /preflight: bot Provost uses the live gateway instance, got retired\/auto\/best-free/,
    );
    app.state.bots = [
      { id: "bot_1", modelSelection: { ...LIVE_MODEL } },
      { id: "bot_2", modelSelection: { ...LIVE_MODEL } },
    ];
    app.handlers["policies.list"] = () =>
      json({ ok: true, policies: { "atheniq.staff": { staff: [{ employeeId: "emp_1", name: "Provost" }] } } });
    await assert.rejects(preflight(client, tolerant), /Provost: has a linked OpenMausBot bot/);
  }));

test("the deploy preflight continues when a proxy answers 502 for the control route", () =>
  withMock(async (app) => {
    const logs: string[] = [];
    app.handlers["openmaus.bots"] = () => ({
      status: 502,
      text: "<html><head><title>502 Bad Gateway</title></head><body>openresty</body></html>",
    });
    const client = createControlClient(app.url, "test-token", { maxTransientRetries: 0, retryDelayMs: 0 });
    const result = (await preflight(client, {
      allowUnavailableSnapshot: true,
      log: (line: string) => logs.push(line),
    })) as Rec;
    assert.equal(result.botModelsUnavailable, true);
    assert.ok(logs.some((line) => line.includes("/api/openmaus/control answered HTTP 502: no error message")));
  }));

// ---------------------------------------------------------------------------
// Run cycle
// ---------------------------------------------------------------------------

test("runAtheniqCycle runs the preferred idle routine and returns the verified result", () =>
  withMock(async (app, clock) => {
    const logs: string[] = [];
    const result = (await runAtheniqCycle(clientFor(app), options(clock, { log: (line: string) => logs.push(line) }))) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(result.routine.name, PREFERRED);
    assert.equal(result.member.name, "Provost");
    assert.equal(result.member.botId, "bot_1");
    assert.equal(result.task.id, "task_1");
    assert.equal(result.event.id, "act_1");
    assert.equal(result.bot.id, "bot_1");
    assert.deepEqual(app.state.runRequests, ["rtn_admit"]);
    assert.deepEqual(app.requests, [
      "health",
      "status",
      "atheniq.status",
      "employees.list",
      "policies.list",
      "openmaus.bots",
      "routines.list",
      "tasks.list",
      "routines.run_now",
      "tasks.list",
      "tasks.list",
      "activity.list",
      "openmaus.bots",
    ]);
    assert.ok(logs.includes("Triggered routines.run_now for AthenIQ: admissions decisions sweep"));
    assert.ok(logs.some((line) => line.includes("completed successfully (task task_1, 12 courses, 3 programs)")));
  }));

test("runAtheniqCycle falls back to the first idle routine when the preferred one has an open pass", () =>
  withMock(async (app, clock) => {
    app.state.extraTasks = [
      {
        id: "task_open",
        title: PREFERRED,
        assigneeId: "emp_1",
        status: "awaiting_approval",
        idempotencyKey: "routine:rtn_admit:2026-12-24T00:00:00.000Z",
      },
    ];
    const result = (await runAtheniqCycle(clientFor(app), options(clock))) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(result.routine.name, FALLBACK);
    assert.deepEqual(app.state.runRequests, ["rtn_enroll"]);
  }));

test("runAtheniqCycle treats a task with the routine key as an open pass even when its title differs", () =>
  withMock(async (app, clock) => {
    app.state.extraTasks = [
      {
        id: "task_open",
        title: "renamed on the board",
        assigneeId: "emp_1",
        status: "running",
        idempotencyKey: "routine:rtn_admit:2026-12-24T00:00:00.000Z",
      },
    ];
    const result = (await runAtheniqCycle(clientFor(app), options(clock))) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(result.routine.name, FALLBACK);
    assert.deepEqual(app.state.runRequests, ["rtn_enroll"]);
  }));

test("runAtheniqCycle skips when every routine already has an open pass", () =>
  withMock(async (app, clock) => {
    // awaiting_approval is an open pass for the engine, so it must block the routine too.
    app.state.extraTasks = [
      { id: "task_a", title: PREFERRED, assigneeId: "emp_1", status: "pending" },
      { id: "task_b", title: FALLBACK, assigneeId: "emp_1", status: "awaiting_approval" },
    ];
    const result = (await runAtheniqCycle(clientFor(app), options(clock))) as Rec;
    assert.equal(result.status, "skipped");
    assert.equal(result.code, "busy");
    assert.match(result.reason, /already have open tasks/);
    assert.deepEqual(app.state.runRequests, []);
  }));

test("runAtheniqCycle skips when no enabled AthenIQ routine exists", () =>
  withMock(async (app, clock) => {
    app.state.routines = [
      { id: "rtn_off", name: PREFERRED, assigneeId: "emp_1", enabled: false },
      { id: "rtn_other", name: "Website refresh", assigneeId: "emp_1", enabled: true },
    ];
    const result = (await runAtheniqCycle(clientFor(app), options(clock))) as Rec;
    assert.equal(result.status, "skipped");
    assert.equal(result.code, "no-routines");
    assert.match(result.reason, /No enabled AthenIQ staff routines/);
  }));

test("runAtheniqCycle fails when the operation report is only a placeholder", () =>
  withMock(async (app, clock) => {
    const base = operationEvent();
    app.state.activity = { ...base, payload: { ...base.payload, report: "AthenIQ operation finished." } };
    await assert.rejects(runAtheniqCycle(clientFor(app), options(clock)), /the report is not a placeholder/);
  }));

// ---------------------------------------------------------------------------
// Busy fallback, transient answers and the boot window
// ---------------------------------------------------------------------------

/** Run the smoke script as a child process against the mock app. */
function runSmoke(app: MockApp, env: Record<string, string> = {}): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(process.cwd(), "scripts", "atheniq-live-smoke.mjs")], {
      env: {
        ...process.env,
        OPENCOMPANY_URL: app.url,
        OPENMAUS_CONTROL_TOKEN: "test-token",
        ATHENIQ_SMOKE_POLL_MS: "20",
        ATHENIQ_SMOKE_START_MS: "60",
        ATHENIQ_SMOKE_TIMEOUT_MS: "60",
        ...env,
      },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (output += String(chunk)));
    child.on("close", (code) => resolve({ code, output }));
  });
}

test("waitForFreshOperation accepts an event recorded at or after since", () =>
  withMock(async (app) => {
    const result = (await waitForFreshOperation(clientFor(app), {
      since: Date.parse("2026-12-24T00:00:00.000Z"),
      deadline: 0,
      pollMs: 100,
      now: () => Date.parse("2026-12-24T00:05:00.000Z"),
      sleep: async () => {},
    })) as Rec;
    assert.equal(result.event.id, "act_1");
  }));

test("waitForFreshOperation polls until an event recorded at or after since appears", () =>
  withMock(async (app) => {
    const base = operationEvent();
    const stale = { ...base, id: "act_old", createdAt: "2026-12-24T00:00:00.000Z" };
    const fresh = { ...base, id: "act_new", createdAt: "2026-12-24T01:00:00.000Z" };
    let calls = 0;
    app.handlers["activity.list"] = () => {
      calls += 1;
      return json({ ok: true, activities: calls < 3 ? [stale] : [fresh, stale] });
    };
    const clock = fakeClock(0);
    const result = (await waitForFreshOperation(clientFor(app), {
      since: Date.parse("2026-12-24T00:30:00.000Z"),
      deadline: Date.parse("2026-12-24T01:00:00.000Z"),
      pollMs: 100,
      now: clock.now,
      sleep: clock.sleep,
    })) as Rec;
    assert.equal(result.event.id, "act_new");
    assert.equal(calls, 3);
    assert.equal(clock.now(), 200);
  }));

test("waitForFreshOperation returns null at the deadline without a fresh event", () =>
  withMock(async (app) => {
    const stale = { ...operationEvent(), createdAt: "2026-12-24T00:00:00.000Z" };
    app.handlers["activity.list"] = () => json({ ok: true, activities: [stale] });
    const clock = fakeClock(0);
    const result = await waitForFreshOperation(clientFor(app), {
      since: Date.parse("2026-12-24T00:30:00.000Z"),
      deadline: 250,
      pollMs: 100,
      now: clock.now,
      sleep: clock.sleep,
    });
    assert.equal(result, null);
    assert.equal(clock.now(), 300);
    assert.equal(app.requests.filter((action) => action === "activity.list").length, 4);
  }));

test("the smoke script stops after the read-only preflight when ATHENIQ_SMOKE_PREFLIGHT_ONLY is set", () =>
  withMock(async (app) => {
    const { code, output } = await runSmoke(app, { ATHENIQ_SMOKE_PREFLIGHT_ONLY: "1" });
    assert.equal(code, 0, output);
    assert.match(output, /AthenIQ live preflight passed/);
    assert.doesNotMatch(output, /AthenIQ live smoke passed/);
    assert.ok(!app.requests.includes("routines.run_now"), "the preflight must not trigger a routine");
  }));

test("the smoke script verifies a fresh operation when every routine is busy", () =>
  withMock(async (app) => {
    app.state.extraTasks = [
      { id: "task_a", title: PREFERRED, assigneeId: "emp_1", status: "pending" },
      { id: "task_b", title: FALLBACK, assigneeId: "emp_1", status: "pending" },
    ];
    const { code, output } = await runSmoke(app, { ATHENIQ_SMOKE_SINCE: "2026-12-23T23:59:00.000Z" });
    assert.equal(code, 0, output);
    assert.match(output, /"busy":true/);
    assert.match(output, /"triggered":false/);
    assert.ok(!app.requests.includes("routines.run_now"), "a busy cycle must not trigger a routine");
  }));

test("the smoke script accepts a fresh operation from another staff task when the triggered task waits", () =>
  withMock(async (app) => {
    app.state.taskCompletesAfterMs = 1_000_000;
    const fresh = {
      ...operationEvent(),
      id: "act_other",
      taskId: "task_other",
      createdAt: new Date(Date.now() + 60_000).toISOString(),
    };
    app.handlers["activity.list"] = () => json({ ok: true, activities: [fresh] });
    const { code, output } = await runSmoke(app, {});
    assert.equal(code, 0, output);
    assert.match(output, /"busy":false/);
    assert.match(output, /"triggered":false/);
    assert.match(output, /"activityId":"act_other"/);
    assert.ok(app.requests.includes("routines.run_now"));
  }));

test("the smoke script fails when no operation is recorded after ATHENIQ_SMOKE_SINCE", () =>
  withMock(async (app) => {
    app.state.extraTasks = [
      { id: "task_a", title: PREFERRED, assigneeId: "emp_1", status: "pending" },
      { id: "task_b", title: FALLBACK, assigneeId: "emp_1", status: "pending" },
    ];
    const { code, output } = await runSmoke(app, { ATHENIQ_SMOKE_SINCE: "2026-12-24T06:00:00.000Z" });
    assert.notEqual(code, 0);
    assert.match(output, /no AthenIQ staff operation was verified after 2026-12-24T06:00:00\.000Z within 1s/);
    assert.ok(!app.requests.includes("routines.run_now"));
  }));

test("runAtheniqSmoke accepts the triggered task's own verified operation", () =>
  withMock(async (app, clock) => {
    const result = (await runAtheniqSmoke(clientFor(app), {
      ...options(clock),
      since: Date.parse("2026-12-23T23:00:00.000Z"),
    })) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(result.busy, false);
    assert.equal(result.triggered, true);
    assert.equal(result.routine.name, PREFERRED);
    assert.equal(result.event.id, "act_1");
    assert.deepEqual(app.state.runRequests, ["rtn_admit"]);
  }));

test("runAtheniqSmoke accepts a fresh operation from another staff task when the triggered task waits", () =>
  withMock(async (app, clock) => {
    app.state.taskCompletesAfterMs = 1_000_000;
    app.handlers["activity.list"] = () =>
      json({ ok: true, activities: [{ ...operationEvent(), id: "act_other", taskId: "task_other" }] });
    const result = (await runAtheniqSmoke(clientFor(app), {
      ...options(clock),
      since: Date.parse("2026-12-23T23:00:00.000Z"),
    })) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(result.busy, false);
    assert.equal(result.triggered, false);
    assert.equal(result.task.id, "task_1");
    assert.equal(result.event.id, "act_other");
    assert.deepEqual(app.state.runRequests, ["rtn_admit"]);
  }));

test("runAtheniqSmoke waits for a fresh operation without triggering when every routine is busy", () =>
  withMock(async (app, clock) => {
    app.state.extraTasks = [
      { id: "task_a", title: PREFERRED, assigneeId: "emp_1", status: "pending" },
      { id: "task_b", title: FALLBACK, assigneeId: "emp_1", status: "pending" },
    ];
    const result = (await runAtheniqSmoke(clientFor(app), {
      ...options(clock),
      since: Date.parse("2026-12-23T23:00:00.000Z"),
    })) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(result.busy, true);
    assert.equal(result.routine, null);
    assert.equal(result.event.id, "act_1");
    assert.deepEqual(app.state.runRequests, []);
  }));

test("runAtheniqSmoke rejects a placeholder report and fails when no fresh operation appears", () =>
  withMock(async (app, clock) => {
    app.state.extraTasks = [
      { id: "task_a", title: PREFERRED, assigneeId: "emp_1", status: "pending" },
      { id: "task_b", title: FALLBACK, assigneeId: "emp_1", status: "pending" },
    ];
    const base = operationEvent();
    app.state.activity = { ...base, payload: { ...base.payload, report: "AthenIQ operation finished." } };
    await assert.rejects(
      runAtheniqSmoke(clientFor(app), { ...options(clock), since: Date.parse("2026-12-23T23:00:00.000Z") }),
      /the report is not a placeholder/,
    );
    app.state.activity = null;
    await assert.rejects(
      runAtheniqSmoke(clientFor(app), { ...options(clock), since: Date.parse("2026-12-24T06:00:00.000Z") }),
      /no AthenIQ staff operation was verified after 2026-12-24T06:00:00\.000Z within 10s/,
    );
  }));

test("the control client retries a transient 5xx answer and then succeeds", () =>
  withMock(async (app) => {
    const healthy = app.handlers["tasks.list"];
    let failures = 2;
    app.handlers["tasks.list"] = (input) =>
      failures-- > 0 ? { status: 502, text: "<html><body>Bad Gateway</body></html>" } : healthy(input);
    const client = createControlClient(app.url, "test-token", { retryDelayMs: 1, log: () => {} });
    const tasks = (await client.control("tasks.list")).tasks;
    assert.ok(Array.isArray(tasks));
    assert.equal(failures, -1);
    assert.equal(app.requests.filter((action) => action === "tasks.list").length, 3);
  }));

test("the control client gives up after the transient retry limit", () =>
  withMock(async (app) => {
    app.handlers["tasks.list"] = () => ({ status: 502, text: "<html><body>Bad Gateway</body></html>" });
    const client = createControlClient(app.url, "test-token", {
      maxTransientRetries: 2,
      retryDelayMs: 1,
      log: () => {},
    });
    await assert.rejects(
      client.control("tasks.list"),
      /POST \/api\/openmaus\/control answered HTTP 502: no error message/,
    );
    assert.equal(app.requests.filter((action) => action === "tasks.list").length, 3);
  }));

test("the control client does not retry a 4xx answer", () =>
  withMock(async (app) => {
    app.handlers["tasks.list"] = () => json({ ok: false, error: "bad action" }, 400);
    const client = createControlClient(app.url, "test-token", { retryDelayMs: 1, log: () => {} });
    await assert.rejects(client.control("tasks.list"), /HTTP 400: bad action/);
    assert.equal(app.requests.filter((action) => action === "tasks.list").length, 1);
  }));

test("runAtheniqCycleWithHealthRetry waits for a cold worker heartbeat", () =>
  withMock(async (app, clock) => {
    let healthCalls = 0;
    app.handlers.health = () => {
      healthCalls += 1;
      return json(healthCalls <= 2 ? { ...HEALTH_OK, worker: { alive: false } } : HEALTH_OK);
    };
    const logs: string[] = [];
    const result = (await runAtheniqCycleWithHealthRetry(
      clientFor(app),
      options(clock, { log: (line: string) => logs.push(line) }),
    )) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(healthCalls, 3);
    assert.equal(logs.filter((line) => line.startsWith("Health preflight not ready yet")).length, 2);
  }));

// ---------------------------------------------------------------------------
// Completion deadline window
// ---------------------------------------------------------------------------

test("task creation plus completion share one budget from the run_now trigger", () =>
  withMock(async (app, clock) => {
    // The task appears 50ms after run_now and completes at t=450: that is past
    // creation + runTimeout (50 + 300 = 350) but inside the total budget
    // startTimeout + runTimeout from the trigger (300 + 300 = 600).
    app.state.taskCreatedAfterMs = 50;
    app.state.taskCompletesAfterMs = 400;
    const result = (await runAtheniqCycle(
      clientFor(app),
      options(clock, { startTimeoutMs: 300, runTimeoutMs: 300, pollMs: 10 }),
    )) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(clock.now(), 450);
  }));

test("a task still running when the total budget ends fails as running", () =>
  withMock(async (app, clock) => {
    app.state.taskCreatedAfterMs = 50;
    app.state.taskCompletesAfterMs = 700;
    await assert.rejects(
      runAtheniqCycle(clientFor(app), options(clock, { startTimeoutMs: 300, runTimeoutMs: 300, pollMs: 10 })),
      /ended as running/,
    );
    assert.equal(clock.now(), 600);
  }));

test("no task inside the start timeout fails before the completion window opens", () =>
  withMock(async (app, clock) => {
    app.state.taskCreatedAfterMs = 10_000;
    await assert.rejects(
      runAtheniqCycle(clientFor(app), options(clock, { runTimeoutMs: 1_000 })),
      /a new task was created within 5s/,
    );
    assert.equal(clock.now(), 5_000);
  }));

// ---------------------------------------------------------------------------
// Health-preflight retry
// ---------------------------------------------------------------------------

test("runAtheniqCycleWithHealthRetry retries the cycle until the health preflight answers", () =>
  withMock(async (app, clock) => {
    let healthCalls = 0;
    app.handlers.health = () => {
      healthCalls += 1;
      if (healthCalls <= 2) return { status: 502, text: "<html><body>Bad Gateway</body></html>" };
      return json(HEALTH_OK);
    };
    const sleeps: number[] = [];
    const logs: string[] = [];
    const result = (await runAtheniqCycleWithHealthRetry(
      clientFor(app),
      options(clock, {
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
        log: (line: string) => logs.push(line),
      }),
    )) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(healthCalls, 3);
    assert.deepEqual(
      logs.filter((line) => line.startsWith("Health preflight not ready yet")),
      [
        "Health preflight not ready yet; retrying in 5s (attempt 1/10).",
        "Health preflight not ready yet; retrying in 5s (attempt 2/10).",
      ],
    );
    assert.deepEqual(sleeps, [5_000, 5_000, 100, 100]);
  }));

test("runAtheniqCycleWithHealthRetry gives up after the retry limit", () =>
  withMock(async (app, clock) => {
    app.handlers.health = () => ({ status: 200, text: "<!doctype html><html><body>proxy</body></html>" });
    const sleeps: number[] = [];
    const logs: string[] = [];
    await assert.rejects(
      runAtheniqCycleWithHealthRetry(
        clientFor(app),
        options(clock, {
          healthRetryDelayMs: 5_000,
          maxHealthRetries: 2,
          sleep: async (ms: number) => {
            sleeps.push(ms);
          },
          log: (line: string) => logs.push(line),
        }),
      ),
      (error: unknown) => error instanceof Error && isHealthPreflightError(error),
    );
    assert.deepEqual(logs, [
      "Health preflight not ready yet; retrying in 5s (attempt 1/2).",
      "Health preflight not ready yet; retrying in 5s (attempt 2/2).",
    ]);
    assert.deepEqual(sleeps, [5_000, 5_000]);
    // One initial attempt plus two retries.
    assert.equal(app.requests.filter((action) => action === "health").length, 3);
  }));

test("runAtheniqCycleWithHealthRetry does not retry a non-health preflight error", () =>
  withMock(async (app, clock) => {
    app.handlers.status = () => json({ ok: true, atheniq: { configured: false, staffEnabled: true } });
    const logs: string[] = [];
    await assert.rejects(
      runAtheniqCycleWithHealthRetry(
        clientFor(app),
        options(clock, {
          sleep: async () => {},
          log: (line: string) => logs.push(line),
        }),
      ),
      /AthenIQ bridge is configured/,
    );
    assert.deepEqual(logs, []);
    assert.equal(app.requests.filter((action) => action === "status").length, 1);
  }));

// ---------------------------------------------------------------------------
// Poll helper and budget consistency
// ---------------------------------------------------------------------------

test("pollUntil returns the first non-null probe result or null when the deadline passes", async () => {
  const clock = fakeClock(0);
  let calls = 0;
  const found = await pollUntil(() => (++calls === 3 ? "ready" : null), {
    deadline: 100,
    pollMs: 10,
    now: clock.now,
    sleep: clock.sleep,
  });
  assert.equal(found, "ready");
  assert.equal(clock.now(), 30);

  const late = fakeClock(0);
  const missing = await pollUntil(() => null, {
    deadline: 25,
    pollMs: 10,
    now: late.now,
    sleep: late.sleep,
  });
  assert.equal(missing, null);
  assert.equal(late.now(), 30);
});

test("the workflow preflights before deploy and runs the full smoke after it with a larger timeout", () => {
  const workflowPath = path.join(process.cwd(), ".github", "workflows", "build-image.yml");
  const workflow = fs.readFileSync(workflowPath, "utf8").replace(/\r\n/g, "\n");
  const steps = workflow.split(/\n\s*- name:\s*/).slice(1);
  const smokeSteps = steps.filter((step) => step.includes("scripts/atheniq-live-smoke.mjs"));
  const preflightSteps = smokeSteps.filter((step) => step.includes("ATHENIQ_SMOKE_PREFLIGHT_ONLY"));
  const routineSteps = smokeSteps.filter((step) => !step.includes("ATHENIQ_SMOKE_PREFLIGHT_ONLY"));
  assert.equal(preflightSteps.length, 1, "one read-only preflight step runs atheniq-live-smoke.mjs");
  assert.equal(routineSteps.length, 1, "one full staff routine smoke step runs atheniq-live-smoke.mjs");
  const deployAt = steps.findIndex((step) => step.startsWith("Deploy on Coolify"));
  assert.ok(deployAt >= 0, "the workflow deploys on Coolify");
  assert.ok(steps.indexOf(preflightSteps[0]) < deployAt, "the preflight runs before the deploy");
  assert.ok(steps.indexOf(routineSteps[0]) > deployAt, "the full routine smoke runs after the deploy");
  const budgetMs = DEFAULT_START_TIMEOUT_MS + DEFAULT_RUN_TIMEOUT_MS;
  const timeout = routineSteps[0].match(/timeout-minutes:\s*(\d+)/);
  assert.ok(timeout, "the routine smoke step has a timeout");
  assert.ok(
    Number(timeout[1]) * 60_000 > budgetMs,
    `the ${timeout[1]}m smoke step timeout must exceed the ${Math.round(budgetMs / 60_000)}m smoke budget`,
  );
  const preflightTimeout = preflightSteps[0].match(/timeout-minutes:\s*(\d+)/);
  assert.ok(
    preflightTimeout && Number(preflightTimeout[1]) < Number(timeout[1]),
    "the preflight step has a shorter timeout",
  );
  assert.ok(
    routineSteps[0].includes("ATHENIQ_SMOKE_SINCE="),
    "the post-deploy smoke records the step start time so only a fresh operation passes",
  );
  assert.ok(
    !preflightSteps[0].includes("ATHENIQ_SMOKE_SINCE"),
    "the preflight step does not wait for a fresh operation",
  );
});
