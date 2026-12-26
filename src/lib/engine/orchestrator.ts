import { getDb, addSeconds, newId, nowIso } from "@/lib/db";
import { getConfig, liveModelConfigured } from "@/lib/config";
import {
  addDeliverableVersion,
  attachDeliverableToTask,
  createDeliverable,
  createProject,
  createReport,
  createRun,
  createTask,
  getCompany,
  getComputerForEmployee,
  getDeliverable,
  createExternalAction,
  findDeployDecision,
  getDeliverableByName,
  getDeliverableForTask,
  getDeliverableForReviewedTask,
  getEmployee,
  getGoal,
  getPolicies,
  getProject,
  getTask,
  humanHoldsControl,
  isRunCancelled,
  latestDeliverableVersion,
  listDeliverables,
  listDeliverableVersions,
  listEmployees,
  listExpiredRuns,
  listKnowledgeForEmployee,
  nextRunAttempt,
  listReadyTasks,
  listRoutines,
  listTasks,
  countActiveRunsForEmployee,
  claimRun,
  finishRun,
  heartbeatRun,
  recordActivity,
  recordRunEvent,
  rescheduleRoutine,
  setComputerStatus,
  setDeliverableStatus,
  setEmployeeStatus,
  updateGoalStatus,
  updateRoutineAfterRun,
  updateTask,
  updateDecision,
} from "@/lib/domain/repo";

/** The company's own public site is one standing deliverable, shared by every pass. */
const PUBLIC_SITE_DELIVERABLE_NAME = "OPENco. public site";
import { budgetSnapshot, canDispatch, recordSimulatedUsage, reserveEstimate, settleRunUsage } from "@/lib/domain/budget";
import { proposeDecision } from "@/lib/domain/decisions";
import { clearProviderOutage, getProviderHealth, recordProviderAuthFailure, recordProviderOutage } from "@/lib/domain/provider";
import { evaluateAction } from "@/lib/policy";
import { configureEmployeeBrowser } from "@/lib/computers/employee-browser";
import { ComputerBusyError, EmployeeWorkspace } from "@/lib/computers/workspace";
import { persistFiles, pickEntryFile, readArtifactFiles } from "@/lib/engine/artifacts";
import { checkPublicSite } from "@/lib/public-site/uptime";
import { sameFiles, sourcePublicSiteFiles } from "@/lib/public-site/publish";
import { isPublicSiteTask } from "@/lib/public-site/task";
import { ALL_CHECKS, checksPassed, runChecks } from "@/lib/engine/checks";
import { DeterministicBackend } from "@/lib/engine/adapters/deterministic";
import { LlmBackend, ProviderAuthError, ProviderUnavailableError, RunStoppedError } from "@/lib/engine/adapters/llm";
import { OpenMausBackend } from "@/lib/integrations/openmaus";
import { atheniqSnapshot, isAtheniqTask } from "@/lib/integrations/atheniq";
import { approvedExternalActions, executeExternalAction, recoverStaleExternalActions } from "@/lib/engine/external";
import { deploymentTargetLabel } from "@/lib/engine/deploy-target";
import { planDeployDecision } from "@/lib/engine/deploy-decision";
import type { AgentRunResult, PlanProposal } from "@/lib/engine/types";
import type { CheckResult, Company, Deliverable, Employee, Goal, Project, Task, TaskRun } from "@/lib/domain/types";

export interface TickResult {
  workerId: string;
  recovered: number;
  dispatched: string[];
  completed: string[];
  blocked: string[];
  external: string[];
  reports: string[];
}

const ESTIMATES: Record<string, number> = { plan: 4, work: 12, review: 3, report: 1 };

export function estimateForTask(task: Task): number {
  return ESTIMATES[task.kind] ?? 5;
}

function reviewEmployeeFor(companyId: string, executor: Employee): Employee | null {
  const employees = listEmployees(companyId);
  const preferred = employees.find(
    (employee) =>
      employee.id !== executor.id &&
      (/review|quality/i.test(employee.title) || employee.allowedTools.includes("review.approve")),
  );
  return preferred ?? employees.find((employee) => employee.id !== executor.id) ?? null;
}

function resolveAssignee(companyId: string, name: string): Employee | null {
  const employees = listEmployees(companyId);
  const needle = name.trim().toLowerCase();
  return (
    employees.find((employee) => employee.name.toLowerCase() === needle) ??
    employees.find((employee) => employee.name.toLowerCase().includes(needle) || needle.includes(employee.name.toLowerCase())) ??
    employees.find((employee) => employee.title.toLowerCase().includes(needle)) ??
    null
  );
}

/** Ensure an employee has a persistent computer row and workspace directory. */
export function ensureComputer(companyId: string, employee: Employee) {
  return configureEmployeeBrowser(companyId, employee).computer;
}

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

export function recoverInterruptedRuns(companyId: string): number {
  let recovered = 0;
  for (const run of listExpiredRuns(companyId)) {
    finishRun(companyId, run.id, "interrupted", {
      error: "Worker lease expired before the run finished.",
      summary: "Interrupted — recovered by the supervisor.",
    });
    const task = getTask(companyId, run.taskId);
    if (!task) continue;
    if (task.cancelRequested) {
      updateTask(companyId, task.id, { status: "cancelled", blockedReason: "Cancelled by the owner." });
    } else {
      // No retry ceiling: an interrupted run is re-queued until the work is done.
      updateTask(companyId, task.id, { status: "pending", blockedReason: null });
    }
    recordRunEvent({
      companyId,
      runId: run.id,
      taskId: run.taskId,
      employeeId: run.employeeId,
      type: "run.interrupted",
      message: "Lease expired; the run was not resumed mid-flight. A new attempt will start.",
    });
    recordActivity({
      companyId,
      actorType: "system",
      type: "run.recovered",
      summary: `Recovered an interrupted run for "${task.title}".`,
      taskId: task.id,
    });
    recovered += 1;
  }
  return recovered;
}

// ---------------------------------------------------------------------------
// Routines
// ---------------------------------------------------------------------------

/** A task a routine started, recognised by the key that keeps each cycle unique. */
function isRoutinePass(task: Task): boolean {
  return (task.idempotencyKey ?? "").startsWith("routine:");
}

/**
 * The availability watch observes whether the site answers; it does not rebuild
 * the site. Its pass therefore has no artifact and no artifact checks.
 */
function isAvailabilityWatch(name: string): boolean {
  return /availability watch/i.test(name);
}

/** The routine's current pass, while that pass is still in flight. */
function openRoutinePass(companyId: string, routineId: string): Task | undefined {
  const prefix = `routine:${routineId}:`;
  return listTasks(companyId).find(
    (task) =>
      (task.idempotencyKey ?? "").startsWith(prefix) &&
      ["pending", "running", "awaiting_review", "awaiting_approval"].includes(task.status),
  );
}

function runDueRoutines(companyId: string): string[] {
  const created: string[] = [];
  const now = Date.now();
  for (const routine of listRoutines(companyId)) {
    if (!routine.enabled || !routine.assigneeId) continue;
    if (Date.parse(routine.nextRunAt) > now) continue;
    const unsettled = openRoutinePass(companyId, routine.id);
    if (unsettled) {
      // The previous pass has not settled yet. Stacking another behind it is how
      // one routine became a queue of identical entries: skip this cycle and let
      // the next one start once the pass in flight is done.
      rescheduleRoutine(
        companyId,
        routine.id,
        new Date(now + routine.intervalMinutes * 60_000).toISOString(),
      );
      recordActivity({
        companyId,
        actorType: "system",
        type: "routine.skipped",
        summary: `Routine "${routine.name}" skipped: its previous pass is still ${unsettled.status}.`,
        taskId: unsettled.id,
      });
      continue;
    }
    const task = createTask({
      companyId,
      title: routine.name,
      description: routine.instructions,
      kind: "work",
      assigneeId: routine.assigneeId,
      acceptanceCriteria: [routine.instructions],
      // A public-site pass must clear the full site bar, not just the baseline.
      // The availability watch is the exception: it reports an observation, not an
      // artifact, so asking it for the site checks is what pushed it to re-submit
      // (and publish) the whole site every fifteen minutes.
      requiredChecks: isAvailabilityWatch(routine.name) ? [] : isPublicSiteTask(routine.name) ? [...ALL_CHECKS] : [],
      status: "pending",
      idempotencyKey: `routine:${routine.id}:${routine.nextRunAt}`,
    });
    updateRoutineAfterRun(
      companyId,
      routine.id,
      new Date(now + routine.intervalMinutes * 60_000).toISOString(),
    );
    recordActivity({
      companyId,
      actorType: "system",
      type: "routine.started",
      summary: `Routine "${routine.name}" started.`,
      taskId: task.id,
    });
    created.push(task.id);
  }
  return created;
}

