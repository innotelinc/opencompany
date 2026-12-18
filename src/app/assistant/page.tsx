import { redirect } from "next/navigation";
import Link from "next/link";
import { tryGetSession } from "@/lib/session";
import { getConfig } from "@/lib/config";
import { listDecisions, listGoals } from "@/lib/domain/repo";
import { companyDashboard } from "@/lib/domain/ops";
import { getCompanyProfile } from "@/lib/domain/setup";
import { Panel } from "@/components/ui";
import CopilotKitChat from "@/components/CopilotKitChat";

export const dynamic = "force-dynamic";

export default async function AssistantPage() {
  const session = await tryGetSession();
  if (!session) redirect("/signin");
  const { company } = session;
  const goals = listGoals(company.id);
  const pending = listDecisions(company.id, "pending");
  const dash = companyDashboard(company.id);
  const profile = getCompanyProfile(company.id);
  const config = getConfig();
  const chatEnabled = Boolean(config.openai.apiKey || config.integrations.openmaus.baseUrl);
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
    employees: dash.employees.map((employee) => ({
      name: employee.name,
      title: employee.title,
      status: employee.status,
    })),
    tasks: dash.tasks.slice(0, 20).map((task) => ({ title: task.title, status: task.status, kind: task.kind })),
  };

  return (
    <div className="stack" style={{ gap: 20 }}>
      <header className="page-head">
        <div>
          <p className="eyebrow">Owner assistant · CopilotKit + OpenMaus</p>
          <h1>{profile.assistantName}</h1>
          <p>
            CopilotKit sends each message to the OpenMaus root controller first. The controller acts through the
            OpenCompany MCP tools and audit trail, with the company model as the fallback.
          </p>
        </div>
        <div className="row">
          <Link href="/" className="btn small ghost">
            ← Boardroom
          </Link>
        </div>
      </header>

      <Panel title="CopilotKit chat" hint={`${profile.assistantName} · OpenMaus controller`}>
        <div className="chat-wrap">
          <CopilotKitChat
            snapshot={snapshot}
            enabled={chatEnabled}
            reason="OpenMaus is not connected in this mode. Set OPENMAUSBOT_URL or OPENAI_API_KEY to enable CopilotKit."
            assistantName={profile.assistantName}
          />
        </div>
      </Panel>
    </div>
  );
}
