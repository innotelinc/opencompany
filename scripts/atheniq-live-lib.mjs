#!/usr/bin/env node
/**
 * Shared AthenIQ staff routine logic for scripts/atheniq-staff-scheduler.mjs
 * and scripts/atheniq-live-smoke.mjs.
 *
 * Contains the control client, the preflight (public health, bridge status,
 * staff roster and live model checks), the routine run (idle selection,
 * run_now trigger, task creation wait, task completion wait), the completion
 * guards (atheniq.operation event with a real bot report and snapshot
 * verification) and the brief health-preflight retry used by the scheduler.
 */
import assert from "node:assert/strict";

const REQUEST_TIMEOUT_MS = 60_000;

export const LIVE_GATEWAY_INSTANCE = "openaiCompat";
// Budget for one routine run, shared by the live smoke gate and the scheduler.
// The worker runs agent turns inside one tick (up to two runs; ticks were
// observed at 8-24 minutes) and routines.run_now only makes the routine due:
// the task is created at the start of the next tick, so creation can take
// ~25 minutes while the worker is busy. A routine pass can also retry several
// times (observed: 20-39 minutes and up to 4 attempts) because the default
// OPENCOMPANY_RUN_TIMEOUT_SECONDS=600 is shorter than an AthenIQ turn
// (10-18 minutes). Creation gets 30 minutes; creation plus completion share
// 70 minutes from the run_now trigger. The workflow smoke steps allow 80 min.
export const DEFAULT_START_TIMEOUT_MS = 1_800_000; // 30m
export const DEFAULT_RUN_TIMEOUT_MS = 2_400_000; // 40m
const DEFAULT_PREFERRED_ROUTINE = "AthenIQ: admissions decisions sweep";
const DEFAULT_POLL_MS = 5_000;
// A routine pass is settled in these statuses.
const TERMINAL_TASK_STATUSES = ["completed", "failed", "blocked", "cancelled"];
// The engine's openRoutinePass guard counts these statuses as an open pass.
const OPEN_PASS_STATUSES = ["pending", "running", "awaiting_review", "awaiting_approval"];
// Brief retry for the container boot window: while the public health check
// answers with the proxy HTML (or fails), retry the cycle quickly instead of
// waiting for the full schedule interval. Each cycle gets its own retries.
const HEALTH_RETRY_DELAY_MS = 5_000;
const MAX_HEALTH_RETRIES = 10;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function modelLabel(bot) {
  return bot?.modelSelection ? `${bot.modelSelection.instanceId}/${bot.modelSelection.model}` : "none";
}

export function assertLiveModel(entry, bot, label) {
  assert.ok(bot, `${label}: bot ${entry.botId} exists in OpenMausBot`);
  assert.equal(
    bot.modelSelection?.instanceId,
    LIVE_GATEWAY_INSTANCE,
    `${label}: bot ${entry.name} uses the live gateway instance, got ${modelLabel(bot)}`,
  );
  assert.ok(bot.modelSelection?.model, `${label}: bot ${entry.name} has a gateway model`);
}

export async function fetchHealth(baseUrl) {
  const response = await fetch(`${baseUrl}/api/health`);
  if (!response.ok) throw new Error("Public health check failed");
  const body = await response.json().catch(() => null);
  if (!body || body.ok !== true) throw new Error("Public health check failed");
  if (body.backend !== "openmaus") throw new Error("Company backend is not openmaus");
  return body;
}

export function isHealthPreflightError(error) {
  return error instanceof Error && error.message === "Public health check failed";
}

