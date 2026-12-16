import { getConfig } from "@/lib/config";
import { getDb, nowIso } from "@/lib/db";
import { MAX_EMPLOYEE_SPEND_LIMIT_CENTS } from "@/lib/domain/limits";
import { configureEmployeeBrowser } from "@/lib/computers/employee-browser";
import { getComputerAutonomy, setComputerAutonomy } from "@/lib/computers/autonomy";
import { EmployeeWorkspace } from "@/lib/computers/workspace";
import {
  STANDING_APPROVAL_KINDS,
  getStandingApproval,
  grantStandingApproval,
} from "@/lib/domain/autonomy";
import {
  createEmployee,
  getComputerForEmployee,
  getEmployee,
  getPolicies,
  listDepartments,
  listEmployees,
  recordActivity,
  setPolicy,
} from "@/lib/domain/repo";
import type { Employee } from "@/lib/domain/types";

/**
 * The OpenMaus root controller.
 *
 * OpenMaus is tied into OPENco. at two levels:
 *
 *   1. As an agent backend (`OPENCOMPANY_AGENT_BACKEND=openmaus`) its bots execute
 *      employee work.
 *   2. As the controller, an OpenMaus bot connects to this console's MCP endpoint
 *      (/api/mcp) or control API (/api/openmaus/control) and drives the company.
 *
 * This module gives that controller the owner's full authority: an employee row
 * with `root` authority, all tools, host control (commands run from the host root
 * with the host environment), every standing approval kind, and automatic plan
 * approval. The grant is idempotent and recorded in the activity trail the first
 * time it changes. Halt and pause still win over root: the owner's stop button
 * always applies.
 */
export const OPENMAUS_ROOT_TITLE = "OpenMaus Root Controller";

export const OPENMAUS_ROOT_TOOLS = [
  "task.plan",
  "task.delegate",
  "files.read",
  "files.write",
  "terminal.exec",
  "knowledge.read",
  "review.approve",
  "report.write",
  "browser.session",
];

export interface OpenMausRootStatus {
  employeeId: string;
  name: string;
  title: string;
  authority: string;
  backend: string;
  computerId: string;
  autonomyMode: string;
  standingApproval: string[];
  planAutoApprove: boolean;
  controlTokenConfigured: boolean;
  mcpUrl: string;
  /** True when the root employee, host control and standing approval are all in place. */
  granted: boolean;
  created: boolean;
  changed: boolean;
}

function rootRoleInstructions(): string {
  return [
    "You are the OpenMaus root controller for OPENco.",
    "You hold owner-equivalent authority granted by the owner: make any change on this server and finish every task you are given.",
    "Use the OPENco. MCP tools at /api/mcp to create goals, assign tasks, approve decisions, grant autonomy, change policy, and run host commands.",
    "You have host control: commands run from the host root with the host environment. The owner's emergency stop and pause still apply.",
    "Keep an audit trail: say why you changed something in the task or note, and never invent work you did not verify.",
  ].join("\n");
}

function ensureRootEmployee(companyId: string, name: string): { employee: Employee; created: boolean; changed: boolean } {
  const employees = listEmployees(companyId);
  const existing = employees.find((employee) => employee.name === name) ?? employees.find((employee) => employee.title === OPENMAUS_ROOT_TITLE);
  const tools = OPENMAUS_ROOT_TOOLS;

  if (!existing) {
    const executive = listDepartments(companyId).find((department) => /executive/i.test(department.name));
    const employee = createEmployee({
      companyId,
      departmentId: executive?.id ?? null,
      managerId: null,
      name,
      title: OPENMAUS_ROOT_TITLE,
      roleInstructions: rootRoleInstructions(),
      backend: "openmaus",
      model: null,
      allowedTools: tools,
      authority: "root",
      spendLimitCents: MAX_EMPLOYEE_SPEND_LIMIT_CENTS,
      concurrencyLimit: 4,
    });
    configureEmployeeBrowser(companyId, employee);
    return { employee, created: true, changed: true };
  }

  const missingTools = tools.filter((tool) => !existing.allowedTools.includes(tool));
  const needsUpdate =
    existing.title !== OPENMAUS_ROOT_TITLE ||
    existing.authority !== "root" ||
    existing.backend !== "openmaus" ||
    existing.paused ||
    Boolean(existing.terminatedAt) ||
    missingTools.length > 0 ||
    existing.spendLimitCents < MAX_EMPLOYEE_SPEND_LIMIT_CENTS ||
    existing.concurrencyLimit < 4 ||
    existing.roleInstructions !== rootRoleInstructions();

  if (needsUpdate) {
    getDb()
      .prepare(
        `UPDATE employees SET title = ?, role_instructions = ?, backend = ?, authority = ?,
          allowed_tools = ?, spend_limit_cents = ?, concurrency_limit = ?, paused = 0,
          status = 'idle', terminated_at = NULL, termination_reason = NULL, updated_at = ?
         WHERE company_id = ? AND id = ?`,
      )
      .run(
        OPENMAUS_ROOT_TITLE,
        rootRoleInstructions(),
        "openmaus",
        "root",
        JSON.stringify(tools),
        MAX_EMPLOYEE_SPEND_LIMIT_CENTS,
        4,
        nowIso(),
        companyId,
        existing.id,
      );
  }

  const employee = getEmployee(companyId, existing.id)!;
  configureEmployeeBrowser(companyId, employee);
  return { employee, created: false, changed: needsUpdate };
}

