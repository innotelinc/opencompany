import { getConfig } from "@/lib/config";
import { nowIso } from "@/lib/db";
import { getComputerAutonomy, setComputerAutonomy } from "@/lib/computers/autonomy";
import { configureEmployeeBrowser } from "@/lib/computers/employee-browser";
import { MAX_EMPLOYEE_SPEND_LIMIT_CENTS } from "@/lib/domain/limits";
import { createDepartment } from "@/lib/domain/setup";
import {
  createEmployee,
  createKnowledgeDoc,
  createRoutine,
  getComputerForEmployee,
  getEmployee,
  getPolicies,
  listDepartments,
  listEmployees,
  listFormerEmployees,
  listKnowledge,
  listRoutines,
  recordActivity,
  setPolicy,
} from "@/lib/domain/repo";
import type { Employee, EmployeeAuthority } from "@/lib/domain/types";
import { OpenMausClient, type OpenMausBot, type OpenMausModelSelection } from "@/lib/integrations/openmaus/client";
import {
  OPENMAUS_COMPAT_INSTANCE,
  botPurpose,
  pickOpenMausModel,
} from "@/lib/integrations/openmaus/models";
import { ATHENIQ_ACTIONS } from "./client";
import {
  OPENMAUS_BOT_BINDING_PREFIX,
  getBotBinding,
  setBotBinding,
} from "@/lib/integrations/openmaus/bot-binding";

/**
 * The AthenIQ Institute staff as OpenMausBot employees.
 *
 * Each office is an OPENco. employee pinned to the OpenMaus backend and given a
 * recurring AthenIQ operations task. Those tasks start with `AthenIQ:` and run
 * through the `opencompany_atheniq` MCP tool, so the institute's records change
 * on the AthenIQ bridge and each pass is verified against a fresh snapshot.
 */
export const ATHENIQ_DEPARTMENT_NAME = "AthenIQ Institute";
export const ATHENIQ_STAFF_POLICY = "atheniq.staff";
export const ATHENIQ_CHARTER_TITLE = "AthenIQ Institute operating charter";

const BASE_TOOLS = [
  "files.read",
  "files.write",
  "terminal.exec",
  "knowledge.read",
  "report.write",
  "browser.session",
];

export interface AthenIQStaffDefinition {
  slug: string;
  name: string;
  title: string;
  authority: EmployeeAuthority;
  managerSlug?: string;
  allowedTools: string[];
  roleInstructions: string;
  routine: {
    name: string;
    intervalMinutes: number;
    instructions: string;
  };
}

const OPERATION_RULE =
  'Use the OpenCompany MCP tool opencompany_atheniq: call {"action":"status"} first, apply changes with {"action":"<atheniq action>","payload":{...}}, then call status again to verify. This is an operations task: write no local deliverable files. Reply with a concise report of what you checked, each action you took with its result, and the verified state.';

