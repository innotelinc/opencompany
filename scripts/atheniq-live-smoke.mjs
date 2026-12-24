#!/usr/bin/env node
/**
 * Live smoke check for the AthenIQ staff bots.
 *
 * Runs against the deployed OpenCompany app (not a local build): it checks the
 * AthenIQ bridge snapshot, reads the staff roster and confirms every active
 * AthenIQ staff bot is already on the live gateway model without repairing it,
 * triggers one enabled AthenIQ staff routine through OpenMausBot, waits for the
 * task to finish, and verifies that the run recorded an `atheniq.operation`
 * activity event with a real bot report.
 *
 * Required: OPENMAUS_CONTROL_TOKEN (same bearer as /api/openmaus/control).
 * Optional: OPENCOMPANY_URL, ATHENIQ_SMOKE_ROUTINE, ATHENIQ_SMOKE_TIMEOUT_MS,
 * ATHENIQ_SMOKE_POLL_MS, ATHENIQ_SMOKE_START_MS.
 */
import assert from "node:assert/strict";

const BASE_URL = (process.env.OPENCOMPANY_URL?.trim() || "https://opencompany.innotel.site").replace(/\/+$/, "");
const TOKEN = (process.env.OPENMAUS_CONTROL_TOKEN ?? "").trim();
// Prefer the lightest staff routine for the gate; a smoke check should catch
// broken models or bridges quickly, not wait on the longest review pass.
const PREFERRED_ROUTINE = process.env.ATHENIQ_SMOKE_ROUTINE?.trim() || "AthenIQ: admissions decisions sweep";
const RUN_TIMEOUT_MS = Number(process.env.ATHENIQ_SMOKE_TIMEOUT_MS) || 900_000;
const START_TIMEOUT_MS = Number(process.env.ATHENIQ_SMOKE_START_MS) || 600_000;
const POLL_MS = Number(process.env.ATHENIQ_SMOKE_POLL_MS) || 5_000;
const REQUEST_TIMEOUT_MS = 60_000;
const LIVE_GATEWAY_INSTANCE = "openaiCompat";

if (!TOKEN) {
  console.error("AthenIQ live smoke failed: OPENMAUS_CONTROL_TOKEN is not set.");
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(path, init = {}) {
  let response;
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      ...init,
      headers: {
        accept: "application/json",
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Could not reach ${BASE_URL}${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      `${init.method ?? "GET"} ${path} answered HTTP ${response.status}: ${body.error ?? "no error message"}`,
    );
  }
  return body;
}

async function control(action, input = {}) {
  const result =
    action === "status"
      ? await request("/api/openmaus/control", { headers: { authorization: `Bearer ${TOKEN}` } })
      : await request("/api/openmaus/control", {
          method: "POST",
          headers: { authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ action, ...input }),
        });
  if (result.ok === false) throw new Error(`Control action ${action} failed: ${result.error ?? "unknown error"}`);
  return result;
}

function modelLabel(bot) {
  return bot?.modelSelection ? `${bot.modelSelection.instanceId}/${bot.modelSelection.model}` : "none";
}

function assertLiveModel(entry, bot, label) {
  assert.ok(bot, `${label}: bot ${entry.botId} exists in OpenMausBot`);
  assert.equal(
    bot.modelSelection?.instanceId,
    LIVE_GATEWAY_INSTANCE,
    `${label}: bot ${entry.name} uses the live gateway instance, got ${modelLabel(bot)}`,
  );
  assert.ok(bot.modelSelection?.model, `${label}: bot ${entry.name} has a gateway model`);
}