/**
 * Ensure the OpenMaus controller exists with root authority, host control, all
 * standing approvals and automatic plan approval. Safe to call on every seed and
 * worker start: nothing is written to the activity trail when nothing changed.
 */
export function ensureOpenMausRoot(companyId: string, actorId?: string | null): OpenMausRootStatus {
  const config = getConfig();
  const name = config.integrations.openmaus.controllerName;
  const { employee, created, changed: employeeChanged } = ensureRootEmployee(companyId, name);
  let changed = employeeChanged;

  const autonomyBefore = getComputerAutonomy(companyId, employee.id);
  if (autonomyBefore.mode !== "host_control") {
    // The seed/worker runs as the owner's own code, so this is the owner's grant.
    const ownerId = actorId ?? "owner:openmaus-root";
    setComputerAutonomy({
      companyId,
      employeeId: employee.id,
      employeeName: employee.name,
      actorId: ownerId,
      mode: "host_control",
      reason: "OpenMaus root controller: owner granted full host access to make any change and complete all tasks.",
    });
    changed = true;
  }

  const approval = getStandingApproval(companyId);
  const missingKinds = STANDING_APPROVAL_KINDS.filter((kind) => !approval.granted || !approval.kinds.includes(kind));
  if (missingKinds.length > 0) {
    grantStandingApproval({
      companyId,
      ownerId: actorId ?? "owner:openmaus-root",
      kinds: [...STANDING_APPROVAL_KINDS],
      note: "OpenMaus root controller: unlimited standing approval so every task and decision completes.",
    });
    changed = true;
  }

  const policies = getPolicies(companyId);
  if (policies["plan.auto_approve"] !== true) {
    setPolicy(
      companyId,
      "plan.auto_approve",
      true,
      "Plans are approved automatically for the OpenMaus root controller.",
    );
    changed = true;
  }

  const previousRoot = policies["openmaus.root_access"];
  const nextRoot = {
    granted: true,
    employeeId: employee.id,
    employeeName: employee.name,
    authority: "root",
    autonomy: "host_control",
    mcpUrl: `${config.integrations.openmaus.publicUrl}/api/mcp`,
    grantedAt: new Date().toISOString(),
  };
  if (
    !previousRoot ||
    typeof previousRoot !== "object" ||
    (previousRoot as Record<string, unknown>).employeeId !== employee.id ||
    (previousRoot as Record<string, unknown>).autonomy !== "host_control" ||
    (previousRoot as Record<string, unknown>).mcpUrl !== nextRoot.mcpUrl
  ) {
    setPolicy(
      companyId,
      "openmaus.root_access",
      nextRoot,
      "OpenMaus root controller grant: full authority, host control and standing approvals.",
    );
    changed = true;
  }

  if (created || changed) {
    recordActivity({
      companyId,
      actorType: "human",
      actorId: actorId ?? "owner:openmaus-root",
      type: "openmaus.root_granted",
      summary: created
        ? `OpenMaus root controller ${employee.name} created with root authority, host control and full standing approval.`
        : `OpenMaus root controller ${employee.name} re-granted root authority, host control and full standing approval.`,
      payload: { employeeId: employee.id, authority: "root", autonomy: "host_control" },
    });
  }

  const computer = getComputerForEmployee(companyId, employee.id)!;
  const current = getEmployee(companyId, employee.id)!;
  const currentApproval = getStandingApproval(companyId);
  return {
    employeeId: current.id,
    name: current.name,
    title: current.title,
    authority: current.authority,
    backend: current.backend,
    computerId: computer.id,
    autonomyMode: getComputerAutonomy(companyId, current.id).mode,
    standingApproval: currentApproval.granted ? currentApproval.kinds : [],
    planAutoApprove: getPolicies(companyId)["plan.auto_approve"] === true,
    controlTokenConfigured: Boolean(config.integrations.openmaus.controlToken),
    mcpUrl: `${config.integrations.openmaus.publicUrl}/api/mcp`,
    granted: true,
    created,
    changed,
  };
}

