import { getBrand } from "@/lib/brand";
import { getDb } from "@/lib/db";
import { budgetSnapshot } from "@/lib/domain/budget";
import {
  getCompany,
  getPolicies,
  listDecisions,
  listEmployees,
  listTasks,
} from "@/lib/domain/repo";
import { workerStatus } from "@/lib/domain/ops";

/**
 * The daily owner digest: a short plain-language report built only from
 * recorded state. It can be read in the console or emailed through the
 * estate's SMTP relay.
 */
export interface DailyDigest {
  generatedAt: string;
  date: string;
  title: string;
  bodyMd: string;
  metrics: {
    openTasks: number;
    completedLast24h: number;
    blockedTasks: number;
    pendingDecisions: number;
    employees: number;
    working: number;
    monthSpentCents: number;
    annualLimitCents: number;
    unlimitedBudget: boolean;
  };
}

function usd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function buildDailyDigest(companyId: string, now: Date = new Date()): DailyDigest {
  const company = getCompany(companyId);
  if (!company) throw new Error("Company not found.");
  const policies = getPolicies(companyId);
  const budget = budgetSnapshot(companyId, policies);
  const tasks = listTasks(companyId);
  const pending = listDecisions(companyId, "pending");
  const employees = listEmployees(companyId);
  const worker = workerStatus();
  const since = new Date(now.getTime() - 86_400_000).toISOString();

  const openStatuses = ["pending", "running", "awaiting_review", "awaiting_approval"];
  const openTasks = tasks.filter((task) => openStatuses.includes(task.status));
  const completedLast24h = tasks.filter(
    (task) => task.status === "completed" && Date.parse(task.updatedAt) >= Date.parse(since),
  );
  const blocked = tasks.filter((task) => task.status === "blocked" || task.status === "failed");
  const completedRuns = getDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM task_runs WHERE company_id = ? AND status IN ('succeeded','failed') AND finished_at >= ?",
    )
    .get(companyId, since) as { n?: number };

  const lines: string[] = [];
  lines.push(`# Daily digest — ${company.name}`);
  lines.push(`_${now.toISOString()}_`);
  lines.push("");
  lines.push("## Headline");
  lines.push(
    `- Emergency stop: ${company.haltedAt ? `ACTIVE (${company.haltedReason ?? "owner stopped work"})` : "not active"}.`,
  );
  lines.push(`- Worker: ${worker.alive ? `live (heartbeat ${worker.ageSeconds}s ago)` : "offline"}.`);
  lines.push(
    `- Tasks: ${completedLast24h.length} completed in the last 24 hours, ${openTasks.length} open, ${blocked.length} blocked, ${tasks.filter((task) => task.status === "completed").length} completed all time.`,
  );
  lines.push(`- Runs finished in the last 24 hours: ${Number(completedRuns?.n ?? 0)}.`);
  lines.push("");

  lines.push("## Waiting on the owner");
  if (pending.length === 0) {
    lines.push("- Nothing is waiting for a decision.");
  } else {
    for (const decision of pending.slice(0, 8)) {
      lines.push(`- ${decision.title} (${decision.kind.replace(/_/g, " ")}, ${decision.risk} risk).`);
    }
  }
  lines.push("");

  lines.push("## Blocked work");
  if (blocked.length === 0) {
    lines.push("- Nothing is blocked.");
  } else {
    for (const task of blocked.slice(0, 8)) {
      lines.push(`- ${task.title}: ${task.blockedReason ?? "no reason recorded"}.`);
    }
  }
  lines.push("");

  lines.push("## Spending");
  if (budget.unlimited) {
    lines.push(`- No yearly budget set. ${usd(budget.monthSpentCents)} recorded this month.`);
  } else {
    lines.push(
      `- ${usd(budget.monthSpentCents)} recorded this month against ${usd(budget.monthlyGuideCents)} on pace. Yearly budget: ${usd(budget.annualLimitCents)}.`,
    );
  }
  lines.push(`- All-time recorded spend: ${usd(budget.committedCents)}. The budget records spend; it never stops work.`);
  lines.push("");

  lines.push("## Team");
  if (employees.length === 0) {
    lines.push("- No employees on the roster.");
  } else {
    const working = employees.filter((employee) => employee.status === "working").length;
    lines.push(`- ${employees.length} employees, ${working} working now.`);
    for (const employee of employees.slice(0, 12)) {
      const open = tasks.filter(
        (task) => task.assigneeId === employee.id && openStatuses.includes(task.status),
      ).length;
      lines.push(`- ${employee.name} (${employee.title}): ${employee.status}, ${open} open task(s).`);
    }
  }
  lines.push("");
  lines.push("---");
  lines.push(`Sent by ${getBrand().name}. Open the console to act on any item.`);

  return {
    generatedAt: now.toISOString(),
    date: now.toISOString().slice(0, 10),
    title: `Daily digest — ${company.name} — ${now.toISOString().slice(0, 10)}`,
    bodyMd: lines.join("\n"),
    metrics: {
      openTasks: openTasks.length,
      completedLast24h: completedLast24h.length,
      blockedTasks: blocked.length,
      pendingDecisions: pending.length,
      employees: employees.length,
      working: employees.filter((employee) => employee.status === "working").length,
      monthSpentCents: budget.monthSpentCents,
      annualLimitCents: budget.annualLimitCents,
      unlimitedBudget: budget.unlimited,
    },
  };
}
