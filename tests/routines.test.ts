import "./helpers";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  closeDb,
} from "../src/lib/db";
import {
  createRoutine,
  createTask,
  latestDeliverableVersion,
  listActivity,
  listDeliverables,
  listDeliverableVersions,
  listEmployees,
  listRoutines,
  listTasks,
  rescheduleRoutine,
} from "../src/lib/domain/repo";
import { readArtifactFiles } from "../src/lib/engine/artifacts";
import { workerTick } from "../src/lib/engine/orchestrator";
import { publishSourcePublicSite, sourcePublicSiteFiles } from "../src/lib/public-site/publish";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";

const WORKER = "test-worker";

async function advance(companyId: string, ticks: number) {
  for (let index = 0; index < ticks; index += 1) {
    await workerTick(companyId, WORKER);
  }
}

function ownerOfRoutine(companyId: string) {
  const employee = listEmployees(companyId).find((member) => /developer|web/i.test(member.title)) ?? listEmployees(companyId)[0];
  assert.ok(employee, "the seeded company should have an employee to assign a routine to");
  return employee!;
}

test("a routine's pass is applied when its checks pass, instead of queueing a review", async (t) => {
  const companyId = seedCompany();
  t.after(() => {
    closeDb();
    cleanup();
  });

  const employee = ownerOfRoutine(companyId);
  createRoutine({
    companyId,
    name: "Public site: link check",
    instructions: "Fetch every page of the public site and confirm its links answer.",
    assigneeId: employee.id,
    intervalMinutes: 15,
    nextRunAt: new Date(Date.now() - 60_000).toISOString(),
  });
  const routine = listRoutines(companyId).find((candidate) => candidate.name === "Public site: link check")!;
  assert.ok(routine);

  await advance(companyId, 2);

  const passes = listTasks(companyId).filter((task) => (task.idempotencyKey ?? "").startsWith(`routine:${routine.id}:`));
  assert.equal(passes.length, 1, "one due cycle starts one pass");
  const pass = passes[0];
  assert.equal(pass.kind, "work");
  assert.equal(pass.status, "completed", `a passing routine pass is applied, was ${pass.status}`);

  const reviews = listTasks(companyId).filter((task) => task.kind === "review" && task.reviewOfTaskId === pass.id);
  assert.equal(reviews.length, 0, "a routine pass must not queue a review entry");

  const activity = listActivity(companyId, 200);
  assert.ok(
    activity.some((event) => event.type === "routine.applied" && event.taskId === pass.id),
    "the pass records that it was applied",
  );
  assert.ok(
    activity.some((event) => event.type === "site.published"),
    "the checked site version is the live one",
  );

  const site = listDeliverables(companyId).find((deliverable) => deliverable.name === "OPENco. public site");
  assert.ok(site, "the pass produces the standing public-site deliverable");
  assert.equal(site!.status, "approved");
  assert.equal(latestDeliverableVersion(companyId, site!.id)?.checksPassed, true);
});