export const ATHENIQ_STAFF: AthenIQStaffDefinition[] = [
  {
    slug: "provost",
    name: "Provost",
    title: "Provost & Chief Academic Officer",
    authority: "limited_external",
    allowedTools: [...BASE_TOOLS, "task.plan", "task.delegate", "review.approve"],
    roleInstructions:
      "Lead AthenIQ Institute autonomously as Provost and chief academic officer. Run the institute through the OpenCompany tool opencompany_atheniq: inspect the snapshot before acting, make routine academic and operational decisions without waiting for the owner, verify every change, and record what you did. Coordinate the Registrar, Admissions, Faculty, Student Services and Compliance offices. Never fabricate records, grades, credentials or applicant facts. Avoid deleting courses or resetting students unless the snapshot and the task clearly require it.",
    routine: {
      name: "AthenIQ: institute operations review",
      intervalMinutes: 720,
      instructions:
        "Run the autonomous institute operations review. Inspect the whole snapshot: institution, site, catalog, sync, courses, applications, students, enrollments, capabilities and channels. Check that the public site, catalog and registrar sync are healthy and that no eligible application, registration or enrollment is stranded. Take routine corrective actions within your authority: course_sync when the catalog and LMS disagree or sync is stale; application_decide for eligible or clearly ineligible pending applications; student_register to place admitted students in published courses; enrollment_complete only when the snapshot shows completion evidence; site_update or course_status only to fix a clear gap shown by the snapshot. Do not delete courses or reset students without clear evidence that it is required. " +
        OPERATION_RULE,
    },
  },
  {
    slug: "registrar",
    name: "Registrar",
    title: "Registrar",
    authority: "internal",
    managerSlug: "provost",
    allowedTools: BASE_TOOLS,
    roleInstructions:
      "Maintain AthenIQ Institute's academic records, course registration and enrollment integrity as Registrar. Work autonomously through the OpenCompany tool opencompany_atheniq, verify changes against a fresh snapshot, and never invent grades or student records.",
    routine: {
      name: "AthenIQ: enrollment and records sweep",
      intervalMinutes: 360,
      instructions:
        "Run the enrollment and records sweep. From the snapshot, review students, enrollments, courses and sync. Register admitted students in published courses when they lack a registration for the required course; complete enrollments when completion evidence is present; run course_sync when the catalog and LMS disagree; correct course status only when clearly wrong. Do not reset student passwords unless the snapshot or task clearly requires it, and never invent grades. " +
        OPERATION_RULE,
    },
  },
  {
    slug: "admissions",
    name: "Admissions Director",
    title: "Admissions Director",
    authority: "internal",
    managerSlug: "provost",
    allowedTools: BASE_TOOLS,
    roleInstructions:
      "Lead admissions for AthenIQ Institute autonomously: review applications on the evidence in the snapshot, admit qualified applicants, deny clearly ineligible or incomplete applicants with a specific note, and never invent credentials or documents. Use the OpenCompany tool opencompany_atheniq for every action and verify the result.",
    routine: {
      name: "AthenIQ: admissions decisions sweep",
      intervalMinutes: 240,
      instructions:
        "Run the admissions sweep. Review every application in the snapshot, especially awaitingDecision and submitted or under_review records. Admit applicants whose record is complete and meets the published program requirements; deny applicants who are clearly ineligible or incomplete on the evidence in the snapshot. Never invent credentials or documents. Use application_decide with a specific note, then use student_register to place admitted students in published courses when appropriate. " +
        OPERATION_RULE,
    },
  },
  {
    slug: "faculty",
    name: "Dean of Faculty",
    title: "Dean of Faculty",
    authority: "internal",
    managerSlug: "provost",
    allowedTools: BASE_TOOLS,
    roleInstructions:
      "Lead curriculum and teaching readiness at AthenIQ Institute as Dean of Faculty. Work autonomously through the OpenCompany tool opencompany_atheniq, keep the catalog and LMS consistent, and never invent faculty, terms or course outcomes.",
    routine: {
      name: "AthenIQ: curriculum and catalog readiness",
      intervalMinutes: 720,
      instructions:
        "Run the curriculum and catalog readiness pass. From the snapshot review courses, catalog, terms and sync. Run course_sync when the catalog and LMS disagree; publish a complete course that is stuck in draft, or set a mispublished course back to draft or archived; create a missing course only when a program has a real, evidenced gap. Do not delete courses. Never invent faculty, terms or outcomes. " +
        OPERATION_RULE,
    },
  },
  {
    slug: "student-services",
    name: "Student Services Director",
    title: "Student Services Director",
    authority: "internal",
    managerSlug: "provost",
    allowedTools: BASE_TOOLS,
    roleInstructions:
      "Support AthenIQ Institute students autonomously as Student Services Director. Keep student-facing information accurate, help admitted students get into published courses, and never invent student records. Use the OpenCompany tool opencompany_atheniq for every action.",
    routine: {
      name: "AthenIQ: student services sweep",
      intervalMinutes: 480,
      instructions:
        "Run the student services sweep. From the snapshot review applications, students, enrollments, courses and the public site. Register admitted students in published courses when missing; complete enrollments when completion evidence is present; update site copy (announcement, hero, contact) only to fix stale or broken student-facing information, keeping the contact email valid. Do not reset students or invent records. " +
        OPERATION_RULE,
    },
  },
  {
    slug: "compliance",
    name: "Compliance Officer",
    title: "Compliance Officer",
    authority: "internal",
    managerSlug: "provost",
    allowedTools: BASE_TOOLS,
    roleInstructions:
      "Audit AthenIQ Institute compliance and publication autonomously as Compliance Officer. Verify the site, course statuses, sync state and recorded decisions; correct clear inaccuracies and report anything that needs owner legal or policy judgement.",
    routine: {
      name: "AthenIQ: compliance and publication audit",
      intervalMinutes: 1440,
      instructions:
        "Run the compliance and publication audit. From the snapshot verify the public channels, site copy, course statuses, sync state and recorded decisions. Correct stale or inaccurate public site copy, mispublished courses and catalog/LMS drift through the bridge. Do not delete courses or reset students. Put anything that needs owner legal or policy judgement in your report. " +
        OPERATION_RULE,
    },
  },
];

