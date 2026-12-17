import { getConfig } from "@/lib/config";
import { getPolicies, setPolicy } from "@/lib/domain/repo";
import { openMausRootStatus } from "./controller";
import { OpenMausClient, type OpenMausBot, type OpenMausMessage } from "./client";

export const OPENMAUS_CHAT_POLICY = "openmaus.copilot_chat";

export interface OpenMausChatResult {
  /** True after a message was accepted by the controller bot. */
  attempted: boolean;
  /** The controller's reply, when one arrived before the timeout. */
  reply: string | null;
  /** True when the controller accepted the message but did not answer in time. */
  timedOut?: boolean;
  /** Why a message could not be sent, when attempted is false or no reply arrived. */
  reason?: "not_configured" | "unreachable" | "busy";
}

const defaultSleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isControllerReply(message: OpenMausMessage, botId: string): boolean {
  if (message.kind !== "text" || !(message.text ?? "").trim()) return false;
  if (message.from?.botId) return message.from.botId === botId;
  if (message.role) return message.role === "bot";
  return false;
}

function storedThread(companyId: string, botId: string): string | null {
  const value = getPolicies(companyId)[OPENMAUS_CHAT_POLICY];
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  return record.botId === botId && typeof record.threadId === "string" && record.threadId
    ? record.threadId
    : null;
}

function rememberThread(companyId: string, botId: string, threadId: string): void {
  setPolicy(
    companyId,
    OPENMAUS_CHAT_POLICY,
    { botId, threadId },
    "OpenMausBot conversation thread used by the CopilotKit owner console.",
  );
}

/**
 * Send one owner-console message to the OpenMaus root controller (Dean) and
 * return its reply. The controller has the OpenCompany MCP tools, so the chat
 * uses the same authority and audit trail as the rest of the company.
 *
 * Returns attempted=false when OpenMausBot is not configured, the controller
 * bot cannot be reached, or the bot is busy; the caller can then use the
 * OpenCompany model fallback. Once a message is accepted, a timeout returns
 * attempted=true with no reply so the caller does not send the same request twice.
 */