// ---------------------------------------------------------------------------
// Self-healing: blocked work does not stay blocked
// ---------------------------------------------------------------------------

/** Reasons that mean "try again later", not "this work is impossible". */
const INFRASTRUCTURE_BLOCKERS = [
  /provider/i,
  /unavailable/i,
  /fetch failed/i,
  /timed out/i,
  /timeout/i,
  /cooling/i,
  /\b(429|500|502|503|504)\b/,
  /interrupted/i,
  /lease expired/i,
  // A delegate or the assignee lacking the tool, or being told it has no
  // authority, is a routing problem the team can fix — never a dead end.
  /checks failed/i,
  /not granted/i,
  /not permitted/i,
  /cannot produce/i,
  /observe-only/i,
  /internal authority only/i,
  /no assignee/i,
];

/**
 * A review is a structured verdict. When the reviewer cannot deliver one after
 * its attempt budget (a reply that is not the review JSON, a missing verdict),
 * it stops and waits for the owner. Matching the reason back is how
 * recoverBlockedTasks tells that decision from a transient gap.
 */
const reviewStoppedReason = (attempts: number, message: string): string =>
  `Review failed after ${attempts} ${attempts === 1 ? "attempt" : "attempts"}: ${message}`;
const REVIEW_STOPPED = /^Review failed after \d+ attempts?: /;

/** One line of an error, short enough for a blocked reason and the activity trail. */
function shortError(message: string): string {
  const line = message.replace(/\s+/g, " ").trim();
  return line.length > 240 ? `${line.slice(0, 237)}...` : line;
}

function requiredToolFor(task: Task): string {
  return (
    { plan: "task.plan", work: "files.write", review: "review.approve", report: "report.write" }[task.kind] ??
    "files.write"
  );
}

/**
 * Nothing an agent needs stays blocked on its own.
 *
 * A provider cooldown, a dropped connection or an exhausted retry budget is a
 * reason to try again, so the task is re-queued with a fresh attempt budget. When
 * the blocker is the assignee's own capability — no file writing, observe-only
 * authority — a colleague who *can* do the work takes it over. The owner's own
 * controls (emergency stop, cancellation, a computer they hold, a paused
 * employee) are respected: those are decisions, not hindrances. So is a review
 * that stopped after its attempt budget on bad answers: re-queuing it on every
 * tick is how one broken reply starved the whole queue.
 */
/**
 * One pass per piece of work. Hourly routines and re-queued passes can pile up
 * identical tasks; the oldest queued one is kept and the rest collapse, so the
 * team never repeats the same pass.
 */
export function dedupeQueuedTasks(companyId: string): string[] {
  const pending = listTasks(companyId)
    .filter((task) => task.status === "pending")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const seen = new Set<string>();
  const collapsed: string[] = [];

  for (const task of pending) {
    const signature = `${task.kind}:${task.title}`;
    if (!seen.has(signature)) {
      seen.add(signature);
      continue;
    }
    updateTask(companyId, task.id, {
      status: "cancelled",
      blockedReason: "Duplicate of an identical pass already queued.",
    });
    recordActivity({
      companyId,
      actorType: "system",
      type: "task.deduplicated",
      summary: `Collapsed a duplicate "${task.title}" into the pass already queued.`,
      taskId: task.id,
      projectId: task.projectId,
    });
    collapsed.push(task.id);
  }

  return collapsed;
}