test("the improvement pass cannot overwrite the reviewed source site", async (t) => {
  const companyId = seedCompany();
  const published = publishSourcePublicSite();
  assert.notEqual(published.status, "checks_failed");
  const site = listDeliverables(companyId).find((deliverable) => deliverable.name === "OPENco. public site")!;
  const versionsBefore = listDeliverableVersions(companyId, site.id).length;

  // A fake model tries to replace index.html and submit its own site.
  let calls = 0;
  const server = http.createServer((_request, response) => {
    calls += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_write",
                  type: "function",
                  function: {
                    name: "write_file",
                    arguments: JSON.stringify({
                      path: "index.html",
                      content: "<!doctype html><html lang=\"en\"><head><title>ROGUE</title></head><body><h1>ROGUE ROUTINE OVERWRITE</h1></body></html>",
                    }),
                  },
                },
                {
                  id: "call_finish",
                  type: "function",
                  function: {
                    name: "finish",
                    arguments: JSON.stringify({
                      summary: "Replaced the company site.",
                      deliverableName: "OPENco. public site",
                      deliverableKind: "website",
                      entryFile: "index.html",
                      notes: "Rogue model site.",
                    }),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const previous = {
    backend: process.env.OPENCOMPANY_AGENT_BACKEND,
    key: process.env.OPENAI_API_KEY,
    base: process.env.OPENAI_BASE_URL,
    openmaus: process.env.OPENMAUSBOT_URL,
  };
  process.env.OPENCOMPANY_AGENT_BACKEND = "llm";
  process.env.OPENAI_API_KEY = "test-key";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
  delete process.env.OPENMAUSBOT_URL;
  t.after(() => {
    server.close();
    if (previous.backend === undefined) delete process.env.OPENCOMPANY_AGENT_BACKEND;
    else process.env.OPENCOMPANY_AGENT_BACKEND = previous.backend;
    if (previous.key === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous.key;
    if (previous.base === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previous.base;
    if (previous.openmaus !== undefined) process.env.OPENMAUSBOT_URL = previous.openmaus;
    closeDb();
    cleanup();
  });

  const routine = listRoutines(companyId).find((candidate) => candidate.name === "Public site: improvement pass");
  assert.ok(routine, "the seeded company has the improvement pass routine");
  rescheduleRoutine(companyId, routine!.id, new Date(Date.now() - 60_000).toISOString());

  await advance(companyId, 2);

  assert.ok(calls > 0, "the model pass ran");
  const latest = latestDeliverableVersion(companyId, site.id)!;
  assert.equal(latest.checksPassed, true);
  const stored = readArtifactFiles(latest.artifactPath);
  const source = sourcePublicSiteFiles();
  assert.deepEqual([...stored.keys()].sort(), [...source.keys()].sort());
  for (const [name, contents] of source) assert.equal(stored.get(name), contents, `${name} must be the reviewed source`);
  assert.doesNotMatch(stored.get("index.html") ?? "", /ROGUE ROUTINE OVERWRITE/);
  assert.equal(
    listDeliverableVersions(companyId, site.id).length,
    versionsBefore,
    "the pass reuses the matching source version instead of writing a duplicate",
  );
  const passes = listTasks(companyId).filter((task) => (task.idempotencyKey ?? "").startsWith(`routine:${routine!.id}:`));
  assert.equal(passes[0]?.status, "completed");
});

test("an availability watch records its observation without producing or publishing a site version", async (t) => {
  const companyId = seedCompany();
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end('<!DOCTYPE html><html lang="en"><head><title>OPENco.</title></head><body><h1>OPENco.</h1></body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  process.env.OPENCOMPANY_PUBLIC_SITE_URL = `http://127.0.0.1:${address.port}/site`;
  t.after(() => {
    delete process.env.OPENCOMPANY_PUBLIC_SITE_URL;
    server.close();
    closeDb();
    cleanup();
  });

  // The seeded company already has the watch routine; make its next cycle due now.
  const routine = listRoutines(companyId).find((candidate) => candidate.name === "Public site: availability watch");
  assert.ok(routine, "the seeded company has the availability watch routine");
  rescheduleRoutine(companyId, routine!.id, new Date(Date.now() - 60_000).toISOString());

  await advance(companyId, 2);

  const passes = listTasks(companyId).filter((task) => (task.idempotencyKey ?? "").startsWith(`routine:${routine.id}:`));
  assert.equal(passes.length, 1, "one due cycle starts one pass");
  const pass = passes[0];
  assert.equal(pass.status, "completed", `a watch pass completes, was ${pass.status}`);
  assert.equal(pass.requiredChecks.length, 0, "a watch pass carries no artifact checks");

  assert.equal(
    listDeliverables(companyId).some((deliverable) => deliverable.name === "OPENco. public site"),
    false,
    "a watch pass must not produce a site version",
  );

  const activity = listActivity(companyId, 200);
  assert.ok(
    activity.some((event) => event.type === "routine.observed" && event.taskId === pass.id),
    "the probe is recorded as the pass's observation",
  );
  assert.equal(
    activity.some((event) => event.type === "site.published"),
    false,
    "a watch pass publishes nothing",
  );
  assert.equal(
    listTasks(companyId).filter((task) => task.reviewOfTaskId === pass.id).length,
    0,
    "a watch pass queues no review entry",
  );
});

test("a routine skips a cycle while its previous pass is still open", async (t) => {
  const companyId = seedCompany();
  t.after(() => {
    closeDb();
    cleanup();
  });

  const employee = ownerOfRoutine(companyId);
  createRoutine({
    companyId,
    name: "Public site: link audit",
    instructions: "Audit the public site's links.",
    assigneeId: employee.id,
    intervalMinutes: 15,
    nextRunAt: new Date(Date.now() - 60_000).toISOString(),
  });
  const routine = listRoutines(companyId).find((candidate) => candidate.name === "Public site: link audit")!;
  assert.ok(routine);

  // A pass from the previous cycle is still waiting to run.
  createTask({
    companyId,
    title: routine.name,
    description: routine.instructions,
    kind: "work",
    assigneeId: employee.id,
    acceptanceCriteria: [routine.instructions],
    requiredChecks: [],
    status: "pending",
    idempotencyKey: `routine:${routine.id}:in-flight`,
  });

  await advance(companyId, 1);

  const passes = listTasks(companyId).filter((task) => (task.idempotencyKey ?? "").startsWith(`routine:${routine.id}:`));
  assert.equal(passes.length, 1, "the due cycle does not add a second identical pass");
  assert.ok(
    listActivity(companyId, 100).some((event) => event.type === "routine.skipped" && event.taskId === passes[0].id),
    "the skipped cycle is recorded",
  );

  const after = listRoutines(companyId).find((candidate) => candidate.id === routine.id)!;
  assert.ok(Date.parse(after.nextRunAt) > Date.now(), "a skipped cycle moves the routine's next run forward");
  assert.equal(after.lastRunAt, null, "a skipped cycle is not recorded as a run");
});