export async function askOpenMausController(input: {
  companyId: string;
  text: string;
  client?: OpenMausClient;
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<OpenMausChatResult> {
  const config = getConfig();
  const client =
    input.client ??
    (config.integrations.openmaus.baseUrl
      ? new OpenMausClient({
          baseUrl: config.integrations.openmaus.baseUrl,
          token: config.integrations.openmaus.token,
          timeoutMs: config.integrations.openmaus.timeoutMs,
        })
      : null);
  if (!client || !input.text.trim()) return { attempted: false, reply: null, reason: "not_configured" };

  let bots: OpenMausBot[];
  try {
    bots = await client.bots();
  } catch {
    return { attempted: false, reply: null, reason: "unreachable" };
  }

  const controller = openMausRootStatus(input.companyId);
  const names = [...new Set([controller.name, config.integrations.openmaus.controllerName].filter(Boolean))];
  let bot: OpenMausBot | undefined;
  for (const name of names) {
    bot = bots.find((candidate) => candidate.name === name);
    if (bot) break;
  }
  if (!bot) return { attempted: false, reply: null, reason: "unreachable" };
  if (bot.busy) return { attempted: false, reply: null, reason: "busy" };

  let threadId = storedThread(input.companyId, bot.id);
  let before: OpenMausMessage[] = [];
  if (threadId) {
    try {
      before = await client.messages(threadId);
    } catch {
      threadId = null;
    }
  }
  if (!threadId) {
    try {
      threadId = (await client.createTask(bot.id, "OPENco. owner console")).threadId;
      rememberThread(input.companyId, bot.id, threadId);
      before = [];
    } catch {
      return { attempted: false, reply: null, reason: "unreachable" };
    }
  }

  const beforeIds = new Set(before.map((message) => message.id));
  try {
    await client.sendMessage(bot.id, input.text.trim(), threadId);
  } catch {
    return { attempted: false, reply: null, reason: "unreachable" };
  }

  const sleep = input.sleep ?? defaultSleep;
  const timeoutMs = input.timeoutMs ?? 45_000;
  const pollMs = input.pollMs ?? 800;
  const deadline = Date.now() + timeoutMs;
  let reply = "";
  let idleSeen = 0;

  while (Date.now() < deadline) {
    await sleep(pollMs);
    let after: OpenMausMessage[];
    try {
      after = await client.messages(threadId);
    } catch {
      break;
    }
    const fresh = after.filter(
      (message) => !beforeIds.has(message.id) && isControllerReply(message, bot.id),
    );
    if (fresh.length) reply = fresh.at(-1)!.text!.trim();

    let current: OpenMausBot | undefined;
    try {
      current = (await client.bots()).find((candidate) => candidate.id === bot.id);
    } catch {
      current = undefined;
    }
    if (reply && current && !current.busy) {
      idleSeen += 1;
      if (idleSeen >= 2) return { attempted: true, reply };
    } else {
      idleSeen = 0;
    }
  }

  return { attempted: true, reply: reply || null, timedOut: !reply };
}

/**
 * Check the stored controller thread for a reply to a message that was already
 * accepted by the bot. The deck uses this when the first wait timed out, so the
 * owner can close the screen and the worker can still pick up the answer later.
 */
export async function pollOpenMausControllerReply(input: {
  companyId: string;
  sentAt: string;
  client?: OpenMausClient;
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<OpenMausChatResult> {
  const config = getConfig();
  const client =
    input.client ??
    (config.integrations.openmaus.baseUrl
      ? new OpenMausClient({
          baseUrl: config.integrations.openmaus.baseUrl,
          token: config.integrations.openmaus.token,
          timeoutMs: config.integrations.openmaus.timeoutMs,
        })
      : null);
  if (!client) return { attempted: false, reply: null, reason: "not_configured" };

  let bots: OpenMausBot[];
  try {
    bots = await client.bots();
  } catch {
    return { attempted: false, reply: null, reason: "unreachable" };
  }
  const controller = openMausRootStatus(input.companyId);
  const names = [...new Set([controller.name, config.integrations.openmaus.controllerName].filter(Boolean))];
  let bot: OpenMausBot | undefined;
  for (const name of names) {
    bot = bots.find((candidate) => candidate.name === name);
    if (bot) break;
  }
  if (!bot) return { attempted: false, reply: null, reason: "unreachable" };
  const threadId = storedThread(input.companyId, bot.id);
  if (!threadId) return { attempted: true, reply: null, timedOut: true, reason: "unreachable" };

  const sleep = input.sleep ?? defaultSleep;
  const timeoutMs = input.timeoutMs ?? 0;
  const pollMs = input.pollMs ?? 800;
  const deadline = Date.now() + timeoutMs;
  const sentAtMs = Date.parse(input.sentAt);
  let reply = "";

  for (;;) {
    let after: OpenMausMessage[];
    try {
      after = await client.messages(threadId);
    } catch {
      return { attempted: true, reply: reply || null, timedOut: !reply, reason: "unreachable" };
    }
    const fresh = after.filter(
      (message) =>
        isControllerReply(message, bot!.id) &&
        (!message.createdAt || !Number.isFinite(sentAtMs) || Date.parse(message.createdAt) >= sentAtMs),
    );
    if (fresh.length) reply = fresh.at(-1)!.text!.trim();

    let current: OpenMausBot | undefined;
    try {
      current = (await client.bots()).find((candidate) => candidate.id === bot!.id);
    } catch {
      current = undefined;
    }
    if (reply && (!current || !current.busy)) return { attempted: true, reply };
    if (Date.now() >= deadline) break;
    await sleep(pollMs);
  }
  return { attempted: true, reply: reply || null, timedOut: !reply };
}
