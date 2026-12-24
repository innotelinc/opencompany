#!/usr/bin/env node
/**
 * Shared AthenIQ staff routine logic for scripts/atheniq-staff-scheduler.mjs
 * and scripts/atheniq-live-smoke.mjs.
 *
 * Contains the control client, the preflight (public health, bridge status,
 * staff roster and live model checks), the routine run (idle selection,
 * run_now trigger, task creation wait, task completion wait) and the
 * completion guards (atheniq.operation event with a real bot report and
 * snapshot verification).
 */
import assert from "node:assert/strict";

const REQUEST_TIMEOUT_MS = 60_000;

export const LIVE_GATEWAY_INSTANCE = "openaiCompat";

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

async function preflight(client) {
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

export async function runAtheniqCycle(client, options = {}) {
  const preferredRoutine = options.preferredRoutine ?? "AthenIQ: admissions decisions sweep";
  const startTimeoutMs = options.startTimeoutMs ?? 600_000; // 10m
  const runTimeoutMs = options.runTimeoutMs ?? 900_000; // 15m
  const pollMs = options.pollMs ?? 5_000;

  // Preflight (read-only, no mutation)
  const { staff } = await preflight(client);
  if (staff.length === 0) {
    return { status: "skipped", reason: "No active AthenIQ staff offices found; skipping this cycle." };
  }

  // Enabled AthenIQ staff routines
  const routines = ((await client.control("routines.list")).routines ?? []).filter(
    (routine) =>
      typeof routine.name === "string" &&
      routine.name.startsWith("AthenIQ:") &&
      (routine.enabled === true || routine.enabled === 1),
  );
  if (routines.length === 0) {
    return { status: "skipped", reason: "No enabled AthenIQ staff routines found; skipping this cycle." };
  }

  // Idle routines (no running task with the same title)
  const tasksBefore = (await client.control("tasks.list")).tasks ?? [];
  const baselineIds = new Set(tasksBefore.map((task) => task.id));
  const activeTitles = new Set(
    tasksBefore.filter((task) => ["pending", "running"].includes(task.status)).map((task) => task.title),
  );
  const idle = routines.filter((routine) => !activeTitles.has(routine.name));
  if (idle.length === 0) {
    return { status: "skipped", reason: "All enabled AthenIQ staff routines already have open tasks; skipping this cycle." };
  }

  console.log(`Found ${idle.length} idle AthenIQ staff routine(s).`);

  // Pick the preferred idle routine, else the first idle one
  const routine = idle.find((candidate) => candidate.name === preferredRoutine) ?? idle[0];
  assert.ok(routine.assigneeId, `routine ${routine.name}: has an assignee`);
  const member = staff.find((candidate) => candidate.employeeId === routine.assigneeId);
  assert.ok(member, `routine ${routine.name}: assignee ${routine.assigneeId} is an AthenIQ staff office`);

  // Trigger run_now (same path as manual smoke)
  const requested = await client.control("routines.run_now", { routineId: routine.id });
  assert.equal(requested.runRequested, true, `routine ${routine.name}: run_now was accepted`);
  console.log(`Triggered routines.run_now for ${routine.name}`);

  // Total run budget for task creation + completion (matches the smoke check)
  const runStartedAt = Date.now();

  // Wait for task creation (within start timeout)
  let task = null;
  const startDeadline = Date.now() + startTimeoutMs;
  while (Date.now() < startDeadline) {
    await sleep(pollMs);
    const tasks = (await client.control("tasks.list")).tasks ?? [];
    task = tasks.find(
      (candidate) => !baselineIds.has(candidate.id) && candidate.title === routine.name && candidate.assigneeId === routine.assigneeId,
    );
    if (task) break;
  }
  assert.ok(task, `routine ${routine.name}: a new task was created within ${Math.round(startTimeoutMs / 1000)}s`);
  console.log(`Task ${task.id} created for ${routine.name} on bot ${member.botName} (${member.botId}).`);

  // Wait for task completion (within the total run budget)
  const runDeadline = runStartedAt + startTimeoutMs + runTimeoutMs;
  let latest = task;
  while (Date.now() < runDeadline) {
    await sleep(pollMs);
    const tasks = (await client.control("tasks.list")).tasks ?? [];
    latest = tasks.find((candidate) => candidate.id === task.id) ?? latest;
    if (["completed", "failed", "blocked", "cancelled"].includes(latest.status)) break;
  }
  assert.equal(
    latest.status,
    "completed",
    `AthenIQ routine task ${task.id} (${routine.name}) ended as ${latest.status}` +
      (latest.blockedReason ? `: ${latest.blockedReason}` : ""),
  );
  console.log(`Routine ${routine.name} task ${task.id} completed.`);

  // Completion guards: operation event with real bot report + snapshot verification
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

  console.log(
    `AthenIQ staff routine ${routine.name} completed successfully (task ${task.id}, ${event.payload.summary.courses} courses, ${event.payload.summary.programs} programs).`,
  );

  // Post-run check: the member's bot still exists on the live gateway model
  const botsAfter = (await client.control("openmaus.bots")).bots ?? [];
  const botAfter = botsAfter.find((bot) => bot.id === member.botId);
  assertLiveModel(member, botAfter, "post-run");

  return { status: "ran", routine, member, task, event, bot: botAfter };
}
