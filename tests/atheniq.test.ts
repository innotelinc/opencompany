import "./helpers";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { closeDb } from "../src/lib/db";
import {
  ATHENIQ_ACTIONS,
  AthenIQClient,
  normalizeAthenIQBaseUrl,
} from "../src/lib/integrations/atheniq/client";
import { ensureAthenIQInstitute, syncAthenIQStaffBots } from "../src/lib/integrations/atheniq/staff";
import { getBotBinding } from "../src/lib/integrations/openmaus/bot-binding";
import { runControlAction } from "../src/lib/integrations/openmaus/control";
import { handleMcpMessage, OPENMAUS_MCP_TOOLS } from "../src/lib/integrations/openmaus/mcp";
import type { OpenMausClient } from "../src/lib/integrations/openmaus/client";
import {
  createTask,
  getCompany,
  getOwner,
  listActivity,
  listDeliverables,
  listEmployees,
  listFormerEmployees,
  listKnowledge,
  listRoutines,
  listRuns,
  listTasks,
  terminateEmployeeRecord,
} from "../src/lib/domain/repo";
import { cancelTaskTree, deleteRoutineForOwner, setRoutineEnabled } from "../src/lib/domain/commands";
import { getComputerAutonomy, setComputerAutonomy } from "../src/lib/computers/autonomy";
import { workerTick } from "../src/lib/engine/orchestrator";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";

process.env.ATHENIQ_MCP_URL = "http://127.0.0.1:8811";
process.env.ATHENIQ_MCP_TOKEN = "atheniq-test-token";

