#!/usr/bin/env node
/**\
 * Production scheduler for AthenIQ staff routines.
 *
 * Runs enabled AthenIQ staff routines on a configurable interval.
 * Uses the same completion guards as the live smoke check (reply + acknowledged
 * successful digest) and live gateway models (openaiCompat / auto-pro-coding).
 *
 * Triggers via `node scripts/atheniq-staff-scheduler.mjs` or from a CI/GitHub
 * Actions workflow. Manual `routines.run_now` calls continue to work alongside
 * the scheduler.
 *
 * Environment variables (all optional, all documented):
 *   ATHENIQ_SCHEDULE_INTERVAL_MS   = polling interval (default: 300000 = 5m)
 *   ATHENIQ_SCHEDULE_START_TIMEOUT_MS = time to wait for task creation (default: 600000 = 10m)
 *   ATHENIQ_SCHEDULE_RUN_TIMEOUT_MS = time to wait for task completion (default: 900000 = 15m)
 *   ATHENIQ_SMOKE_ROUTINE          = preferred routine name (default: "AthenIQ: admissions decisions sweep")
 *   ATHENIQ_SMOKE_TIMEOUT_MS       = per-turn timeout for the gateway turn (default: 900000 = 15m, matches smoke)
 *   ATHENIQ_SMOKE_POLL_MS          = poll interval (default: 5000 = 5s)
 */

import assert from "node:assert/strict";

const BASE_URL = (process.env.OPENCOMPANY_URL?.trim() || "https://opencompany.innotel.site").replace(/\/+$/, "");
const TOKEN = (process.env.OPENMAUS_CONTROL_TOKEN ?? "").trim();

// Configurable timeouts (drive the scheduler and are also used by the smoke check)
const SCHEDULE_INTERVAL_MS = Number(process.env.ATHENIQ_SCHEDULE_INTERVAL_MS) || 300_000; // 5m
const START_TIMEOUT_MS = Number(process.env.ATHENIQ_SCHEDULE_START_TIMEOUT_MS) || 600_000; // 10m
const RUN_TIMEOUT_MS = Number(process.env.ATHENIQ_SCHEDULE_RUN_TIMEOUT_MS) || 900_000; // 15m
const POLL_MS = Number(process.env.ATHENIQ_SMOKE_POLL_MS) || 5_000;

// Preferred routine name (matches the smoke check default)
const PREFERRED_ROUTINE = process.env.ATHENIQ_SMOKE_ROUTINE?.trim() || "AthenIQ: admissions decisions sweep";

// Per-turn timeout for the gateway model call (configurable, documented default matches smoke)
const TURN_TIMEOUT_MS = Number(process.env.ATHENIQ_SMOKE_TIMEOUT_MS) || 900_000;

// If no control token, exit gracefully (smoke check + scheduler both require it)
if (!TOKEN) {
  console.error("AthenIQ staff scheduler failed: OPENMAUS_CONTROL_TOKEN is not set.");
  process.exit(1);
}

