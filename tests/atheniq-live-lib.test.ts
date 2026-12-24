import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  createControlClient,
  isHealthPreflightError,
  pollUntil,
  preflight,
  runAtheniqCycle,
  runAtheniqCycleWithHealthRetry,
} from "../scripts/atheniq-live-lib.mjs";

// The shared AthenIQ lib is plain .mjs; its inferred types are loose, so the
// tests compare plain records where a union would block narrowing.
type Rec = Record<string, any>;

const PREFERRED = "AthenIQ: admissions decisions sweep";
const FALLBACK = "AthenIQ: enrollment and records sweep";
const HEALTH_OK = { ok: true, backend: "openmaus", liveModel: true, worker: { alive: true } };
const LIVE_MODEL = { instanceId: "openaiCompat", model: "auto/pro-coding" };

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

type Reply = { status?: number; json?: unknown; text?: string };
type Handler = (input: Rec) => Reply | Promise<Reply>;

const json = (value: unknown, status = 200): Reply => ({ status, json: value });

interface MockState {
  now: () => number;
  routines: Rec[];
  extraTasks: Rec[];
  bots: Rec[];
  activity: Rec | null;
  taskCreatedAfterMs: number;
  taskCompletesAfterMs: number;
  finalTaskStatus: string;
  runAt: number | null;
  runRoutineId: string | null;
  runRequests: string[];
}

interface MockApp {
  url: string;
  state: MockState;
  handlers: Record<string, Handler>;
  requests: Array<{ method: string; action: string }>;
  close: () => Promise<void>;
}

function operationEvent(): Rec {
  return {
    id: "act_1",
    type: "atheniq.operation",
    taskId: "task_1",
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
      status: finished ? state.finalTaskStatus : "running",
      idempotencyKey: `routine:${routine?.id}:${state.runAt}`,
    },
  ];
}