async function main() {
  const health = await request("/api/health");
  assert.equal(health.ok, true, "public health is ok");
  assert.equal(health.backend, "openmaus", "company backend is openmaus");
  assert.equal(health.liveModel, true, "OpenMaus reports a live model");
  assert.equal(health.worker?.alive, true, "worker heartbeat is fresh");

  const status = await control("status");
  assert.equal(status.atheniq?.configured, true, "AthenIQ bridge is configured");
  assert.equal(status.atheniq?.staffEnabled, true, "AthenIQ staff are enabled");

  const atheniq = await control("atheniq.status");
  assert.equal(atheniq.atheniq?.configured, true, "AthenIQ bridge status is configured");
  assert.equal(atheniq.snapshot?.ok, true, "AthenIQ snapshot is reachable");
  assert.notEqual(atheniq.snapshot?.configured, false, "AthenIQ snapshot is configured");
  assert.equal(typeof atheniq.snapshot?.summary?.courses, "number", "AthenIQ snapshot has course counts");

  // Read the roster, bindings and models as they are now. Do not call the
  // mutating staff ensure here: a smoke check must catch a missed model sync,
  // not repair it before checking.
  const employees = (await control("employees.list")).employees ?? [];
  const activeEmployeeIds = new Set(employees.map((employee) => employee.id));
  const policies = (await control("policies.list")).policies ?? {};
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
  assert.ok(staff.length > 0, "AthenIQ staff roster has active offices");
  const botsBefore = (await control("openmaus.bots")).bots ?? [];
  const botsById = new Map(botsBefore.map((bot) => [bot.id, bot]));
  for (const member of staff) {
    assert.ok(member.botId, `${member.name}: has a linked OpenMausBot bot`);
    assertLiveModel(member, botsById.get(member.botId), "preflight");
  }

  const tasksBefore = (await control("tasks.list")).tasks ?? [];
  const baselineIds = new Set(tasksBefore.map((task) => task.id));
  const activeTitles = new Set(
    tasksBefore.filter((task) => ["pending", "running"].includes(task.status)).map((task) => task.title),
  );
  const routines = ((await control("routines.list")).routines ?? []).filter(
    (routine) =>
      typeof routine.name === "string" &&
      routine.name.startsWith("AthenIQ:") &&
      (routine.enabled === true || routine.enabled === 1),
  );
  assert.ok(routines.length > 0, "at least one enabled AthenIQ staff routine exists");
  const idle = routines.filter((routine) => !activeTitles.has(routine.name));
  assert.ok(
    idle.length > 0,
    `no idle AthenIQ staff routine: ${routines.map((routine) => routine.name).join(", ")} already have open tasks`,
  );
  const routine = idle.find((candidate) => candidate.name === PREFERRED_ROUTINE) ?? idle[0];
  assert.ok(routine.assigneeId, `routine ${routine.name}: has an assignee`);
  const member = staff.find((candidate) => candidate.employeeId === routine.assigneeId);
  assert.ok(member, `routine ${routine.name}: assignee ${routine.assigneeId} is an AthenIQ staff office`);

  const requested = await control("routines.run_now", { routineId: routine.id });
  assert.equal(requested.runRequested, true, `routine ${routine.name}: run_now was accepted`);

  const runStarted = Date.now();
  let task = null;
  while (Date.now() - runStarted < START_TIMEOUT_MS) {
    await sleep(POLL_MS);
    const tasks = (await control("tasks.list")).tasks ?? [];
    task = tasks.find(
      (candidate) =>
        !baselineIds.has(candidate.id) &&
        candidate.title === routine.name &&
        candidate.assigneeId === routine.assigneeId,
    );
    if (task) break;
  }
  assert.ok(task, `routine ${routine.name}: a new task was created within ${Math.round(START_TIMEOUT_MS / 1000)}s`);
  console.log(`Started ${task.id} (${routine.name}) for ${member.name} on bot ${member.botName} (${member.botId}).`);

  let latest = task;
  while (Date.now() - runStarted < START_TIMEOUT_MS + RUN_TIMEOUT_MS) {
    const tasks = (await control("tasks.list")).tasks ?? [];
    latest = tasks.find((candidate) => candidate.id === task.id) ?? latest;
    if (["completed", "failed", "blocked", "cancelled"].includes(latest.status)) break;
    await sleep(POLL_MS);
  }
  if (latest.status !== "completed") {
    throw new Error(
      `AthenIQ routine task ${task.id} (${routine.name}) ended as ${latest.status}` +
        (latest.blockedReason ? `: ${latest.blockedReason}` : ""),
    );
  }

  const operation = await control("activity.list", { type: "atheniq.operation", taskId: task.id, limit: 20 });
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

  const botsAfter = (await control("openmaus.bots")).bots ?? [];
  assertLiveModel(member, botsAfter.find((bot) => bot.id === member.botId), "post-run");

  console.log(
    "AthenIQ live smoke passed: " +
      JSON.stringify({
        ok: true,
        routine: routine.name,
        employee: member.name,
        botId: member.botId,
        taskId: task.id,
        activityId: event.id,
        model: modelLabel(botsAfter.find((bot) => bot.id === member.botId)),
        courses: event.payload.summary.courses,
        programs: event.payload.summary.programs,
      }),
  );
}

main().catch((error) => {
  console.error(`AthenIQ live smoke failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
