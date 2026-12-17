import { getConfig } from "@/lib/config";
import { pickBestModel, purposeForWork, type ModelChoice, type ModelPurpose } from "@/lib/engine/model-select";
import { OpenMausClient, type OpenMausBot, type OpenMausModelSelection } from "./client";

/**
 * Keep OpenMausBot's bots on a live, appropriate gateway model.
 *
 * The bots used to be pinned to `auto/best-free`, a free route that can vanish
 * upstream and return `unknown_model`. OpenMausBot stores the model per bot and
 * per thread, so this sync chooses the best live route for each bot's work and
 * updates the bot (with its thread id, which moves every thread to the model).
 */

export const OPENMAUS_COMPAT_INSTANCE = "openaiCompat";
export const OPENMAUS_LEGACY_FREE_MODEL = "auto/best-free";

const CACHE_TTL_MS = 5 * 60 * 1000;
const modelCache = new Map<ModelPurpose, { at: number; choice: ModelChoice | null }>();

export function botPurpose(bot: Pick<OpenMausBot, "name" | "title" | "description">): ModelPurpose {
  return purposeForWork({
    title: bot.title ?? "",
    description: `${bot.name ?? ""} ${bot.description ?? ""}`,
    brief: /\b(milo|quinn|dean|avery|kira|root controller|head of ai)\b/i.test(
      `${bot.name ?? ""} ${bot.title ?? ""} ${bot.description ?? ""}`,
    )
      ? "website react redesign browser coding preview"
      : "",
  });
}

/** Best live gateway model for a purpose, cached for a few minutes. */
export async function pickOpenMausModel(purpose: ModelPurpose): Promise<ModelChoice | null> {
  const now = Date.now();
  const cached = modelCache.get(purpose);
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.choice;
  const choice = await pickBestModel({ purpose, limit: 6 });
  // Do not cache a failed lookup: the next job or worker start should retry.
  if (choice) modelCache.set(purpose, { at: now, choice });
  return choice;
}

export function clearOpenMausModelCache(): void {
  modelCache.clear();
}

export function needsModelSelection(bot: Pick<OpenMausBot, "modelSelection">): boolean {
  const selection = bot.modelSelection;
  if (!selection) return true;
  if (selection.instanceId !== OPENMAUS_COMPAT_INSTANCE) return false;
  return !selection.model || selection.model === OPENMAUS_LEGACY_FREE_MODEL || /^auto\/.*free/i.test(selection.model);
}

export interface OpenMausModelSyncResult {
  ok: boolean;
  dryRun: boolean;
  choices: Partial<Record<ModelPurpose, string>>;
  updated: Array<{ id: string; name: string; from: string; to: string }>;
  unchanged: number;
  skipped: number;
  error?: string;
}

function configuredClient(client?: OpenMausClient): OpenMausClient {
  if (client) return client;
  const config = getConfig().integrations.openmaus;
  return new OpenMausClient({ baseUrl: config.baseUrl, token: config.token, timeoutMs: config.timeoutMs });
}

function selectionFor(bot: OpenMausBot, choices: Partial<Record<ModelPurpose, ModelChoice>>): OpenMausModelSelection | null {
  const purpose = botPurpose(bot);
  const choice = choices[purpose] ?? choices.coding ?? choices.chat ?? Object.values(choices)[0];
  return choice ? { instanceId: OPENMAUS_COMPAT_INSTANCE, model: choice.model } : null;
}

/**
 * Select a live model per purpose and move every gateway-backed bot onto it.
 * Non-gateway bots (for example a separate Groq account) are left alone.
 */
export async function syncOpenMausBotModels(options: {
  client?: OpenMausClient;
  dryRun?: boolean;
  force?: boolean;
} = {}): Promise<OpenMausModelSyncResult> {
  const result: OpenMausModelSyncResult = {
    ok: true,
    dryRun: options.dryRun === true,
    choices: {},
    updated: [],
    unchanged: 0,
    skipped: 0,
  };
  if (!getConfig().integrations.openmaus.baseUrl && !options.client) {
    return { ...result, ok: false, error: "OpenMausBot is not configured." };
  }
  let client: OpenMausClient;
  try {
    client = configuredClient(options.client);
  } catch (error) {
    return { ...result, ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  let bots: OpenMausBot[];
  try {
    bots = await client.bots();
  } catch (error) {
    return { ...result, ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  const purposes = new Set<ModelPurpose>();
  for (const bot of bots) {
    const instance = bot.modelSelection?.instanceId;
    if (!instance || instance === OPENMAUS_COMPAT_INSTANCE) purposes.add(botPurpose(bot));
  }
  if (purposes.size === 0) return { ...result, unchanged: bots.length };

  const choices: Partial<Record<ModelPurpose, ModelChoice>> = {};
  for (const purpose of purposes) {
    const choice = await pickOpenMausModel(purpose);
    if (choice) {
      choices[purpose] = choice;
      result.choices[purpose] = choice.model;
    }
  }
  if (Object.keys(choices).length === 0) {
    return { ...result, ok: false, error: "No live gateway model answered the check." };
  }

  for (const bot of bots) {
    const current = bot.modelSelection;
    const instance = current?.instanceId;
    if (instance && instance !== OPENMAUS_COMPAT_INSTANCE) {
      result.skipped += 1;
      continue;
    }
    const target = selectionFor(bot, choices);
    if (!target) {
      result.skipped += 1;
      continue;
    }
    if (current?.instanceId === target.instanceId && current.model === target.model && !options.force) {
      result.unchanged += 1;
      continue;
    }
    const from = current?.model ?? "none";
    if (!options.dryRun) {
      const threadId = bot.threadId ?? bot.tasks?.[0]?.threadId;
      try {
        await client.updateBotModel(bot.id, target, threadId);
      } catch (error) {
        // A single bot's refusal must not stop the others from being fixed.
        result.skipped += 1;
        result.error = `${bot.name}: ${error instanceof Error ? error.message : String(error)}`;
        continue;
      }
    }
    result.updated.push({ id: bot.id, name: bot.name, from, to: target.model });
  }
  return result;
}
