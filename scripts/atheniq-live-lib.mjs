#!/usr/bin/env node
/**
 * Shared AthenIQ staff routine logic for scripts/atheniq-staff-scheduler.mjs
 * and scripts/atheniq-live-smoke.mjs.
 *
 * Contains the control client (with transient retry for proxy 5xx, timeouts and
 * dropped connections), the preflight (public health, bridge status, staff
 * roster and live model checks), the routine run (idle selection, run_now
 * trigger, task creation wait, task completion wait), the completion guards
 * (atheniq.operation event with a real bot report and snapshot verification),
 * the fresh-evidence wait (waitForFreshOperation), the live smoke check
 * (runAtheniqSmoke) and the boot-window retry (preflightWithRetry,
 * runAtheniqCycleWithHealthRetry, runAtheniqSmokeWithHealthRetry).
 */
import assert from "node:assert/strict";

const REQUEST_TIMEOUT_MS = 60_000;
// The proxy answers 502/503/504 (or drops the connection) for a few seconds
// while a container is replaced or restarted. Retry a transient control failure
// before failing the cycle; a real error (400, 401, wrong model) still fails at once.
const TRANSIENT_RETRY_DELAY_MS = 10_000;
const MAX_TRANSIENT_RETRIES = 8;
const TRANSIENT_HTTP_STATUSES = new Set([408, 425, 429]);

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
// The worker runs one task at a time, so a backlog can hold a task behind older
// ones; the smoke check therefore verifies any fresh completed operation, not
// only the task it triggered.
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
  let response;
  try {
    response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch {
    throw new Error("Public health check failed");
  }
  if (!response.ok) throw new Error("Public health check failed");
  const body = await response.json().catch(() => null);
  if (!body || body.ok !== true) throw new Error("Public health check failed");
  if (body.backend !== "openmaus") throw new Error("Company backend is not openmaus");
  return body;
}

export function isHealthPreflightError(error) {
  return error instanceof Error && error.message === "Public health check failed";
}

/** Preflight errors that clear on their own while the container is still booting. */
export function isBootWindowError(error) {
  return (
    error instanceof Error &&
    (isHealthPreflightError(error) || error.message.startsWith("worker heartbeat is fresh"))
  );
}

function isTransientStatus(status) {
  return TRANSIENT_HTTP_STATUSES.has(status) || status >= 500;
}

/** A control failure a later attempt can clear (proxy 5xx, timeout, dropped connection). */
function transientControlError(message, status) {
  const error = new Error(message);
  error.transient = true;
  if (status !== undefined) error.status = status;
  return error;
}

function isTransientControlError(error) {
  return error instanceof Error && error.transient === true;
}

async function readControlResponse(baseUrl, token, action, input) {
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
    throw transientControlError(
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
    const message = `${action === "status" ? "GET" : "POST"} /api/openmaus/control answered HTTP ${response.status}: ${detail}`;
    if (isTransientStatus(response.status)) throw transientControlError(message, response.status);
    throw new Error(message);
  }
  if (data?.ok === false) throw new Error(data.error ?? "Control action failed.");
  return data;
}