export function createControlClient(baseUrl, token) {
  return {
    baseUrl,
    async control(action, input = {}) {
      let response;
      try {
        if (action === "status") {
          response = await fetch(`${baseUrl}/api/openmaus/control`, {
            headers: { accept: "application/json", authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
        } else {
          response = await fetch(`${baseUrl}/api/openmaus/control`, {
            method: "POST",
            headers: {
              accept: "application/json",
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ action, ...input }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
        }
      } catch (error) {
        throw new Error(
          `Could not reach ${baseUrl}/api/openmaus/control: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      let data;
      try {
        data = JSON.parse(await response.text());
      } catch {
        data = {};
      }
      if (!response.ok) {
        const detail = typeof data?.error === "string" ? data.error : "no error message";
        throw new Error(
          `${action === "status" ? "GET" : "POST"} /api/openmaus/control answered HTTP ${response.status}: ${detail}`,
        );
      }
      if (data?.ok === false) throw new Error(data.error ?? "Control action failed.");
      return data;
    },
  };
}

/**
 * Poll `probe` every `pollMs` until it returns a value that is not null or
 * undefined, or until `deadline` passes. Returns the first value, or null.
 * `sleep` and `now` can be injected so tests can drive the clock.
 */
export async function pollUntil(probe, { deadline, pollMs, sleep: sleepFn = sleep, now = Date.now }) {
  while (now() < deadline) {
    await sleepFn(pollMs);
    const value = await probe();
    if (value != null) return value;
  }
  return null;
}

/** Read-only checks: public health, bridge status, staff roster and bot models. */
export async function preflight(client) {
  // 1. Public health (ok, backend, live model, worker heartbeat)
  const health = await fetchHealth(client.baseUrl);
  assert.equal(health.liveModel, true, "OpenMaus reports a live model");
  assert.equal(health.worker?.alive, true, "worker heartbeat is fresh");

  // Bridge status
  const status = await client.control("status");
  assert.equal(status.atheniq?.configured, true, "AthenIQ bridge is configured");
  assert.equal(status.atheniq?.staffEnabled, true, "AthenIQ staff are enabled");

  // AthenIQ status + snapshot
  const atheniq = await client.control("atheniq.status");
  assert.equal(atheniq.atheniq?.configured, true, "AthenIQ bridge status is configured");
  assert.equal(atheniq.snapshot?.ok, true, "AthenIQ snapshot is reachable");
  assert.notEqual(atheniq.snapshot?.configured, false, "AthenIQ snapshot is configured");
  assert.equal(typeof atheniq.snapshot?.summary?.courses, "number", "AthenIQ snapshot has course counts");

  // Staff roster from policies, filtered to active offices
  const employees = (await client.control("employees.list")).employees ?? [];
  const activeEmployeeIds = new Set(employees.map((employee) => employee.id));
  const policies = (await client.control("policies.list")).policies ?? {};
  const roster = Array.isArray(policies["atheniq.staff"]?.staff) ? policies["atheniq.staff"].staff : [];
  const staff = roster
    .filter((entry) => typeof entry.employeeId === "string" && activeEmployeeIds.has(entry.employeeId))
    .map((entry) => {
      const binding = policies[`openmaus.bot_binding.${entry.employeeId}`];
      return {
        ...entry,
        botId: typeof binding?.botId === "string" ? binding.botId : null,
        botName: typeof binding?.botName === "string" ? binding.botName : null,
      };
    });

  if (staff.length === 0) return { staff };

  // Every active staff office must be linked to a bot on the live gateway model
  const bots = (await client.control("openmaus.bots")).bots ?? [];
  const botsById = new Map(bots.map((bot) => [bot.id, bot]));
  for (const member of staff) {
    assert.ok(member.botId, `${member.name}: has a linked OpenMausBot bot`);
    assertLiveModel(member, botsById.get(member.botId), "preflight");
  }
  return { staff };
}

async function listTasks(client) {
  return (await client.control("tasks.list")).tasks ?? [];
}

function isEnabledAtheniqRoutine(routine) {
  return (
    typeof routine.name === "string" &&
    routine.name.startsWith("AthenIQ:") &&
    (routine.enabled === true || routine.enabled === 1)
  );
}

/** True when the routine already has a pass in flight (same guard as the engine). */
function isOpenPass(task, routine) {
  if (!OPEN_PASS_STATUSES.includes(task.status)) return false;
  if (task.title === routine.name) return true;
  return typeof task.idempotencyKey === "string" && task.idempotencyKey.startsWith(`routine:${routine.id}:`);
}

/** Pick the preferred idle routine, else the first idle one. Returns { routine, tasksBefore } or { skip }. */
async function selectRoutine(client, preferredRoutine, log) {
  const routines = ((await client.control("routines.list")).routines ?? []).filter(isEnabledAtheniqRoutine);
  if (routines.length === 0) return { skip: "No enabled AthenIQ staff routines found; skipping this cycle." };

  // Idle routines (no open pass with the same title or routine key)
  const tasksBefore = await listTasks(client);
  const idle = routines.filter((routine) => !tasksBefore.some((task) => isOpenPass(task, routine)));
  if (idle.length === 0) {
    return { skip: "All enabled AthenIQ staff routines already have open tasks; skipping this cycle." };
  }

  log(`Found ${idle.length} idle AthenIQ staff routine(s).`);
  return { routine: idle.find((candidate) => candidate.name === preferredRoutine) ?? idle[0], tasksBefore };
}

/** Wait for a new task with the routine's title and assignee; returns the task or null. */
async function waitForNewTask(client, { routine, baselineIds, deadline, pollMs, sleep: sleepFn, now }) {
  return pollUntil(
    async () => {
      const tasks = await listTasks(client);
      return (
        tasks.find(
          (candidate) =>
            !baselineIds.has(candidate.id) &&
            candidate.title === routine.name &&
            candidate.assigneeId === routine.assigneeId,
        ) ?? null
      );
    },
    { deadline, pollMs, sleep: sleepFn, now },
  );
}

/** Wait for the task to reach a terminal status; returns the latest task state. */
async function waitForTaskEnd(client, { task, deadline, pollMs, sleep: sleepFn, now }) {
  let latest = task;
  await pollUntil(
    async () => {
      const tasks = await listTasks(client);
      latest = tasks.find((candidate) => candidate.id === task.id) ?? latest;
      return TERMINAL_TASK_STATUSES.includes(latest.status) ? latest : null;
    },
    { deadline, pollMs, sleep: sleepFn, now },
  );
  return latest;
}

/** Completion guards: operation event with a real bot report and snapshot verification. */
async function requireOperationEvent(client, task) {
  const operation = await client.control("activity.list", { type: "atheniq.operation", taskId: task.id, limit: 20 });
  const event = (operation.activities ?? []).find(
    (candidate) => candidate.type === "atheniq.operation" && candidate.taskId === task.id,
  );
  assert.ok(event, `task ${task.id}: an atheniq.operation activity event was recorded`);
  const report = typeof event.payload?.report === "string" ? event.payload.report.trim() : "";
  assert.ok(report.length >= 20, `task ${task.id}: the operation report has a real bot reply`);
  assert.doesNotMatch(report, /^\[From OpenMausBot\b/i, `task ${task.id}: the report is not an OpenMausBot message`);
  assert.notEqual(report, "AthenIQ operation finished.", `task ${task.id}: the report is not a placeholder`);
  assert.match(
    String(event.summary ?? ""),
    /verified against the live institute snapshot/i,
    `task ${task.id}: the operation was verified against the live snapshot`,
  );
  assert.equal(typeof event.payload?.at, "string", `task ${task.id}: the snapshot timestamp is stored`);
  assert.equal(typeof event.payload?.summary?.courses, "number", `task ${task.id}: the snapshot summary is stored`);
  assert.equal(typeof event.payload?.summary?.programs, "number", `task ${task.id}: the snapshot has program counts`);
  return event;
}

export async function runAtheniqCycle(client, options = {}) {
  const preferredRoutine = options.preferredRoutine ?? DEFAULT_PREFERRED_ROUTINE;
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const runTimeoutMs = options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const sleepFn = options.sleep ?? sleep;
  const now = options.now ?? Date.now;
  const log = options.log ?? console.log;

  // Preflight (read-only, no mutation)
  const { staff } = await preflight(client);
  if (staff.length === 0) {
    return { status: "skipped", reason: "No active AthenIQ staff offices found; skipping this cycle." };
  }

  const selection = await selectRoutine(client, preferredRoutine, log);
  if (selection.skip) return { status: "skipped", reason: selection.skip };
  const { routine, tasksBefore } = selection;

  assert.ok(routine.assigneeId, `routine ${routine.name}: has an assignee`);
  const member = staff.find((candidate) => candidate.employeeId === routine.assigneeId);
  assert.ok(member, `routine ${routine.name}: assignee ${routine.assigneeId} is an AthenIQ staff office`);

  // Trigger run_now (same path as manual smoke); the run budget starts here.
  const requested = await client.control("routines.run_now", { routineId: routine.id });
  assert.equal(requested.runRequested, true, `routine ${routine.name}: run_now was accepted`);
  log(`Triggered routines.run_now for ${routine.name}`);
  const runStartedAt = now();

  // Task creation gets startTimeoutMs; task completion gets the rest of the
  // total budget (startTimeoutMs + runTimeoutMs), like the original smoke check.
  const baselineIds = new Set(tasksBefore.map((task) => task.id));
  const task = await waitForNewTask(client, {
    routine,
    baselineIds,
    deadline: runStartedAt + startTimeoutMs,
    pollMs,
    sleep: sleepFn,
    now,
  });
  assert.ok(task, `routine ${routine.name}: a new task was created within ${Math.round(startTimeoutMs / 1000)}s`);
  log(`Task ${task.id} created for ${routine.name} on bot ${member.botName} (${member.botId}).`);

  const latest = await waitForTaskEnd(client, {
    task,
    deadline: runStartedAt + startTimeoutMs + runTimeoutMs,
    pollMs,
    sleep: sleepFn,
    now,
  });
  assert.equal(
    latest.status,
    "completed",
    `AthenIQ routine task ${task.id} (${routine.name}) ended as ${latest.status}` +
      (latest.blockedReason ? `: ${latest.blockedReason}` : ""),
  );
  log(`Routine ${routine.name} task ${task.id} completed.`);

  const event = await requireOperationEvent(client, task);
  log(
    `AthenIQ staff routine ${routine.name} completed successfully (task ${task.id}, ${event.payload.summary.courses} courses, ${event.payload.summary.programs} programs).`,
  );

  // Post-run check: the member's bot still exists on the live gateway model
  const botsAfter = (await client.control("openmaus.bots")).bots ?? [];
  const botAfter = botsAfter.find((bot) => bot.id === member.botId);
  assertLiveModel(member, botAfter, "post-run");

  return { status: "ran", routine, member, task, event, bot: botAfter };
}

/**
 * Run one AthenIQ cycle and retry it briefly while the public health preflight
 * fails (the container boot window). Other errors propagate after the last attempt.
 * `maxHealthRetries` is the number of retries after the first failed attempt.
 */
export async function runAtheniqCycleWithHealthRetry(client, options = {}) {
  const maxHealthRetries = options.maxHealthRetries ?? MAX_HEALTH_RETRIES;
  const healthRetryDelayMs = options.healthRetryDelayMs ?? HEALTH_RETRY_DELAY_MS;
  const sleepFn = options.sleep ?? sleep;
  const log = options.log ?? console.log;
  let retries = 0;
  for (;;) {
    try {
      return await runAtheniqCycle(client, options);
    } catch (error) {
      if (!isHealthPreflightError(error) || retries >= maxHealthRetries) throw error;
      retries += 1;
      log(`Health preflight not ready yet; retrying in ${healthRetryDelayMs / 1000}s (attempt ${retries}/${maxHealthRetries}).`);
      await sleepFn(healthRetryDelayMs);
    }
  }
}