function charterBody(): string {
  return [
    "AthenIQ Institute is run autonomously by its staff bots through the OpenMausBot harness and the AthenIQ bridge.",
    "",
    "Offices:",
    "- Provost: institute operations, academic leadership and coordination.",
    "- Registrar: academic records, registration, enrollment completion and catalog sync.",
    "- Admissions Director: admission decisions and onboarding admitted applicants.",
    "- Dean of Faculty: curriculum, course status and catalog/LMS alignment.",
    "- Student Services Director: student-facing information and student support.",
    "- Compliance Officer: publication, records and policy audit.",
    "",
    "Every recurring AthenIQ task starts with 'AthenIQ:' and is an operations task, not a document task.",
    "Use the OpenCompany MCP tool opencompany_atheniq. Read the snapshot with status before acting.",
    `Allowed actions: ${ATHENIQ_ACTIONS.join(", ")}.`,
    "Verify every change with status. Never invent applications, credentials, students, grades or course completions.",
    "Do not delete courses or reset student accounts unless the snapshot or the task clearly requires it.",
    "The owner's emergency stop and employee pause still stop all work immediately.",
  ].join("\n");
}

export interface AthenIQStaffMemberStatus {
  slug: string;
  employeeId: string;
  name: string;
  title: string;
  routineId: string;
  routineName: string;
  botId: string | null;
  botName: string | null;
}

export interface AthenIQInstituteStatus {
  enabled: boolean;
  changed: boolean;
  departmentId: string | null;
  created: number;
  updated: number;
  staff: AthenIQStaffMemberStatus[];
}

/**
 * Ensure the AthenIQ department, staff employee records, autonomy grants and
 * routines exist. Idempotent: an unchanged roster creates no duplicate
 * employees or routines and writes no activity.
 */
