import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, getDb } from "../src/lib/db";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";
import { getCompany, getEmployee, getOwner, listEmployees } from "../src/lib/domain/repo";
import {
  createDeckCommand,
  getDeckCommand,
  listDeckCommands,
} from "../src/lib/domain/deck";
import { getCompanyProfile, saveCompanyProfile } from "../src/lib/domain/setup";
import { processDeckCommand, processDeckCompanyTick } from "../src/lib/engine/deck-runner";
import { ensureOpenMausRoot } from "../src/lib/integrations/openmaus/controller";

const companyId = seedCompany();
const owner = getOwner(companyId)!;

test.after(() => {
  closeDb();
  cleanup();
});

test("first setup stores the company answers and names the assistant", () => {
  const before = getCompanyProfile(companyId);
  assert.equal(before.completed, false);
  assert.equal(before.assistantName, "OpenMaus");

  ensureOpenMausRoot(companyId, owner.id);
  const saved = saveCompanyProfile({
    companyId,
    ownerId: owner.id,
    companyName: "Innotel Labs",
    address: "1 Main Street",
    phone: "+1 555 0100",
    website: "https://innotel.example",
    mission: "Ship careful software for small teams.",
    businessIdea: "An AI company platform that directs work and audits every action.",
    assistantName: "Maus",
  });
  assert.equal(saved.ok, true);

  const profile = getCompanyProfile(companyId);
  assert.equal(profile.completed, true);
  assert.equal(profile.companyName, "Innotel Labs");
  assert.equal(profile.address, "1 Main Street");
  assert.equal(profile.phone, "+1 555 0100");
  assert.equal(profile.website, "https://innotel.example");
  assert.equal(profile.businessIdea, "An AI company platform that directs work and audits every action.");
  assert.equal(profile.assistantName, "Maus");
  assert.match(profile.assistantRole, /platform controller and network admin/i);
  assert.match(profile.assistantRole, /President\/CEO\/Chairman/);

  const company = getCompany(companyId)!;
  assert.equal(company.name, "Innotel Labs");
  assert.equal(company.mission, "Ship careful software for small teams.");

  const root = listEmployees(companyId).find((employee) => employee.authority === "root")!;
  assert.equal(root.name, "Maus");
  assert.match(root.roleInstructions, /platform controller and network admin/);
  assert.match(root.roleInstructions, /President\/CEO\/Chairman/);
  assert.match(root.roleInstructions, /on the owner's behalf/);

  // The worker's idempotent grant keeps the owner's chosen name.
  const ensured = ensureOpenMausRoot(companyId, owner.id);
  assert.equal(getEmployee(companyId, ensured.employeeId)?.name, "Maus");

  for (const field of ["companyName", "mission", "businessIdea", "assistantName"] as const) {
    const rejected = saveCompanyProfile({ companyId, ownerId: owner.id, [field]: "" });
    assert.equal(rejected.ok, false, `${field} is required`);
  }
});

test("a deck direction persists, runs in the background and keeps its updates", async () => {
  const created = createDeckCommand({ companyId, ownerId: owner.id, body: "Check the pipeline" });
  assert.equal(created.status, "queued");
  assert.ok(created.updates.some((update) => /Direction saved/.test(update.message)));
  assert.equal(listDeckCommands(companyId).at(-1)?.id, created.id);

  let asked = "";
  await processDeckCommand(created.id, {
    askOpenMaus: async (input) => {
      asked = input.text;
      return { attempted: true, reply: "On it: the pipeline is clear." };
    },
  });
  assert.equal(asked, "Check the pipeline");

  const done = getDeckCommand(created.id)!;
  assert.equal(done.status, "done");
  assert.equal(done.response, "On it: the pipeline is clear.");
  assert.ok(done.updates.some((update) => update.kind === "update" && /Sent to/.test(update.message)));
  assert.ok(done.updates.some((update) => update.kind === "response" && /pipeline is clear/.test(update.message)));

  // A fresh read (as after reopening the screen) returns the same direction and reply.
  const listed = listDeckCommands(companyId).find((command) => command.id === created.id)!;
  assert.equal(listed.body, "Check the pipeline");
  assert.equal(listed.status, "done");
  assert.equal(listed.response, "On it: the pipeline is clear.");
});

test("a slow assistant reply stays in the deck and finishes on a later worker tick", async () => {
  const created = createDeckCommand({ companyId, ownerId: owner.id, body: "Plan the launch" });
  await processDeckCommand(created.id, {
    askOpenMaus: async () => ({ attempted: true, reply: null, timedOut: true }),
  });

  const waiting = getDeckCommand(created.id)!;
  assert.equal(waiting.status, "waiting");
  assert.equal(waiting.mode, "openmaus_wait");
  assert.ok(waiting.updates.some((update) => /working on this now/.test(update.message)));

  getDb()
    .prepare("UPDATE deck_commands SET next_attempt_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 1_000).toISOString(), created.id);

  const worked = await processDeckCompanyTick(companyId, {
    pollOpenMaus: async () => ({ attempted: true, reply: "The launch plan is ready." }),
  });
  assert.equal(worked, true);
  const done = getDeckCommand(created.id)!;
  assert.equal(done.status, "done");
  assert.equal(done.response, "The launch plan is ready.");
});

test("without OpenMaus or a model key the deck still answers with company status", async () => {
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENMAUSBOT_URL;
  delete process.env.OPENMAUS_CONTROL_TOKEN;
  delete process.env.OPENCOMPANY_CONTROL_TOKEN;
  delete process.env.OPENCOMPANY_AGENT_BACKEND;

  const created = createDeckCommand({ companyId, ownerId: owner.id, body: "What is the state of the company?" });
  await processDeckCommand(created.id);
  const done = getDeckCommand(created.id)!;
  assert.equal(done.status, "done");
  assert.equal(done.mode, "local");
  assert.match(done.response, /Direction saved for Innotel Labs/);
  assert.match(done.response, /Current state:/);
  assert.ok(done.updates.some((update) => update.kind === "response"));
});