async function main() {
  console.log(`AthenIQ staff scheduler started (interval=${Math.round(SCHEDULE_INTERVAL_MS / 1000)}s)`);

  while (true) {
    try {
      await runCycle();
    } catch (error) {
      console.error(`AthenIQ staff scheduler cycle error: ${error instanceof Error ? error.message : String(error)}`);
    }
    await sleep(SCHEDULE_INTERVAL_MS);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchControl(path, init = {}) {
  const url = `${BASE_URL}${path}`;
  const headers = {
    accept: "application/json",
    ...(init.body ? { "content-type": "application/json" } : {}),
    ...(init.headers ?? {}),
    authorization: `Bearer ${TOKEN}`,
  };
  const body = init.body ? JSON.stringify(init.body) : undefined;
  const signal = init.signal || AbortSignal.timeout(60_000);
  let response;
  try {
    const initWithBody = {
      ...init,
      headers,
      body,
      signal,
    };
    response = await fetch(url, initWithBody);
  } catch (error) {
    throw new Error(`Could not reach ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let data;
  try {
    data = JSON.parse(await response.text());
  } catch {
    data = {};
  }
  if (!response.ok) {
    const detail = typeof data?.error === "string" ? data.error : "no error message";
    throw new Error(`${init.method ?? "GET"} ${path} answered HTTP ${response.status}: ${detail}`);
  }
  if (data?.ok === false) throw new Error(data.error ?? "Control action failed.");
  return data;
}

async function control(action, input = {}) {
  if (action === "status") {
    return await fetchControl("/api/openmaus/control", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
  }
  return await fetchControl("/api/openmaus/control", {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}` },
    body: { action, ...input },
  });
}

function assertLiveModel(bot, label) {
  if (!bot) throw new Error(`${label}: bot not found`);
  if (bot.modelSelection?.instanceId !== "openaiCompat") {
    throw new Error(`${label}: bot uses ${bot.modelSelection?.instanceId}, expected openaiCompat`);
  }
  if (!bot.modelSelection?.model) {
    throw new Error(`${label}: bot has no gateway model`);
  }
}

async function fetchHealth() {
  const response = await fetch(`${BASE_URL}/api/health`);
  if (!response.ok) throw new Error("Public health check failed");
  const body = await response.json().catch(() => null);
  if (!body || body.ok !== true) throw new Error("Public health check failed");
  if (body.backend !== "openmaus") throw new Error("Company backend is not openmaus");
  return body;
}

async function runCycle() {
  // 1. Preflight: validate health and config (read-only, no mutation)
  const health = await fetchHealth();

  const status = await control("status");
  if (status.atheniq?.configured !== true) throw new Error("AthenIQ bridge not configured");
  if (status.atheniq?.staffEnabled !== true) throw new Error("AthenIQ staff are not enabled");

  const atheniq = await control("atheniq.status");
  if (atheniq.atheniq?.configured !== true) throw new Error("AthenIQ bridge status not configured");
  if (!atheniq.snapshot?.ok) throw new Error("AthenIQ snapshot not reachable");

  // 2. Read the roster and policies
  const employees = (await control("employees.list")).employees ?? [];
  const activeEmployeeIds = new Set(employees.map((e) => e.id));
  const policies = (await control("policies.list")).policies ?? {};

  // Build the staff roster from policies
  const roster = Array.isArray(policies["atheniq.staff"]?.staff) ? policies["atheniq.staff"].staff : [];
  const staff = roster
    .filter((entry) => typeof entry.employeeId === "string" && activeEmployeeIds.has(entry.employeeId))
    .map((entry) => ({
      ...entry,
      botId: typeof policies[`openmaus.bot_binding.${entry.employeeId}`]?.botId === "string"
        ? policies[`openmaus.bot_binding.${entry.employeeId}`].botId
        : null,
      botName: typeof policies[`openmaus.bot_binding.${entry.employeeId}`]?.botName === "string"
        ? policies[`openmaus.bot_binding.${entry.employeeId}`].botName
        : null,
    }));

  if (staff.length === 0) {
    console.log("No active AthenIQ staff offices found; skipping this cycle.");
    return;
  }

  const botsBefore = (await control("openmaus.bots")).bots ?? [];
  const botsById = new Map(botsBefore.map((bot) => [bot.id, bot]));

  // 3. List enabled AthenIQ staff routines
  const routines = ((await control("routines.list")).routines ?? []).filter(
    (routine) =>
      typeof routine.name === "string" &&
      routine.name.startsWith("AthenIQ:") &&
      (routine.enabled === true || routine.enabled === 1)
  );

  if (routines.length === 0) {
    console.log("No enabled AthenIQ staff routines found; skipping this cycle.");
    return;
  }

  // 4. For each enabled routine that is idle (no running task with same title), run it now
  const tasksBefore = (await control("tasks.list")).tasks ?? [];
  const baselineIds = new Set(tasksBefore.map((task) => task.id));
  const activeTitles = new Set(
    tasksBefore.filter((task) => ["pending", "running"].includes(task.status)).map((task) => task.title)
  );

  const idle = routines.filter((routine) => !activeTitles.has(routine.name));

  if (idle.length === 0) {
    console.log("All enabled AthenIQ staff routines already have open tasks; skipping this cycle.");
    return;
  }

  console.log(`Found ${idle.length} idle AthenIQ staff routine(s).`);

  const routine = idle.find((c) => c.name === PREFERRED_ROUTINE) ?? idle[0];
  if (!routine.assigneeId) {
    throw new Error(`Routine ${routine.name} has no assigneeId; cannot run.`);
  }

  const member = staff.find((s) => s.employeeId === routine.assigneeId);
  if (!member) {
    throw new Error(`Routine ${routine.name}: assignee ${routine.assigneeId} is not an active AthenIQ staff office.`);
  }

  // Verify the bot uses the live gateway model (same guard as smoke check)
  const botBefore = botsById.get(member.botId);
  assertLiveModel(botBefore, "scheduler-preflight");

  // 5. Trigger run_now (same path as manual smoke)
  const requested = await control("routines.run_now", { routineId: routine.id });
  if (requested.runRequested !== true) {
    throw new Error(`routines.run_now was not accepted for ${routine.name}`);
  }
  console.log(`Triggered routines.run_now for ${routine.name}`);

  // 6. Wait for task creation (within start timeout)
  let task = null;
  const startDeadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < startDeadline) {
    await sleep(POLL_MS);
    const tasks = (await control("tasks.list")).tasks ?? [];
    task = tasks.find(
      (c) => !baselineIds.has(c.id) && c.title === routine.name && c.assigneeId === routine.assigneeId
    );
    if (task) break;
  }
  if (!task) throw new Error(`Routine ${routine.name}: task not created within ${Math.round(START_TIMEOUT_MS / 1000)}s`);
  console.log(`Task ${task.id} created for ${routine.name} on bot ${member.botName} (${member.botId}).`);

  // 7. Wait for task completion (within run timeout)
  const runDeadline = Date.now() + RUN_TIMEOUT_MS;
  let latest = task;
  while (Date.now() < runDeadline) {
    await sleep(POLL_MS);
    const tasks = (await control("tasks.list")).tasks ?? [];
    latest = tasks.find((c) => c.id === task.id) ?? latest;
    if (["completed", "failed", "blocked", "cancelled"].includes(latest.status)) break;
  }
  if (latest.status !== "completed") {
    throw new Error(`Routine task ${task.id} (${routine.name}) ended as ${latest.status}`);
  }
  console.log(`Routine ${routine.name} task ${task.id} completed.`);

  // 8. Verify completion guards: operation event with real bot report + snapshot verification
  const operation = await control("activity.list", { type: "atheniq.operation", taskId: task.id, limit: 20 });
  const event = (operation.activities ?? []).find(
    (c) => c.type === "atheniq.operation" && c.taskId === task.id
  );
  if (!event) throw new Error(`Task ${task.id}: no atheniq.operation activity event recorded`);

  const report = typeof event.payload?.report === "string" ? event.payload.report.trim() : "";
  if (report.length < 20) throw new Error(`Task ${task.id}: report too short (no real bot reply)`);
  if (/^\[From OpenMausBot\b/i.test(report)) throw new Error(`Task ${task.id}: report is an OpenMausBot message, not a bot reply`);
  if (report === "AthenIQ operation finished.") throw new Error(`Task ${task.id}: report is a placeholder`);

  if (
    !/verified against the live institute snapshot/i.test(String(event.summary ?? ""))
  ) {
    throw new Error(`Task ${task.id}: operation not verified against the live snapshot`);
  }

  if (typeof event.payload?.at !== "string") throw new Error(`Task ${task.id}: snapshot timestamp not stored`);
  if (typeof event.payload?.summary?.courses !== "number")
    throw new Error(`Task ${task.id}: snapshot summary courses count not stored`);
  if (typeof event.payload?.summary?.programs !== "number")
    throw new Error(`Task ${task.id}: snapshot summary programs count not stored`);

  console.log(`AthenIQ staff routine ${routine.name} completed successfully (task ${task.id}, ${event.payload.summary.courses} courses, ${event.payload.summary.programs} programs).`);
}

main().catch((error) => {
  console.error(`AthenIQ staff scheduler cycle failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});