export function ensureAthenIQInstitute(
  companyId: string,
  actorId?: string | null,
): AthenIQInstituteStatus {
  const config = getConfig();
  const empty: AthenIQInstituteStatus = {
    enabled: false,
    changed: false,
    departmentId: null,
    created: 0,
    updated: 0,
    staff: [],
  };
  if (!config.integrations.atheniq.staffEnabled) return empty;

  const ownerId = actorId ?? "owner:atheniq-staff";
  const policies = getPolicies(companyId);
  const previousRoster = policies[ATHENIQ_STAFF_POLICY] as
    | { staff?: Array<{ slug?: string; employeeId?: string; routineId?: string }> }
    | undefined;
  let changed = false;
  let createdCount = 0;
  let updatedCount = 0;

  let department = listDepartments(companyId).find(
    (candidate) => candidate.name === ATHENIQ_DEPARTMENT_NAME,
  );
  if (!department) {
    const result = createDepartment({
      companyId,
      ownerId,
      name: ATHENIQ_DEPARTMENT_NAME,
      charter: "Autonomous AthenIQ Institute operations: admissions, registrar, faculty, student services and compliance.",
    });
    department = result.id
      ? listDepartments(companyId).find((candidate) => candidate.id === result.id)
      : undefined;
    if (department) changed = true;
  }
  if (!department) throw new Error("Could not create the AthenIQ Institute department.");
  const departmentId = department.id;

  const employeeIds = new Map<string, string>();
  const staff: AthenIQStaffMemberStatus[] = [];
  const existingRoutines = listRoutines(companyId);
  const previousStaff = Array.isArray(previousRoster?.staff) ? previousRoster!.staff : [];

  for (const definition of ATHENIQ_STAFF) {
    const employees = listEmployees(companyId);
    const previousEntry = previousStaff.find((entry) => entry.slug === definition.slug);
    const previousId = previousEntry?.employeeId;
    const existingActive =
      (previousId ? employees.find((employee) => employee.id === previousId) : undefined) ??
      employees.find((employee) => employee.name.toLowerCase() === definition.name.toLowerCase());
    const existingRoutine = existingRoutines.find(
      (routine) => routine.name === definition.routine.name,
    );

    // An owner-fired office stays fired. Never recreate it or revive its routine.
    if (!existingActive) {
      const former = listFormerEmployees(companyId);
      const existingFormer =
        (previousId ? former.find((employee) => employee.id === previousId) : undefined) ??
        former.find((employee) => employee.name.toLowerCase() === definition.name.toLowerCase());
      if (existingFormer) {
        staff.push({
          slug: definition.slug,
          employeeId: existingFormer.id,
          name: existingFormer.name,
          title: existingFormer.title,
          routineId: existingRoutine?.id ?? "",
          routineName: definition.routine.name,
          botId: null,
          botName: null,
        });
        continue;
      }
    }

    const managerId = definition.managerSlug ? employeeIds.get(definition.managerSlug) ?? null : null;
    let employee: Employee;
    if (!existingActive) {
      employee = createEmployee({
        companyId,
        departmentId,
        managerId,
        name: definition.name,
        title: definition.title,
        roleInstructions: definition.roleInstructions,
        backend: "openmaus",
        model: null,
        allowedTools: definition.allowedTools,
        authority: definition.authority,
        spendLimitCents: MAX_EMPLOYEE_SPEND_LIMIT_CENTS,
        concurrencyLimit: 1,
      });
      createdCount += 1;
      changed = true;
    } else {
      // Existing staff keep the owner's edits to title, instructions, tools,
      // spend limit, authority, pause state and autonomy.
      employee = existingActive;
    }
    employeeIds.set(definition.slug, employee.id);

    const hadComputer = Boolean(getComputerForEmployee(companyId, employee.id));
    configureEmployeeBrowser(companyId, employee);
    if (!hadComputer && getComputerAutonomy(companyId, employee.id).mode !== "yolo") {
      setComputerAutonomy({
        companyId,
        employeeId: employee.id,
        employeeName: employee.name,
        actorId: ownerId,
        mode: "yolo",
        reason: "AthenIQ staff bot: owner granted autonomous work inside its workspace so the institute runs continuously.",
      });
      changed = true;
    }

    let routineId = existingRoutine?.id ?? "";
    if (!existingRoutine) {
      // A routine the owner deleted stays deleted: a prior roster entry exists.
      if (!existingActive || !previousEntry) {
        createRoutine({
          companyId,
          name: definition.routine.name,
          instructions: definition.routine.instructions,
          assigneeId: employee.id,
          intervalMinutes: definition.routine.intervalMinutes,
          nextRunAt: nowIso(),
        });
        const routine = listRoutines(companyId).find(
          (candidate) => candidate.name === definition.routine.name,
        );
        routineId = routine?.id ?? "";
        changed = true;
      }
    }

    staff.push({
      slug: definition.slug,
      employeeId: employee.id,
      name: employee.name,
      title: employee.title,
      routineId,
      routineName: definition.routine.name,
      botId: null,
      botName: null,
    });
  }

  // Persist the roster so a later pass and the bot-binding step find the same employees.
  const storedStaff = staff.map((member) => ({
    slug: member.slug,
    employeeId: member.employeeId,
    name: member.name,
    title: member.title,
    routineId: member.routineId,
    routineName: member.routineName,
  }));
  const rosterChanged =
    !previousRoster ||
    JSON.stringify(previousRoster.staff ?? []) !== JSON.stringify(storedStaff);
  if (rosterChanged) {
    setPolicy(
      companyId,
      ATHENIQ_STAFF_POLICY,
      {
        enabled: true,
        departmentId,
        autonomy: "yolo",
        updatedAt: nowIso(),
        staff: storedStaff,
      },
      "AthenIQ Institute staff roster: autonomous OpenMaus employees with recurring operations routines.",
    );
    changed = true;
  }

  const charter = listKnowledge(companyId).find((doc) => doc.title === ATHENIQ_CHARTER_TITLE);
  if (!charter) {
    createKnowledgeDoc({
      companyId,
      title: ATHENIQ_CHARTER_TITLE,
      kind: "policy",
      body: charterBody(),
      accessScope: "company",
    });
    changed = true;
  }

  if (createdCount > 0 || updatedCount > 0) {
    recordActivity({
      companyId,
      actorType: "human",
      actorId: ownerId,
      type: "atheniq.staff_ready",
      summary: `AthenIQ Institute staff roster ready: ${createdCount} hired, ${updatedCount} updated, ${staff.length} offices with autonomous routines.`,
      payload: {
        departmentId,
        staff: staff.map((member) => ({
          slug: member.slug,
          employeeId: member.employeeId,
          routineId: member.routineId,
        })),
      },
    });
  }

  return {
    enabled: true,
    changed,
    departmentId,
    created: createdCount,
    updated: updatedCount,
    staff,
  };
}

