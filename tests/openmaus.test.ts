import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb } from "../src/lib/db";
import { getConfig } from "../src/lib/config";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";
import { getCompany, getComputerForEmployee, getEmployee, getOwner, listEmployees } from "../src/lib/domain/repo";
import { getStandingApproval, revokeStandingApproval } from "../src/lib/domain/autonomy";
import { getPolicies, setPolicy } from "../src/lib/domain/repo";
import { proposeDecision } from "../src/lib/domain/decisions";
import { evaluateAction } from "../src/lib/policy";
import { ensureOpenMausRoot, runOpenMausHostCommand } from "../src/lib/integrations/openmaus/controller";
import { runControlAction } from "../src/lib/integrations/openmaus/control";
import { handleMcpMessage, OPENMAUS_MCP_TOOLS } from "../src/lib/integrations/openmaus/mcp";

const companyId = seedCompany();
const owner = getOwner(companyId)!;

test.after(() => {
  closeDb();
  cleanup();
});

test("the OpenMaus root controller has root authority, host control, all approvals and auto plans", () => {
  const status = ensureOpenMausRoot(companyId, owner.id);
  const employee = getEmployee(companyId, status.employeeId)!;
  assert.equal(employee.authority, "root");
  assert.equal(employee.backend, "openmaus");
  assert.equal(status.autonomyMode, "host_control");
  assert.equal(status.planAutoApprove, true);
  assert.deepEqual(
    [...status.standingApproval].sort(),
    ["external_communication", "plan", "public_deploy", "spend"],
  );
  assert.equal(getStandingApproval(companyId).granted, true);
  assert.equal(getPolicies(companyId)["openmaus.root_access"] && true, true);
  assert.match(status.mcpUrl, /\/api\/mcp$/);
  assert.ok(getComputerForEmployee(companyId, employee.id));

  const again = ensureOpenMausRoot(companyId, owner.id);
  assert.equal(again.created, false);
  assert.equal(listEmployees(companyId).filter((member) => member.authority === "root").length, 1);
});

test("root authority allows every category and root decisions approve themselves", () => {
  const root = listEmployees(companyId).find((employee) => employee.authority === "root")!;
  const config = getConfig();
  for (const category of ["public_deploy", "external_communication", "credential_use", "data_export", "spend"] as const) {
    const outcome = evaluateAction({
      company: getCompany(companyId)!,
      employee: root,
      config,
      committedCents: 999_999,
      action: { category, tool: "files.write", summary: "root action", amountCents: 500 },
    });
    assert.equal(outcome.outcome, "allow", `${category} is allowed for the root controller`);
  }

  const decision = proposeDecision({
    companyId,
    requestedByEmployeeId: root.id,
    taskId: null,
    projectId: null,
    kind: "credential_use",
    title: "Root test decision",
    businessReason: "The root controller must not wait at the desk.",
    action: { kind: "credential_use", target: "test" },
    risk: "high",
  });
  assert.equal(decision.status, "auto_approved");
  assert.match(decision.decidedBy ?? "", /^root:/);
});

test("the MCP server exposes the control tools and completes a handshake and tool call", async () => {
  const session = {
    company: getCompany(companyId)!,
    owner,
    sessionId: "test-control",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const initialize = await handleMcpMessage(session, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18" },
  });
  assert.equal((initialize?.result as { serverInfo?: { name?: string } })?.serverInfo?.name, "opencompany");

  const listed = await handleMcpMessage(session, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tools = (listed?.result as { tools: { name: string }[] })?.tools ?? [];
  assert.deepEqual(tools.map((tool) => tool.name), OPENMAUS_MCP_TOOLS.map((tool) => tool.name));
  assert.ok(tools.some((tool) => tool.name === "opencompany_root"));
  assert.ok(tools.some((tool) => tool.name === "opencompany_decide"));

  const called = await handleMcpMessage(session, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "opencompany_status", arguments: {} },
  });
  const content = (called?.result as { content?: { text?: string }[] })?.content?.[0]?.text ?? "";
  const payload = JSON.parse(content) as { company?: { slug?: string }; openmaus?: { controller?: { authority?: string } } };
  assert.equal(payload.company?.slug, getConfig().companySlug);
  assert.equal(payload.openmaus?.controller?.authority, "root");

  const notification = await handleMcpMessage(session, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notification, null);

  const control = await runControlAction(session, "root.status", {});
  assert.equal(control.authority, "root");
});

test("status and root.status are read-only and cannot re-grant root", async () => {
  const session = {
    company: getCompany(companyId)!,
    owner,
    sessionId: "test-readonly",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  revokeStandingApproval({ companyId, ownerId: owner.id });
  setPolicy(companyId, "plan.auto_approve", false, "read-only status test");
  assert.equal(getStandingApproval(companyId).granted, false);

  await runControlAction(session, "status", {});
  assert.equal(getStandingApproval(companyId).granted, false, "status must not re-grant standing approval");
  assert.equal(getPolicies(companyId)["plan.auto_approve"], false, "status must not re-enable auto plans");

  const rootStatus = await runControlAction(session, "root.status", {});
  assert.equal(getStandingApproval(companyId).granted, false, "root.status must not re-grant standing approval");
  assert.equal(rootStatus.planAutoApprove, false);
  assert.equal(rootStatus.granted, false, "the grant is reported as incomplete while approval is revoked");

  ensureOpenMausRoot(companyId, owner.id);
  assert.equal(getStandingApproval(companyId).granted, true, "root.ensure is the explicit write action");
});

test("root.status still identifies the controller when other staff also have root", async () => {
  const session = {
    company: getCompany(companyId)!,
    owner,
    sessionId: "test-controller-root-status",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const controller = ensureOpenMausRoot(companyId);
  const staff = listEmployees(companyId).find((employee) => employee.id !== controller.employeeId)!;
  await runControlAction(session, "employees.update", { employeeId: staff.id, authority: "root" });
  const status = await runControlAction(session, "root.status", {});
  assert.equal(status.employeeId, controller.employeeId);
  assert.equal(status.title, "OpenMaus Root Controller");
  await runControlAction(session, "employees.update", { employeeId: staff.id, authority: "internal" });
});

test("employees.update can change a reporting line and rejects an invalid manager", async () => {
  const session = {
    company: getCompany(companyId)!,
    owner,
    sessionId: "test-reporting-line",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const employees = listEmployees(companyId);
  const ceo = employees.find((employee) => /chief executive/i.test(employee.title))!;
  const developer = employees.find((employee) => /web developer/i.test(employee.title))!;
  assert.notEqual(developer.managerId, ceo.id);

  await runControlAction(session, "employees.update", { employeeId: developer.id, managerId: ceo.id });
  assert.equal(getEmployee(companyId, developer.id)!.managerId, ceo.id);

  await assert.rejects(
    () => runControlAction(session, "employees.update", { employeeId: developer.id, managerId: "emp_missing" }),
    /Manager must be an active employee/,
  );
  await assert.rejects(
    () => runControlAction(session, "employees.update", { employeeId: developer.id, managerId: developer.id }),
    /cannot manage themselves/,
  );
});

test("the root controller runs host commands from the host root", async () => {
  if (process.platform === "win32") return;
  const result = await runOpenMausHostCommand(companyId, "pwd", { timeoutMs: 5_000 });
  assert.equal(result.code, 0);
  assert.equal(result.cwd, "/");
  assert.equal(result.stdout.trim(), "/");
});
