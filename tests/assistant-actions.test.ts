import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, getDb } from "../src/lib/db";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";
import { getCompany, getDecision, getOwner, listActivity, listGoals } from "../src/lib/domain/repo";
import { proposeDecision } from "../src/lib/domain/decisions";
import type { Session } from "../src/lib/session";
import {
  executeOwnerAction,
  OwnerActionError,
  prepareOwnerAction,
} from "../src/lib/assistant/owner-actions";

const companyId = seedCompany();
const owner = getOwner(companyId);
const session: Session = {
  company: getCompany(companyId)!,
  owner,
  sessionId: "test-session",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
};

test.after(() => {
  closeDb();
  cleanup();
});

function latestAssistantEvent(type = "assistant.action") {
  return listActivity(companyId, 100).find((event) => event.type === type && event.payload.action !== undefined);
}

function proposeSpend(title: string) {
  return proposeDecision({
    companyId,
    requestedByEmployeeId: null,
    taskId: null,
    projectId: null,
    kind: "spend",
    title,
    businessReason: "The supplier invoice is due.",
    action: { kind: "spend", amountCents: 4200, target: "supplier" },
    risk: "medium",
  });
}

test("stopping the company needs a fresh server confirmation and records an audit entry", async () => {
  const args = { reason: "Test emergency stop from CopilotKit" };
  const prepared = prepareOwnerAction({ session, action: "stop_the_company", args });
  assert.match(prepared.summary, /Stop all company work now/);
  assert.match(prepared.summary, /Test emergency stop from CopilotKit/);

  const stored = getDb()
    .prepare("SELECT token_hash FROM assistant_action_confirmations WHERE id = (SELECT id FROM assistant_action_confirmations WHERE company_id = ? ORDER BY created_at DESC LIMIT 1)")
    .get(companyId) as { token_hash: string };
  assert.notEqual(stored.token_hash, prepared.confirmationToken, "the confirmation token is stored hashed");
  assert.ok(!stored.token_hash.includes(prepared.confirmationToken));

  assert.equal(getCompany(companyId)!.haltedAt, null, "preparing a confirmation changes nothing");

  await assert.rejects(
    () =>
      executeOwnerAction({
        session,
        action: "stop_the_company",
        args,
        confirmationToken: "not-a-real-token",
      }),
    (error: unknown) => error instanceof OwnerActionError && error.status === 404,
  );
  assert.equal(getCompany(companyId)!.haltedAt, null, "a wrong token does not run the action");

  await assert.rejects(
    () =>
      executeOwnerAction({
        session,
        action: "stop_the_company",
        args: { reason: "A different reason" },
        confirmationToken: prepared.confirmationToken,
      }),
    (error: unknown) => error instanceof OwnerActionError && error.status === 409,
  );
  assert.equal(getCompany(companyId)!.haltedAt, null, "changed arguments do not run the action");

  const executed = await executeOwnerAction({
    session,
    action: "stop_the_company",
    args,
    confirmationToken: prepared.confirmationToken,
  });
  assert.match(executed.message, /Company halted/);
  assert.ok(getCompany(companyId)!.haltedAt, "the confirmed stop halts the company");

  const audited = latestAssistantEvent();
  assert.ok(audited, "the confirmed action writes an audit entry");
  assert.equal(audited!.actorType, "human");
  assert.equal(audited!.actorId, owner.id);
  assert.equal(audited!.payload.action, "stop_the_company");
  assert.equal(audited!.payload.confirmed, true);
  assert.ok(typeof audited!.payload.confirmationId === "string");
  assert.match(audited!.summary, /reason|stop/i);

  const haltedEventsBefore = listActivity(companyId, 100).filter((event) => event.type === "company.halted").length;
  await assert.rejects(
    () =>
      executeOwnerAction({
        session,
        action: "stop_the_company",
        args,
        confirmationToken: prepared.confirmationToken,
      }),
    (error: unknown) => error instanceof OwnerActionError && error.status === 409,
  );
  assert.equal(
    listActivity(companyId, 100).filter((event) => event.type === "company.halted").length,
    haltedEventsBefore,
    "a replayed confirmation does not run the action twice",
  );
  assert.ok(latestAssistantEvent("assistant.action_blocked"), "the replay is recorded in the audit trail");
});

test("expired confirmations are refused and audited", async () => {
  const args = {
    title: "Expired confirmation brief",
    brief: "This brief must not be saved without a live confirmation.",
    requirements: "Customer requirements for the expired confirmation test.",
  };
  const prepared = prepareOwnerAction({ session, action: "submit_customer_brief", args });
  getDb().prepare("UPDATE assistant_action_confirmations SET expires_at = ? WHERE summary LIKE ?").run(
    "2020-01-01T00:00:00.000Z",
    "%Expired confirmation brief%",
  );

  await assert.rejects(
    () =>
      executeOwnerAction({
        session,
        action: "submit_customer_brief",
        args,
        confirmationToken: prepared.confirmationToken,
      }),
    (error: unknown) => error instanceof OwnerActionError && error.status === 409,
  );
  assert.equal(
    listGoals(companyId).some((goal) => goal.title === "Expired confirmation brief"),
    false,
    "an expired confirmation saves no brief",
  );
  assert.equal(latestAssistantEvent("assistant.action_blocked")?.payload.reason, "expired");
});

