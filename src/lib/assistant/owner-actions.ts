import { createHash, randomBytes } from "node:crypto";
import { actionHash, addSeconds, getDb, newId, nowIso } from "@/lib/db";
import type { Session } from "@/lib/session";
import { getDecision, recordActivity } from "@/lib/domain/repo";
import { haltCompany, submitOwnerBrief } from "@/lib/domain/commands";
import { approveDecision, rejectDecision, requestDecisionRevision } from "@/lib/domain/decisions";
import { openMausClient, openMausStatus } from "@/lib/integrations/openmaus";
import { desktopKey, ensureDesktop } from "@/lib/integrations/desktop";
import { synthesize } from "@/lib/integrations/voice";

/**
 * Owner actions used by the CopilotKit chat.
 *
 * The model can ask for these actions, but the server will not run one until
 * the owner confirms it. Prepare returns a short-lived, single-use token bound
 * to the signed-in owner, the action and its exact arguments. Execute checks
 * that binding again, consumes the token once and writes an audit event with
 * the confirmation id and outcome. The domain commands keep their own checks
 * and audit events too.
 */
export const OWNER_ACTIONS = [
  "submit_customer_brief",
  "decide_pending_request",
  "stop_the_company",
  "ask_openmaus_bot",
  "read_reply_aloud",
  "open_bot_desktop",
] as const;
export type OwnerActionName = (typeof OWNER_ACTIONS)[number];
export const OWNER_ACTION_CONFIRM_TTL_SECONDS = 120;

const ACTION_LABELS: Record<OwnerActionName, string> = {
  submit_customer_brief: "submitting a customer brief",
  decide_pending_request: "deciding a pending request",
  stop_the_company: "stopping the company",
  ask_openmaus_bot: "sending a message to an OpenMausBot bot",
  read_reply_aloud: "reading a reply aloud",
  open_bot_desktop: "opening a bot desktop",
};

export class OwnerActionError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "OwnerActionError";
  }
}

type DecisionActionName = "approve" | "reject" | "revise";

type NormalizedOwnerAction =
  | {
      name: "submit_customer_brief";
      args: { title: string; brief: string; requirements: string; budgetCents?: number };
      summary: string;
    }
  | {
      name: "decide_pending_request";
      args: { decisionId: string; action: DecisionActionName; note?: string; reviewedActionHash?: string };
      summary: string;
    }
  | { name: "stop_the_company"; args: { reason: string }; summary: string }
  | { name: "ask_openmaus_bot"; args: { botId: string; text: string }; summary: string }
  | { name: "read_reply_aloud"; args: { text: string; voice?: string }; summary: string }
  | { name: "open_bot_desktop"; args: { key: string }; summary: string };

export interface PreparedOwnerAction {
  action: OwnerActionName;
  summary: string;
  confirmationToken: string;
  expiresAt: string;
}

export interface OwnerActionDeps {
  sendBotMessage?: (botId: string, text: string) => Promise<{ messageId?: string }>;
  synthesize?: (text: string, options: { voice?: string }) => Promise<{ bytes: Uint8Array; mime: string }>;
  ensureDesktop?: (key: string) => Promise<{ key: string; url?: string; running?: boolean }>;
}

export interface OwnerActionExecution {
  action: OwnerActionName;
  message: string;
  data?: Record<string, unknown>;
  audioBase64?: string;
  audioMime?: string;
}

interface ConfirmationRow {
  id: string;
  company_id: string;
  owner_id: string;
  action: string;
  args_hash: string;
  expires_at: string;
  consumed_at: string | null;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function argsObject(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new OwnerActionError("args must be an object.");
  }
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) throw new OwnerActionError(`${name} is required.`);
  const text = value.trim();
  if (text.length > max) throw new OwnerActionError(`${name} is too long (limit ${max} characters).`);
  return text;
}

function optionalText(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new OwnerActionError(`${name} must be a string.`);
  const text = value.trim();
  if (!text) return undefined;
  if (text.length > max) throw new OwnerActionError(`${name} is too long (limit ${max} characters).`);
  return text;
}

function optionalBudget(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const number = typeof value === "string" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number < 0) {
    throw new OwnerActionError("budgetCents must be a non-negative number.");
  }
  return Math.round(number);
}

function requireOwner(session: Session): Session {
  if (session.owner.authority !== "owner") {
    throw new OwnerActionError("Only the company owner can confirm owner actions.", 403);
  }
  return session;
}