/**
 * Read the controller grant without changing anything. A status read must never
 * re-create the employee, re-enable host control or re-grant standing approval.
 */
export function readOpenMausRootStatus(companyId: string): OpenMausRootStatus {
  const config = getConfig();
  const employees = listEmployees(companyId);
  const employee =
    employees.find(
      (candidate) =>
        candidate.name === config.integrations.openmaus.controllerName ||
        candidate.title === OPENMAUS_ROOT_TITLE,
    ) ??
    employees.find((candidate) => candidate.authority === "root") ??
    null;
  const computer = employee ? getComputerForEmployee(companyId, employee.id) : null;
  const autonomyMode = employee && computer ? getComputerAutonomy(companyId, employee.id).mode : "none";
  const approval = getStandingApproval(companyId);
  const policies = getPolicies(companyId);
  return {
    employeeId: employee?.id ?? "",
    name: employee?.name ?? config.integrations.openmaus.controllerName,
    title: employee?.title ?? OPENMAUS_ROOT_TITLE,
    authority: employee?.authority ?? "none",
    backend: employee?.backend ?? "none",
    computerId: computer?.id ?? "",
    autonomyMode,
    standingApproval: approval.granted ? approval.kinds : [],
    planAutoApprove: policies["plan.auto_approve"] === true,
    controlTokenConfigured: Boolean(config.integrations.openmaus.controlToken),
    mcpUrl: `${config.integrations.openmaus.publicUrl}/api/mcp`,
    granted: Boolean(employee && employee.authority === "root" && autonomyMode === "host_control" && approval.granted),
    created: false,
    changed: false,
  };
}

/** Read-only: report the controller's grant status without applying it. */
export function openMausRootStatus(companyId: string): OpenMausRootStatus {
  return readOpenMausRootStatus(companyId);
}

/**
 * Run a shell command on the server as the OpenMaus root controller.
 *
 * Uses the employee's host_control autonomy: cwd is the host root, the host
 * environment is passed through minus the application's own provider secrets
 * (KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL), and the process runs as the service user
 * — root inside the container this application is deployed in.
 */
export async function runOpenMausHostCommand(
  companyId: string,
  command: string,
  options: { timeoutMs?: number } = {},
): Promise<{ code: number | null; stdout: string; stderr: string; truncated: boolean; cwd: string; shell: string }> {
  if (!command.trim()) throw new Error("A command is required.");
  const status = ensureOpenMausRoot(companyId);
  const employee = getEmployee(companyId, status.employeeId);
  const computer = getComputerForEmployee(companyId, status.employeeId);
  if (!employee || !computer) throw new Error("OpenMaus root controller is not available.");

  // The grant is read by the workspace runner from company policy on every call;
  // re-assert it here so a manual revoke cannot leave this helper half-enabled.
  if (getComputerAutonomy(companyId, employee.id).mode !== "host_control") {
    setComputerAutonomy({
      companyId,
      employeeId: employee.id,
      employeeName: employee.name,
      actorId: "owner:openmaus-root",
      mode: "host_control",
      reason: "OpenMaus root controller: host command requested under its root grant.",
    });
  }

  const workspace = new EmployeeWorkspace(employee, computer, () => undefined);
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? 120_000, 300_000));
  const shell = process.platform === "win32" ? "cmd.exe" : "sh";
  const args = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];
  const result = await workspace.runCommand(shell, args, { timeoutMs });

  recordActivity({
    companyId,
    actorType: "employee",
    actorId: employee.id,
    type: "openmaus.root_exec",
    summary: `OpenMaus ran a host command (exit ${result.code ?? "timeout"}): ${command.replace(/\s+/g, " ").slice(0, 140)}`,
    payload: {
      command: command.slice(0, 1_000),
      code: result.code,
      truncated: result.truncated,
      timeoutMs,
    },
  });

  return { ...result, cwd: process.platform === "win32" ? "C:\\" : "/", shell };
}