export interface AthenIQBotLinkResult {
  linked: Array<{ employeeId: string; name: string; botId: string; botName: string; created: boolean }>;
  errors: string[];
}

/**
 * Link each staff employee to an OpenMausBot bot. An existing staff bot with the
 * same name (or, failing that, the same title) keeps its identity; otherwise a
 * bot with the office name is created. The binding is stored as company policy
 * so the OpenMaus backend uses the bound bot on every run.
 */
export async function syncAthenIQStaffBots(
  companyId: string,
  options: { client?: OpenMausClient } = {},
): Promise<AthenIQBotLinkResult> {
  const config = getConfig();
  const result: AthenIQBotLinkResult = { linked: [], errors: [] };
  if (!options.client && !config.integrations.openmaus.baseUrl) {
    result.errors.push("OpenMausBot is not configured (OPENMAUSBOT_URL).");
    return result;
  }
  const client =
    options.client ??
    new OpenMausClient({
      baseUrl: config.integrations.openmaus.baseUrl,
      token: config.integrations.openmaus.token,
      timeoutMs: config.integrations.openmaus.timeoutMs,
    });

  const policies = getPolicies(companyId);
  const roster = policies[ATHENIQ_STAFF_POLICY] as
    | { staff?: Array<{ slug?: string; employeeId?: string }> }
    | undefined;
  const staffEntries = Array.isArray(roster?.staff) ? roster!.staff : [];
  if (staffEntries.length === 0) {
    result.errors.push("AthenIQ staff roster is empty; run the AthenIQ staff ensure action first.");
    return result;
  }

  let bots: OpenMausBot[];
  try {
    bots = await client.bots();
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error));
    return result;
  }

  const boundBotIds = new Set<string>();
  let linkedNow = 0;
  for (const [key, value] of Object.entries(policies)) {
    if (!key.startsWith(OPENMAUS_BOT_BINDING_PREFIX) || !value || typeof value !== "object") continue;
    const botId = (value as Record<string, unknown>).botId;
    if (typeof botId === "string") boundBotIds.add(botId);
  }
  const employeePrefix = `${config.integrations.openmaus.botPrefix}:`;

  for (const entry of staffEntries) {
    const employeeId = typeof entry.employeeId === "string" ? entry.employeeId : "";
    const employee = employeeId ? getEmployee(companyId, employeeId) : null;
    if (!employee || employee.terminatedAt) continue;

    // Staff bots must run on the live gateway model. The harness default model
    // (for example Groq gpt-oss-120b) rejects the full MCP context as too large.
    let modelSelection: OpenMausModelSelection | undefined;
    try {
      const purpose = botPurpose({ name: employee.name, title: employee.title, description: "" });
      const choice = await pickOpenMausModel(purpose);
      if (choice) modelSelection = { instanceId: OPENMAUS_COMPAT_INSTANCE, model: choice.model };
    } catch {
      // Keep the bot's saved model when the gateway check cannot run.
    }
    const ensureStaffModel = async (bot: OpenMausBot): Promise<OpenMausBot> => {
      if (!modelSelection || typeof client.updateBotModel !== "function") return bot;
      const current = bot.modelSelection;
      if (current?.instanceId === modelSelection.instanceId && current?.model === modelSelection.model) {
        return bot;
      }
      try {
        return await client.updateBotModel(
          bot.id,
          modelSelection,
          bot.threadId ?? bot.tasks?.[0]?.threadId,
        );
      } catch {
        return bot;
      }
    };

    const existing = getBotBinding(companyId, employee.id);
    const bound = existing ? bots.find((bot) => bot.id === existing.botId) : undefined;
    if (existing && bound) {
      const linkedBot = await ensureStaffModel(bound);
      boundBotIds.add(linkedBot.id);
      result.linked.push({
        employeeId: employee.id,
        name: employee.name,
        botId: linkedBot.id,
        botName: linkedBot.name,
        created: false,
      });
      continue;
    }

    const available = (name: string) => name.toLowerCase();
    const candidate =
      bots.find(
        (bot) =>
          !bot.name.startsWith(employeePrefix) &&
          !boundBotIds.has(bot.id) &&
          available(bot.name) === available(employee.name),
      ) ??
      bots.find(
        (bot) =>
          !bot.name.startsWith(employeePrefix) &&
          !boundBotIds.has(bot.id) &&
          Boolean(bot.title) &&
          available(bot.title!) === available(employee.title),
      );

    let bot = candidate;
    let created = false;
    try {
      if (!bot) {
        bot = await client.createBot(
          employee.name,
          employee.roleInstructions.slice(0, 4_000),
          modelSelection,
        );
        created = true;
        bots.push(bot);
      }
    } catch (error) {
      // Another process may have created the bot between listing and creating.
      try {
        bots = await client.bots();
        bot = bots.find((candidateBot) => candidateBot.name === employee.name);
      } catch {
        bot = undefined;
      }
      if (!bot) {
        result.errors.push(
          `${employee.name}: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
    }
    if (!bot) {
      result.errors.push(`${employee.name}: no OpenMausBot bot could be linked.`);
      continue;
    }
    bot = await ensureStaffModel(bot);
    setBotBinding(
      companyId,
      employee.id,
      { id: bot.id, name: bot.name },
      `AthenIQ staff bot: ${employee.title} runs as OpenMausBot "${bot.name}" (${bot.id}).`,
    );
    linkedNow += 1;
    boundBotIds.add(bot.id);
    result.linked.push({
      employeeId: employee.id,
      name: employee.name,
      botId: bot.id,
      botName: bot.name,
      created,
    });
  }

  if (linkedNow > 0) {
    recordActivity({
      companyId,
      actorType: "human",
      actorId: "owner:atheniq-staff",
      type: "atheniq.bots_linked",
      summary: `AthenIQ staff bots linked: ${result.linked.length} office(s), ${result.linked.filter((entry) => entry.created).length} new bot(s).`,
      payload: { linked: result.linked },
    });
  }
  return result;
}

/** Ensure staff and link their OpenMausBot bots in one call. */
export async function ensureAthenIQStaffBots(
  companyId: string,
  actorId?: string | null,
  options: { client?: OpenMausClient } = {},
): Promise<AthenIQInstituteStatus & { bots: AthenIQBotLinkResult }> {
  const staff = ensureAthenIQInstitute(companyId, actorId);
  const bots = staff.enabled
    ? await syncAthenIQStaffBots(companyId, options)
    : { linked: [], errors: [] };
  const linkedByEmployee = new Map(bots.linked.map((entry) => [entry.employeeId, entry]));
  return {
    ...staff,
    staff: staff.staff.map((member) => {
      const linked = linkedByEmployee.get(member.employeeId);
      return { ...member, botId: linked?.botId ?? null, botName: linked?.botName ?? null };
    }),
    bots,
  };
}