/** Local HTTP mock of the OpenCompany public health route and control API. */
async function startMock(options: { now?: () => number } = {}): Promise<MockApp> {
  const state: MockState = {
    now: options.now ?? (() => Date.now()),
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
    finalTaskStatus: "completed",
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

  const requests: MockApp["requests"] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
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
        if (url.pathname === "/api/health") {
          requests.push({ method: "GET", action: "health" });
          return send(await handlers.health({}));
        }
        if (url.pathname !== "/api/openmaus/control") return send(json({ error: "not found" }, 404));
        if (req.method === "GET") {
          requests.push({ method: "GET", action: "status" });
          return send(await handlers.status({}));
        }
        const body = JSON.parse(raw) as Rec;
        const action = typeof body.action === "string" ? body.action : "";
        requests.push({ method: "POST", action });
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

// ---------------------------------------------------------------------------
// Shared preflight
// ---------------------------------------------------------------------------

test("preflight checks health, bridge status, snapshot, roster and live bot models", async () => {
  const app = await startMock();
  try {
    const client = createControlClient(app.url, "test-token");
    const { staff } = (await preflight(client)) as { staff: Rec[] };
    // emp_3 is on the roster but not an active employee, so it is filtered out.
    assert.deepEqual(
      staff.map((member) => [member.employeeId, member.name, member.botId, member.botName]),
      [
        ["emp_1", "Provost", "bot_1", "ProvostBot"],
        ["emp_2", "Registrar", "bot_2", "RegistrarBot"],
      ],
    );
    assert.deepEqual(
      app.requests.map((entry) => entry.action),
      ["health", "status", "atheniq.status", "employees.list", "policies.list", "openmaus.bots"],
    );
  } finally {
    await app.close();
  }
});

test("preflight rejects a health answer without a live model or worker heartbeat", async () => {
  const app = await startMock();
  try {
    const client = createControlClient(app.url, "test-token");
    app.handlers.health = () => json({ ...HEALTH_OK, liveModel: false });
    await assert.rejects(preflight(client), /OpenMaus reports a live model/);
    app.handlers.health = () => json({ ...HEALTH_OK, worker: { alive: false } });
    await assert.rejects(preflight(client), /worker heartbeat is fresh/);
  } finally {
    await app.close();
  }
});

test("preflight treats a non-JSON health page as a health-preflight error", async () => {
  const app = await startMock();
  try {
    const client = createControlClient(app.url, "test-token");
    app.handlers.health = () => ({ status: 200, text: "<!doctype html><html><body>proxy boot</body></html>" });
    const error = await preflight(client).then(
      () => null,
      (reason: unknown) => reason,
    );
    assert.ok(error instanceof Error);
    assert.equal(isHealthPreflightError(error), true);
  } finally {
    await app.close();
  }
});

test("preflight rejects a staff bot that is not on the live gateway model", async () => {
  const app = await startMock();
  try {
    const client = createControlClient(app.url, "test-token");
    app.state.bots = [
      { id: "bot_1", modelSelection: { instanceId: "retired", model: "auto/best-free" } },
      { id: "bot_2", modelSelection: { ...LIVE_MODEL } },
    ];
    await assert.rejects(
      preflight(client),
      /preflight: bot Provost uses the live gateway instance, got retired\/auto\/best-free/,
    );
  } finally {
    await app.close();
  }
});

test("preflight rejects an AthenIQ snapshot without course counts", async () => {
  const app = await startMock();
  try {
    const client = createControlClient(app.url, "test-token");
    app.handlers["atheniq.status"] = () =>
      json({ ok: true, atheniq: { configured: true }, snapshot: { ok: true, summary: { programs: 3 } } });
    await assert.rejects(preflight(client), /AthenIQ snapshot has course counts/);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// Run cycle
// ---------------------------------------------------------------------------

const QUIET = () => {};

test("runAtheniqCycle runs the preferred idle routine and returns the verified result", async () => {
  const app = await startMock();
  try {
    const clock = fakeClock();
    const logs: string[] = [];
    const result = (await runAtheniqCycle(createControlClient(app.url, "t"), {
      startTimeoutMs: 5_000,
      runTimeoutMs: 5_000,
      pollMs: 100,
      now: clock.now,
      sleep: clock.sleep,
      log: (line: string) => logs.push(line),
    })) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(result.routine.name, PREFERRED);
    assert.equal(result.member.name, "Provost");
    assert.equal(result.member.botId, "bot_1");
    assert.equal(result.task.id, "task_1");
    assert.equal(result.event.id, "act_1");
    assert.equal(result.bot.id, "bot_1");
    assert.deepEqual(app.state.runRequests, ["rtn_admit"]);
    assert.deepEqual(
      app.requests.map((entry) => entry.action),
      [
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
      ],
    );
    assert.ok(logs.includes("Triggered routines.run_now for AthenIQ: admissions decisions sweep"));
    assert.ok(logs.some((line) => line.includes("completed successfully (task task_1, 12 courses, 3 programs)")));
  } finally {
    await app.close();
  }
});

test("runAtheniqCycle falls back to the first idle routine when the preferred one has an open pass", async () => {
  const app = await startMock();
  try {
    app.state.extraTasks = [
      {
        id: "task_open",
        title: PREFERRED,
        assigneeId: "emp_1",
        status: "awaiting_approval",
        idempotencyKey: "routine:rtn_admit:2026-12-24T00:00:00.000Z",
      },
    ];
    const clock = fakeClock();
    const result = (await runAtheniqCycle(createControlClient(app.url, "t"), {
      pollMs: 100,
      now: clock.now,
      sleep: clock.sleep,
      log: QUIET,
    })) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(result.routine.name, FALLBACK);
    assert.deepEqual(app.state.runRequests, ["rtn_enroll"]);
  } finally {
    await app.close();
  }
});

test("runAtheniqCycle treats a task with the routine key as an open pass even when its title differs", async () => {
  const app = await startMock();
  try {
    app.state.extraTasks = [
      {
        id: "task_open",
        title: "renamed on the board",
        assigneeId: "emp_1",
        status: "running",
        idempotencyKey: "routine:rtn_admit:2026-12-24T00:00:00.000Z",
      },
    ];
    const clock = fakeClock();
    const result = (await runAtheniqCycle(createControlClient(app.url, "t"), {
      pollMs: 100,
      now: clock.now,
      sleep: clock.sleep,
      log: QUIET,
    })) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(result.routine.name, FALLBACK);
    assert.deepEqual(app.state.runRequests, ["rtn_enroll"]);
  } finally {
    await app.close();
  }
});

test("runAtheniqCycle skips when every routine already has an open pass", async () => {
  const app = await startMock();
  try {
    // awaiting_approval is an open pass for the engine, so it must block the routine too.
    app.state.extraTasks = [
      { id: "task_a", title: PREFERRED, assigneeId: "emp_1", status: "pending" },
      { id: "task_b", title: FALLBACK, assigneeId: "emp_1", status: "awaiting_approval" },
    ];
    const clock = fakeClock();
    const result = (await runAtheniqCycle(createControlClient(app.url, "t"), {
      now: clock.now,
      sleep: clock.sleep,
      log: QUIET,
    })) as Rec;
    assert.equal(result.status, "skipped");
    assert.match(result.reason, /already have open tasks/);
    assert.deepEqual(app.state.runRequests, []);
  } finally {
    await app.close();
  }
});

test("runAtheniqCycle skips when no enabled AthenIQ routine exists", async () => {
  const app = await startMock();
  try {
    app.state.routines = [
      { id: "rtn_off", name: PREFERRED, assigneeId: "emp_1", enabled: false },
      { id: "rtn_other", name: "Website refresh", assigneeId: "emp_1", enabled: true },
    ];
    const clock = fakeClock();
    const result = (await runAtheniqCycle(createControlClient(app.url, "t"), {
      now: clock.now,
      sleep: clock.sleep,
      log: QUIET,
    })) as Rec;
    assert.equal(result.status, "skipped");
    assert.match(result.reason, /No enabled AthenIQ staff routines/);
  } finally {
    await app.close();
  }
});

test("runAtheniqCycle fails when the operation report is only a placeholder", async () => {
  const app = await startMock();
  try {
    const base = operationEvent();
    app.state.activity = { ...base, payload: { ...base.payload, report: "AthenIQ operation finished." } };
    const clock = fakeClock();
    await assert.rejects(
      runAtheniqCycle(createControlClient(app.url, "t"), {
        pollMs: 100,
        now: clock.now,
        sleep: clock.sleep,
        log: QUIET,
      }),
      /the report is not a placeholder/,
    );
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// Completion deadline window
// ---------------------------------------------------------------------------

test("task creation plus completion share one budget from the run_now trigger", async () => {
  const clock = fakeClock(0);
  const app = await startMock({ now: clock.now });
  try {
    // The task appears 50ms after run_now and completes at t=450: that is past
    // creation + runTimeout (50 + 300 = 350) but inside the total budget
    // startTimeout + runTimeout from the trigger (300 + 300 = 600).
    app.state.taskCreatedAfterMs = 50;
    app.state.taskCompletesAfterMs = 400;
    const result = (await runAtheniqCycle(createControlClient(app.url, "t"), {
      startTimeoutMs: 300,
      runTimeoutMs: 300,
      pollMs: 10,
      now: clock.now,
      sleep: clock.sleep,
      log: QUIET,
    })) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(clock.now(), 450);
  } finally {
    await app.close();
  }
});

test("a task still running when the total budget ends fails as running", async () => {
  const clock = fakeClock(0);
  const app = await startMock({ now: clock.now });
  try {
    app.state.taskCreatedAfterMs = 50;
    app.state.taskCompletesAfterMs = 700;
    await assert.rejects(
      runAtheniqCycle(createControlClient(app.url, "t"), {
        startTimeoutMs: 300,
        runTimeoutMs: 300,
        pollMs: 10,
        now: clock.now,
        sleep: clock.sleep,
        log: QUIET,
      }),
      /ended as running/,
    );
    assert.equal(clock.now(), 600);
  } finally {
    await app.close();
  }
});

test("no task inside the start timeout fails before the completion window opens", async () => {
  const clock = fakeClock(0);
  const app = await startMock({ now: clock.now });
  try {
    app.state.taskCreatedAfterMs = 10_000;
    await assert.rejects(
      runAtheniqCycle(createControlClient(app.url, "t"), {
        startTimeoutMs: 5_000,
        runTimeoutMs: 1_000,
        pollMs: 100,
        now: clock.now,
        sleep: clock.sleep,
        log: QUIET,
      }),
      /a new task was created within 5s/,
    );
    assert.equal(clock.now(), 5_000);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// Health-preflight retry
// ---------------------------------------------------------------------------

test("runAtheniqCycleWithHealthRetry retries the cycle until the health preflight answers", async () => {
  const app = await startMock();
  try {
    let healthCalls = 0;
    app.handlers.health = () => {
      healthCalls += 1;
      if (healthCalls <= 2) return { status: 502, text: "<html><body>Bad Gateway</body></html>" };
      return json(HEALTH_OK);
    };
    const sleeps: number[] = [];
    const logs: string[] = [];
    const result = (await runAtheniqCycleWithHealthRetry(createControlClient(app.url, "t"), {
      startTimeoutMs: 5_000,
      runTimeoutMs: 5_000,
      pollMs: 100,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      log: (line: string) => logs.push(line),
    })) as Rec;
    assert.equal(result.status, "ran");
    assert.equal(healthCalls, 3);
    assert.deepEqual(
      logs.filter((line) => line.startsWith("Health preflight not ready yet")),
      [
        "Health preflight not ready yet; retrying in 5s (attempt 1/10).",
        "Health preflight not ready yet; retrying in 5s (attempt 2/10).",
      ],
    );
    assert.equal(sleeps.filter((ms) => ms === 5_000).length, 2);
  } finally {
    await app.close();
  }
});

test("runAtheniqCycleWithHealthRetry gives up after the retry limit", async () => {
  const app = await startMock();
  try {
    app.handlers.health = () => ({ status: 200, text: "<!doctype html><html><body>proxy</body></html>" });
    const sleeps: number[] = [];
    const logs: string[] = [];
    await assert.rejects(
      runAtheniqCycleWithHealthRetry(createControlClient(app.url, "t"), {
        healthRetryDelayMs: 5_000,
        maxHealthRetries: 2,
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
        log: (line: string) => logs.push(line),
      }),
      (error: unknown) => error instanceof Error && isHealthPreflightError(error),
    );
    assert.deepEqual(logs, [
      "Health preflight not ready yet; retrying in 5s (attempt 1/2).",
      "Health preflight not ready yet; retrying in 5s (attempt 2/2).",
    ]);
    assert.deepEqual(sleeps, [5_000, 5_000]);
    // One initial attempt plus two retries.
    assert.equal(app.requests.filter((entry) => entry.action === "health").length, 3);
  } finally {
    await app.close();
  }
});

test("runAtheniqCycleWithHealthRetry does not retry a non-health preflight error", async () => {
  const app = await startMock();
  try {
    app.handlers.status = () => json({ ok: true, atheniq: { configured: false, staffEnabled: true } });
    const logs: string[] = [];
    await assert.rejects(
      runAtheniqCycleWithHealthRetry(createControlClient(app.url, "t"), {
        sleep: async () => {},
        log: (line: string) => logs.push(line),
      }),
      /AthenIQ bridge is configured/,
    );
    assert.deepEqual(logs, []);
    assert.equal(app.requests.filter((entry) => entry.action === "status").length, 1);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// Poll helper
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