function normalizeOwnerAction(session: Session, actionName: string, rawArgs: unknown): NormalizedOwnerAction {
  if (!(OWNER_ACTIONS as readonly string[]).includes(actionName)) {
    throw new OwnerActionError(`Unknown owner action: ${actionName || "(missing)"}.`);
  }
  const input = argsObject(rawArgs);

  switch (actionName as OwnerActionName) {
    case "submit_customer_brief": {
      const title = requiredText(input.title, "title", 200);
      const brief = requiredText(input.brief, "brief", 20_000);
      const requirements = requiredText(input.requirements, "requirements", 40_000);
      const budgetCents = optionalBudget(input.budgetCents);
      const args = budgetCents === undefined ? { title, brief, requirements } : { title, brief, requirements, budgetCents };
      return {
        name: "submit_customer_brief",
        args,
        summary: [
          "Submit this owner brief to the AI company?",
          `Title: ${title}`,
          `Brief: ${truncate(brief, 300)}`,
          `Requirements: ${requirements.length} characters`,
          budgetCents === undefined ? null : `Budget: ${budgetCents} cents`,
        ]
          .filter(Boolean)
          .join("\n"),
      };
    }

    case "decide_pending_request": {
      const decisionId = requiredText(input.decisionId, "decisionId", 120);
      const rawAction = requiredText(input.action, "action", 20);
      if (!["approve", "reject", "revise"].includes(rawAction)) {
        throw new OwnerActionError("action must be approve, reject or revise.");
      }
      const action = rawAction as DecisionActionName;
      const note = optionalText(input.note, "note", 2_000);
      if (action === "revise" && !note) {
        throw new OwnerActionError("Explain what should change before asking for a revision.");
      }
      const decision = getDecision(session.company.id, decisionId);
      if (!decision) throw new OwnerActionError("Decision not found in this company.", 404);
      if (decision.status !== "pending") throw new OwnerActionError(`Decision is already ${decision.status}.`, 409);
      const reviewedActionHash = action === "approve" ? actionHash(decision.action) : undefined;
      const args = { decisionId, action, note, reviewedActionHash };
      const verb = action === "approve" ? "Approve" : action === "reject" ? "Reject" : "Request changes on";
      return {
        name: "decide_pending_request",
        args,
        summary: [
          `${verb} the decision "${decision.title}"?`,
          action === "approve" ? `Proposed action: ${truncate(JSON.stringify(decision.action), 500)}` : null,
          note ? `Note: ${truncate(note, 300)}` : null,
        ]
          .filter(Boolean)
          .join("\n"),
      };
    }

    case "stop_the_company": {
      const reason = requiredText(input.reason, "reason", 2_000);
      return {
        name: "stop_the_company",
        args: { reason },
        summary: `Stop all company work now?\nReason: ${truncate(reason, 300)}`,
      };
    }

    case "ask_openmaus_bot": {
      const botId = requiredText(input.botId, "botId", 200);
      const text = requiredText(input.text, "text", 8_000);
      return {
        name: "ask_openmaus_bot",
        args: { botId, text },
        summary: `Send a message to OpenMausBot "${botId}"?\nMessage: ${truncate(text, 300)}`,
      };
    }

    case "read_reply_aloud": {
      const text = requiredText(input.text, "text", 5_000);
      const voice = optionalText(input.voice, "voice", 200);
      const args = voice ? { text, voice } : { text };
      return {
        name: "read_reply_aloud",
        args,
        summary: [`Read this text aloud?`, `"${truncate(text, 240)}"`, voice ? `Voice: ${voice}` : null]
          .filter(Boolean)
          .join("\n"),
      };
    }

    case "open_bot_desktop": {
      const key = requiredText(input.key, "key", 200);
      try {
        desktopKey(key);
      } catch (error) {
        throw new OwnerActionError(error instanceof Error ? error.message : String(error));
      }
      return {
        name: "open_bot_desktop",
        args: { key },
        summary: `Start an isolated desktop for "${key}" and open it?`,
      };
    }
  }
}

function auditBlocked(
  session: Session,
  action: OwnerActionName,
  reason: string,
  confirmationId: string | null,
): void {
  recordActivity({
    companyId: session.company.id,
    actorType: "human",
    actorId: session.owner.id,
    type: "assistant.action_blocked",
    summary: `Blocked unconfirmed CopilotKit action: ${ACTION_LABELS[action]} (${reason}).`,
    payload: { action, reason, confirmationId, confirmed: false },
  });
}

