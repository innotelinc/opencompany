import { timingSafeEqual } from "node:crypto";
import { getConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import { clampSpendLimitCents } from "@/lib/domain/limits";
import { UnauthorizedError, type Session } from "@/lib/session";
import { getSession } from "@/lib/session";
import { getCompanyBySlug, getOwner } from "@/lib/domain/repo";
import {
  getComputerForEmployee,
  getEmployee,
  getGoal,
  getPolicies,
  getTask,
  latestDeliverableVersion,
  listActivity,
  listDecisions,
  listDeliverables,
  listDeliverableVersions,
  listDepartments,
  listEmployees,
  listGoals,
  listKnowledge,
  listRoutines,
  listTasks,
  recordActivity,
  setDeliverableStatus,
  updateTask,
} from "@/lib/domain/repo";
import { reviewDeliverables } from "@/lib/domain/review";
import {
  PUBLIC_SITE_NAME,
  setActivePublicSiteVersion,
} from "@/lib/domain/public-site-version";
import {
  cancelTaskTree,
  createAdHocTask,
  createCompanyEmployee,
  createOwnerGoal,
  createRoutineForEmployee,
  deleteOwnerGoal,
  deleteRoutineForOwner,
  editKnowledge,
  haltCompany,
  pauseEmployee,
  reassignTask,
  releaseComputer,
  resumeCompany,
  retryTask,
  runRoutineNow,
  setRoutineEnabled,
  submitOwnerBrief,
  takeOverComputer,
  terminateEmployee,
  updateOwnerGoal,
  addKnowledge,
} from "@/lib/domain/commands";
import { deleteKnowledgeDocument, updateCompanyIdentity } from "@/lib/domain/setup";
import {
  STANDING_APPROVAL_KINDS,
  getStandingApproval,
  grantStandingApproval,
  revokeStandingApproval,
} from "@/lib/domain/autonomy";
import { getComputerAutonomy, setComputerAutonomy, isComputerAutonomyMode } from "@/lib/computers/autonomy";
import { approveDecision, rejectDecision, requestDecisionRevision } from "@/lib/domain/decisions";
import { workerStatus } from "@/lib/domain/ops";
import { deletePolicy as removePolicy, setPolicy } from "@/lib/domain/repo";
import { openMausStatus, openMausClient } from "@/lib/integrations/openmaus";
import { ensureOpenMausRoot, openMausRootStatus, runOpenMausHostCommand } from "@/lib/integrations/openmaus/controller";
import {
  atheniqAct,
  atheniqConfigured,
  atheniqSnapshot,
  atheniqStatus,
} from "@/lib/integrations/atheniq";
import { ensureAthenIQStaffBots } from "@/lib/integrations/atheniq/staff";

export type ControlInput = Record<string, unknown>;

function text(input: ControlInput, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function num(input: ControlInput, key: string): number | undefined {
  const value = input[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function stringList(input: ControlInput, key: string): string[] {
  const value = input[key];
  if (Array.isArray(value)) return value.map((item) => String(item)).filter(Boolean);
  if (typeof value === "string") return value.split(",").map((item) => item.trim()).filter(Boolean);
  return [];
}

function record(input: ControlInput, key: string): ControlInput {
  const value = input[key];
  return value && typeof value === "object" && !Array.isArray(value) ? (value as ControlInput) : {};
}

/** Find one deliverable by id, or by its exact name when no id is given. */
function resolveDeliverable(companyId: string, input: ControlInput) {
  const deliverableId = text(input, "deliverableId");
  const name = text(input, "name") ?? text(input, "deliverableName");
  const deliverables = listDeliverables(companyId);
  const found = deliverableId
    ? deliverables.find((deliverable) => deliverable.id === deliverableId)
    : name
      ? deliverables.find((deliverable) => deliverable.name === name)
      : undefined;
  if (!found) throw new Error("Deliverable not found in this company.");
  return found;
}

function reviewItem(companyId: string, deliverableId: string) {
  return reviewDeliverables(companyId).find((item) => item.id === deliverableId) ?? null;
}

function bearerFrom(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (match) return match[1].trim();
  return request.headers.get("x-openmaus-token")?.trim() ?? "";
}

/**
 * Resolve who is controlling OPENco.
 *
 * - A bearer token matching OPENMAUS_CONTROL_TOKEN is the OpenMaus controller:
 *   it acts as the owner with root authority across the whole company.
 * - Otherwise a normal owner session cookie is accepted, so the owner can test
 *   the same control API from the console.
 *
 * An invalid bearer is always refused, even if a valid cookie is also present.
 */
export async function resolveControlSession(request: Request): Promise<Session> {
  const presented = bearerFrom(request);
  const configured = getConfig().integrations.openmaus.controlToken;
  if (presented) {
    if (!configured) {
      throw new UnauthorizedError(
        "OpenMaus control token is not configured. Set OPENMAUS_CONTROL_TOKEN on the server.",
      );
    }
    const left = Buffer.from(presented, "utf8");
    const right = Buffer.from(configured, "utf8");
    if (left.length !== right.length || !timingSafeEqual(left, right)) {
      throw new UnauthorizedError("Invalid OpenMaus control token.");
    }
    const company = getCompanyBySlug(getConfig().companySlug);
    if (!company) throw new UnauthorizedError("Company is not seeded yet.");
    const owner = getOwner(company.id);
    return {
      company,
      owner,
      sessionId: "openmaus-root-control",
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    };
  }
  return getSession();
}

/** True when OpenMaus can authenticate to the control surface with a bearer token. */
export function controlTokenConfigured(): boolean {
  return Boolean(getConfig().integrations.openmaus.controlToken);
}

/** Snapshot used by `opencompany_status` and the control route's GET. */
export function openMausControlStatus(session: Session) {
  const companyId = session.company.id;
  const employees = listEmployees(companyId);
  const tasks = listTasks(companyId);
  const decisions = listDecisions(companyId);
  const root = employees.find((employee) => employee.authority === "root");
  const controller = root ? openMausRootStatus(companyId) : null;
  return {
    company: {
      id: session.company.id,
      slug: session.company.slug,
      name: session.company.name,
      mission: session.company.mission,
      operatingPrinciples: session.company.operatingPrinciples,
      haltedAt: session.company.haltedAt,
      haltedReason: session.company.haltedReason,
    },
    worker: workerStatus(),
    backend: getConfig().agentBackend,
    openmaus: {
      ...openMausStatus(),
      controlTokenConfigured: controlTokenConfigured(),
      mcpUrl: `${getConfig().integrations.openmaus.publicUrl}/api/mcp`,
      controller,
    },
    atheniq: atheniqStatus(),
    counts: {
      employees: employees.length,
      tasks: tasks.length,
      pendingTasks: tasks.filter((task) => task.status === "pending").length,
      runningTasks: tasks.filter((task) => task.status === "running").length,
      blockedTasks: tasks.filter((task) => task.status === "blocked" || task.status === "awaiting_approval").length,
      completedTasks: tasks.filter((task) => task.status === "completed").length,
      goals: listGoals(companyId).length,
      pendingDecisions: decisions.filter((decision) => decision.status === "pending").length,
    },
    standingApproval: getStandingApproval(companyId),
    policies: getPolicies(companyId),
    employees: employees.map((employee) => ({
      id: employee.id,
      name: employee.name,
      title: employee.title,
      authority: employee.authority,
      backend: employee.backend,
      status: employee.status,
      paused: employee.paused,
      autonomy: getComputerForEmployee(companyId, employee.id)
        ? getComputerAutonomy(companyId, employee.id)
        : null,
    })),
  };
}

/**
 * One dispatcher for every owner-level command OpenMaus can perform. The surface
 * is intentionally complete: create and change goals, tasks, employees, policy,
 * decisions, knowledge, routines, computers and company settings, plus host command
 * execution under the root grant.
 */
export async function runControlAction(
  session: Session,
  action: string,
  input: ControlInput = {},
): Promise<Record<string, unknown>> {
  const companyId = session.company.id;
  const ownerId = session.owner.id;
  const actorId = ownerId;

  switch (action) {
    case "status":
      return openMausControlStatus(session);

    case "employees.list":
      return {
        employees: listEmployees(companyId).map((employee) => ({
          ...employee,
          autonomy: getComputerForEmployee(companyId, employee.id)
            ? getComputerAutonomy(companyId, employee.id)
            : null,
        })),
      };

    case "employees.hire": {
      const name = text(input, "name");
      const title = text(input, "title");
      if (!name || !title) throw new Error("name and title are required.");
      const result = createCompanyEmployee({
        companyId,
        actorId,
        name,
        title,
        roleInstructions: text(input, "roleInstructions") ?? "",
        departmentId: text(input, "departmentId") ?? null,
        managerId: text(input, "managerId") ?? null,
        backend: text(input, "backend") ?? "openmaus",
        allowedTools: stringList(input, "allowedTools").length
          ? stringList(input, "allowedTools")
          : ["files.read", "files.write", "terminal.exec", "knowledge.read"],
        authority: text(input, "authority") ?? "internal",
        spendLimitCents: clampSpendLimitCents(num(input, "spendLimitCents")),
      });
      return { employeeId: result.id };
    }

    case "employees.update": {
      const employeeId = text(input, "employeeId");
      if (!employeeId) throw new Error("employeeId is required.");
      const employee = getEmployee(companyId, employeeId);
      if (!employee) throw new Error("Employee not found in this company.");
      const authority = text(input, "authority");
      if (authority && !["observe", "internal", "limited_external", "root"].includes(authority)) {
        throw new Error("authority must be observe, internal, limited_external or root.");
      }
      const backend = text(input, "backend");
      if (backend && !["deterministic", "llm", "openmaus"].includes(backend)) {
        throw new Error("backend must be deterministic, llm or openmaus.");
      }
      const tools = stringList(input, "allowedTools");
      const managerId =
        "managerId" in input ? text(input, "managerId") ?? null : employee.managerId;
      if (managerId) {
        const manager = getEmployee(companyId, managerId);
        if (!manager || manager.terminatedAt) {
          throw new Error("Manager must be an active employee in this company.");
        }
        if (manager.id === employee.id) throw new Error("An employee cannot manage themselves.");
        let cursor: string | null = manager.managerId;
        const seen = new Set<string>();
        while (cursor) {
          if (cursor === employee.id) throw new Error("That reporting line would create a cycle.");
          if (seen.has(cursor)) break;
          seen.add(cursor);
          cursor = getEmployee(companyId, cursor)?.managerId ?? null;
        }
      }
      const departmentId =
        "departmentId" in input ? text(input, "departmentId") ?? null : employee.departmentId;
      if (departmentId && !listDepartments(companyId).some((department) => department.id === departmentId)) {
        throw new Error("Department must belong to this company.");
      }
      const patch = {
        name: text(input, "name") ?? employee.name,
        title: text(input, "title") ?? employee.title,
        roleInstructions: text(input, "roleInstructions") ?? employee.roleInstructions,
        backend: backend ?? employee.backend,
        authority: authority ?? employee.authority,
        allowedTools: tools.length ? tools : employee.allowedTools,
        spendLimitCents: num(input, "spendLimitCents") ?? employee.spendLimitCents,
        concurrencyLimit: num(input, "concurrencyLimit") ?? employee.concurrencyLimit,
        managerId,
        departmentId,
      };
      getDb()
        .prepare(
          `UPDATE employees SET name = ?, title = ?, role_instructions = ?, backend = ?, authority = ?,
            allowed_tools = ?, spend_limit_cents = ?, concurrency_limit = ?, manager_id = ?,
            department_id = ?, updated_at = ?
           WHERE company_id = ? AND id = ?`,
        )
        .run(
          patch.name,
          patch.title,
          patch.roleInstructions,
          patch.backend,
          patch.authority,
          JSON.stringify(patch.allowedTools),
          clampSpendLimitCents(patch.spendLimitCents),
          Math.max(1, Math.round(patch.concurrencyLimit)),
          patch.managerId,
          patch.departmentId,
          new Date().toISOString(),
          companyId,
          employee.id,
        );
      recordActivity({
        companyId,
        actorType: "human",
        actorId,
        type: "employee.updated",
        summary: `OpenMaus updated ${patch.name} (${patch.title}, authority ${patch.authority}, backend ${patch.backend}).`,
        payload: {
          employeeId: employee.id,
          managerId: patch.managerId,
          departmentId: patch.departmentId,
        },
      });
      return { employee: getEmployee(companyId, employee.id) };
    }

    case "employees.pause":
    case "employees.resume":
    case "employees.fire": {
      const employeeId = text(input, "employeeId");
      if (!employeeId) throw new Error("employeeId is required.");
      if (action === "employees.fire") {
        return terminateEmployee({
          companyId,
          employeeId,
          actorId,
          reason: text(input, "reason"),
        }) as unknown as Record<string, unknown>;
      }
      pauseEmployee({ companyId, employeeId, actorId, paused: action === "employees.pause" });
      return { employee: getEmployee(companyId, employeeId) };
    }

    case "goals.list":
      return { goals: listGoals(companyId) };

    case "goals.create": {
      const title = text(input, "title");
      if (!title) throw new Error("title is required.");
      return {
        goalId: createOwnerGoal({
          companyId,
          actorId,
          title,
          description: text(input, "description"),
          budgetCents: num(input, "budgetCents"),
        }),
      };
    }

    case "goals.update": {
      const goalId = text(input, "goalId");
      if (!goalId) throw new Error("goalId is required.");
      updateOwnerGoal({
        companyId,
        actorId,
        goalId,
        title: text(input, "title"),
        description: text(input, "description"),
        budgetCents: num(input, "budgetCents"),
        status: text(input, "status"),
      });
      return { goal: getGoal(companyId, goalId) };
    }

    case "goals.complete": {
      const goalId = text(input, "goalId");
      if (!goalId) throw new Error("goalId is required.");
      updateOwnerGoal({ companyId, actorId, goalId, status: "completed" });
      return { goal: getGoal(companyId, goalId) };
    }

    case "goals.delete": {
      const goalId = text(input, "goalId");
      if (!goalId) throw new Error("goalId is required.");
      deleteOwnerGoal({ companyId, actorId, goalId });
      return { deleted: goalId };
    }

    case "brief.submit": {
      const title = text(input, "title");
      const brief = text(input, "brief");
      const requirements = text(input, "requirements");
      if (!title || !brief || !requirements) throw new Error("title, brief and requirements are required.");
      return submitOwnerBrief({
        companyId,
        ownerId: actorId,
        title,
        brief,
        requirements,
        budgetCents: num(input, "budgetCents"),
      });
    }

    case "activity.list": {
      const limit = Math.min(Math.max(num(input, "limit") ?? 30, 1), 200);
      const type = text(input, "type");
      const taskId = text(input, "taskId");
      const activities = listActivity(companyId, 300)
        .filter((event) => (!type || event.type === type) && (!taskId || event.taskId === taskId))
        .slice(0, limit);
      return { activities };
    }

    case "tasks.list":
      return {
        tasks: listTasks(companyId, text(input, "projectId") ? { projectId: text(input, "projectId") } : {}),
      };

    case "tasks.create": {
      const title = text(input, "title");
      const employeeId = text(input, "employeeId");
      if (!title || !employeeId) throw new Error("title and employeeId are required.");
      return {
        taskId: createAdHocTask({
          companyId,
          actorId,
          title,
          description: text(input, "description") ?? "",
          acceptanceCriteria:
            text(input, "acceptanceCriteria") ??
            "The requested work is delivered, checked and reviewed to completion.",
          employeeId,
          projectId: text(input, "projectId") ?? null,
        }),
      };
    }

    case "tasks.cancel": {
      const taskId = text(input, "taskId");
      if (!taskId) throw new Error("taskId is required.");
      return { cancelled: cancelTaskTree({ companyId, taskId, actorId, reason: text(input, "reason") }) };
    }

    case "tasks.retry": {
      const taskId = text(input, "taskId");
      if (!taskId) throw new Error("taskId is required.");
      retryTask({ companyId, taskId, actorId });
      return { task: getTask(companyId, taskId) };
    }

    case "tasks.reassign": {
      const taskId = text(input, "taskId");
      const employeeId = text(input, "employeeId");
      if (!taskId || !employeeId) throw new Error("taskId and employeeId are required.");
      reassignTask({ companyId, taskId, actorId, employeeId });
      return { task: getTask(companyId, taskId) };
    }

    case "tasks.complete": {
      const taskId = text(input, "taskId");
      if (!taskId) throw new Error("taskId is required.");
      const task = getTask(companyId, taskId);
      if (!task) throw new Error("Task not found in this company.");
      updateTask(companyId, taskId, { status: "completed", blockedReason: null });
      recordActivity({
        companyId,
        actorType: "human",
        actorId,
        type: "task.completed_by_owner",
        summary: `OpenMaus root marked "${task.title}" completed.`,
        taskId,
      });
      return { task: getTask(companyId, taskId) };
    }

    case "decisions.list":
      return { decisions: listDecisions(companyId, text(input, "status")) };

    case "decisions.approve": {
      const decisionId = text(input, "decisionId");
      if (!decisionId) throw new Error("decisionId is required.");
      const actionDetails = record(input, "actionDetails");
      const result = approveDecision({
        companyId,
        decisionId,
        actor: { type: "human", id: actorId },
        note: text(input, "note") ?? "Approved by the OpenMaus root controller.",
        submittedAction: Object.keys(actionDetails).length ? actionDetails : undefined,
      });
      if (!result.ok) throw new Error(result.reason ?? "Approval failed.");
      return { decision: result.decision };
    }

    case "decisions.reject": {
      const decisionId = text(input, "decisionId");
      if (!decisionId) throw new Error("decisionId is required.");
      const result = rejectDecision({
        companyId,
        decisionId,
        actor: { type: "human", id: actorId },
        note: text(input, "note"),
      });
      if (!result.ok) throw new Error(result.reason ?? "Rejection failed.");
      return { decision: result.decision };
    }

    case "decisions.revise": {
      const decisionId = text(input, "decisionId");
      const note = text(input, "note");
      if (!decisionId || !note) throw new Error("decisionId and note are required.");
      const result = requestDecisionRevision({
        companyId,
        decisionId,
        actor: { type: "human", id: actorId },
        note,
      });
      if (!result.ok) throw new Error(result.reason ?? "Revision request failed.");
      return { decision: result.decision };
    }

    case "decisions.approveAll": {
      const pending = listDecisions(companyId, "pending");
      const approved: string[] = [];
      const failed: { id: string; reason: string }[] = [];
      for (const decision of pending) {
        const result = approveDecision({
          companyId,
          decisionId: decision.id,
          actor: { type: "human", id: actorId },
          note: "Auto-approved by the OpenMaus root controller so all tasks complete.",
        });
        if (result.ok) approved.push(decision.id);
        else failed.push({ id: decision.id, reason: result.reason ?? "approval failed" });
      }
      return { approved, failed, remaining: listDecisions(companyId, "pending").length };
    }

    case "autonomy.get":
      return { approval: getStandingApproval(companyId) };

    case "autonomy.grant": {
      const kinds = stringList(input, "kinds");
      const result = grantStandingApproval({
        companyId,
        ownerId: actorId,
        kinds: kinds.length ? kinds : [...STANDING_APPROVAL_KINDS],
        note: text(input, "note") ?? "Granted to the OpenMaus root controller.",
      });
      if (!result.ok) throw new Error(result.reason ?? "Could not grant standing approval.");
      return { approval: result.approval };
    }

    case "autonomy.revoke":
      return revokeStandingApproval({ companyId, ownerId: actorId }) as unknown as Record<string, unknown>;

    case "computers.autonomy": {
      const employeeId = text(input, "employeeId");
      const mode = text(input, "mode");
      if (!employeeId || !mode) throw new Error("employeeId and mode are required.");
      if (!isComputerAutonomyMode(mode)) throw new Error("mode must be guarded, yolo or host_control.");
      const employee = getEmployee(companyId, employeeId);
      if (!employee) throw new Error("Employee not found in this company.");
      return {
        autonomy: setComputerAutonomy({
          companyId,
          employeeId,
          employeeName: employee.name,
          actorId,
          mode,
          reason: text(input, "reason") ?? "Changed by the OpenMaus root controller.",
        }),
      };
    }

    case "computers.takeover":
    case "computers.release": {
      const employeeId = text(input, "employeeId");
      if (!employeeId) throw new Error("employeeId is required.");
      if (action === "computers.takeover") takeOverComputer({ companyId, employeeId, actorId });
      else releaseComputer({ companyId, employeeId, actorId });
      return { employeeId };
    }

    case "deliverables.list":
      return { deliverables: reviewDeliverables(companyId) };

    case "deliverables.get": {
      const deliverable = resolveDeliverable(companyId, input);
      return { deliverable: reviewItem(companyId, deliverable.id) };
    }

    case "deliverables.accept": {
      const deliverable = resolveDeliverable(companyId, input);
      const latest = latestDeliverableVersion(companyId, deliverable.id);
      if (!latest) throw new Error("This deliverable has no version to accept.");
      if (!latest.checksPassed) throw new Error("The latest version failed its checks, so it cannot be accepted.");
      const wasApproved = deliverable.status === "approved";
      setDeliverableStatus(companyId, deliverable.id, "approved");
      recordActivity({
        companyId,
        actorType: "human",
        actorId,
        type: wasApproved ? "deliverable.reaccepted" : "deliverable.accepted",
        summary: `OpenMaus ${wasApproved ? "re-accepted" : "accepted"} "${deliverable.name}" v${latest.version}.`,
        payload: {
          deliverableId: deliverable.id,
          versionId: latest.id,
          version: latest.version,
          previousStatus: deliverable.status,
        },
      });
      const item = reviewItem(companyId, deliverable.id);
      return { deliverable: item, accepted: true, reaccepted: wasApproved };
    }

    case "deliverables.pin": {
      const deliverable = resolveDeliverable(companyId, input);
      if (deliverable.name !== PUBLIC_SITE_NAME) {
        throw new Error("Only the public site deliverable can be pinned.");
      }
      const latestRequested = input.latest === true || input.unpin === true || input.versionId === null;
      let versionId: string | null;
      if (latestRequested) {
        versionId = null;
      } else if (text(input, "versionId")) {
        versionId = text(input, "versionId")!;
      } else if (num(input, "version") !== undefined) {
        const wanted = num(input, "version");
        const match = listDeliverableVersions(companyId, deliverable.id).find((version) => version.version === wanted);
        if (!match) throw new Error("That version does not belong to the public site.");
        versionId = match.id;
      } else {
        throw new Error("Send versionId, version, or latest:true to serve the newest passing version.");
      }
      const result = setActivePublicSiteVersion({ companyId, actorId, versionId });
      if (!result.ok) throw new Error(result.reason);
      const item = reviewItem(companyId, deliverable.id);
      return {
        deliverable: item,
        pinnedVersionId: item?.pinnedVersionId ?? null,
        activeVersionId: item?.activeVersionId ?? null,
        latest: versionId === null,
      };
    }

    case "policies.list":
      return { policies: getPolicies(companyId) };

    case "policies.set": {
      const key = text(input, "key");
      if (!key) throw new Error("key is required.");
      const value = "value" in input ? input.value : null;
      setPolicy(companyId, key, value, text(input, "description") ?? "Set by the OpenMaus root controller.");
      recordActivity({
        companyId,
        actorType: "human",
        actorId,
        type: "policy.updated",
        summary: `OpenMaus set policy ${key}.`,
        payload: { key, to: value },
      });
      return { key, value };
    }

    case "policies.remove": {
      const key = text(input, "key");
      if (!key) throw new Error("key is required.");
      const removed = removePolicy(companyId, key);
      if (removed) {
        recordActivity({
          companyId,
          actorType: "human",
          actorId,
          type: "policy.updated",
          summary: `OpenMaus removed policy ${key}.`,
          payload: { key },
        });
      }
      return { key, removed };
    }

    case "company.update": {
      const result = updateCompanyIdentity({
        companyId,
        ownerId: actorId,
        name: text(input, "name"),
        mission: text(input, "mission"),
        operatingPrinciples: text(input, "operatingPrinciples"),
      });
      if (!result.ok) throw new Error(result.reason ?? "Could not update the company profile.");
      return { ok: true };
    }

    case "company.halt":
      return haltCompany({
        companyId,
        actorId,
        reason: text(input, "reason") ?? "Halted by the OpenMaus root controller.",
      }) as unknown as Record<string, unknown>;

    case "company.resume":
      resumeCompany({ companyId, actorId });
      return { resumed: true };

    case "knowledge.list":
      return { knowledge: listKnowledge(companyId) };

    case "knowledge.create": {
      const title = text(input, "title");
      const body = text(input, "body");
      if (!title || !body) throw new Error("title and body are required.");
      const scope = text(input, "accessScope");
      const accessScope = scope === "department" || scope === "private" ? scope : "company";
      return {
        docId: addKnowledge({
          companyId,
          actorId,
          title,
          body,
          accessScope,
          departmentId: text(input, "departmentId") ?? null,
          ownerEmployeeId: text(input, "ownerEmployeeId") ?? null,
        }),
      };
    }

    case "knowledge.update": {
      const docId = text(input, "docId");
      const body = text(input, "body");
      if (!docId || !body) throw new Error("docId and body are required.");
      editKnowledge({ companyId, actorId, docId, body });
      return { docId };
    }

    case "knowledge.delete": {
      const docId = text(input, "docId");
      if (!docId) throw new Error("docId is required.");
      return deleteKnowledgeDocument({ companyId, ownerId: actorId, docId }) as unknown as Record<string, unknown>;
    }

    case "routines.list":
      return { routines: listRoutines(companyId) };

    case "routines.create": {
      const name = text(input, "name");
      const instructions = text(input, "instructions");
      const employeeId = text(input, "employeeId");
      if (!name || !instructions || !employeeId) throw new Error("name, instructions and employeeId are required.");
      createRoutineForEmployee({
        companyId,
        actorId,
        name,
        instructions,
        employeeId,
        intervalMinutes: num(input, "intervalMinutes") ?? 60,
      });
      return { created: true };
    }

    case "routines.pause":
    case "routines.resume": {
      const routineId = text(input, "id") ?? text(input, "routineId");
      if (!routineId) throw new Error("routine id is required.");
      const enabled = action === "routines.resume";
      setRoutineEnabled({ companyId, actorId, routineId, enabled });
      return { routineId, enabled };
    }

    case "routines.run_now": {
      const routineId = text(input, "id") ?? text(input, "routineId");
      if (!routineId) throw new Error("routine id is required.");
      runRoutineNow({ companyId, actorId, routineId });
      return { routineId, runRequested: true };
    }

    case "routines.delete": {
      const routineId = text(input, "id") ?? text(input, "routineId");
      if (!routineId) throw new Error("routine id is required.");
      deleteRoutineForOwner({ companyId, actorId, routineId });
      return { routineId, deleted: true };
    }

    case "root.ensure":
      return ensureOpenMausRoot(companyId, actorId) as unknown as Record<string, unknown>;

    case "root.status":
      return openMausRootStatus(companyId) as unknown as Record<string, unknown>;

    case "root.exec": {
      const command = text(input, "command");
      if (!command) throw new Error("command is required.");
      return runOpenMausHostCommand(companyId, command, { timeoutMs: num(input, "timeoutMs") });
    }

    case "atheniq.status": {
      if (!atheniqConfigured()) {
        throw new Error("AthenIQ bridge must be configured. Set ATHENIQ_MCP_URL and ATHENIQ_MCP_TOKEN.");
      }
      const snapshot = await atheniqSnapshot();
      return { atheniq: atheniqStatus(), snapshot: snapshot as unknown as Record<string, unknown> };
    }

    case "atheniq.act": {
      const atheniqAction =
        text(input, "atheniqAction") ?? text(input, "atheniq_action") ?? text(input, "act");
      if (!atheniqAction) {
        throw new Error("atheniqAction is required (for example site_update, course_sync or application_decide).");
      }
      const payload: ControlInput = { ...record(input, "payload") };
      for (const [key, value] of Object.entries(input)) {
        if (["atheniqAction", "atheniq_action", "act", "payload", "action"].includes(key)) continue;
        if (!(key in payload)) payload[key] = value;
      }
      const receipt = await atheniqAct(atheniqAction, payload);
      recordActivity({
        companyId,
        actorType: "human",
        actorId,
        type: "atheniq.action",
        summary: `OpenMaus ran AthenIQ action ${atheniqAction}.`,
        payload: { action: atheniqAction },
      });
      return receipt;
    }

    case "atheniq.staff": {
      const result = await ensureAthenIQStaffBots(companyId, actorId);
      return result as unknown as Record<string, unknown>;
    }

    case "openmaus.health":
      return { health: await openMausClient().health() };

    case "openmaus.bots":
      return { bots: await openMausClient().bots() };

    case "openmaus.send": {
      const botId = text(input, "botId");
      const message = text(input, "text");
      if (!botId || !message) throw new Error("botId and text are required.");
      return {
        receipt: await openMausClient().sendMessage(botId, message, text(input, "threadId")),
      };
    }

    default:
      throw new Error(`Unknown control action: ${action}`);
  }
}