test("a decision approval from chat is bound to the reviewed action and audited", async () => {
  const decision = proposeSpend("Approve the supplier invoice");
  const prepared = prepareOwnerAction({
    session,
    action: "decide_pending_request",
    args: { decisionId: decision.id, action: "approve", note: "Checked the invoice." },
  });
  assert.match(prepared.summary, /Approve the decision "Approve the supplier invoice"/);
  assert.match(prepared.summary, /amountCents/);

  const executed = await executeOwnerAction({
    session,
    action: "decide_pending_request",
    args: { decisionId: decision.id, action: "approve", note: "Checked the invoice." },
    confirmationToken: prepared.confirmationToken,
  });
  assert.match(executed.message, /Decision approved/);
  const approved = getDecision(companyId, decision.id)!;
  assert.equal(approved.status, "approved");
  assert.equal(approved.decidedBy, owner.id);
  const approvedEvent = listActivity(companyId, 100).find((event) => event.type === "decision.approved" && event.payload.decisionId === decision.id);
  assert.ok(approvedEvent, "the decision approval keeps its own audit event");
  const audited = latestAssistantEvent();
  assert.equal(audited?.payload.action, "decide_pending_request");
  assert.equal(audited?.payload.decisionId, decision.id);
  assert.equal(audited?.payload.confirmed, true);
});

test("brief, bot, voice and desktop chat actions confirm, run and audit with bounded effects", async () => {
  const invalid = (action: string, args: unknown) =>
    assert.throws(
      () => prepareOwnerAction({ session, action, args }),
      (error: unknown) => error instanceof OwnerActionError,
    );
  invalid("submit_customer_brief", { title: "", brief: "x", requirements: "y" });
  invalid("open_bot_desktop", { key: "///" });
  invalid("decide_pending_request", { decisionId: "missing", action: "approve" });
  invalid("not_an_action", {});

  const briefArgs = {
    title: "Chat brief",
    brief: "Build a small status page for the team.",
    requirements: "One page with a status line and a contact link.",
    budgetCents: 250,
  };
  const briefPrepared = prepareOwnerAction({ session, action: "submit_customer_brief", args: briefArgs });
  const brief = await executeOwnerAction({
    session,
    action: "submit_customer_brief",
    args: briefArgs,
    confirmationToken: briefPrepared.confirmationToken,
  });
  assert.match(brief.message, /Brief saved/);
  assert.ok(listGoals(companyId).some((goal) => goal.title === "Chat brief"));
  assert.equal(latestAssistantEvent()?.payload.action, "submit_customer_brief");

  const sent: Array<{ botId: string; text: string }> = [];
  const askArgs = { botId: "bot-dean", text: "Status report please" };
  const askPrepared = prepareOwnerAction({ session, action: "ask_openmaus_bot", args: askArgs });
  const asked = await executeOwnerAction(
    {
      session,
      action: "ask_openmaus_bot",
      args: askArgs,
      confirmationToken: askPrepared.confirmationToken,
    },
    {
      sendBotMessage: async (botId, text) => {
        sent.push({ botId, text });
        return { messageId: "msg-42" };
      },
    },
  );
  assert.deepEqual(sent, [{ botId: "bot-dean", text: "Status report please" }]);
  assert.match(asked.message, /msg-42/);
  assert.equal(latestAssistantEvent()?.payload.action, "ask_openmaus_bot");
  assert.equal(latestAssistantEvent()?.payload.botId, "bot-dean");

  const spoken: Array<{ text: string; voice?: string }> = [];
  const voiceArgs = { text: "The company is steady.", voice: "af_heart" };
  const voicePrepared = prepareOwnerAction({ session, action: "read_reply_aloud", args: voiceArgs });
  const voice = await executeOwnerAction(
    {
      session,
      action: "read_reply_aloud",
      args: voiceArgs,
      confirmationToken: voicePrepared.confirmationToken,
    },
    {
      synthesize: async (text, options) => {
        spoken.push({ text, voice: options.voice });
        return { bytes: new Uint8Array([1, 2, 3]), mime: "audio/mpeg" };
      },
    },
  );
  assert.deepEqual(spoken, [{ text: "The company is steady.", voice: "af_heart" }]);
  assert.equal(voice.audioBase64, Buffer.from([1, 2, 3]).toString("base64"));
  assert.equal(voice.audioMime, "audio/mpeg");
  assert.match(voice.message, /Speaking/);
  assert.equal(latestAssistantEvent()?.payload.action, "read_reply_aloud");
  assert.equal(latestAssistantEvent()?.payload.confirmed, true);

  const keys: string[] = [];
  const desktopArgs = { key: "Dean Desk" };
  const desktopPrepared = prepareOwnerAction({ session, action: "open_bot_desktop", args: desktopArgs });
  const desktop = await executeOwnerAction(
    {
      session,
      action: "open_bot_desktop",
      args: desktopArgs,
      confirmationToken: desktopPrepared.confirmationToken,
    },
    {
      ensureDesktop: async (key) => {
        keys.push(key);
        return { key: "dean-desk", url: "http://127.0.0.1:6901", running: true };
      },
    },
  );
  assert.deepEqual(keys, ["Dean Desk"]);
  assert.match(desktop.message, /http:\/\/127\.0\.0\.1:6901/);
  assert.equal(latestAssistantEvent()?.payload.action, "open_bot_desktop");
  assert.equal(latestAssistantEvent()?.payload.url, "http://127.0.0.1:6901");
});
