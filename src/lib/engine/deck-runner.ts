import { addSeconds, nowIso } from "@/lib/db";
import { getConfig } from "@/lib/config";
import {
  addDeckUpdate,
  claimDeckCommandById,
  claimNextQueuedDeckCommand,
  claimNextWaitingDeckCommand,
  completeDeckCommand,
  deferDeckCommand,
  failDeckCommand,
  markDeckCommandSent,
  recoverStaleDeckCommands,
  syncDeckActivity,
  type DeckCommand,
} from "@/lib/domain/deck";
import { getCompany, listDecisions, listEmployees, listTasks } from "@/lib/domain/repo";
import { getCompanyProfile, type CompanyProfile } from "@/lib/domain/setup";
import { callModel } from "@/lib/engine/adapters/llm";
import { askOpenMausController, pollOpenMausControllerReply } from "@/lib/integrations/openmaus/chat";

/**
 * Background runner for the persistent command deck.
 *
 * A direction is saved first, then processed here. The OpenMaus controller is
 * asked first; when it accepts the message but has not replied yet, the command
 * moves to "waiting" and later worker ticks poll the same thread for the reply.
 * When OpenMaus is unavailable, the configured company model answers next, and
 * otherwise the deck replies with the current company state so the owner still
 * sees what happened.
 */

