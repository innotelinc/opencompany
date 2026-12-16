import { getDb } from "@/lib/db";
import { listEmployees } from "@/lib/domain/repo";

/**
 * Per-employee performance from recorded facts only: tasks, runs, tokens and
 * ledger entries. Nothing here is estimated from a model's own report.
 */
export interface EmployeeScorecard {
  id: string;
  name: string;
  title: string;
  departmentId: string | null;
  status: string;
  totalTasks: number;
  completedTasks: number;
  openTasks: number;
  blockedTasks: number;
  runs: number;
  succeededRuns: number;
  successRate: number;
  reviewPassRate: number | null;
  tokensIn: number;
  tokensOut: number;
  costCents: number;
  lastRunAt: string | null;
}

const OPEN_STATUSES = ["pending", "running", "awaiting_review", "awaiting_approval", "blocked"];

export function employeeScorecards(companyId: string): EmployeeScorecard[] {
  const db = getDb();
  const employees = listEmployees(companyId);
  const taskCounts = db.prepare(
    "SELECT status, COUNT(*) AS n FROM tasks WHERE company_id = ? AND assignee_id = ? GROUP BY status",
  );
  const runCounts = db.prepare(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0) AS succeeded,
            COALESCE(SUM(tokens_in), 0) AS tin,
            COALESCE(SUM(tokens_out), 0) AS tout,
            MAX(finished_at) AS last_finished
       FROM task_runs WHERE company_id = ? AND employee_id = ?`,
  );
  const cost = db.prepare(
    `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM ledger_entries
      WHERE company_id = ? AND employee_id = ? AND superseded_by IS NULL
        AND kind IN ('recorded', 'verified_charge', 'expense')`,
  );
  const reviews = db.prepare(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS passed
       FROM tasks WHERE company_id = ? AND assignee_id = ? AND kind = 'review'`,
  );

  const rows = employees.map((employee) => {
    const counts = new Map<string, number>();
    for (const row of taskCounts.all(companyId, employee.id) as { status: string; n: number }[]) {
      counts.set(row.status, Number(row.n));
    }
    const totalTasks = [...counts.values()].reduce((sum, n) => sum + n, 0);
    const completedTasks = counts.get("completed") ?? 0;
    const blockedTasks = counts.get("blocked") ?? 0;
    const openTasks = OPEN_STATUSES.reduce((sum, key) => sum + (counts.get(key) ?? 0), 0);

    const run = runCounts.get(companyId, employee.id) as {
      total: number;
      succeeded: number;
      tin: number;
      tout: number;
      last_finished: string | null;
    };
    const runs = Number(run?.total ?? 0);
    const succeededRuns = Number(run?.succeeded ?? 0);
    const review = reviews.get(companyId, employee.id) as { total: number; passed: number };
    const reviewTotal = Number(review?.total ?? 0);
    const includedCost = cost.get(companyId, employee.id) as { total: number };

    return {
      id: employee.id,
      name: employee.name,
      title: employee.title,
      departmentId: employee.departmentId,
      status: employee.status,
      totalTasks,
      completedTasks,
      openTasks,
      blockedTasks,
      runs,
      succeededRuns,
      successRate: runs > 0 ? succeededRuns / runs : 0,
      reviewPassRate: reviewTotal > 0 ? Number(review.passed) / reviewTotal : null,
      tokensIn: Number(run?.tin ?? 0),
      tokensOut: Number(run?.tout ?? 0),
      costCents: Number(includedCost?.total ?? 0),
      lastRunAt: (run?.last_finished as string | null) ?? null,
    } satisfies EmployeeScorecard;
  });

  return rows.sort(
    (a, b) => b.completedTasks - a.completedTasks || b.totalTasks - a.totalTasks || a.name.localeCompare(b.name),
  );
}
