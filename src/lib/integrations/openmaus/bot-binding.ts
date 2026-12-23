import { getPolicies, setPolicy } from "@/lib/domain/repo";

/**
 * Bind an OPENco. employee to a specific OpenMausBot bot.
 *
 * Without a binding the OpenMaus backend finds or creates `openco:<employeeId>`.
 * A binding lets an existing staff bot (for example the institute's Registrar)
 * keep its identity, history and name while OpenCompany schedules its work.
 */
export const OPENMAUS_BOT_BINDING_PREFIX = "openmaus.bot_binding.";

export interface OpenMausBotBinding {
  botId: string;
  botName: string;
  linkedAt?: string;
}

export function botBindingPolicyKey(employeeId: string): string {
  return `${OPENMAUS_BOT_BINDING_PREFIX}${employeeId}`;
}

export function getBotBinding(companyId: string, employeeId: string): OpenMausBotBinding | null {
  const raw = getPolicies(companyId)[botBindingPolicyKey(employeeId)];
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.botId !== "string" || !record.botId.trim()) return null;
  return {
    botId: record.botId,
    botName: typeof record.botName === "string" ? record.botName : record.botId,
    linkedAt: typeof record.linkedAt === "string" ? record.linkedAt : undefined,
  };
}

export function listBoundBotIds(companyId: string): Set<string> {
  const ids = new Set<string>();
  for (const [key, value] of Object.entries(getPolicies(companyId))) {
    if (!key.startsWith(OPENMAUS_BOT_BINDING_PREFIX) || !value || typeof value !== "object") continue;
    const botId = (value as Record<string, unknown>).botId;
    if (typeof botId === "string" && botId) ids.add(botId);
  }
  return ids;
}

export function setBotBinding(
  companyId: string,
  employeeId: string,
  bot: { id: string; name: string },
  note: string,
): void {
  setPolicy(
    companyId,
    botBindingPolicyKey(employeeId),
    { botId: bot.id, botName: bot.name, linkedAt: new Date().toISOString() },
    note,
  );
}