export interface DeckRunnerDeps {
  askOpenMaus?: typeof askOpenMausController;
  pollOpenMaus?: typeof pollOpenMausControllerReply;
  callModel?: typeof callModel;
  askTimeoutMs?: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function contextFor(companyId: string, profile: CompanyProfile): string {
  const company = getCompany(companyId);
  const employees = listEmployees(companyId);
  const tasks = listTasks(companyId);
  const open = tasks.filter((task) =>
    ["pending", "running", "blocked", "awaiting_review", "awaiting_approval"].includes(task.status),
  ).length;
  const completed = tasks.filter((task) => task.status === "completed").length;
  const pending = listDecisions(companyId, "pending").length;
  return [
    `Company: ${profile.companyName}`,
    `Mission: ${profile.mission}`,
    `Business idea: ${profile.businessIdea || "not recorded"}`,
    `Address: ${profile.address || "not recorded"}`,
    `Phone: ${profile.phone || "not recorded"}`,
    `Website: ${profile.website || "not recorded"}`,
    `Assistant: ${profile.assistantName} — ${profile.assistantRole}`,
    `State: ${employees.length} people, ${open} open task(s), ${completed} completed task(s), ${pending} decision(s) waiting, ${
      company?.haltedAt ? "company operations paused" : "company operations running"
    }.`,
  ].join("\n");
}

function systemPrompt(profile: CompanyProfile, context: string): string {
  return [
    `You are ${profile.assistantName}, the platform controller and network admin, and assistant to the President/CEO/Chairman.`,
    `You help direct ${profile.companyName} on the owner's behalf.`,
    "Answer the owner's direction clearly and briefly. Never claim an action succeeded unless the company state shows it.",
    "",
    context,
  ].join("\n");
}

function localReply(companyId: string, profile: CompanyProfile, unavailable: string): string {
  const company = getCompany(companyId);
  const employees = listEmployees(companyId);
  const tasks = listTasks(companyId);
  const open = tasks.filter((task) =>
    ["pending", "running", "blocked", "awaiting_review", "awaiting_approval"].includes(task.status),
  ).length;
  const completed = tasks.filter((task) => task.status === "completed").length;
  const pending = listDecisions(companyId, "pending").length;
  const note = unavailable.trim()
    ? `${unavailable.trim()} No new background work started from this direction yet.`
    : `${profile.assistantName} is not connected to a live assistant backend in this mode, so no work started from this direction yet.`;
  return [
    `Direction saved for ${profile.companyName}.`,
    note,
    "",
    `Current state: ${employees.length} people, ${open} open task(s), ${completed} completed task(s), ${pending} decision(s) waiting.${
      company?.haltedAt ? " Company operations are paused by emergency stop." : ""
    }`,
  ].join("\n");
}

async function continueWaiting(command: DeckCommand, deps: DeckRunnerDeps): Promise<void> {
  const config = getConfig();
  const profile = getCompanyProfile(command.companyId);
  const started = Date.parse(command.createdAt);
  if (Number.isFinite(started) && Date.now() - started > 30 * 60_000) {
    failDeckCommand({
      companyId: command.companyId,
      commandId: command.id,
      error: `${profile.assistantName} did not reply within 30 minutes. The direction is kept here; send it again to retry.`,
    });
    return;
  }

  const canPoll = Boolean(deps.pollOpenMaus || config.integrations.openmaus.baseUrl);
  if (!canPoll) {
    deferDeckCommand({
      companyId: command.companyId,
      commandId: command.id,
      status: "queued",
      mode: "pending",
      nextAttemptAt: addSeconds(nowIso(), 10),
      message: "OpenMausBot is not configured, so the direction was put back in the queue.",
    });
    return;
  }

  const poll = deps.pollOpenMaus ?? pollOpenMausControllerReply;
  const result = await poll({
    companyId: command.companyId,
    sentAt: command.sentAt ?? command.createdAt,
    timeoutMs: 2_000,
    pollMs: 500,
  });
  if (result.reply) {
    completeDeckCommand({
      companyId: command.companyId,
      commandId: command.id,
      response: result.reply,
      mode: "openmaus",
    });
    return;
  }
  const delaySeconds = result.reason === "unreachable" ? 15 : 5;
  deferDeckCommand({
    companyId: command.companyId,
    commandId: command.id,
    status: "waiting",
    mode: "openmaus_wait",
    nextAttemptAt: addSeconds(nowIso(), delaySeconds),
  });
}

async function runClaimed(command: DeckCommand, deps: DeckRunnerDeps): Promise<void> {
  if (command.mode === "openmaus_wait") {
    await continueWaiting(command, deps);
    return;
  }

  const config = getConfig();
  const profile = getCompanyProfile(command.companyId);
  const assistant = profile.assistantName;
  let unavailable = "";

  const canAskOpenMaus = Boolean(deps.askOpenMaus || config.integrations.openmaus.baseUrl);
  if (canAskOpenMaus) {
    addDeckUpdate(
      command.companyId,
      command.id,
      "update",
      command.attempts <= 1 ? `Sent to ${assistant}.` : `Trying ${assistant} again.`,
    );
    markDeckCommandSent(command.companyId, command.id, "openmaus");
    const ask = deps.askOpenMaus ?? askOpenMausController;
    const result = await ask({
      companyId: command.companyId,
      text: command.body,
      timeoutMs: deps.askTimeoutMs ?? 20_000,
    });
    if (result.reply) {
      completeDeckCommand({
        companyId: command.companyId,
        commandId: command.id,
        response: result.reply,
        mode: "openmaus",
      });
      return;
    }
    if (result.attempted && result.timedOut) {
      deferDeckCommand({
        companyId: command.companyId,
        commandId: command.id,
        status: "waiting",
        mode: "openmaus_wait",
        nextAttemptAt: addSeconds(nowIso(), 5),
        message: `${assistant} is working on this now. The deck keeps the direction and will show the reply when it arrives.`,
      });
      return;
    }
    if (!result.attempted && result.reason === "busy") {
      if (command.attempts < 12) {
        deferDeckCommand({
          companyId: command.companyId,
          commandId: command.id,
          status: "queued",
          mode: "openmaus",
          nextAttemptAt: addSeconds(nowIso(), Math.min(30, 5 * command.attempts)),
          message: `${assistant} is busy with other work. Your direction stays queued and will try again.`,
        });
        return;
      }
      unavailable = `${assistant} is still busy with other work.`;
    } else if (!result.attempted) {
      unavailable = `${assistant} could not be reached through OpenMausBot right now.`;
    } else {
      unavailable = `${assistant} has not answered yet.`;
    }
  }

  if (deps.callModel || config.openai.apiKey) {
    const call = deps.callModel ?? callModel;
    try {
      addDeckUpdate(command.companyId, command.id, "update", `Asked the company model for ${assistant}.`);
      const context = contextFor(command.companyId, profile);
      const response = await call(
        [
          { role: "system", content: systemPrompt(profile, context) },
          { role: "user", content: command.body },
        ],
        [],
        AbortSignal.timeout(120_000),
        command.companyId,
      );
      const content = response.message.content?.trim();
      if (content) {
        completeDeckCommand({
          companyId: command.companyId,
          commandId: command.id,
          response: content,
          mode: "model",
        });
        return;
      }
      unavailable = `${unavailable ? `${unavailable} ` : ""}The model returned no answer.`;
    } catch (error) {
      const detail = errorMessage(error).slice(0, 180);
      if (command.attempts < 3) {
        deferDeckCommand({
          companyId: command.companyId,
          commandId: command.id,
          status: "queued",
          mode: "model",
          nextAttemptAt: addSeconds(nowIso(), 15),
          message: `The model could not answer (${detail}). Retrying shortly.`,
        });
        return;
      }
      unavailable = `${unavailable ? `${unavailable} ` : ""}The model could not answer: ${detail}`;
    }
  }

  completeDeckCommand({
    companyId: command.companyId,
    commandId: command.id,
    response: localReply(command.companyId, profile, unavailable),
    mode: "local",
  });
}

/** Start one specific direction at once (called after the browser posts it). */
export async function processDeckCommand(commandId: string, deps: DeckRunnerDeps = {}): Promise<void> {
  const command = claimDeckCommandById(commandId);
  if (!command) return;
  try {
    await runClaimed(command, deps);
  } catch (error) {
    failDeckCommand({ companyId: command.companyId, commandId: command.id, error: errorMessage(error) });
  }
}

/**
 * One worker pass for a company: recover stale work, copy new activity onto
 * open commands, then process one due queued or waiting direction.
 */
export async function processDeckCompanyTick(companyId: string, deps: DeckRunnerDeps = {}): Promise<boolean> {
  recoverStaleDeckCommands(companyId);
  syncDeckActivity(companyId);

  const queued = claimNextQueuedDeckCommand(companyId);
  if (queued) {
    try {
      await runClaimed(queued, deps);
    } catch (error) {
      failDeckCommand({ companyId, commandId: queued.id, error: errorMessage(error) });
    }
    return true;
  }

  const waiting = claimNextWaitingDeckCommand(companyId);
  if (waiting) {
    try {
      await continueWaiting(waiting, deps);
    } catch (error) {
      failDeckCommand({ companyId, commandId: waiting.id, error: errorMessage(error) });
    }
    return true;
  }
  return false;
}