export function recoverBlockedTasks(companyId: string): string[] {
  const company = getCompany(companyId);
  if (!company || company.haltedAt) return [];

  const healed: string[] = [];
  const active = new Set(
    listTasks(companyId)
      .filter((candidate) =>
        ["pending", "running", "awaiting_review", "awaiting_approval"].includes(candidate.status),
      )
      .map((candidate) => `${candidate.kind}:${candidate.title}`),
  );
  const roster = listEmployees(companyId).filter(
    (member) => !member.paused && member.authority !== "observe" && member.status !== "error",
  );

  for (const task of listTasks(companyId).filter((candidate) => candidate.status === "blocked")) {
    if (healed.length >= 5) break;
    if (task.cancelRequested) continue;
    const reason = task.blockedReason ?? "";
    if (/cancel/i.test(reason) || /owner rejected/i.test(reason)) continue;
    if (task.kind === "review" && REVIEW_STOPPED.test(reason)) continue;

    // An identical pass is already queued or running: fold this one into it
    // instead of queueing the same work twice.
    const signature = `${task.kind}:${task.title}`;
    if (active.has(signature)) {
      updateTask(companyId, task.id, {
        status: "cancelled",
        blockedReason: "Duplicate of an identical pass already queued.",
      });
      recordActivity({
        companyId,
        actorType: "system",
        type: "task.deduplicated",
        summary: `Collapsed a duplicate "${task.title}" into the pass already queued.`,
        taskId: task.id,
        projectId: task.projectId,
      });
      healed.push(task.id);
      continue;
    }

    const assignee = task.assigneeId ? getEmployee(companyId, task.assigneeId) : null;
    if (assignee) {
      if (assignee.paused) continue;
      if (humanHoldsControl(getComputerForEmployee(companyId, assignee.id))) continue;
    }

    const tool = requiredToolFor(task);
    const capabilityBlocked =
      !assignee || assignee.authority === "observe" || !assignee.allowedTools.includes(tool);
    const infrastructureBlocked = INFRASTRUCTURE_BLOCKERS.some((pattern) => pattern.test(reason));

    // An empty reason is not automatically a gap: planned work waits blocked for
    // the owner's approval before it may run, and it carries no reason because
    // nothing went wrong. Those wait for the decision, not for another attempt,
    // so they are left alone here and the owner acts on them from the blocked
    // list instead.
    if (!capabilityBlocked && !infrastructureBlocked) continue;

    if (capabilityBlocked) {
      const successor = roster.find((member) => member.id !== assignee?.id && member.allowedTools.includes(tool));
      if (!successor) continue;
      updateTask(companyId, task.id, {
        assigneeId: successor.id,
        status: "pending",
        attemptCount: 0,
        blockedReason: null,
      });
      if (successor.status !== "idle") setEmployeeStatus(companyId, successor.id, "idle");
      recordActivity({
        companyId,
        actorType: "system",
        type: "task.reassigned",
        summary: `"${task.title}" moved to ${successor.name} (${successor.title}); ${assignee?.name ?? "the previous assignee"} could not do it (${reason.slice(0, 140)}).`,
        taskId: task.id,
        projectId: task.projectId,
      });
      healed.push(task.id);
      continue;
    }

    updateTask(companyId, task.id, { status: "pending", attemptCount: 0, blockedReason: null });
    if (assignee && (assignee.status === "blocked" || assignee.status === "error")) {
      setEmployeeStatus(companyId, assignee.id, "idle");
    }
    recordActivity({
      companyId,
      actorType: "system",
      type: "task.unblocked",
      summary: `"${task.title}" re-queued with a fresh attempt budget after: ${reason.slice(0, 140) || "no reason recorded"}.`,
      taskId: task.id,
      projectId: task.projectId,
    });
    healed.push(task.id);
  }

  return healed;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export async function dispatchNextTask(
  companyId: string,
  workerId: string,
  result: TickResult,
): Promise<boolean> {
  const company = getCompany(companyId);
  if (!company || company.haltedAt) return false;
  const policies = getPolicies(companyId);
  // The provider told us to wait (cooldown, gateway outage), or the credential
  // or model was rejected and only the owner can fix it. Either way, hold
  // dispatch instead of re-burning the same attempts in a loop.
  const health = getProviderHealth(companyId);
  if (health.coolingDown || health.needsAttention) return false;

  for (const task of listReadyTasks(companyId)) {
    if (!task.assigneeId) {
      updateTask(companyId, task.id, { status: "blocked", blockedReason: "No assignee." });
      result.blocked.push(task.id);
      continue;
    }
    const employee = getEmployee(companyId, task.assigneeId);
    if (!employee) {
      updateTask(companyId, task.id, { status: "blocked", blockedReason: "Assignee not found in this company." });
      result.blocked.push(task.id);
      continue;
    }
    if (employee.paused || employee.status === "paused") continue;
    if (countActiveRunsForEmployee(companyId, employee.id) >= employee.concurrencyLimit) continue;

    ensureComputer(companyId, employee);
    const computer = getComputerForEmployee(companyId, employee.id);
    if (humanHoldsControl(computer)) {
      updateTask(companyId, task.id, {
        status: "blocked",
        blockedReason: "The owner is in control of this employee's computer.",
      });
      result.blocked.push(task.id);
      recordActivity({
        companyId,
        actorType: "system",
        type: "computer.human_control",
        summary: `"${task.title}" is blocked while the owner controls ${employee.name}'s computer.`,
        taskId: task.id,
      });
      continue;
    }

    // The budget is history, not a gate: dispatch never consults the figure, so
    // there is nothing here to warn about or stop. Usage is recorded as it runs.
    const estimate = estimateForTask(task);
    const budget = canDispatch(companyId, estimate, policies);

    const toolByKind: Record<string, string> = {
      plan: "task.plan",
      work: "files.write",
      review: "review.approve",
      report: "report.write",
    };
    const authority = evaluateAction({
      company,
      employee,
      config: getConfig(),
      policies,
      committedCents: budget.snapshot.committedCents,
      action: {
        category: "internal_work",
        tool: toolByKind[task.kind] ?? "files.write",
        summary: task.title,
        amountCents: 0,
      },
    });
    if (authority.outcome === "deny") {
      updateTask(companyId, task.id, { status: "blocked", blockedReason: authority.reason });
      result.blocked.push(task.id);
      recordActivity({
        companyId,
        actorType: "system",
        type: "authority.denied",
        summary: `Held "${task.title}": ${authority.reason}`,
        taskId: task.id,
      });
      continue;
    }

    const claimed = getDb()
      .prepare(
        "UPDATE tasks SET status = 'running', updated_at = ? WHERE company_id = ? AND id = ? AND status = 'pending'",
      )
      .run(nowIso(), companyId, task.id);
    if (claimed.changes !== 1) continue;

    const run = createRun({
      companyId,
      taskId: task.id,
      employeeId: employee.id,
      attempt: nextRunAttempt(companyId, task.id),
      mode: liveModelConfigured() ? "live" : "simulated",
      costEstimateCents: estimate,
    });
    const lease = addSeconds(nowIso(), getConfig().limits.runLeaseSeconds);
    if (!claimRun(companyId, run.id, workerId, lease)) continue;

    reserveEstimate({
      companyId,
      employeeId: employee.id,
      taskId: task.id,
      runId: run.id,
      amountCents: estimate,
      description: `Reserved estimate for ${task.kind} task "${task.title}"`,
    });
    updateTask(companyId, task.id, { attemptCount: task.attemptCount + 1 });
    result.dispatched.push(task.id);

    await executeClaimedRun({ companyId, task, employee, run, workerId, result });
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

export async function executeClaimedRun(input: {
  companyId: string;
  task: Task;
  employee: Employee;
  run: TaskRun;
  workerId: string;
  result: TickResult;
}): Promise<void> {
  const { companyId, employee, run, workerId, result } = input;
  let task = input.task;
  const config = getConfig();
  const company = getCompany(companyId)!;
  const project = task.projectId ? getProject(companyId, task.projectId) : null;
  const goal = project?.goalId ? getGoal(companyId, project.goalId) : null;

  setEmployeeStatus(companyId, employee.id, "working");
  setComputerStatus(companyId, employee.id, "running");
  recordRunEvent({
    companyId,
    runId: run.id,
    taskId: task.id,
    employeeId: employee.id,
    type: "run.started",
    message: `${employee.name} started "${task.title}" (attempt ${run.attempt}, ${run.mode}).`,
  });
  recordActivity({
    companyId,
    actorType: "employee",
    actorId: employee.id,
    type: "task.started",
    summary: `${employee.name} started "${task.title}".`,
    taskId: task.id,
    projectId: task.projectId,
  });

  const leaseTimer = setInterval(() => {
    heartbeatRun(companyId, run.id, addSeconds(nowIso(), config.limits.runLeaseSeconds));
  }, Math.max(5000, (config.limits.runLeaseSeconds / 3) * 1000));

  const shouldStop = () => {
    if (isRunCancelled(companyId, run.id)) return true;
    const fresh = getTask(companyId, task.id);
    if (fresh?.cancelRequested) return true;
    const freshCompany = getCompany(companyId);
    if (freshCompany?.haltedAt) return true;
    const freshEmployee = getEmployee(companyId, employee.id);
    if (freshEmployee?.paused) return true;
    const computer = getComputerForEmployee(companyId, employee.id);
    return humanHoldsControl(computer);
  };

  const workspace = new EmployeeWorkspace(
    employee,
    getComputerForEmployee(companyId, employee.id)!,
    () => {
      const computer = getComputerForEmployee(companyId, employee.id);
      if (humanHoldsControl(computer)) {
        throw new ComputerBusyError(
          `The owner has taken control of ${employee.name}'s computer. The agent stopped before its next action.`,
        );
      }
      if (isRunCancelled(companyId, run.id)) throw new RunStoppedError("Run cancelled by the owner.");
    },
  );

  try {
    if (task.kind === "report") {
      const reportId = finishProjectReport(companyId, task, employee, project, goal);
      finishRun(companyId, run.id, "succeeded", { summary: "Operating report written." });
      updateTask(companyId, task.id, { status: "completed", blockedReason: null });
      recordSimulatedUsage(companyId, run.id, "Report compiled from recorded company data.");
      result.completed.push(task.id);
      result.reports.push(reportId);
      return;
    }

    if (!task.acceptanceCriteria.length && task.kind !== "review") {
      finishRun(companyId, run.id, "failed", {
        error: "Task has no acceptance criteria; completion cannot be verified.",
      });
      updateTask(companyId, task.id, {
        status: "blocked",
        blockedReason: "This task has no acceptance criteria, so it cannot be completed.",
      });
      result.blocked.push(task.id);
      return;
    }

    const roster = listEmployees(companyId).map((member) => ({
      name: member.name,
      title: member.title,
      department: member.departmentId,
    }));
    const knowledge = listKnowledgeForEmployee(companyId, employee);
    const brief = knowledge
      .filter((doc) => doc.kind === "requirements")
      .map((doc) => doc.body)
      .join("\n\n");

    const upstream = task.reviewOfTaskId
      ? (() => {
          const reviewed = getDeliverableForReviewedTask(companyId, task.reviewOfTaskId);
          return reviewed ? latestDeliverableVersion(companyId, reviewed.id) : null;
        })()
      : isPublicSiteTask(task.title)
        ? (() => {
            const site = getDeliverableByName(companyId, PUBLIC_SITE_DELIVERABLE_NAME);
            return site
              ? listDeliverableVersions(companyId, site.id).find((version) => version.checksPassed) ?? null
              : null;
          })()
        : null;

    let decisionRequested = false;
    const tools = {
      readFile: (relative: string) => workspace.readFile(relative),
      writeFile: (relative: string, contents: string) => workspace.writeFile(relative, contents),
      listFiles: () => workspace.listFiles(),
      runCommand: (command: string, args: string[]) => workspace.runCommand(command, args),
      requestDecision: (inputDecision: {
        kind: string;
        title: string;
        businessReason: string;
        action: Record<string, unknown>;
        risk?: string;
      }) => {
        decisionRequested = true;
        const decision = proposeDecision({
          companyId,
          requestedByEmployeeId: employee.id,
          taskId: task.id,
          projectId: task.projectId,
          kind: inputDecision.kind,
          title: inputDecision.title,
          businessReason: inputDecision.businessReason,
          action: inputDecision.action,
          risk: inputDecision.risk,
        });
        // The owner's standing approval may have resolved this request the moment
        // it was made. Parking the task then would block work the owner already
        // released, so the task keeps running instead.
        if (decision.status !== "pending") return;
        updateTask(companyId, task.id, {
          status: "awaiting_approval",
          blockedReason: "Waiting for the owner's decision.",
        });
        setEmployeeStatus(companyId, employee.id, "awaiting_approval");
      },
    };

    // An employee pinned to `llm` is live, and setting the company backend to
    // `llm` promotes every employee to live work. `openmaus` runs the same work
    // on an OpenMausBot harness. `deterministic` employees stay offline only
    // while the company is in deterministic mode.
    const liveBackend = employee.backend === "llm" || config.agentBackend === "llm";
    const useOpenMaus =
      employee.backend !== "llm" &&
      Boolean(config.integrations.openmaus.baseUrl) &&
      (employee.backend === "openmaus" || config.agentBackend === "openmaus");
    const backend = useOpenMaus
      ? new OpenMausBackend()
      : liveBackend
        ? config.openai.apiKey
          ? new LlmBackend()
          : null
        : new DeterministicBackend();

    if (!backend) {
      throw new ProviderUnavailableError(
        `${employee.name} is configured for the llm backend but no model credential is available. Set OPENAI_API_KEY or switch the employee to the deterministic backend.`,
      );
    }

    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(
        () => reject(new Error(`Run exceeded the ${config.limits.runTimeoutSeconds}s execution limit.`)),
        config.limits.runTimeoutSeconds * 1000,
      );
      timeoutHandle.unref?.();
    });

    const runPromise = backend.run({
        employee,
        task,
        project,
        goal,
        siblings: task.projectId ? listTasks(companyId, { projectId: task.projectId }) : [],
        knowledge,
        workspace,
        brief,
        upstream,
        roster,
        tools,
        shouldStop,
        log: (type, message, payload) =>
          recordRunEvent({
            companyId,
            runId: run.id,
            taskId: task.id,
            employeeId: employee.id,
            type,
            message,
            payload,
          }),
      });

    let outcome: AgentRunResult;
    try {
      outcome = await Promise.race([runPromise, timeout]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    if (shouldStop() && !outcome.blocked) {
      throw new RunStoppedError("Run stopped by the owner before completion.");
    }

    if (decisionRequested || outcome.blocked) {
      const reason = outcome.blocked?.reason ?? "Waiting for the owner's decision.";
      finishRun(companyId, run.id, "succeeded", { summary: outcome.summary });
      if (!decisionRequested) {
        updateTask(companyId, task.id, { status: "blocked", blockedReason: reason });
        result.blocked.push(task.id);
        setEmployeeStatus(companyId, employee.id, "blocked");
      }
      recordActivity({
        companyId,
        actorType: "employee",
        actorId: employee.id,
        type: "task.blocked",
        summary: `${employee.name} is waiting on the owner: ${reason}`,
        taskId: task.id,
      });
      settleRun(companyId, run.id, outcome, false);
      return;
    }

    if (task.kind === "plan") {
      const planStatus = handlePlan({ companyId, task, employee, outcome, result });
      task = getTask(companyId, task.id)!;
      setEmployeeStatus(companyId, employee.id, planStatus === "awaiting_approval" ? "awaiting_approval" : "idle");
    } else if (task.kind === "review") {
      handleReview({ companyId, task, employee, outcome, result });
      setEmployeeStatus(companyId, employee.id, "idle");
    } else {
      await handleWork({ companyId, task, employee, outcome, run, result });
      setEmployeeStatus(companyId, employee.id, "idle");
    }

    finishRun(companyId, run.id, "succeeded", {
      summary: outcome.summary,
      tokensIn: outcome.tokensIn ?? 0,
      tokensOut: outcome.tokensOut ?? 0,
    });
    settleRun(companyId, run.id, outcome, true);
    recordActivity({
      companyId,
      actorType: "employee",
      actorId: employee.id,
      type: "task.run_succeeded",
      summary: `${employee.name}: ${outcome.summary}`,
      taskId: task.id,
      projectId: task.projectId,
    });
    if (task.status === "completed") result.completed.push(task.id);
  } catch (error) {
    handleRunFailure({ companyId, task, employee, run, error, result });
  } finally {
    clearInterval(leaseTimer);
    setComputerStatus(companyId, employee.id, "stopped");
    const fresh = getEmployee(companyId, employee.id);
    if (fresh && ["working", "idle", "blocked", "awaiting_approval"].includes(fresh.status)) {
      const currentTask = getTask(companyId, task.id);
      if (currentTask?.status === "awaiting_approval") setEmployeeStatus(companyId, employee.id, "awaiting_approval");
      else if (currentTask?.status === "blocked") setEmployeeStatus(companyId, employee.id, "blocked");
      else setEmployeeStatus(companyId, employee.id, "idle");
    }
    void workerId;
  }
}

function settleRun(companyId: string, runId: string, outcome: AgentRunResult, succeeded: boolean) {
  if (outcome.simulated) {
    settleRunUsage({
      companyId,
      runId,
      actualCents: 0,
      tokensIn: 0,
      tokensOut: 0,
      description: "Simulated run recorded with zero provider charge.",
    });
    return;
  }
  settleRunUsage({
    companyId,
    runId,
    actualCents: 0,
    tokensIn: outcome.tokensIn ?? 0,
    tokensOut: outcome.tokensOut ?? 0,
    description: succeeded
      ? `Recorded model usage (${outcome.tokensIn ?? 0} in / ${outcome.tokensOut ?? 0} out). Provider pricing is not configured, so no currency amount is claimed.`
      : "Recorded model usage for a failed run.",
  });
}

function handleRunFailure(input: {
  companyId: string;
  task: Task;
  employee: Employee;
  run: TaskRun;
  error: unknown;
  result: TickResult;
}) {
  const { companyId, employee, run, result } = input;
  const task = getTask(companyId, input.task.id) ?? input.task;
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  const cancelled = input.error instanceof RunStoppedError || isRunCancelled(companyId, run.id);

  if (cancelled) {
    finishRun(companyId, run.id, "cancelled", { error: message });
    updateTask(companyId, task.id, { status: "cancelled", blockedReason: "Cancelled by the owner." });
    recordActivity({
      companyId,
      actorType: "system",
      type: "task.cancelled",
      summary: `"${task.title}" stopped after cancellation.`,
      taskId: task.id,
    });
    result.blocked.push(task.id);
    return;
  }

  if (input.error instanceof ComputerBusyError) {
    finishRun(companyId, run.id, "failed", { error: message });
    updateTask(companyId, task.id, {
      status: "blocked",
      blockedReason: "Owner has control of this computer; the agent was stopped.",
    });
    setEmployeeStatus(companyId, employee.id, "blocked");
    recordActivity({
      companyId,
      actorType: "system",
      type: "computer.human_control",
      summary: `Agent stopped for human takeover: "${task.title}".`,
      taskId: task.id,
    });
    result.blocked.push(task.id);
    return;
  }

  if (input.error instanceof ProviderAuthError) {
    finishRun(companyId, run.id, "failed", { error: message });
    // A rejected credential or a model the gateway retired is not a cooldown:
    // waiting repeats the same 401. Hold dispatch and tell the owner exactly
    // where to pick a working model.
    recordProviderAuthFailure({ companyId, reason: message });
    updateTask(companyId, task.id, { status: "pending", blockedReason: null });
    setEmployeeStatus(companyId, employee.id, "idle");
    recordActivity({
      companyId,
      actorType: "system",
      type: "provider.needs_attention",
      summary: `Provider rejected the model, so dispatch is held: ${message} Choose a working model in Administration → Model provider.`,
      taskId: task.id,
    });
    return;
  }

  if (input.error instanceof ProviderUnavailableError) {
    finishRun(companyId, run.id, "failed", { error: message });
    // A gateway outage or rate limit is infrastructure, not a failed employee.
    // Wait out the provider's own cooldown (bounded), then retry inside the same
    // attempt budget instead of burning every attempt within two seconds.
    const cooldownMs = Math.min(Math.max(input.error.retryAfterMs || 30_000, 5_000), 10 * 60_000);
    recordProviderOutage({ companyId, reason: message, cooldownMs });
    // Work is never retired because the provider had a bad minute: no attempt
    // ceiling, no terminal blocked state. It waits out the cooldown and resumes.
    updateTask(companyId, task.id, { status: "pending", blockedReason: null });
    setEmployeeStatus(companyId, employee.id, "idle");
    recordActivity({
      companyId,
      actorType: "system",
      type: "provider.retry",
      summary: `"${task.title}" will retry in ${Math.round(cooldownMs / 1000)}s after a provider error: ${message}`,
      taskId: task.id,
    });
    return;
  }

  finishRun(companyId, run.id, "failed", { error: message });
  // A review is a structured verdict. When the reviewer keeps answering with
  // something that is not the review JSON (or keeps failing for any other
  // reason) once its attempt budget is spent, stop and wait for the owner;
  // otherwise the oldest review retries on every tick and starves the queue.
  if (task.kind === "review" && task.attemptCount >= task.maxAttempts) {
    const detail = shortError(message);
    updateTask(companyId, task.id, {
      status: "blocked",
      blockedReason: reviewStoppedReason(task.attemptCount, detail),
    });
    setEmployeeStatus(companyId, employee.id, "blocked");
    recordActivity({
      companyId,
      actorType: "system",
      type: "review.blocked",
      summary: `"${task.title}" stopped after ${task.attemptCount} failed attempts: ${detail}`,
      taskId: task.id,
    });
    result.blocked.push(task.id);
    return;
  }
  // No attempt ceiling for work: a failed run returns the work to the queue so
  // the same employee picks it up again. The employee stays idle, never "error".
  updateTask(companyId, task.id, { status: "pending", blockedReason: null });
  setEmployeeStatus(companyId, employee.id, "idle");
  recordActivity({
    companyId,
    actorType: "system",
    type: "task.retry",
    summary: `"${task.title}" failed and will retry: ${message}`,
    taskId: task.id,
  });
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

function handlePlan(input: {
  companyId: string;
  task: Task;
  employee: Employee;
  outcome: AgentRunResult;
  result: TickResult;
}): string {
  const { companyId, task, employee, outcome, result } = input;
  const plan: PlanProposal | undefined = outcome.plan;
  if (!plan || !plan.tasks?.length) {
    throw new Error("Planner returned no tasks.");
  }
  if (plan.tasks.some((proposed) => !proposed.acceptanceCriteria?.length)) {
    throw new Error("Planner returned a task without acceptance criteria; refusing to dispatch unverifiable work.");
  }
  const policies = getPolicies(companyId);
  // No delegation-depth ceiling: managers may delegate as deep as the work needs.

  // Plan tasks have no project yet, so resolve their goal from an existing
  // project or, failing that, the active goal whose title matches the plan task.
  const goalId =
    (task.projectId ? getProject(companyId, task.projectId)?.goalId ?? null : null) ??
    ((getDb()
      .prepare(
        "SELECT id FROM goals WHERE company_id = ? AND title = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1",
      )
      .get(companyId, task.title.replace(/^Plan:\s*/, "")) as { id?: string } | undefined)?.id ?? null);
  const project =
    createProject({
      companyId,
      goalId,
      name: plan.projectName,
      description: plan.projectDescription,
      managerId: employee.id,
    }) ?? null;

  const created: Task[] = [];
  const isCeo = /chief executive/i.test(employee.title);
  plan.tasks.forEach((proposed, index) => {
    const assignee = resolveAssignee(companyId, proposed.assigneeName);
    if (!assignee) {
      throw new Error(`Plan names an employee that does not exist: ${proposed.assigneeName}`);
    }
    if (!isCeo && assignee.managerId !== employee.id) {
      throw new Error(
        `${employee.name} may only delegate to direct reports; ${assignee.name} reports to someone else.`,
      );
    }
    if (assignee.authority === "observe") {
      throw new Error(`${assignee.name} is observe-only and cannot be assigned delivery work.`);
    }
    if (!assignee.allowedTools.includes("files.write")) {
      throw new Error(
        `${assignee.name} cannot produce a deliverable because files.write is not granted. Assign delivery work to an employee who can write files.`,
      );
    }
    const dependencies = (proposed.dependsOn ?? [])
      .filter((dep) => dep >= 0 && dep < index)
      .map((dep) => created[dep].id);
    const createdTask = createTask({
      companyId,
      projectId: project.id,
      parentTaskId: task.id,
      title: proposed.title,
      description: proposed.description,
      kind: "work",
      acceptanceCriteria: proposed.acceptanceCriteria,
      requiredChecks: proposed.requiredChecks ?? [],
      assigneeId: assignee.id,
      createdById: employee.id,
      delegationDepth: task.delegationDepth + 1,
      maxAttempts: getConfig().limits.maxAttempts,
      maxReviewRounds: getConfig().limits.maxReviewRounds,
      dependencies,
      status: "blocked",
      // Say why it is waiting. Work held for approval is not a fault, but an
      // empty reason made it look stuck and gave the owner nothing to act on.
      blockedReason: "Waiting for the owner to approve the plan.",
      idempotencyKey: `plan:${task.id}:${index}`,
    });
    created.push(createdTask);
  });

  const action = {
    kind: "plan",
    goalId,
    projectId: project.id,
    taskIds: created.map((createdTask) => createdTask.id),
    budgetCents: plan.budgetCents,
    summary: plan.summary,
    tasks: created.map((createdTask) => ({ id: createdTask.id, title: createdTask.title })),
  };
  // A plan's spend figure never decides this: there is no budget gate and no
  // per-call budget. Only the owner's standing delegation does.
  const autoApprove = policies["plan.auto_approve"] === true;

  const decision = proposeDecision({
    companyId,
    requestedByEmployeeId: employee.id,
    taskId: task.id,
    projectId: project.id,
    kind: "plan",
    title: `Approve plan and ${plan.budgetCents}¢ budget: ${plan.projectName}`,
    businessReason: plan.summary || "The CEO proposed this plan for the owner's goal.",
    action,
    risk: plan.budgetCents > 100 ? "medium" : "low",
  });

  // The owner's standing approval may already have resolved this decision when
  // it was proposed, in which case the plan is released the same way.
  const approvedInAdvance = decision.status === "auto_approved" || decision.status === "approved";
  if (autoApprove || approvedInAdvance) {
    if (!approvedInAdvance) {
      // Auto-approval by policy is a recorded policy outcome, not a human decision.
      updateDecision(companyId, decision.id, {
        status: "auto_approved",
        decidedBy: "policy:auto-approve",
        resolutionNote: "Inside the configured plan and budget policy.",
      });
    }
    for (const createdTask of created) {
      updateTask(companyId, createdTask.id, { status: "pending", blockedReason: null });
    }
    updateTask(companyId, task.id, { status: "completed" });
    result.completed.push(task.id);
    recordActivity({
      companyId,
      actorType: "system",
      type: "plan.auto_approved",
      summary: approvedInAdvance
        ? `Plan released by the owner's standing approval: ${plan.projectName} (${plan.budgetCents}¢).`
        : `Plan auto-approved by policy: ${plan.projectName} (${plan.budgetCents}¢).`,
      projectId: project.id,
    });
    return "completed";
  }

  updateTask(companyId, task.id, {
    status: "awaiting_approval",
    blockedReason: "Awaiting the owner's approval of the plan and budget.",
  });
  result.blocked.push(task.id);
  recordActivity({
    companyId,
    actorType: "employee",
    actorId: employee.id,
    type: "plan.proposed",
    summary: `${employee.name} proposed "${plan.projectName}" with ${created.length} task(s); waiting for the owner.`,
    taskId: task.id,
    projectId: project.id,
    payload: { decisionId: decision.id },
  });
  return "awaiting_approval";
}

// ---------------------------------------------------------------------------
// Work + review
// ---------------------------------------------------------------------------

async function handleWork(input: {
  companyId: string;
  task: Task;
  employee: Employee;
  outcome: AgentRunResult;
  run: TaskRun;
  result: TickResult;
}): Promise<void> {
  const { companyId, task, employee, outcome, run, result } = input;
  if (isRoutinePass(task) && isAvailabilityWatch(task.title)) {
    await recordAvailabilityWatch({ companyId, task, employee, outcome, run, result });
    return;
  }
  // AthenIQ operations run on the institute through the bridge. Their proof is
  // a fresh live snapshot, not a file in the employee workspace.
  if (isAtheniqTask(task)) {
    await recordAtheniqOperation({ companyId, task, employee, outcome, run, result });
    return;
  }
  // Public-site passes must update the one canonical site that /site serves,
  // not a new model-named deliverable each hour. The reviewed React source in
  // src/lib/public-site is the source of truth: server-rendered source files
  // replace anything a backend produced, so a pass cannot overwrite them.
  const isPublicSite = isPublicSiteTask(task.title);
  if (!outcome.deliverable && !isPublicSite) {
    throw new Error("Work finished without a deliverable. An agent's claim of completion is not enough.");
  }
  const deliverableName = isPublicSite ? PUBLIC_SITE_DELIVERABLE_NAME : outcome.deliverable!.name;
  let deliverable = isPublicSite
    ? getDeliverableByName(companyId, deliverableName)
    : getDeliverableForTask(companyId, task.id);
  if (isPublicSite && deliverable && deliverable.taskId !== task.id) {
    // Reviews resolve their artifact through the task, so point the canonical
    // deliverable at the pass that just produced the new version.
    attachDeliverableToTask(companyId, deliverable.id, task.id, task.projectId);
  }
  deliverable ??= createDeliverable({
    companyId,
    projectId: task.projectId,
    taskId: task.id,
    name: deliverableName,
    kind: isPublicSite ? "website" : outcome.deliverable!.kind,
  });

  const files = isPublicSite
    ? sourcePublicSiteFiles()
    : new Map(Object.entries(outcome.deliverable!.files));
  if (files.size === 0) throw new Error("Deliverable contains no files.");

  const checks = runChecks(files, [...(task.requiredChecks ?? []), ...(outcome.requiredChecks ?? [])]);
  const passed = checksPassed(checks);

  // A recurrent public-site pass with the same source as the newest checked
  // version changes nothing: record the pass against that version instead of
  // minting an identical version every hour. A different agent version or a
  // failed latest is still replaced by a fresh checked source version below.
  if (isPublicSite && isRoutinePass(task) && passed) {
    const latest = latestDeliverableVersion(companyId, deliverable.id);
    if (latest?.checksPassed && sameFiles(readArtifactFiles(latest.artifactPath), files)) {
      recordRunEvent({
        companyId,
        runId: run.id,
        taskId: task.id,
        employeeId: employee.id,
        type: "deliverable.reused",
        message: `${deliverable.name} v${latest.version} already matches src/lib/public-site; no new version was created.`,
      });
      applyRoutinePass({ companyId, task, deliverable, version: latest.version, checks, result });
      return;
    }
  }

  const nextVersion = deliverable.currentVersion + 1;
  const persisted = persistFiles({
    companyId,
    deliverableId: deliverable.id,
    version: nextVersion,
    files,
  });
  const entryFile = isPublicSite
    ? "index.html"
    : pickEntryFile(files.keys(), outcome.deliverable!.entryFile);

  addDeliverableVersion({
    companyId,
    deliverableId: deliverable.id,
    artifactPath: persisted.artifactPath,
    manifest: persisted.manifest,
    entryFile,
    notes: isPublicSite
      ? "Published from src/lib/public-site/site.tsx after passing deliverable checks."
      : outcome.deliverable!.notes,
    checks,
    checksPassed: passed,
    createdByEmployeeId: employee.id,
    runId: run.id,
  });

  recordRunEvent({
    companyId,
    runId: run.id,
    taskId: task.id,
    employeeId: employee.id,
    type: "deliverable.created",
    message: `${deliverable.name} v${nextVersion}: ${files.size} files, ${checks.filter((check) => check.passed).length}/${checks.length} checks passed.`,
    payload: { checks, manifest: persisted.manifest },
  });

  if (!passed) {
    const failing = checks.filter((check) => !check.passed);
    const feedback = failing.map((check) => `- ${check.id}: ${check.detail}`).join("\n");
    // No attempt ceiling: every task that is set has to be completed. Failed checks
    // are feedback for the next pass, not a terminal blocked state.
    updateTask(companyId, task.id, {
      status: "pending",
      blockedReason: null,
      description: `${task.description}\n\nAutomated checks failed on the previous attempt. Fix every item, then call run_checks again:\n${feedback}`,
    });
    recordActivity({
      companyId,
      actorType: "system",
      type: "checks.failed",
      summary: `Checks failed for "${task.title}": ${checks.filter((c) => !c.passed).map((c) => `${c.id} — ${c.detail}`).join("; ")}`,
      taskId: task.id,
      projectId: task.projectId,
    });
    return;
  }

  // A routine's pass is recurring maintenance of one standing deliverable, and its
  // own checks are the gate (a public-site pass clears every site check). It is
  // applied here directly, so a cycle cannot leave another `awaiting_review` row
  // behind for a reviewer to work through later.
  if (isRoutinePass(task)) {
    applyRoutinePass({ companyId, task, deliverable, version: nextVersion, checks, result });
    return;
  }

  const reviewer = reviewEmployeeFor(companyId, employee);
  if (!reviewer) {
    updateTask(companyId, task.id, {
      status: "blocked",
      blockedReason: "No independent reviewer is available in this company.",
    });
    result.blocked.push(task.id);
    return;
  }

  updateTask(companyId, task.id, { status: "awaiting_review" });
  createTask({
    companyId,
    projectId: task.projectId,
    parentTaskId: task.id,
    reviewOfTaskId: task.id,
    title: `Independently review: ${task.title}`,
    description: `Review deliverable "${deliverable.name}" against the acceptance criteria. Do not rewrite it.`,
    kind: "review",
    acceptanceCriteria: task.acceptanceCriteria,
    requiredChecks: [],
    assigneeId: reviewer.id,
    createdById: employee.id,
    delegationDepth: task.delegationDepth + 1,
    // Operator resets re-drive a task at the same round; include the number of
    // reviews already requested so a fresh review does not collide with an old one.
    idempotencyKey: `review:${task.id}:${task.reviewRound}:${listTasks(companyId, task.projectId ? { projectId: task.projectId } : {}).filter((candidate) => candidate.reviewOfTaskId === task.id).length}`,
    status: "pending",
  });
  recordActivity({
    companyId,
    actorType: "system",
    type: "review.requested",
    summary: `${reviewer.name} will independently review "${task.title}".`,
    taskId: task.id,
    projectId: task.projectId,
  });
}

/**
 * Apply a routine's output instead of queueing a review of it.
 *
 * Recurring passes produce the same deliverable version after version; asking a
 * second employee to re-approve each cycle added one review entry per cycle and
 * resolved none of them. The checks are the gate, the version is recorded, and a
 * website deliverable is published exactly as a passed review would publish it.
 */
function applyRoutinePass(input: {
  companyId: string;
  task: Task;
  deliverable: Deliverable;
  version: number;
  checks: ReturnType<typeof runChecks>;
  result: TickResult;
}) {
  const { companyId, task, deliverable, version, checks, result } = input;
  setDeliverableStatus(companyId, deliverable.id, "approved");
  updateTask(companyId, task.id, { status: "completed", blockedReason: null });
  result.completed.push(task.id);
  recordActivity({
    companyId,
    actorType: "system",
    type: "routine.applied",
    summary: `Routine "${task.title}" applied ${deliverable.name} v${version}: ${checks.length} check(s) passed, so no review was queued.`,
    taskId: task.id,
    projectId: task.projectId,
    payload: { deliverableId: deliverable.id, version },
  });
  if (deliverable.kind === "website") {
    // The same approval a passed review would have produced: served here, so the
    // checked version is the one visitors get.
    requestDeploymentDecision(companyId, task, deliverable.id, version);
  }
  maybeQueueReport(companyId, task.projectId);
}

/**
 * Record an availability watch's observation, and nothing else.
 *
 * The watch exists to notice whether the site answers, so the server's own probe
 * is the report. Its pass used to run through the public-site path: it submitted
 * the whole site as an artifact, so a fifteen-minute "check" produced a new site
 * version and published it. Here the probe and its check are recorded, the task
 * completes, and no deliverable version or deployment follows from it.
 */
async function recordAvailabilityWatch(input: {
  companyId: string;
  task: Task;
  employee: Employee;
  outcome: AgentRunResult;
  run: TaskRun;
  result: TickResult;
}): Promise<void> {
  const { companyId, task, employee, outcome, run, result } = input;
  // An employee's claim is not an observation: the server checks, not the model.
  const probe = await checkPublicSite(companyId);
  const check: CheckResult = {
    id: "site_available",
    name: "The public site answers with the real page, not the holding page.",
    passed: probe.ok,
    detail: probe.detail,
  };
  const report = outcome.summary.trim();
  recordRunEvent({
    companyId,
    runId: run.id,
    taskId: task.id,
    employeeId: employee.id,
    type: "observation",
    message: `${probe.url} at ${probe.checkedAt}: ${probe.detail}${report ? ` — ${report}` : ""}`,
    payload: { probe, checks: [check] },
  });
  updateTask(companyId, task.id, { status: "completed", blockedReason: null });
  result.completed.push(task.id);
  recordActivity({
    companyId,
    actorType: "system",
    type: probe.ok ? "routine.observed" : "site.down",
    summary: probe.ok
      ? `Routine "${task.title}" observed the public site answering ${probe.status ?? "?"} in ${probe.responseMs} ms; no site version was produced or published.`
      : `Routine "${task.title}" found the public site down: ${probe.detail} No site version was produced or published.`,
    taskId: task.id,
    projectId: task.projectId,
    payload: { probe, checks: [check] },
  });
}

/**
 * Record an AthenIQ operations pass. The server verifies the institute bridge
 * after the employee's turn and completes the task only when the live snapshot
 * answers; the employee's reply is stored as the narrative report.
 */
async function recordAtheniqOperation(input: {
  companyId: string;
  task: Task;
  employee: Employee;
  outcome: AgentRunResult;
  run: TaskRun;
  result: TickResult;
}): Promise<void> {
  const { companyId, task, employee, outcome, run, result } = input;
  const snapshot = await atheniqSnapshot();
  const report = outcome.summary.trim();
  const summaryText = snapshot.summary
    ? JSON.stringify(snapshot.summary)
    : `${snapshot.applications?.length ?? 0} application(s), ${snapshot.students?.length ?? 0} student(s), ${snapshot.courses?.length ?? 0} course(s)`;
  recordRunEvent({
    companyId,
    runId: run.id,
    taskId: task.id,
    employeeId: employee.id,
    type: "observation",
    message: `AthenIQ verified at ${snapshot.at ?? "unknown time"}: ${summaryText}${report ? ` — ${report}` : ""}`,
    payload: { at: snapshot.at ?? null, summary: snapshot.summary ?? null, report },
  });
  updateTask(companyId, task.id, { status: "completed", blockedReason: null });
  result.completed.push(task.id);
  recordActivity({
    companyId,
    actorType: "system",
    type: "atheniq.operation",
    summary: `AthenIQ operation "${task.title}" by ${employee.name} verified against the live institute snapshot: ${summaryText}.`,
    taskId: task.id,
    projectId: task.projectId,
    payload: {
      at: snapshot.at ?? null,
      summary: snapshot.summary ?? null,
      report: report.slice(0, 1_000),
    },
  });
}

function handleReview(input: {
  companyId: string;
  task: Task;
  employee: Employee;
  outcome: AgentRunResult;
  result: TickResult;
}) {
  const { companyId, task, employee, outcome, result } = input;
  const reviewedId = task.reviewOfTaskId;
  if (!reviewedId) throw new Error("Review task has no subject.");
  const reviewed = getTask(companyId, reviewedId);
  if (!reviewed) throw new Error("Reviewed task no longer exists.");
  // The company's own public site is one standing deliverable, not one per
  // task: an improvement pass writes a new version of it. Resolve that by name
  // so a pass's review inspects the site that exists instead of failing on a
  // task-scoped lookup and asking for another review on every retry.
  const deliverable = isPublicSiteTask(reviewed.title)
    ? getDeliverableByName(companyId, PUBLIC_SITE_DELIVERABLE_NAME) ??
      getDeliverableForTask(companyId, reviewed.id) ??
      getDeliverableForReviewedTask(companyId, reviewed.id)
    : getDeliverableForTask(companyId, reviewed.id) ??
      getDeliverableForReviewedTask(companyId, reviewed.id);
  const version = deliverable ? latestDeliverableVersion(companyId, deliverable.id) : null;
  if (!deliverable || !version) {
    // Nothing to inspect is a dead end, not a transient error: retrying only
    // mints another review task that fails the same way.
    updateTask(companyId, task.id, {
      status: "blocked",
      blockedReason: `No deliverable exists for "${reviewed.title}", so this review cannot inspect anything.`,
    });
    recordRunEvent({
      companyId,
      taskId: task.id,
      employeeId: employee.id,
      type: "review.blocked",
      message: `No deliverable to review for "${reviewed.title}". Blocked instead of retrying.`,
    });
    result.blocked.push(task.id);
    return;
  }

  const verdict = outcome.review;
  if (!verdict) throw new Error("Reviewer returned no verdict. A review must state pass or fail.");

  recordRunEvent({
    companyId,
    taskId: task.id,
    employeeId: employee.id,
    type: "review.verdict",
    message: `${verdict.verdict.toUpperCase()}: ${verdict.findings.join(" | ") || "no findings"}`,
  });

  if (verdict.verdict === "pass") {
    setDeliverableStatus(companyId, deliverable.id, "approved");
    updateTask(companyId, reviewed.id, { status: "completed", blockedReason: null });
    updateTask(companyId, task.id, { status: "completed" });
    result.completed.push(task.id, reviewed.id);
    recordActivity({
      companyId,
      actorType: "employee",
      actorId: employee.id,
      type: "review.passed",
      summary: `${employee.name} approved "${deliverable.name}" v${version.version}.`,
      taskId: reviewed.id,
      projectId: reviewed.projectId,
    });
    if (deliverable.kind === "website") {
      requestDeploymentDecision(companyId, reviewed, deliverable.id, version.version);
    }
    maybeQueueReport(companyId, reviewed.projectId);
    return;
  }

  const round = reviewed.reviewRound + 1;
  updateTask(companyId, task.id, { status: "completed" });
  // No review-round ceiling: revisions continue until the reviewer passes the work.

  updateTask(companyId, reviewed.id, {
    status: "pending",
    reviewRound: round,
    attemptCount: 0,
    blockedReason: null,
    description: `${reviewed.description}\n\nRevision ${round} requested by ${employee.name}: ${verdict.findings.map((finding) => `- ${finding}`).join(" ")}`,
  });
  recordActivity({
    companyId,
    actorType: "employee",
    actorId: employee.id,
    type: "review.revision_requested",
    summary: `${employee.name} requested a revision of "${reviewed.title}": ${verdict.findings.join("; ")}`,
    taskId: reviewed.id,
    projectId: reviewed.projectId,
  });
}

// ---------------------------------------------------------------------------
// Decisions created by the loop
// ---------------------------------------------------------------------------

function requestDeploymentDecision(companyId: string, reviewed: Task, deliverableId: string, version: number) {
  const deliverable = getDeliverable(companyId, deliverableId);
  if (!deliverable) return;
  const manifest = latestDeliverableVersion(companyId, deliverableId)?.manifest ?? [];
  const target = deploymentTargetLabel(deliverable.name === PUBLIC_SITE_DELIVERABLE_NAME);
  // The action describes publishing this deliverable, not one version of it: a
  // standing approval then covers every later pass, and its hash stays the same.
  const action = {
    kind: "public_deploy",
    externalKind: "deployment_package",
    projectId: reviewed.projectId,
    deliverableId,
    target,
  };

  const standing = findDeployDecision(companyId, deliverableId);
  const plan = planDeployDecision({
    servedByThisApp: deliverable.name === PUBLIC_SITE_DELIVERABLE_NAME,
    standing,
  });
  if (plan === "served") {
    // This app serves the site itself, so a checked version is already live. Nothing
    // to approve, and no second copy of the company to build somewhere else.
    recordActivity({
      companyId,
      actorType: "system",
      type: "site.published",
      summary: `${deliverable.name} v${version} is live at ${target}.`,
      taskId: reviewed.id,
      projectId: reviewed.projectId,
      payload: { version, url: target },
    });
    return;
  }
  if (plan === "wait") return;

  if (plan === "reuse" && standing) {
    // A standing approval already allows publishing this deliverable. One decision
    // stays in the list; each pass queues only its own version under it.
    createExternalAction({
      companyId,
      decisionId: standing.id,
      taskId: reviewed.id,
      kind: "deployment_package",
      target,
      payload: { ...action, version, manifest, files: manifest.length },
      actionHash: standing.actionHash,
      idempotencyKey: `decision:${standing.id}:v${version}`,
      status: "approved",
    });
    recordActivity({
      companyId,
      actorType: "system",
      type: "deploy.queued",
      summary: `${deliverable.name} v${version} queued for ${target} under the standing approval.`,
      taskId: reviewed.id,
      projectId: reviewed.projectId,
      payload: { decisionId: standing.id, version },
    });
    return;
  }

  proposeDecision({
    companyId,
    requestedByEmployeeId: reviewed.assigneeId,
    taskId: reviewed.id,
    projectId: reviewed.projectId,
    kind: "public_deploy",
    title: `Publish "${deliverable.name}" to ${target}`,
    businessReason:
      "The deliverable passed automated checks and independent review. Publishing makes it publicly reachable, which needs the owner's explicit approval.",
    action,
    risk: "high",
  });
  recordActivity({
    companyId,
    actorType: "system",
    type: "deploy.requested",
    summary: `Deployment approval requested for ${deliverable.name} v${version}.`,
    taskId: reviewed.id,
    projectId: reviewed.projectId,
  });
}

function maybeQueueReport(companyId: string, projectId: string | null): void {
  if (!projectId) return;
  const tasks = listTasks(companyId, { projectId });
  const substantive = tasks.filter((candidate) => candidate.kind !== "report");
  const allDone = substantive.length > 0 && substantive.every((candidate) => candidate.status === "completed");
  if (!allDone) return;
  if (tasks.some((candidate) => candidate.kind === "report")) return;
  const project = getProject(companyId, projectId);
  const goal = project?.goalId ? getGoal(companyId, project.goalId) : null;
  const ceo = listEmployees(companyId).find((employee) => /chief executive/i.test(employee.title));
  createTask({
    companyId,
    projectId,
    title: goal ? `CEO operating report: ${goal.title}` : `CEO operating report: ${project?.name}`,
    description:
      "Compile an operating report for the owner: what was delivered, what it cost, what was reviewed, and what still needs a decision.",
    kind: "report",
    acceptanceCriteria: ["Report states deliverables, checks, cost, and open decisions"],
    assigneeId: ceo?.id ?? listEmployees(companyId)[0]?.id ?? null,
    status: "pending",
    priority: 10,
    idempotencyKey: `report:${projectId}`,
  });
  recordActivity({
    companyId,
    actorType: "system",
    type: "report.queued",
    summary: "All project tasks are complete; the CEO is preparing an operating report.",
    projectId,
  });
}

export function finishProjectReport(
  companyId: string,
  task: Task,
  employee: Employee,
  project: Project | null,
  goal: Goal | null,
): string {
  const tasks = task.projectId ? listTasks(companyId, { projectId: task.projectId }) : [];
  const deliverables = listDeliverables(companyId).filter(
    (deliverable) => !task.projectId || deliverable.projectId === task.projectId,
  );
  const budget = budgetSnapshot(companyId, getPolicies(companyId));
  const pendingDecisions = getDb()
    .prepare("SELECT COUNT(*) AS n FROM decisions WHERE company_id = ? AND status = 'pending'")
    .get(companyId) as any;
  const completed = tasks.filter((candidate) => candidate.status === "completed").length;
  const blocked = tasks.filter((candidate) => candidate.status === "blocked" || candidate.status === "awaiting_approval");
  const deployDecision = getDb()
    .prepare(
      "SELECT id, title FROM decisions WHERE company_id = ? AND kind = 'public_deploy' AND status = 'pending' LIMIT 1",
    )
    .get(companyId) as any;

  const lines = [
    `# Operating report — ${goal?.title ?? project?.name ?? "company"}`,
    "",
    `Prepared by ${employee.name}, ${employee.title}. Compiled from recorded company data on ${nowIso().slice(0, 10)}.`,
    "",
    "## What was delivered",
    ...deliverables.map((deliverable) => {
      const version = latestDeliverableVersion(companyId, deliverable.id);
      return `- **${deliverable.name}** v${deliverable.currentVersion}, status ${deliverable.status}. ${version ? `${version.manifest.length} files, checks ${version.checksPassed ? "passed" : "failed"}.` : ""}`;
    }),
    "",
    "## Work performed",
    `- ${completed} of ${tasks.length} tasks complete.`,
    ...tasks
      .filter((candidate) => candidate.kind !== "report")
      .map((candidate) => `  - ${candidate.status === "completed" ? "✓" : "•"} ${candidate.title} — ${candidate.status}`),
    "",
    "## Cost and usage",
    budget.unlimited
      ? `- Budget: none set · recorded ${budget.committedCents}¢.`
      : `- Budget: ${budget.annualLimitCents}¢/year (${budget.monthlyGuideCents}¢/month on pace) · recorded ${budget.committedCents}¢ this year, ${budget.monthSpentCents}¢ this month.`,
    "- The budget is recorded history; it never limits or stops work, and every task and goal is completed.",
    `- Recorded provider charges: ${budget.recordedCents + budget.verifiedCents}¢. Estimates are reservations, not invoices.`,
    `- Model tokens recorded: ${budget.modelTokensIn} in / ${budget.modelTokensOut} out.`,
    "",
    "## Open items for the owner",
    ...(blocked.length
      ? blocked.map((candidate) => `- **${candidate.title}** — ${candidate.status}: ${candidate.blockedReason ?? "needs attention"}`)
      : ["- None."]),
    ...(deployDecision
      ? [`- **Deployment approval** — ${deployDecision.title} (${deployDecision.id})`]
      : []),
    ...(Number(pendingDecisions?.n ?? 0) > 0 ? [`- ${pendingDecisions.n} decision(s) pending in the Decisions view.`] : []),
  ];

  const report = createReport({
    companyId,
    goalId: goal?.id ?? null,
    title: `CEO operating report — ${goal?.title ?? project?.name ?? "company"}`,
    bodyMd: lines.join("\n"),
    metrics: {
      tasks: tasks.length,
      completed,
      blocked: blocked.length,
      deliverables: deliverables.length,
      committedCents: budget.committedCents,
      annualLimitCents: budget.annualLimitCents,
      pendingDecisions: Number(pendingDecisions?.n ?? 0),
    },
  });

  updateTask(companyId, task.id, { status: "completed" });
  if (goal) updateGoalStatus(companyId, goal.id, "completed");
  if (project) {
    getDb()
      .prepare("UPDATE projects SET status = 'completed', updated_at = ? WHERE company_id = ? AND id = ?")
      .run(nowIso(), companyId, project.id);
  }
  recordActivity({
    companyId,
    actorType: "employee",
    actorId: employee.id,
    type: "report.published",
    summary: `${employee.name} published an operating report for ${goal?.title ?? project?.name}.`,
    projectId: task.projectId,
    payload: { reportId: report.id },
  });
  return report.id;
}

// ---------------------------------------------------------------------------
// Tick
// ---------------------------------------------------------------------------

export async function workerTick(companyId: string, workerId: string): Promise<TickResult> {
  const result: TickResult = {
    workerId,
    recovered: 0,
    dispatched: [],
    completed: [],
    blocked: [],
    external: [],
    reports: [],
  };
  result.recovered += recoverInterruptedRuns(companyId);
  result.recovered += recoverStaleExternalActions(companyId);
  result.recovered += recoverBlockedTasks(companyId).length;
  result.recovered += dedupeQueuedTasks(companyId).length;
  runDueRoutines(companyId);

  for (const action of approvedExternalActions(companyId).slice(0, 3)) {
    const outcome = await executeExternalAction(companyId, action.id, workerId);
    if (outcome) result.external.push(`${action.kind}:${outcome.status}`);
  }

  let dispatched = 0;
  while (dispatched < 2 && (await dispatchNextTask(companyId, workerId, result))) {
    dispatched += 1;
  }

  // Any completed run proves the provider is answering again.
  if (result.completed.length > 0) clearProviderOutage(companyId);

  const companies = getCompany(companyId);
  if (companies && !companies.haltedAt) {
    for (const task of listTasks(companyId).filter((candidate) => candidate.kind === "work" && candidate.status === "completed")) {
      if (task.projectId) maybeQueueReport(companyId, task.projectId);
    }
  }
  return result;
}

export function companySnapshot(companyId: string) {
  const company = getCompany(companyId);
  const employees = listEmployees(companyId);
  const budget = budgetSnapshot(companyId, getPolicies(companyId));
  return { company, employees, budget };
}

export function noopTickResult(workerId: string): TickResult {
  return { workerId, recovered: 0, dispatched: [], completed: [], blocked: [], external: [], reports: [] };
}

export type { Company };
