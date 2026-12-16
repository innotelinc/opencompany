import { redirect } from "next/navigation";
import Link from "next/link";
import { tryGetSession } from "@/lib/session";
import { budgetSnapshot } from "@/lib/domain/budget";
import { spendAnalytics } from "@/lib/domain/analytics";
import { employeeScorecards } from "@/lib/domain/scorecards";
import { getPolicies, listGoals, listProjects, listTasks } from "@/lib/domain/repo";
import { workerStatus } from "@/lib/domain/ops";
import { Badge, Panel } from "@/components/ui";
import {
  GoalProgressChart,
  ScorecardTable,
  SpendTrendChart,
  WorkloadChart,
} from "@/components/InsightsCharts";
import DigestPanel from "@/components/DigestPanel";

export const dynamic = "force-dynamic";

export default async function InsightsPage() {
  const session = await tryGetSession();
  if (!session) redirect("/signin");
  const companyId = session.company.id;
  const policies = getPolicies(companyId);
  const budget = budgetSnapshot(companyId, policies);
  const spend = spendAnalytics(companyId, 14);
  const scorecards = employeeScorecards(companyId);
  const tasks = listTasks(companyId);
  const goals = listGoals(companyId);
  const projects = listProjects(companyId);
  const worker = workerStatus();

  const openStatuses = ["pending", "running", "awaiting_review", "awaiting_approval"];
  const completedTasks = tasks.filter((task) => task.status === "completed").length;
  const openTasks = tasks.filter((task) => openStatuses.includes(task.status)).length;
  const completionRate = completedTasks + openTasks > 0 ? Math.round((completedTasks / (completedTasks + openTasks)) * 100) : 0;
  const blockedTasks = tasks.filter((task) => task.status === "blocked" || task.status === "failed").length;

  const goalRows = goals.map((goal) => {
    const linkedIds = new Set(projects.filter((project) => project.goalId === goal.id).map((project) => project.id));
    const goalTasks = tasks.filter((task) => task.projectId !== null && linkedIds.has(task.projectId));
    const completed = goalTasks.filter((task) => task.status === "completed").length;
    const total = goalTasks.length;
    return {
      id: goal.id,
      title: goal.title,
      status: goal.status,
      completed,
      total,
      progress: total > 0 ? Math.round((completed / total) * 100) : 0,
    };
  });

  return (
    <div className="stack" style={{ gap: 20 }}>
      <header className="page-head">
        <div>
          <p className="eyebrow">Insights</p>
          <h1>How the company is performing</h1>
          <p>
            Charts and scorecards are built from recorded work, runs and ledger entries, not from estimates. The
            budget is a planning figure you can edit; it never stops work.
          </p>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Badge tone={worker.alive ? "ok" : "bad"}>{worker.alive ? "worker live" : "worker offline"}</Badge>
          <Link className="btn small" href="/deliverables">
            Review deliverables
          </Link>
        </div>
      </header>

      <div className="grid four">
        <div className="metric-card">
          <span className="label">This month</span>
          <span className="value">${(budget.monthSpentCents / 100).toFixed(2)}</span>
          <span className="hint">
            {budget.unlimited
              ? "no budget set"
              : `of $${(budget.monthlyGuideCents / 100).toFixed(2)} on pace · budget $${(budget.annualLimitCents / 100).toFixed(2)}/yr`}
          </span>
        </div>
        <div className="metric-card">
          <span className="label">Task completion</span>
          <span className="value">{completionRate}%</span>
          <span className="hint">
            {completedTasks} done · {openTasks} open
          </span>
        </div>
        <div className="metric-card">
          <span className="label">Blocked work</span>
          <span className="value">{blockedTasks}</span>
          <span className="hint">{blockedTasks === 0 ? "nothing stopped" : "needs the owner or a retry"}</span>
        </div>
        <div className="metric-card">
          <span className="label">Team</span>
          <span className="value">{scorecards.length}</span>
          <span className="hint">{scorecards.filter((row) => row.openTasks > 0).length} with open work</span>
        </div>
      </div>

      <div className="grid two">
        <Panel title="Spend trend" hint="Recorded spend, last 14 days">
          <SpendTrendChart days={spend.days} />
          <p className="tiny faint" style={{ marginTop: 10 }}>
            Yearly budget:{" "}
            <strong>{budget.unlimited ? "not set" : `$${(budget.annualLimitCents / 100).toFixed(2)}`}</strong> ·{" "}
            <Link href="/admin">Adjust budget in Administration →</Link>
          </p>
        </Panel>

        <Panel title="Goal progress" hint={`${goals.length} goals`}>
          <GoalProgressChart goals={goalRows} />
        </Panel>
      </div>

      <div className="grid two">
        <Panel title="Workload" hint="Open and completed tasks per employee">
          <WorkloadChart rows={scorecards} />
        </Panel>

        <Panel title="Daily digest" hint="Preview or email">
          <DigestPanel />
        </Panel>
      </div>

      <Panel title="Employee scorecards" hint="From tasks, runs, tokens and ledger entries">
        <ScorecardTable rows={scorecards} />
      </Panel>
    </div>
  );
}