/** Create a single-use, short-lived confirmation for one owner action. */
export function prepareOwnerAction(input: {
  session: Session;
  action: string;
  args?: unknown;
}): PreparedOwnerAction {
  const session = requireOwner(input.session);
  const normalized = normalizeOwnerAction(session, input.action, input.args);
  const now = nowIso();
  const expiresAt = addSeconds(now, OWNER_ACTION_CONFIRM_TTL_SECONDS);
  const token = randomBytes(32).toString("base64url");
  const id = newId("acf");
  const db = getDb();
  db.prepare("DELETE FROM assistant_action_confirmations WHERE company_id = ? AND expires_at < ?").run(
    session.company.id,
    addSeconds(now, -24 * 60 * 60),
  );
  db.prepare(
    `INSERT INTO assistant_action_confirmations
       (id, company_id, owner_id, action, args_hash, summary, token_hash, created_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    session.company.id,
    session.owner.id,
    normalized.name,
    actionHash(normalized.args),
    normalized.summary,
    hashToken(token),
    now,
    expiresAt,
  );
  return {
    action: normalized.name,
    summary: normalized.summary,
    confirmationToken: token,
    expiresAt,
  };
}

/** Check the confirmation, consume it once, run the action and audit the result. */
export async function executeOwnerAction(
  input: { session: Session; action: string; args?: unknown; confirmationToken?: string },
  deps: OwnerActionDeps = {},
): Promise<OwnerActionExecution> {
  const session = requireOwner(input.session);
  const normalized = normalizeOwnerAction(session, input.action, input.args);
  const token = typeof input.confirmationToken === "string" ? input.confirmationToken.trim() : "";
  if (!token) throw new OwnerActionError("A confirmation token is required to run this owner action.");

  const row = getDb()
    .prepare(
      `SELECT id, company_id, owner_id, action, args_hash, expires_at, consumed_at
         FROM assistant_action_confirmations WHERE token_hash = ?`,
    )
    .get(hashToken(token)) as ConfirmationRow | undefined;

  const reject = (message: string, status: number, reason: string): never => {
    auditBlocked(session, normalized.name, reason, row?.id ?? null);
    throw new OwnerActionError(message, status);
  };

  if (!row) return reject("That confirmation is not valid. Confirm the action again.", 404, "unknown_token");
  if (row.company_id !== session.company.id || row.owner_id !== session.owner.id) {
    return reject("That confirmation belongs to a different owner session.", 403, "owner_mismatch");
  }
  if (row.action !== normalized.name) {
    return reject("That confirmation was issued for a different action.", 400, "action_mismatch");
  }
  if (row.args_hash !== actionHash(normalized.args)) {
    return reject("The action changed after the owner confirmed it. Confirm it again.", 409, "args_mismatch");
  }
  if (row.consumed_at) {
    return reject("That confirmation was already used. Confirm the action again.", 409, "already_used");
  }
  if (Date.parse(row.expires_at) <= Date.now()) {
    return reject("That confirmation has expired. Confirm the action again.", 409, "expired");
  }

  const consumed = getDb()
    .prepare("UPDATE assistant_action_confirmations SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL")
    .run(nowIso(), row.id);
  if (consumed.changes !== 1) {
    return reject("That confirmation was already used. Confirm the action again.", 409, "already_used");
  }

  try {
    const executed = await runConfirmedOwnerAction(session, normalized, deps);
    recordActivity({
      companyId: session.company.id,
      actorType: "human",
      actorId: session.owner.id,
      type: "assistant.action",
      summary: `Owner confirmed ${ACTION_LABELS[normalized.name]} from the CopilotKit chat: ${executed.message}`,
      payload: {
        action: normalized.name,
        confirmationId: row.id,
        confirmed: true,
        confirmedAt: nowIso(),
        argsHash: row.args_hash,
        ...(executed.audit ?? {}),
      },
    });
    return {
      action: normalized.name,
      message: executed.message,
      data: executed.data,
      audioBase64: executed.audioBase64,
      audioMime: executed.audioMime,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordActivity({
      companyId: session.company.id,
      actorType: "human",
      actorId: session.owner.id,
      type: "assistant.action_failed",
      summary: `Confirmed ${ACTION_LABELS[normalized.name]} failed in the CopilotKit chat: ${message}`,
      payload: { action: normalized.name, confirmationId: row.id, confirmed: true, error: message },
    });
    throw error;
  }
}

async function runConfirmedOwnerAction(
  session: Session,
  action: NormalizedOwnerAction,
  deps: OwnerActionDeps,
): Promise<{
  message: string;
  data?: Record<string, unknown>;
  audioBase64?: string;
  audioMime?: string;
  audit?: Record<string, unknown>;
}> {
  const companyId = session.company.id;
  const ownerId = session.owner.id;

  switch (action.name) {
    case "submit_customer_brief": {
      const result = submitOwnerBrief({ companyId, ownerId, ...action.args });
      return {
        message: `Brief saved. Plan task ${result.taskId}; the plan will wait in Decisions.`,
        data: { ...result },
        audit: { title: action.args.title, taskId: result.taskId, goalId: result.goalId },
      };
    }

    case "decide_pending_request": {
      const { decisionId, action: decisionAction, note } = action.args;
      const actor = { type: "human" as const, id: ownerId };
      if (decisionAction === "approve") {
        const decision = getDecision(companyId, decisionId);
        if (!decision) throw new OwnerActionError("Decision not found in this company.", 404);
        const result = approveDecision({
          companyId,
          decisionId,
          actor,
          note,
          submittedAction: decision.action,
        });
        if (!result.ok) throw new OwnerActionError(result.reason ?? "Approval failed.", 409);
        return {
          message: `Decision approved: ${decision.title}.`,
          data: { decision: result.decision },
          audit: { decisionId, title: decision.title, decisionAction },
        };
      }
      if (decisionAction === "reject") {
        const decision = getDecision(companyId, decisionId);
        const result = rejectDecision({ companyId, decisionId, actor, note });
        if (!result.ok) throw new OwnerActionError(result.reason ?? "Rejection failed.", 409);
        return {
          message: `Decision rejected: ${decision?.title ?? decisionId}.`,
          data: { decision: result.decision },
          audit: { decisionId, title: decision?.title ?? null, decisionAction },
        };
      }
      const decision = getDecision(companyId, decisionId);
      const result = requestDecisionRevision({ companyId, decisionId, actor, note: note ?? "" });
      if (!result.ok) throw new OwnerActionError(result.reason ?? "Revision request failed.", 409);
      return {
        message: `Revision requested: ${decision?.title ?? decisionId}.`,
        data: { decision: result.decision },
        audit: { decisionId, title: decision?.title ?? null, decisionAction },
      };
    }

    case "stop_the_company": {
      const result = haltCompany({ companyId, actorId: ownerId, reason: action.args.reason });
      return {
        message: `Company halted. ${result.inFlightNote}`,
        data: { cancelledRuns: result.cancelledRuns },
        audit: { reason: action.args.reason, cancelledRuns: result.cancelledRuns },
      };
    }

    case "ask_openmaus_bot": {
      const { botId, text } = action.args;
      let receipt: { messageId?: string };
      if (deps.sendBotMessage) {
        receipt = await deps.sendBotMessage(botId, text);
      } else {
        if (!openMausStatus().configured) throw new OwnerActionError("OpenMausBot is not configured.", 503);
        receipt = await openMausClient().sendMessage(botId, text);
      }
      return {
        message: `OpenMausBot accepted the turn (${receipt?.messageId ?? "queued"}).`,
        data: { receipt },
        audit: { botId, messageId: receipt?.messageId ?? null, textPreview: truncate(text, 200) },
      };
    }

    case "read_reply_aloud": {
      const { text, voice } = action.args;
      const audio = deps.synthesize
        ? await deps.synthesize(text, { voice })
        : await synthesize(text, { voice });
      return {
        message: "Speaking it through the configured voice server.",
        data: { mime: audio.mime, bytes: audio.bytes.byteLength, voice: voice ?? null },
        audioBase64: Buffer.from(audio.bytes).toString("base64"),
        audioMime: audio.mime,
        audit: { voice: voice ?? null, characters: text.length, bytes: audio.bytes.byteLength },
      };
    }

    case "open_bot_desktop": {
      const { key } = action.args;
      const desktop = deps.ensureDesktop ? await deps.ensureDesktop(key) : await ensureDesktop(key);
      const url = typeof desktop?.url === "string" ? desktop.url : "";
      return {
        message: url ? `Desktop ready at ${url}.` : "Desktop started, but no public address is configured.",
        data: { desktop },
        audit: { key, url: url || null },
      };
    }
  }
}
