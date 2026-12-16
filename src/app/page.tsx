import { redirect } from "next/navigation";
import Link from "next/link";
import { tryGetSession } from "@/lib/session";
import { liveModelConfigured, getConfig } from "@/lib/config";
import { listActivity, listDecisions, listGoals, listReports } from "@/lib/domain/repo";
import { companyDashboard } from "@/lib/domain/ops";
import { Badge, Empty, Metric, Panel, Progress, TaskStatus, relativeTime } from "@/components/ui";
import { ActionButton, BriefForm, DecisionActions } from "@/components/OwnerConsole";
import ChatPanel from "@/components/ChatPanel";
import { ActivityFeed } from "@/components/ActivityFeed";
import DeliverablesPanel from "@/components/DeliverablesPanel";
import { reviewDeliverables } from "@/lib/domain/review";

export const dynamic = "force-dynamic";

export default async function BoardroomPage() {
  const session = await tryGetSession();
  if (!session) redirect("/signin");
  const { company, owner } = session;
  const goals = listGoals(company.id);
  const pending = listDecisions(company.id, "pending");
  const report = listReports(company.id)[0];
  const activity = listActivity(company.id, 24);
  const dash = companyDashboard(company.id);
  const employees = new Map(dash.employees.map((employee) => [employee.id, employee]));
  const live = liveModelConfigured();
  const activeTasks = dash.tasks.filter((task) => ["running", "pending", "awaiting_review", "awaiting_approval"].includes(task.status));
  const completed = dash.byStatus.completed ?? 0;
  const deliverables = reviewDeliverables(company.id);

  const chatConfig = getConfig();
  const chatEnabled = Boolean(chatConfig.openai.apiKey || chatConfig.integrations.openmaus.baseUrl);
  const snapshot = {
    company: company.name,
    mission: company.mission,
    halted: Boolean(company.haltedAt),
    goals: goals.map((goal) => ({ id: goal.id, title: goal.title, status: goal.status })),
    pendingDecisions: pending.map((decision) => ({ id: decision.id, title: decision.title, kind: decision.kind })),
    budget: {
      committedCents: dash.budget.committedCents,
      annualLimitCents: dash.budget.annualLimitCents,
      monthSpentCents: dash.budget.monthSpentCents,
    },
    employees: dash.employees.map((employee) => ({ name: employee.name, title: employee.title, status: employee.status })),
    tasks: dash.tasks.slice(0, 20).map((task) => ({ title: task.title, status: task.status, kind: task.kind })),
  };

  return (
    <div className="dashboard">
      <div className="dashboard-screen">
      <header className="page-head">
        <div>
          <p className="eyebrow">Mission control · {owner.name}, chair</p>
          <h1>{company.name}</h1>
          <p>{company.mission}</p>
        </div>
        <div className="row">
          <Badge tone={live ? "ok" : "sim"} title="Which agent backend is active">
            {live ? "LIVE agent work" : "SIMULATED work"}
          </Badge>
          <Badge tone={dash.worker.alive ? "ok" : "bad"}>
            {dash.worker.alive ? "Worker running" : "Worker offline"}
          </Badge>
          <Link href="/insights" className="btn small ghost">
            Insights →
          </Link>
        </div>
      </header>

      {company.haltedAt ? (
        <div className="banner">
          <span>
            <strong>Emergency stop active.</strong> {company.haltedReason} No new work will start. In-flight external
            actions cannot be recalled.
          </span>
          <ActionButton endpoint="/api/company" body={{ action: "resume" }} label="Resume operations" tone="btn primary small" />
        </div>
      ) : null}

      {dash.provider.needsAttention ? (
        <div className="banner info">
          <span>
            <strong>Model provider needs attention.</strong> Dispatch is held:{" "}
            {dash.provider.attentionReason ?? "the provider rejected the credential or model"}. Choose a working gateway
            model and work resumes; nothing failed and no attempt was spent.
          </span>
          <Link href="/admin" className="small">Choose a model →</Link>
        </div>
      ) : dash.provider.coolingDown ? (
        <div className="banner info">
          <span>
            <strong>Model provider cooling down.</strong> Dispatch resumes in {dash.provider.cooldownSeconds}s
            {dash.provider.lastOutageReason ? ` — ${dash.provider.lastOutageReason}` : ""}. Tasks stay pending; nothing
            has failed and no attempt was spent.
          </span>
          <Link href="/admin" className="small">Provider detail →</Link>
        </div>
      ) : null}

      {!live ? (
        <div className="banner info">
          <span>
            <strong>Simulated mode.</strong> Employees perform real file work and real checks in isolated workspaces, but
            no model is called and nothing leaves this machine. Set <code>OPENCOMPANY_AGENT_BACKEND=llm</code> and{" "}
            <code>OPENAI_API_KEY</code> for live agent work.
          </span>
          <Link href="/admin" className="small">Administration →</Link>
        </div>
      ) : null}

      <div className="grid four">
        <Panel className="tight">
          <Metric label="Active goals" value={goals.filter((goal) => goal.status === "active").length} hint={`${goals.length} total`} />
        </Panel>
        <Panel className="tight">
          <Metric label="Work in flight" value={activeTasks.length} hint={`${completed} task(s) completed`} />
        </Panel>
        <Panel className="tight">
          <Metric
            label="Spend recorded"
            value={`${(dash.budget.committedCents / 100).toFixed(2)}`}
            hint={
              dash.budget.unlimited
                ? `this month ${(dash.budget.monthSpentCents / 100).toFixed(2)} · no budget set`
                : `this month ${(dash.budget.monthSpentCents / 100).toFixed(2)} · ${(dash.budget.annualLimitCents / 100).toFixed(2)} USD/yr budget`
            }
          />
        </Panel>
        <Panel className="tight">
          <Metric
            label="Needs your decision"
            value={pending.length}
            hint={pending.length ? "Blocking authorized work" : "Nothing waiting"}
          />
        </Panel>
      </div>

      <Panel className="chat-panel" title="Command deck" hint="OpenMaus controller · CopilotKit chat">
        <ChatPanel
          snapshot={snapshot}
          enabled={chatEnabled}
          halted={Boolean(company.haltedAt)}
          pendingCount={pending.length}
          reason="Set OPENMAUSBOT_URL or OPENAI_API_KEY to enable the CopilotKit assistant. Forms and quick actions work without it."
        />
      </Panel>
      </div>

      <div className="grid two dashboard-lower">
        <div className="stack">
          <Panel
            id="owner-console"
            title="Owner console"
            hint="Instruction → CEO plan → approval"
          >
            <BriefForm defaultBudget={Math.min(500, Math.max(100, dash.budget.monthlyGuideCents || 250))} />
          </Panel>

          <Panel
            title="Deliverables"
            hint={`${deliverables.length} · review, share, rollback`}
            action={
              deliverables.length > 0 ? (
                <Link href="/deliverables" className="small">
                  All deliverables →
                </Link>
              ) : undefined
            }
          >
            <DeliverablesPanel items={deliverables.slice(0, 3)} />
          </Panel>

          <Panel title="Decisions awaiting the owner" hint={`${pending.length} pending`}>
            {pending.length === 0 ? (
              <Empty>No decisions waiting. Authorized work continues without you.</Empty>
            ) : (
              <div className="stack">
                {pending.slice(0, 3).map((decision) => (
                  <div key={decision.id} className="panel flat">
                    <div className="spread">
                      <div>
                        <div className="row" style={{ gap: 6 }}>
                          <Badge tone={decision.kind === "public_deploy" ? "bad" : "warn"}>{decision.kind.replace(/_/g, " ")}</Badge>
                          <span className="tiny faint">{relativeTime(decision.createdAt)}</span>
                        </div>
                        <h3 style={{ margin: "6px 0 2px", fontSize: 14.5 }}>{decision.title}</h3>
                        <p className="small muted">{decision.businessReason}</p>
                        <p className="tiny faint">
                          Requested by {decision.requestedByEmployeeId ? employees.get(decision.requestedByEmployeeId)?.name ?? "an employee" : "system"}
                        </p>
                      </div>
                    </div>
                    <details>
                      <summary>Exact proposed action</summary>
                      <pre className="mono pre tiny">{JSON.stringify(decision.action, null, 2)}</pre>
                    </details>
                    <div style={{ marginTop: 10 }}>
                      <DecisionActions decisionId={decision.id} actionJson={JSON.stringify(decision.action)} />
                    </div>
                  </div>
                ))}
                {pending.length > 3 ? (
                  <Link href="/decisions" className="small">All {pending.length} decisions →</Link>
                ) : null}
              </div>
            )}
          </Panel>

          <Panel title="Current operations" hint="Live task state">
            {activeTasks.length === 0 ? (
              <Empty>No task is running right now.</Empty>
            ) : (
              <table>
                <thead>
                  <tr><th>Task</th><th>Owner</th><th>State</th></tr>
                </thead>
                <tbody>
                  {activeTasks.slice(0, 8).map((task) => (
                    <tr key={task.id}>
                      <td>{task.title}</td>
                      <td className="muted small">{task.assigneeId ? employees.get(task.assigneeId)?.name : "—"}</td>
                      <td><TaskStatus status={task.status} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>

          <Panel title="Latest CEO operating report" hint={report ? relativeTime(report.createdAt) : "not yet"}>
            {report ? (
              <pre className="pre small" style={{ margin: 0, color: "var(--ink-dim)" }}>{report.bodyMd}</pre>
            ) : (
              <Empty>The report is written when a project&apos;s work and review are complete.</Empty>
            )}
          </Panel>
        </div>

        <div className="stack">
          <Panel title="Activity" hint="Newest first">
            <ActivityFeed events={activity} />
          </Panel>

          <Panel title="Goals" hint={`${goals.length}`}>
            {goals.length === 0 ? (
              <Empty>No goals yet.</Empty>
            ) : (
              <ul className="list">
                {goals.slice(0, 8).map((goal) => (
                  <li key={goal.id}>
                    <span>
                      <span style={{ fontFamily: "var(--serif)" }}>{goal.title}</span>
                      <br />
                      <span className="tiny faint">{goal.budgetCents}¢ budget · {relativeTime(goal.createdAt)}</span>
                    </span>
                    <Badge tone={goal.status === "completed" ? "ok" : goal.status === "cancelled" ? "bad" : "info"}>
                      {goal.status}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