const companyId = seedCompany();
const owner = getOwner(companyId)!;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function listen(
  handler: (request: http.IncomingMessage, response: http.ServerResponse, body: string) => void | Promise<void>,
): Promise<{ server: http.Server; base: string }> {
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    try {
      await handler(request, response, body);
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error: String(error) }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${address.port}` };
}

const SNAPSHOT = {
  ok: true,
  at: "2026-12-23T20:00:00.000Z",
  channels: {
    site: "https://atheniq.institute",
    courses: "https://atheniq.courses",
    registrar: "https://registrar.atheniq.institute",
  },
  summary: {
    applications: 0,
    awaitingDecision: 0,
    students: 0,
    registrations: 0,
    mailboxesReserved: 0,
    programs: 4,
    courses: 13,
    terms: 3,
  },
  catalog: { courses: 13, published: 13, draft: 0, live: 13 },
  sync: { at: null, error: null, live: [], missing: [], external: [] },
  courses: [{ code: "AI101", title: "Foundations", status: "published" }],
  applications: [],
  students: [],
  enrollments: [],
  capabilities: { site: ["announcement"], courseStatus: ["draft", "published", "archived"] },
};

test.after(() => {
  closeDb();
  cleanup();
});

test("the AthenIQ client normalizes the bridge URL, authenticates and enforces the action allow-list", async () => {
  const calls: Array<{ url: string; method: string; auth: string; body: unknown }> = [];
  const fake = async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({
      url,
      method: init?.method ?? "GET",
      auth: new Headers(init?.headers).get("authorization") ?? "",
      body,
    });
    if (url.endsWith("/atheniq")) return json(SNAPSHOT);
    if (url.endsWith("/atheniq/action")) return json({ ok: true, action: "course_sync", result: { courses: 13 } });
    return json({ ok: true });
  };

  assert.equal(normalizeAthenIQBaseUrl("http://bridge.test:8811/mcp/"), "http://bridge.test:8811");
  assert.equal(normalizeAthenIQBaseUrl("http://bridge.test:8811/atheniq/action"), "http://bridge.test:8811");
  assert.equal(normalizeAthenIQBaseUrl("http://bridge.test:8811/"), "http://bridge.test:8811");

  const client = new AthenIQClient({
    baseUrl: "http://bridge.test:8811/atheniq",
    token: "bridge-secret",
    fetchImpl: fake,
  });
  const snapshot = await client.status();
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.catalog?.courses, 13);

  const receipt = await client.act("course_sync", { actor: "provost" });
  assert.equal(receipt.ok, true);
  const actionCall = calls.find((call) => call.url.endsWith("/atheniq/action"))!;
  assert.equal(actionCall.method, "POST");
  assert.equal(actionCall.auth, "Bearer bridge-secret");
  assert.deepEqual(actionCall.body, { actor: "provost", action: "course_sync" });

  const before = calls.length;
  await assert.rejects(() => client.act("drop_database", {}), /action must be one of/);
  assert.equal(calls.length, before, "an action outside the allow-list never reaches the bridge");

  const failed = new AthenIQClient({
    baseUrl: "http://bridge.test:8811",
    token: "bridge-secret",
    fetchImpl: async () =>
      json({ ok: false, configured: true, error: "Could not reach the AthenIQ institution API." }),
  });
  await assert.rejects(() => failed.status(), /Could not reach the AthenIQ institution API/);
  assert.ok(ATHENIQ_ACTIONS.includes("application_decide"));

  const unconfigured = new AthenIQClient({
    baseUrl: "http://bridge.test:8811",
    token: "bridge-secret",
    fetchImpl: async () =>
      json({ ok: true, configured: false, error: "Set ATHENIQ_ADMIN_URL and its admin token on atheniq-mcp." }),
  });
  await assert.rejects(() => unconfigured.status(), /ATHENIQ_ADMIN_URL/);
});

test("OpenCompany control and MCP expose the AthenIQ snapshot and allow-listed actions", async () => {
  const calls: Array<{ path: string; method: string; auth: string; body: Record<string, unknown> }> = [];
  const { server, base } = await listen((request, response, raw) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    calls.push({
      path: url.pathname,
      method: request.method ?? "GET",
      auth: String(request.headers.authorization ?? ""),
      body,
    });
    response.setHeader("content-type", "application/json");
    if (url.pathname === "/atheniq") {
      response.end(JSON.stringify(SNAPSHOT));
      return;
    }
    if (url.pathname === "/atheniq/action") {
      response.end(JSON.stringify({ ok: true, action: body.action, result: { echoed: body } }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ ok: false, error: "not found" }));
  });
  const previous = {
    url: process.env.ATHENIQ_MCP_URL,
    token: process.env.ATHENIQ_MCP_TOKEN,
  };
  process.env.ATHENIQ_MCP_URL = base;
  process.env.ATHENIQ_MCP_TOKEN = "atheniq-test-token";
  try {
    const session = {
      company: getCompany(companyId)!,
      owner,
      sessionId: "atheniq-test",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const control = (await runControlAction(session, "atheniq.status", {})) as {
      snapshot?: { ok?: boolean; summary?: { courses?: number } };
    };
    assert.equal(control.snapshot?.ok, true);
    assert.equal(control.snapshot?.summary?.courses, 13);

    const applied = await runControlAction(session, "atheniq.act", {
      atheniqAction: "application_decide",
      payload: { applicationId: "app_1", decision: "admit", note: "complete record" },
    });
    assert.equal(applied.ok, true);
    const decideCall = calls.find(
      (call) => call.method === "POST" && call.body.action === "application_decide",
    )!;
    assert.equal(decideCall.auth, "Bearer atheniq-test-token");
    assert.equal(decideCall.path, "/atheniq/action");
    assert.equal(decideCall.body.applicationId, "app_1");
    assert.equal(decideCall.body.decision, "admit");

    const tools = OPENMAUS_MCP_TOOLS.map((tool) => tool.name);
    assert.ok(tools.includes("opencompany_atheniq"));
    const listed = await handleMcpMessage(session, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const listedTools = (listed?.result as { tools?: { name?: string }[] })?.tools ?? [];
    assert.ok(listedTools.some((tool) => tool.name === "opencompany_atheniq"));

    const called = await handleMcpMessage(session, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "opencompany_atheniq", arguments: { action: "status" } },
    });
    const statusPayload = JSON.parse(
      ((called?.result as { content?: { text?: string }[] })?.content?.[0]?.text ?? "{}") as string,
    ) as { snapshot?: { ok?: boolean } };
    assert.equal(statusPayload.snapshot?.ok, true);

    const sync = await handleMcpMessage(session, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "opencompany_atheniq", arguments: { action: "course_sync", payload: { actor: "registrar" } } },
    });
    const syncPayload = JSON.parse(
      ((sync?.result as { content?: { text?: string }[] })?.content?.[0]?.text ?? "{}") as string,
    ) as { ok?: boolean; action?: string };
    assert.equal(syncPayload.ok, true);
    assert.equal(syncPayload.action, "course_sync");

    const flat = await handleMcpMessage(session, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "opencompany_atheniq",
        arguments: { action: "course_status", code: "AI101", status: "published" },
      },
    });
    const flatPayload = JSON.parse(
      ((flat?.result as { content?: { text?: string }[] })?.content?.[0]?.text ?? "{}") as string,
    ) as { ok?: boolean; action?: string };
    assert.equal(flatPayload.ok, true);
    const flatCall = calls.find((call) => call.body.action === "course_status")!;
    assert.equal(flatCall.body.code, "AI101");
    assert.equal(flatCall.body.status, "published");

    await assert.rejects(
      () =>
        runControlAction(session, "atheniq.act", {
          atheniqAction: "student_reset_unknown",
          payload: {},
        }),
      /action must be one of/,
    );
  } finally {
    if (previous.url === undefined) delete process.env.ATHENIQ_MCP_URL;
    else process.env.ATHENIQ_MCP_URL = previous.url;
    if (previous.token === undefined) delete process.env.ATHENIQ_MCP_TOKEN;
    else process.env.ATHENIQ_MCP_TOKEN = previous.token;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("seed provisions the AthenIQ staff as autonomous OpenMaus employees with due routines", () => {
  const staff = listEmployees(companyId).filter((employee) =>
    [
      "Provost",
      "Registrar",
      "Admissions Director",
      "Dean of Faculty",
      "Student Services Director",
      "Compliance Officer",
    ].includes(employee.name),
  );
  assert.equal(staff.length, 6, "all six AthenIQ offices are on staff");
  for (const employee of staff) {
    assert.equal(employee.backend, "openmaus", `${employee.name} runs on OpenMaus`);
    assert.equal(employee.paused, false);
    assert.equal(employee.terminatedAt, null);
    assert.ok(employee.allowedTools.includes("files.write"), `${employee.name} can execute work tasks`);
    assert.equal(getComputerAutonomy(companyId, employee.id).mode, "yolo");
  }
  const provost = staff.find((employee) => employee.name === "Provost")!;
  const registrar = staff.find((employee) => employee.name === "Registrar")!;
  assert.equal(registrar.managerId, provost.id);

  const routines = listRoutines(companyId).filter((routine) => routine.name.startsWith("AthenIQ:"));
  assert.equal(routines.length, 6);
  for (const routine of routines) {
    assert.equal(routine.enabled, true);
    assert.ok(Date.parse(routine.nextRunAt) <= Date.now() + 5_000, `${routine.name} is due for its baseline pass`);
    assert.match(routine.instructions, /opencompany_atheniq/);
    assert.match(routine.instructions, /write no local deliverable files/);
  }
  assert.ok(
    listKnowledge(companyId).some((doc) => doc.title === "AthenIQ Institute operating charter"),
    "the institute charter is in company knowledge",
  );

  const second = ensureAthenIQInstitute(companyId, owner.id);
  assert.equal(second.changed, false, "a second ensure changes nothing");
  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal(listEmployees(companyId).filter((employee) => employee.name === "Provost").length, 1);
  assert.equal(listRoutines(companyId).filter((routine) => routine.name.startsWith("AthenIQ:")).length, 6);
});

test("existing OpenMausBot staff bots keep their identity and new offices get a bot", async () => {
  const allBots: Array<{ id: string; name: string; title?: string }> = [
    { id: "bot-registrar", name: "Registrar", title: "Registrar" },
    { id: "bot-admissions", name: "Admissions Director", title: "Admissions Director" },
    { id: "bot-dean", name: "Dr. Amara Okonjo", title: "Dean of Faculty" },
  ];
  const createdCalls: string[] = [];
  const fakeClient = {
    async bots() {
      return allBots.map((bot) => ({ ...bot }));
    },
    async createBot(name: string) {
      createdCalls.push(name);
      const bot = { id: `bot-new-${createdCalls.length}`, name, title: "" };
      allBots.push(bot);
      return { ...bot };
    },
  } as unknown as OpenMausClient;

  const first = await syncAthenIQStaffBots(companyId, { client: fakeClient });
  assert.deepEqual(first.errors, []);
  assert.equal(first.linked.length, 6);
  assert.equal(first.linked.filter((entry) => entry.created).length, 3);
  const employees = listEmployees(companyId);
  const registrar = employees.find((employee) => employee.name === "Registrar")!;
  const dean = employees.find((employee) => employee.name === "Dean of Faculty")!;
  const admissions = employees.find((employee) => employee.name === "Admissions Director")!;
  const provost = employees.find((employee) => employee.name === "Provost")!;
  assert.equal(getBotBinding(companyId, registrar.id)?.botId, "bot-registrar");
  assert.equal(getBotBinding(companyId, admissions.id)?.botId, "bot-admissions");
  assert.equal(getBotBinding(companyId, dean.id)?.botId, "bot-dean");
  assert.equal(getBotBinding(companyId, provost.id)?.botName, "Provost");
  assert.deepEqual(createdCalls.sort(), ["Compliance Officer", "Provost", "Student Services Director"]);

  const second = await syncAthenIQStaffBots(companyId, { client: fakeClient });
  assert.equal(second.errors.length, 0);
  assert.equal(second.linked.length, 6);
  assert.equal(second.linked.filter((entry) => entry.created).length, 0, "bound bots are not recreated");
  assert.equal(createdCalls.length, 3);
});

test("an AthenIQ routine completes on a verified snapshot without a deliverable", async () => {
  let snapshotCalls = 0;
  let prompt = "";
  let failNextTurn = false;
  let silentNextTurn = false;
  const createdNames: string[] = [];
  const bots: Array<{ id: string; name: string; busy: boolean }> = [];
  const atheniqServer = await listen((request, response) => {
    if ((request.url ?? "").startsWith("/atheniq") && request.method === "GET") {
      snapshotCalls += 1;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(SNAPSHOT));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ ok: false, error: "not found" }));
  });
  const harness = await listen((request, response, raw) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const method = request.method ?? "GET";
    response.setHeader("content-type", "application/json");
    if (method === "GET" && url.pathname === "/api/bots") {
      response.end(JSON.stringify({ bots }));
      return;
    }
    if (method === "POST" && url.pathname === "/api/bots") {
      const body = JSON.parse(raw) as { name: string };
      createdNames.push(body.name);
      const bot = { id: "bot-provost", name: body.name, busy: false };
      bots.push(bot);
      response.end(JSON.stringify({ bot }));
      return;
    }
    if (method === "POST" && /\/api\/bots\/[^/]+\/tasks$/.test(url.pathname)) {
      response.end(JSON.stringify({ task: { threadId: "thread-provost" } }));
      return;
    }
    if (method === "POST" && /\/api\/bots\/[^/]+\/messages$/.test(url.pathname)) {
      prompt = String((JSON.parse(raw) as { text?: string }).text ?? "");
      response.end(JSON.stringify({ messageId: "msg-1", at: new Date().toISOString() }));
      return;
    }
    if (method === "GET" && url.pathname === "/api/threads/thread-provost/messages") {
      response.end(
        JSON.stringify({
          messages: failNextTurn
            ? [
                {
                  id: "msg-2",
                  kind: "text",
                  automated: true,
                  text: "[From OpenMausBot · retry · information only] Continue the request above.",
                },
                {
                  id: "msg-3",
                  kind: "digest",
                  digest: true,
                  turnSucceeded: false,
                  text: "[digest] · turn failed: This message is too large for GPT OSS 120B. · no tool activity observed in this turn",
                },
              ]
            : silentNextTurn
              ? [
                  {
                    id: "msg-2",
                    kind: "activity",
                    role: "bot",
                    text: "notice: still waiting for the model to reply.",
                  },
                ]
              : [
                  {
                    id: "msg-1",
                    kind: "text",
                    text: "Checked the snapshot, catalog and sync; no corrective action was needed.",
                    from: { botId: "bot-provost" },
                  },
                  {
                    id: "msg-1-digest",
                    kind: "digest",
                    digest: true,
                    turnSucceeded: true,
                    text: "[digest] · tools: opencompany_opencompany_atheniq ×1 · reply: Checked the snapshot, catalog and sync.",
                  },
                ],
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "not found" }));
  });

  const previous = {
    backend: process.env.OPENCOMPANY_AGENT_BACKEND,
    harnessUrl: process.env.OPENMAUSBOT_URL,
    atheniqUrl: process.env.ATHENIQ_MCP_URL,
    openaiKey: process.env.OPENAI_API_KEY,
    openaiBase: process.env.OPENAI_BASE_URL,
    timeout: process.env.OPENCOMPANY_OPENMAUS_TIMEOUT_MS,
  };
  process.env.OPENCOMPANY_AGENT_BACKEND = "openmaus";
  process.env.OPENMAUSBOT_URL = harness.base;
  process.env.ATHENIQ_MCP_URL = atheniqServer.base;
  process.env.OPENAI_API_KEY = "";
  process.env.OPENAI_BASE_URL = "http://127.0.0.1:1/v1";
  process.env.OPENCOMPANY_OPENMAUS_TIMEOUT_MS = "10000";
  try {
    for (const routine of listRoutines(companyId)) {
      if (routine.name !== "AthenIQ: institute operations review") {
        setRoutineEnabled({ companyId, actorId: owner.id, routineId: routine.id, enabled: false });
      }
    }
    await workerTick(companyId, "atheniq-test-worker");
    const task = listTasks(companyId).find(
      (candidate) => candidate.title === "AthenIQ: institute operations review",
    )!;
    assert.ok(task, "the due routine started a pass");
    assert.equal(task.status, "completed", `the verified operation completed, was ${task.status}`);
    assert.equal(
      listDeliverables(companyId).some((deliverable) => deliverable.taskId === task.id),
      false,
      "an AthenIQ operation creates no file deliverable",
    );
    assert.ok(snapshotCalls >= 1, "the server verified the live AthenIQ snapshot");
    assert.match(prompt, /AthenIQ Institute operations/);
    assert.match(prompt, /opencompany_atheniq/);
    assert.match(prompt, /write no local deliverable files/i);
    assert.deepEqual(createdNames, ["Provost"], "runtime binding creates the office bot, not an openco fallback");
    const provost = listEmployees(companyId).find((employee) => employee.name === "Provost")!;
    assert.equal(getBotBinding(companyId, provost.id)?.botId, "bot-provost");
    assert.ok(
      listActivity(companyId, 300).some(
        (event) => event.type === "atheniq.operation" && event.taskId === task.id,
      ),
      "the verified operation is in the activity trail",
    );

    const session = {
      company: getCompany(companyId)!,
      owner,
      sessionId: "atheniq-test",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const listedActivity = (await runControlAction(session, "activity.list", {
      type: "atheniq.operation",
      taskId: task.id,
    })) as { activities?: Array<{ type?: string; taskId?: string }> };
    assert.equal(listedActivity.activities?.length, 1, "activity.list returns the verified operation");
    assert.equal(listedActivity.activities?.[0]?.taskId, task.id);

    const listedRoutines = (await runControlAction(session, "routines.list", {})) as {
      routines?: Array<{ name?: string; assigneeId?: string }>;
    };
    const smokeRoutine = listedRoutines.routines?.find(
      (routine) => routine.name === "AthenIQ: institute operations review",
    );
    assert.equal(
      smokeRoutine?.assigneeId,
      provost.id,
      "routines.list exposes the assigneeId the live smoke check reads",
    );

    const probe = (await runControlAction(session, "tasks.create", {
      employeeId: provost.id,
      title: "AthenIQ: failed turn probe",
      description: "Probe that a failed OpenMausBot turn is not reported as a completed operation.",
    })) as { taskId?: string };
    failNextTurn = true;
    await workerTick(companyId, "atheniq-test-worker");
    const probeTask = listTasks(companyId).find((candidate) => candidate.id === probe.taskId)!;
    assert.notEqual(probeTask.status, "completed", "a failed OpenMausBot turn does not complete an AthenIQ task");
    assert.equal(
      listActivity(companyId, 300).some(
        (event) => event.type === "atheniq.operation" && event.taskId === probeTask.id,
      ),
      false,
    );

    await runControlAction(session, "tasks.cancel", { taskId: probeTask.id });
    const silent = (await runControlAction(session, "tasks.create", {
      employeeId: provost.id,
      title: "AthenIQ: silent turn probe",
      description: "Probe that an OpenMausBot turn without a completed reply is not reported as a completed operation.",
    })) as { taskId?: string };
    failNextTurn = false;
    silentNextTurn = true;
    await workerTick(companyId, "atheniq-test-worker");
    const silentTask = listTasks(companyId).find((candidate) => candidate.id === silent.taskId)!;
    assert.notEqual(
      silentTask.status,
      "completed",
      "a turn with no completed bot reply does not complete an AthenIQ task",
    );
    assert.equal(
      listActivity(companyId, 300).some(
        (event) => event.type === "atheniq.operation" && event.taskId === silentTask.id,
      ),
      false,
    );
  } finally {
    if (previous.backend === undefined) delete process.env.OPENCOMPANY_AGENT_BACKEND;
    else process.env.OPENCOMPANY_AGENT_BACKEND = previous.backend;
    if (previous.harnessUrl === undefined) delete process.env.OPENMAUSBOT_URL;
    else process.env.OPENMAUSBOT_URL = previous.harnessUrl;
    if (previous.atheniqUrl === undefined) delete process.env.ATHENIQ_MCP_URL;
    else process.env.ATHENIQ_MCP_URL = previous.atheniqUrl;
    if (previous.openaiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous.openaiKey;
    if (previous.openaiBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previous.openaiBase;
    if (previous.timeout === undefined) delete process.env.OPENCOMPANY_OPENMAUS_TIMEOUT_MS;
    else process.env.OPENCOMPANY_OPENMAUS_TIMEOUT_MS = previous.timeout;
    await new Promise<void>((resolve) => harness.server.close(() => resolve()));
    await new Promise<void>((resolve) => atheniqServer.server.close(() => resolve()));
  }
});

test("owner controls survive AthenIQ ensure: fired staff stay fired and disabled, deleted or guarded settings stay", () => {
  const compliance = listEmployees(companyId).find((employee) => employee.name === "Compliance Officer")!;
  const registrar = listEmployees(companyId).find((employee) => employee.name === "Registrar")!;
  const admissionsRoutine = listRoutines(companyId).find(
    (routine) => routine.name === "AthenIQ: admissions decisions sweep",
  )!;
  const registrarRoutine = listRoutines(companyId).find(
    (routine) => routine.name === "AthenIQ: enrollment and records sweep",
  )!;
  assert.equal(admissionsRoutine.enabled, false, "the owner disabled this routine in the worker test");

  terminateEmployeeRecord(companyId, compliance.id, "Owner fired this office in the test.");
  deleteRoutineForOwner({ companyId, actorId: owner.id, routineId: registrarRoutine.id });
  setComputerAutonomy({
    companyId,
    employeeId: registrar.id,
    employeeName: registrar.name,
    actorId: owner.id,
    mode: "guarded",
    reason: "Owner test: keep this office inside the guarded boundary.",
  });

  const after = ensureAthenIQInstitute(companyId, owner.id);
  assert.equal(after.created, 0, "no office is recreated");
  assert.equal(
    listEmployees(companyId).some((employee) => employee.name === "Compliance Officer"),
    false,
    "a fired office stays fired",
  );
  assert.ok(listFormerEmployees(companyId).some((employee) => employee.id === compliance.id));
  assert.equal(listEmployees(companyId).filter((employee) => employee.name === "Registrar").length, 1);
  assert.equal(getComputerAutonomy(companyId, registrar.id).mode, "guarded");
  assert.equal(
    listRoutines(companyId).find((routine) => routine.id === admissionsRoutine.id)?.enabled,
    false,
    "an owner-disabled routine stays off",
  );
  assert.equal(
    listRoutines(companyId).some(
      (routine) => routine.id === registrarRoutine.id || routine.name === "AthenIQ: enrollment and records sweep",
    ),
    false,
    "an owner-deleted routine stays deleted",
  );
  assert.equal(listRoutines(companyId).filter((routine) => routine.name.startsWith("AthenIQ:")).length, 5);
});

test("a review that keeps answering with invalid JSON is blocked after its attempt budget", async () => {
  // Earlier tests share this company; clear what they left queued so the review
  // is the first ready task the worker picks.
  for (const open of listTasks(companyId).filter((task) => task.status === "pending" || task.status === "running")) {
    cancelTaskTree({ companyId, taskId: open.id, actorId: owner.id, reason: "Test isolation" });
  }
  const reviewer = listEmployees(companyId).find((employee) => employee.name === "Priya Raman")!;
  assert.ok(reviewer, "the seeded quality reviewer exists");

  let replyReads = 0;
  const bots: Array<{ id: string; name: string; busy: boolean }> = [];
  const harness = await listen((request, response, raw) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const method = request.method ?? "GET";
    response.setHeader("content-type", "application/json");
    if (method === "GET" && url.pathname === "/api/bots") {
      response.end(JSON.stringify({ bots }));
      return;
    }
    if (method === "POST" && url.pathname === "/api/bots") {
      const body = JSON.parse(raw) as { name: string };
      const bot = { id: "bot-reviewer", name: body.name, busy: false };
      bots.push(bot);
      response.end(JSON.stringify({ bot }));
      return;
    }
    if (method === "POST" && /\/api\/bots\/[^/]+\/tasks$/.test(url.pathname)) {
      response.end(JSON.stringify({ task: { threadId: "thread-review" } }));
      return;
    }
    if (method === "POST" && /\/api\/bots\/[^/]+\/messages$/.test(url.pathname)) {
      response.end(JSON.stringify({ messageId: "msg-1", at: new Date().toISOString() }));
      return;
    }
    if (method === "GET" && url.pathname === "/api/threads/thread-review/messages") {
      replyReads += 1;
      response.end(
        JSON.stringify({
          messages: [
            {
              id: "msg-1",
              kind: "text",
              text: '{"verdict":"pass"|"fail","findings":["string"]}',
              from: { botId: "bot-reviewer" },
            },
            {
              id: "msg-1-digest",
              kind: "digest",
              digest: true,
              turnSucceeded: true,
              text: "[digest] · tools: none · reply: echoed the review format",
            },
          ],
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "not found" }));
  });

  const previous = {
    backend: process.env.OPENCOMPANY_AGENT_BACKEND,
    harnessUrl: process.env.OPENMAUSBOT_URL,
    openaiKey: process.env.OPENAI_API_KEY,
    openaiBase: process.env.OPENAI_BASE_URL,
    timeout: process.env.OPENCOMPANY_OPENMAUS_TIMEOUT_MS,
  };
  process.env.OPENCOMPANY_AGENT_BACKEND = "openmaus";
  process.env.OPENMAUSBOT_URL = harness.base;
  process.env.OPENAI_API_KEY = "";
  process.env.OPENAI_BASE_URL = "http://127.0.0.1:1/v1";
  process.env.OPENCOMPANY_OPENMAUS_TIMEOUT_MS = "10000";
  try {
    const review = createTask({
      companyId,
      title: "Independently review: bad reply loop",
      description: "Review the deliverable and return the verdict JSON.",
      kind: "review",
      assigneeId: reviewer.id,
      status: "pending",
    });

    await workerTick(companyId, "review-retry-worker");

    const stopped = listTasks(companyId).find((task) => task.id === review.id)!;
    assert.equal(stopped.status, "blocked", "the review stops retrying once its attempt budget is spent");
    assert.match(stopped.blockedReason ?? "", /Review failed after 2 attempts/);
    assert.match(stopped.blockedReason ?? "", /not JSON/);
    assert.equal(replyReads, 2, "the reviewer ran its attempt budget, not a loop");
    assert.equal(listRuns(companyId, review.id).length, 2);
    assert.ok(
      listActivity(companyId, 300).some((event) => event.type === "task.retry" && event.taskId === review.id),
      "the first failure is recorded as a retry",
    );
    assert.ok(
      listActivity(companyId, 300).some((event) => event.type === "review.blocked" && event.taskId === review.id),
      "the final failure is recorded as a blocked review",
    );

    // The queue behind the blocked review keeps moving.
    for (const open of listTasks(companyId).filter((task) => task.status === "pending")) {
      cancelTaskTree({ companyId, taskId: open.id, actorId: owner.id, reason: "Test isolation" });
    }
    const behind = createTask({
      companyId,
      title: "Write a short note after a blocked review",
      description: "Queued behind the blocked review.",
      kind: "work",
      assigneeId: listEmployees(companyId).find((employee) => /Web Developer/.test(employee.title))!.id,
      acceptanceCriteria: ["A note exists"],
      requiredChecks: [],
      status: "pending",
    });
    await workerTick(companyId, "review-retry-worker");
    assert.equal(listRuns(companyId, review.id).length, 2, "a blocked review is not re-queued by self-healing");
    assert.equal(listTasks(companyId).find((task) => task.id === review.id)!.status, "blocked");
    assert.ok(listRuns(companyId, behind.id).length >= 1, "work queued behind the blocked review runs");
  } finally {
    if (previous.backend === undefined) delete process.env.OPENCOMPANY_AGENT_BACKEND;
    else process.env.OPENCOMPANY_AGENT_BACKEND = previous.backend;
    if (previous.harnessUrl === undefined) delete process.env.OPENMAUSBOT_URL;
    else process.env.OPENMAUSBOT_URL = previous.harnessUrl;
    if (previous.openaiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous.openaiKey;
    if (previous.openaiBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previous.openaiBase;
    if (previous.timeout === undefined) delete process.env.OPENCOMPANY_OPENMAUS_TIMEOUT_MS;
    else process.env.OPENCOMPANY_OPENMAUS_TIMEOUT_MS = previous.timeout;
    await new Promise<void>((resolve) => harness.server.close(() => resolve()));
  }
});