export function createControlClient(baseUrl, token, options = {}) {
  const maxTransientRetries = options.maxTransientRetries ?? MAX_TRANSIENT_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? TRANSIENT_RETRY_DELAY_MS;
  const sleepFn = options.sleep ?? sleep;
  const log = options.log ?? console.log;
  return {
    baseUrl,
    async control(action, input = {}) {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await readControlResponse(baseUrl, token, action, input);
        } catch (error) {
          if (!isTransientControlError(error) || attempt >= maxTransientRetries) throw error;
          log(
            `OpenMaus control ${action} failed transiently (${error instanceof Error ? error.message : String(error)}); ` +
              `retrying in ${Math.round(retryDelayMs / 1000)}s (attempt ${attempt + 1}/${maxTransientRetries}).`,
          );
          await sleepFn(retryDelayMs);
        }
      }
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

/** An upstream 5xx or unreachable error text (not a 4xx and not a local error). */
function isUpstreamUnavailableMessage(message) {
  if (/(?:institution API|AthenIQ bridge|OpenMausBot)\s+(?:answered (?:HTTP )?5\d\d|reported an error)/i.test(message)) {
    return true;
  }
  if (/Could not reach (?:the AthenIQ|the institution API|the OpenMausBot harness|\S+\/api\/openmaus\/control)/i.test(message)) {
    return true;
  }
  if (/\b(?:answered|HTTP)\s+4\d\d\b/i.test(message)) return false;
  return /fetch failed|timed out|aborted due to timeout|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ENOTFOUND/i.test(
    message,
  );
}

/** Upstream failures that clear when the AthenIQ bridge or OpenMausBot is back. */
function isUpstreamUnavailableError(error) {
  const message = error instanceof Error ? error.message : String(error);
  // The control route answers HTTP 500 for every action error and puts the
  // action's error text in the body, so a wrapped 4xx (wrong token, bad
  // request) or a local error also arrives as a control 500. Judge the action
  // error text, not the wrapper status.
  const wrapper = /^(?:POST|GET) \/api\/openmaus\/control answered HTTP (\d{3}): ([\s\S]*)$/.exec(message);
  if (!wrapper) return isUpstreamUnavailableMessage(message);
  const [, status, detail] = wrapper;
  if (status === "500") {
    return detail === "no error message" || isUpstreamUnavailableMessage(detail);
  }
  // A gateway error from the proxy (Traefik/NPM) carries an HTML body, not JSON.
  return /^(?:502|503|504)$/.test(status) && detail === "no error message";
}

/**
 * Read-only checks: public health, bridge status, snapshot, staff roster and bot
 * models. With `allowUnavailableSnapshot` (the pre-deploy gate) an unavailable
 * AthenIQ snapshot or OpenMausBot bot-model read (5xx or unreachable) is logged
 * and skipped so an upstream outage does not block a deployment; the staff
 * routine preflight stays strict.
 */
export async function preflight(client, options = {}) {
  const log = options.log ?? console.log;
  // 1. Public health (ok, backend, live model, worker heartbeat)
  const health = await fetchHealth(client.baseUrl);
  assert.equal(health.liveModel, true, "OpenMaus reports a live model");
  assert.equal(health.worker?.alive, true, "worker heartbeat is fresh");

  // Bridge status
  const status = await client.control("status");
  assert.equal(status.atheniq?.configured, true, "AthenIQ bridge is configured");
  assert.equal(status.atheniq?.staffEnabled, true, "AthenIQ staff are enabled");

  // AthenIQ status + snapshot
  let snapshot = null;
  let snapshotUnavailable = false;
  try {
    const atheniq = await client.control("atheniq.status");
    assert.equal(atheniq.atheniq?.configured, true, "AthenIQ bridge status is configured");
    snapshot = atheniq.snapshot ?? null;
  } catch (error) {
    if (!options.allowUnavailableSnapshot || !isUpstreamUnavailableError(error)) throw error;
    snapshotUnavailable = true;
    log(
      `AthenIQ snapshot is unavailable (${error instanceof Error ? error.message : String(error)}); ` +
        "continuing the deploy preflight without it.",
    );
  }
  if (!snapshotUnavailable) {
    const snapshotError =
      snapshot?.ok === true ? "" : typeof snapshot?.error === "string" ? snapshot.error : "";
    if (
      options.allowUnavailableSnapshot &&
      snapshotError &&
      isUpstreamUnavailableError(new Error(snapshotError))
    ) {
      snapshotUnavailable = true;
      log(`AthenIQ snapshot is unavailable (${snapshotError}); continuing the deploy preflight without it.`);
    }
  }
  if (!snapshotUnavailable) {
    assert.equal(snapshot?.ok, true, "AthenIQ snapshot is reachable");
    assert.notEqual(snapshot?.configured, false, "AthenIQ snapshot is configured");
    assert.equal(typeof snapshot?.summary?.courses, "number", "AthenIQ snapshot has course counts");
  }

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

  const result = { staff, snapshotUnavailable, botModelsUnavailable: false };
  if (staff.length === 0) return result;

  // Every active staff office must be linked to a bot on the live gateway model.
  // An OpenMausBot outage (5xx or unreachable) is logged and skipped by the
  // pre-deploy gate; a linked bot on the wrong model still fails.
  let bots;
  try {
    bots = (await client.control("openmaus.bots")).bots ?? [];
  } catch (error) {
    if (!options.allowUnavailableSnapshot || !isUpstreamUnavailableError(error)) throw error;
    result.botModelsUnavailable = true;
    log(
      `OpenMausBot bot models are unavailable (${error instanceof Error ? error.message : String(error)}); ` +
        "continuing the deploy preflight without the bot model check.",
    );
    return result;
  }
  const botsById = new Map(bots.map((bot) => [bot.id, bot]));
  for (const member of staff) {
    assert.ok(member.botId, `${member.name}: has a linked OpenMausBot bot`);
    assertLiveModel(member, botsById.get(member.botId), "preflight");
  }
  return result;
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
  if (routines.length === 0) {
    return { skip: "No enabled AthenIQ staff routines found; skipping this cycle.", skipCode: "no-routines" };
  }

  // Idle routines (no open pass with the same title or routine key)
  const tasksBefore = await listTasks(client);
  const idle = routines.filter((routine) => !tasksBefore.some((task) => isOpenPass(task, routine)));
  if (idle.length === 0) {
    return {
      skip: "All enabled AthenIQ staff routines already have open tasks; skipping this cycle.",
      skipCode: "busy",
    };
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

/** Completion guards for one atheniq.operation event: real bot report and snapshot verification. */
function assertOperationEvent(event, taskId) {
  const report = typeof event.payload?.report === "string" ? event.payload.report.trim() : "";
  assert.ok(report.length >= 20, `task ${taskId}: the operation report has a real bot reply`);
  assert.doesNotMatch(report, /^\[From OpenMausBot\b/i, `task ${taskId}: the report is not an OpenMausBot message`);
  assert.notEqual(report, "AthenIQ operation finished.", `task ${taskId}: the report is not a placeholder`);
  assert.match(
    String(event.summary ?? ""),
    /verified against the live institute snapshot/i,
    `task ${taskId}: the operation was verified against the live snapshot`,
  );
  assert.equal(typeof event.payload?.at, "string", `task ${taskId}: the snapshot timestamp is stored`);
  assert.equal(typeof event.payload?.summary?.courses, "number", `task ${taskId}: the snapshot summary is stored`);
  assert.equal(typeof event.payload?.summary?.programs, "number", `task ${taskId}: the snapshot has program counts`);
}

async function requireOperationEvent(client, task) {
  const operation = await client.control("activity.list", { type: "atheniq.operation", taskId: task.id, limit: 20 });
  const event = (operation.activities ?? []).find(
    (candidate) => candidate.type === "atheniq.operation" && candidate.taskId === task.id,
  );
  assert.ok(event, `task ${task.id}: an atheniq.operation activity event was recorded`);
  assertOperationEvent(event, task.id);
  return event;
}

function newestOperationEvent(operation) {
  const events = (operation.activities ?? []).filter((candidate) => candidate.type === "atheniq.operation");
  return [...events].sort((a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? ""))[0] ?? null;
}

/**
 * Wait for fresh evidence: an atheniq.operation event recorded at or after
 * `since` (epoch ms) that passes the report and snapshot guards, polling until
 * `deadline`. After a deploy the new container is already live, so an event
 * recorded after `since` was produced by its worker. Returns null on timeout.
 */
export async function waitForFreshOperation(client, options = {}) {
  const since = options.since;
  assert.ok(Number.isFinite(since), "waitForFreshOperation needs a valid since timestamp");
  const deadline = options.deadline ?? Date.now();
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const sleepFn = options.sleep ?? sleep;
  const now = options.now ?? Date.now;
  for (;;) {
    const operation = await client.control("activity.list", { type: "atheniq.operation", limit: 20 });
    const newest = newestOperationEvent(operation);
    if (newest && Date.parse(newest.createdAt ?? "") >= since) {
      assertOperationEvent(newest, newest.taskId ?? "unknown");
      return { event: newest, ageMs: now() - Date.parse(newest.createdAt ?? "") };
    }
    if (now() >= deadline) return null;
    await sleepFn(pollMs);
  }
}

function formatWaitBudget(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 1) return `${minutes} min`;
  return `${Math.max(1, Math.round(ms / 1000))}s`;
}

/**
 * Start one cycle: preflight, pick an idle routine, trigger run_now and wait
 * for the new task. Returns { status: "skipped", code, reason } or
 * { status: "started", routine, member, task, runStartedAt }.
 */
async function triggerAtheniqCycle(client, options = {}) {
  const preferredRoutine = options.preferredRoutine ?? DEFAULT_PREFERRED_ROUTINE;
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const sleepFn = options.sleep ?? sleep;
  const now = options.now ?? Date.now;
  const log = options.log ?? console.log;

  // Preflight (read-only, no mutation)
  const { staff } = await preflight(client);
  if (staff.length === 0) {
    return { status: "skipped", code: "no-staff", reason: "No active AthenIQ staff offices found; skipping this cycle." };
  }

  const selection = await selectRoutine(client, preferredRoutine, log);
  if (selection.skip) return { status: "skipped", code: selection.skipCode ?? "skipped", reason: selection.skip };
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
  return { status: "started", routine, member, task, runStartedAt };
}

/** Wait for a started task to complete and verify its operation event and bot model. */
async function finishAtheniqCycle(client, started, options = {}) {
  const { routine, member, task, runStartedAt } = started;
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const runTimeoutMs = options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const sleepFn = options.sleep ?? sleep;
  const now = options.now ?? Date.now;
  const log = options.log ?? console.log;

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

/** One routine cycle for the scheduler: trigger an idle routine and wait for it to finish. */
export async function runAtheniqCycle(client, options = {}) {
  const started = await triggerAtheniqCycle(client, options);
  if (started.status === "skipped") return started;
  return finishAtheniqCycle(client, started, options);
}

/**
 * Full live smoke check: preflight, trigger an idle routine when one exists,
 * then require fresh verified evidence that the AthenIQ staff path works on the
 * running container: an atheniq.operation event recorded at or after `since`
 * (epoch ms) that passes the report and snapshot guards.
 *
 * The event does not have to belong to the triggered task. The worker runs one
 * task at a time, so when every routine is busy, or when a backlog holds the
 * triggered task behind older tasks, another routine's task can complete first.
 * That event proves the same path: a staff bot turn on the live gateway, the
 * AthenIQ bridge, and a verified institute snapshot. Returns { status: "ran",
 * busy, triggered, routine, member, task, bot, event, ageMs } or a skipped result.
 */
export async function runAtheniqSmoke(client, options = {}) {
  const now = options.now ?? Date.now;
  const sleepFn = options.sleep ?? sleep;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const runTimeoutMs = options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const log = options.log ?? console.log;
  const begin = now();
  const since = options.since ?? begin;
  assert.ok(Number.isFinite(since), "runAtheniqSmoke needs a valid since timestamp");
  const deadline = begin + startTimeoutMs + runTimeoutMs;

  const started = await triggerAtheniqCycle(client, options);
  if (started.status === "skipped" && started.code !== "busy") return started;
  if (started.status === "skipped") {
    log(`${started.reason} Waiting for a completed AthenIQ staff operation instead.`);
  }

  const evidence = await waitForFreshOperation(client, { since, deadline, pollMs, sleep: sleepFn, now });
  if (!evidence) {
    const budget = formatWaitBudget(deadline - begin);
    let detail = "";
    if (started.status === "started") {
      const latest = (await listTasks(client)).find((candidate) => candidate.id === started.task.id);
      detail = `; the triggered task ${started.task.id} is ${latest?.status ?? "missing"}`;
    }
    assert.fail(`no AthenIQ staff operation was verified after ${new Date(since).toISOString()} within ${budget}${detail}`);
  }

  let bot = null;
  if (started.status === "started") {
    // Post-run check: the member's bot still exists on the live gateway model.
    const botsAfter = (await client.control("openmaus.bots")).bots ?? [];
    bot = botsAfter.find((candidate) => candidate.id === started.member.botId) ?? null;
    assertLiveModel(started.member, bot, "post-run");
  }
  const { event, ageMs } = evidence;
  return {
    status: "ran",
    busy: started.status === "skipped",
    triggered: started.status === "started" && event.taskId === started.task.id,
    routine: started.status === "started" ? started.routine : null,
    member: started.status === "started" ? started.member : null,
    task: started.status === "started" ? started.task : null,
    bot,
    event,
    ageMs,
  };
}

/**
 * Retry a preflight or cycle while the container is still booting (the public
 * health check fails, or the worker has not written a fresh heartbeat yet).
 * Other errors propagate after the last attempt. `maxHealthRetries` is the
 * number of retries after the first failed attempt.
 */
async function withBootWindowRetry(run, options = {}) {
  const maxHealthRetries = options.maxHealthRetries ?? MAX_HEALTH_RETRIES;
  const healthRetryDelayMs = options.healthRetryDelayMs ?? HEALTH_RETRY_DELAY_MS;
  const sleepFn = options.sleep ?? sleep;
  const log = options.log ?? console.log;
  let retries = 0;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (!isBootWindowError(error) || retries >= maxHealthRetries) throw error;
      retries += 1;
      log(`Health preflight not ready yet; retrying in ${healthRetryDelayMs / 1000}s (attempt ${retries}/${maxHealthRetries}).`);
      await sleepFn(healthRetryDelayMs);
    }
  }
}

/** Read-only preflight (health, bridge snapshot, roster, bot models) with boot-window retries. */
export async function preflightWithRetry(client, options = {}) {
  return withBootWindowRetry(() => preflight(client, options), options);
}

export async function runAtheniqCycleWithHealthRetry(client, options = {}) {
  return withBootWindowRetry(() => runAtheniqCycle(client, options), options);
}

export async function runAtheniqSmokeWithHealthRetry(client, options = {}) {
  return withBootWindowRetry(() => runAtheniqSmoke(client, options), options);
}
