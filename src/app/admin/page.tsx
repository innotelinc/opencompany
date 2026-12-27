import Link from "next/link";
import { redirect } from "next/navigation";
import { tryGetSession } from "@/lib/session";
import { getBrand } from "@/lib/brand";
import { getConfig, liveModelConfigured } from "@/lib/config";
import {
  listActivity,
  listEmployees,
  listExternalActions,
  listLedger,
  listReports,
  listRoutines,
  listTasks,
} from "@/lib/domain/repo";
import { budgetSnapshot, quarterReview } from "@/lib/domain/budget";
import { getPolicies } from "@/lib/domain/repo";
import { workerStatus } from "@/lib/domain/ops";
import { getProviderHealth, getProviderModel } from "@/lib/domain/provider";
import { listGatewayProviders } from "@/lib/engine/gateway-models";
import { getStoredModelHealth } from "@/lib/engine/model-health";
import { ALL_CHECKS, checkDescription } from "@/lib/engine/checks";
import { Badge, Empty, Panel, relativeTime } from "@/components/ui";
import { ActivityFeed } from "@/components/ActivityFeed";
import { ActionButton, RoutineForm } from "@/components/OwnerConsole";
import { BudgetSettings, DeploymentUpdateButton, QuarterReview, SiteProbeButton, SpendHistory } from "@/components/BudgetControls";
import { SessionList } from "@/components/SessionList";
import { PasswordForm } from "@/components/PasswordForm";
import { ProviderPicker } from "@/components/ProviderPicker";
import { listMemberSessions } from "@/lib/auth";
import { spendAnalytics } from "@/lib/domain/analytics";
import { lastProbe, publicSiteUrl } from "@/lib/public-site/uptime";
import { deploymentFeed } from "@/lib/domain/deployments";
import { deploymentCenter } from "@/lib/engine/coolify";
import { backupOverview } from "@/lib/domain/backups";
import { voiceStatus } from "@/lib/integrations/voice";
import { smtpConfigured } from "@/lib/mail";
import { upstreamCatalogue } from "@/lib/domain/upstream";

export const dynamic = "force-dynamic";

function backupKb(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export default async function AdministrationPage() {
  const session = await tryGetSession();
  if (!session) redirect("/signin");
  const { company } = session;
  const config = getConfig();
  const employees = listEmployees(company.id);
  const policies = getPolicies(company.id);
  const budget = budgetSnapshot(company.id, policies);
  const review = quarterReview(company.id, policies);
  const sessions = listMemberSessions(session.owner.id);
  const spend = spendAnalytics(company.id, 14);
  const ledger = listLedger(company.id, 40);
  const external = listExternalActions(company.id);
  const reports = listReports(company.id);
  const routines = listRoutines(company.id);
  const worker = workerStatus();
  const provider = getProviderHealth(company.id);
  const selectedModel = getProviderModel(company.id) ?? config.model;
  const catalogue = await listGatewayProviders(selectedModel);
  const modelHealth = getStoredModelHealth(company.id);
  const unknown = listTasks(company.id).filter((task) => task.status === "blocked");
  const siteProbe = lastProbe(company.id);
  const feed = await deploymentFeed();
  const center = await deploymentCenter();
  const backups = backupOverview();
  const voice = voiceStatus();
  const templates = upstreamCatalogue();
  const emailConfigured = smtpConfigured();
  const newestBackup = backups.localBackups[0];
  const recentActivity = listActivity(company.id, 12);
  const employeeName = new Map(employees.map((employee) => [employee.id, employee.name]));

  return (
    <div className="stack" style={{ gap: 20 }}>
      <header className="page-head">
        <div>
          <p className="eyebrow">Administration</p>
          <h1>Models, policies, money and audit</h1>
          <p>
            Provider credentials live in server environment variables and are never sent to the browser or written into
            prompts. This first version has one owner and one company; the schema and every query are company-scoped.
          </p>
        </div>
        <div className="row">
          <Badge tone={liveModelConfigured() ? "ok" : "sim"}>{liveModelConfigured() ? "live model" : "simulated"}</Badge>
          <Badge tone={worker.alive ? "ok" : "bad"}>{worker.alive ? `worker ${worker.ageSeconds}s` : "worker offline"}</Badge>
        </div>
      </header>

      <div className="grid two">
        <Panel title="Runtime" hint="Server-side">
          <dl className="kv">
            <dt>Company</dt><dd>{company.name} ({company.slug})</dd>
            <dt>Company id</dt><dd className="mono tiny">{company.id}</dd>
            <dt>Agent backend</dt><dd>{config.agentBackend}</dd>
            <dt>Model</dt><dd className="mono tiny">{config.model}</dd>
            <dt>Provider base</dt><dd className="mono tiny">{config.openai.baseUrl}</dd>
            <dt>Model key</dt><dd>{config.openai.apiKey ? "configured on server" : "not set"}</dd>
            <dt>Database</dt><dd className="mono tiny">{config.dbPath}</dd>
            <dt>Data dir</dt><dd className="mono tiny">{config.dataDir}</dd>
            <dt>Browser sessions</dt><dd>{config.limits.browserEnabled ? "enabled (Playwright)" : "disabled"}</dd>
            <dt>Worker</dt><dd>{worker.alive ? `${worker.workerId} · ${relativeTime(worker.lastHeartbeat)}` : "no heartbeat in the last 20s"}</dd>
            <dt>Emergency stop</dt><dd>{company.haltedAt ? `ACTIVE — ${company.haltedReason}` : "not active"}</dd>
          </dl>
          <div className="row" style={{ marginTop: 12 }}>
            <ActionButton
              endpoint="/api/company"
              body={{ action: company.haltedAt ? "resume" : "halt", reason: "Owner toggled emergency stop from Administration." }}
              label={company.haltedAt ? "Resume company" : "Emergency stop"}
              tone={company.haltedAt ? "btn primary small" : "btn danger small"}
            />
            {unknown.length ? <span className="tiny faint">{unknown.length} blocked task(s) need attention</span> : null}
          </div>
        </Panel>

        <Panel title="Model provider" hint="Gateway health">
          <div className="row" style={{ gap: 8, marginBottom: 10 }}>
            <Badge
              tone={
                provider.needsAttention ? "bad" : provider.coolingDown ? "warn" : provider.consecutiveOutages > 0 ? "info" : "ok"
              }
            >
              {provider.needsAttention
                ? "needs attention"
                : provider.coolingDown
                  ? `cooling down · ${provider.cooldownSeconds}s`
                  : provider.consecutiveOutages > 0
                    ? "recovered"
                    : "healthy"}
            </Badge>
            {provider.consecutiveOutages > 0 ? (
              <span className="tiny faint">{provider.consecutiveOutages} fault(s) since the last successful run</span>
            ) : null}
          </div>
          <dl className="kv">
            <dt>Model</dt>
            <dd className="mono tiny">{selectedModel}</dd>
            <dt>Dispatch</dt>
            <dd>
              {provider.needsAttention
                ? "Held until a working model is chosen below"
                : provider.coolingDown
                  ? `Paused until ${provider.cooldownUntil ? new Date(provider.cooldownUntil).toLocaleTimeString() : "the cooldown expires"}`
                  : "Running normally"}
            </dd>
            <dt>Last fault</dt>
            <dd>{provider.lastOutageAt ? relativeTime(provider.lastOutageAt) : "none recorded"}</dd>
            <dt>Reason</dt>
            <dd className="mono tiny" style={{ wordBreak: "break-word" }}>
              {provider.attentionReason ?? provider.lastOutageReason ?? "—"}
            </dd>
          </dl>
          <div className="hr" />
          <p className="small" style={{ margin: "0 0 8px" }}>
            Choose a provider and model from the gateway&apos;s live catalogue.
          </p>
          <ProviderPicker
            providers={catalogue.providers}
            health={modelHealth}
            selected={selectedModel}
            baseUrl={catalogue.baseUrl}
            catalogueError={catalogue.error}
          />
          <p className="tiny faint" style={{ marginTop: 10 }}>
            A rate limit or a 5xx is a cooling provider: the worker waits out the window the provider asked for and the
            employee returns to idle. A 401 or a retired model never succeeds on a retry, so dispatch stays held and the
            owner chooses a working model here instead of the worker repeating the same rejection.
          </p>
        </Panel>

        <Panel title="Spending" hint="Recorded, never a ceiling">
          <BudgetSettings
            annualLimitCents={budget.annualLimitCents}
            monthSpentCents={budget.monthSpentCents}
            quarterSpentCents={budget.quarterSpentCents}
          />
          <SpendHistory
            days={spend.days}
            byCategory={spend.byCategory}
            totalCents={spend.totalCents}
            entries={spend.entries}
            peakDay={spend.peakDay ? { label: spend.peakDay.label, cents: spend.peakDay.cents } : null}
          />
          <div className="hr" />
          <p className="tiny faint" style={{ margin: "0 0 8px" }}>
            {(budget.modelTokensIn + budget.modelTokensOut).toLocaleString()} tokens recorded across the ledger.
          </p>
          <div className="table-scroll">
          <table>
            <thead><tr><th>Kind</th><th>Category</th><th className="num">Cents</th><th>Note</th></tr></thead>
            <tbody>
              {ledger.length === 0 ? <tr><td colSpan={4}><Empty>No ledger entries yet.</Empty></td></tr> : null}
              {ledger.slice(0, 12).map((entry) => (
                <tr key={entry.id} style={{ opacity: entry.supersededBy ? 0.45 : 1 }}>
                  <td className="small">{entry.kind}</td>
                  <td className="small faint">{entry.category}</td>
                  <td className="num small">{entry.amountCents}</td>
                  <td className="tiny faint">{entry.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          <p className="tiny faint" style={{ marginTop: 10 }}>
            Nothing here throttles the team: the figure is for comparison, and work continues past it. Verified provider
            charges appear only when a provider reports them, so token usage is recorded without inventing a dollar
            amount.
          </p>
        </Panel>
      </div>

      <Panel title="AI platform stack" hint="How the company is run">
        <dl className="kv">
          <dt>OpenMaus controller</dt>
          <dd>
            {config.integrations.openmaus.baseUrl ? "configured" : "not configured"} · {config.integrations.openmaus.controllerName}
            {config.integrations.openmaus.rootEnabled ? " · root controller enabled" : " · root controller off"}
          </dd>
          <dt>Owner chat</dt>
          <dd>
            {config.openai.apiKey || config.integrations.openmaus.baseUrl
              ? "CopilotKit assistant enabled"
              : "CopilotKit assistant not configured"}
          </dd>
          <dt>Employee models</dt>
          <dd>{config.openai.apiKey ? `gateway ${config.openai.baseUrl}` : "no model key on server"}</dd>
          <dt>Employee browsers</dt>
          <dd>{config.limits.browserEnabled ? "Playwright enabled" : "disabled"}</dd>
          <dt>Voice</dt>
          <dd>
            {voice.tts.configured ? `${voice.tts.provider} (${voice.tts.engine})` : "not configured"}
          </dd>
          <dt>Desktops</dt>
          <dd>{config.integrations.desktop.provider === "docker" ? "Docker computers configured" : "not configured"}</dd>
        </dl>
        <p className="tiny faint" style={{ marginTop: 10 }}>
          The platform goal is simple: AI employees and bots do the work under OpenMaus, the owner holds authority and
          approvals, and every result is checked and audited before it ships.
        </p>
      </Panel>

      <Panel title="Backups" hint={backups.offsite.configured ? "Local and off-site" : "Local only"}>
        <dl className="kv">
          <dt>Database size</dt>
          <dd className="tiny">
            {backupKb(backups.databaseBytes)}
            {backups.walBytes > 0 ? ` · ${backupKb(backups.walBytes)} write-ahead log` : ""}
          </dd>
          <dt>Local backups</dt>
          <dd className="tiny">
            {backups.localBackups.length} on disk · keeping the newest {backups.localKeep}
          </dd>
          <dt>Newest local</dt>
          <dd className="tiny">
            {newestBackup
              ? `${newestBackup.name} · ${backupKb(newestBackup.bytes)} · ${relativeTime(newestBackup.createdAt)}`
              : "none yet"}
          </dd>
          <dt>Off-site store</dt>
          <dd className="tiny" style={{ wordBreak: "break-word" }}>
            {backups.offsite.configured
              ? `${backups.offsite.bucket} at ${backups.offsite.endpoint} · prefix ${backups.offsite.prefix || "(none)"}`
              : backups.offsite.configError ?? "not configured"}
          </dd>
          <dt>Off-site schedule</dt>
          <dd className="tiny">
            {backups.offsite.configured
              ? `every ${backups.offsite.scheduleHours}h · retry ${backups.offsite.retryMinutes}m · keep ${backups.offsite.keep} · timeout ${backups.offsite.timeoutMs}ms`
              : "—"}
          </dd>
          <dt>Last success</dt>
          <dd className="tiny">
            {backups.offsite.state.lastSuccessAt
              ? `${relativeTime(backups.offsite.state.lastSuccessAt)} · ${backups.offsite.state.lastBackupKey ?? ""}`
              : "never"}
          </dd>
          <dt>Restore test</dt>
          <dd className="tiny">
            {backups.offsite.state.lastRestoreTestAt
              ? `passed ${relativeTime(backups.offsite.state.lastRestoreTestAt)} · ${backups.offsite.state.lastRestoreCompanies ?? 0} company row(s)`
              : "not yet"}
          </dd>
          <dt>Last error</dt>
          <dd className="tiny" style={{ wordBreak: "break-word" }}>
            {backups.offsite.state.lastError ?? "none"}
          </dd>
          {backups.offsite.state.lastWarning ? (
            <>
              <dt>Last warning</dt>
              <dd className="tiny" style={{ wordBreak: "break-word" }}>
                {backups.offsite.state.lastWarning}
              </dd>
            </>
          ) : null}
        </dl>
        <div className="row" style={{ gap: 8, marginTop: 10, flexWrap: "wrap" }}>
          <ActionButton endpoint="/api/backups" body={{ action: "local" }} label="Back up now" tone="btn small" />
          {newestBackup ? (
            <ActionButton
              endpoint="/api/backups"
              body={{ action: "verify" }}
              label="Verify newest backup"
              tone="btn small"
            />
          ) : null}
          {backups.offsite.configured ? (
            <ActionButton
              endpoint="/api/backups"
              body={{ action: "offsite" }}
              label="Run off-site backup now"
              tone="btn small"
            />
          ) : null}
        </div>
        {backups.localBackups.length > 0 ? (
          <ul className="list" style={{ marginTop: 10 }}>
            {backups.localBackups.slice(0, 5).map((backup) => (
              <li key={backup.name}>
                <span className="mono tiny">{backup.name}</span>
                <span className="row" style={{ gap: 8 }}>
                  <span className="tiny faint">
                    {backupKb(backup.bytes)} · {relativeTime(backup.createdAt)}
                  </span>
                  <a className="btn small" href={`/api/backups/${encodeURIComponent(backup.name)}`}>
                    Download
                  </a>
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        <p className="tiny faint" style={{ marginTop: 10 }}>
          A local backup uses SQLite&apos;s online backup API and does not stop the app. Download streams a local copy to
          this browser. Verify restores the newest local copy into a temporary database and checks the company table. The
          scheduled off-site cycle uploads, downloads and restore-tests the uploaded copy, then prunes old remote copies.
        </p>
      </Panel>

      <Panel title={`Quarterly review · ${review.year}`} hint="Each quarter against a quarter of the yearly budget">
        <QuarterReview review={review} />
      </Panel>

      <Panel title="Password" hint="Change it without a shell">
        <PasswordForm />
      </Panel>

      <Panel title="Sessions" hint={`${sessions.length} signed in`}>
        <SessionList sessions={sessions} currentSessionId={session.sessionId} />
      </Panel>

      <div className="grid two">
        <Panel title="Policies" hint="Server-enforced at dispatch">
          <div className="table-scroll">
          <table>
            <thead><tr><th>Key</th><th>Value</th></tr></thead>
            <tbody>
              {Object.entries(policies).map(([key, value]) => (
                <tr key={key}>
                  <td className="mono tiny">{key}</td>
                  <td className="mono tiny">{JSON.stringify(value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </Panel>

        <Panel title="Checks available to tasks" hint="Real inspections">
          <ul className="list">
            {ALL_CHECKS.map((check) => (
              <li key={check}>
                <span className="mono tiny">{check}</span>
                <span className="tiny faint" style={{ maxWidth: "55%", textAlign: "right" }}>{checkDescription(check)}</span>
              </li>
            ))}
          </ul>
        </Panel>
      </div>

      <Panel id="audit" title="Audit trail" hint="Newest first · export any range">
        <div className="row" style={{ gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
          <a className="btn small" href="/api/activity/export?format=csv">
            Download CSV
          </a>
          <a className="btn small ghost" href="/api/activity/export?format=json">
            Download JSON
          </a>
          <a className="btn small ghost" href="/api/activity/export?format=csv&prefix=assistant.">
            Assistant actions CSV
          </a>
          <Link className="small" href="/search">
            Search records →
          </Link>
        </div>
        <ActivityFeed events={recentActivity} />
        <p className="tiny faint" style={{ marginTop: 10 }}>
          The export covers this company, oldest first, and accepts format, from, to, type and prefix filters. CSV cells that
          look like spreadsheet formulas are prefixed with a quote.
        </p>
      </Panel>

      <div className="grid two">
        <Panel
          title="External actions"
          hint={`${external.length}`}
          action={
            <span className="row">
              <RoutineForm employees={employees.map((employee) => ({ id: employee.id, name: employee.name }))} />
            </span>
          }
        >
          {external.length === 0 ? <Empty>No external action has been approved yet.</Empty> : (
            <div className="table-scroll">
            <table>
              <thead><tr><th>Kind</th><th>Target</th><th>Status</th><th>Result</th></tr></thead>
              <tbody>
                {external.map((action) => (
                  <tr key={action.id}>
                    <td className="small">{action.kind}</td>
                    <td className="small faint">{action.target}</td>
                    <td>
                      <Badge tone={action.status === "succeeded" ? "ok" : action.status === "blocked" || action.status === "uncertain" ? "warn" : action.status === "failed" ? "bad" : "info"}>
                        {action.status}
                      </Badge>
                    </td>
                    <td className="tiny faint">{action.result ? String(action.result.reason ?? JSON.stringify(action.result).slice(0, 120)) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          )}
          <p className="tiny faint" style={{ marginTop: 10 }}>
            A row left in <code>executing</code> is marked uncertain after five minutes and is never retried
            automatically: the external effect may already have happened.
          </p>
        </Panel>

        <Panel title="Routines" hint={`${routines.length}`}>
          {routines.length === 0 ? <Empty>No recurring duties scheduled.</Empty> : (
            <div className="stack" style={{ gap: 10 }}>
              {routines.map((routine) => (
                <div key={routine.id} className="panel flat" style={{ padding: 12 }}>
                  <div className="spread" style={{ alignItems: "flex-start" }}>
                    <div>
                      <span className="small">{routine.name}</span>
                      <div className="tiny faint">
                        {routine.assigneeId ? `${employeeName.get(routine.assigneeId) ?? "unknown employee"} · ` : ""}
                        every {routine.intervalMinutes}m · next {relativeTime(routine.nextRunAt)}
                        {routine.lastRunAt ? ` · last run ${relativeTime(routine.lastRunAt)}` : " · never run"}
                      </div>
                    </div>
                    <Badge tone={routine.enabled ? "ok" : "default"}>{routine.enabled ? "enabled" : "paused"}</Badge>
                  </div>
                  <div className="row" style={{ gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                    <ActionButton
                      endpoint="/api/routines"
                      body={{ action: routine.enabled ? "pause" : "resume", id: routine.id }}
                      label={routine.enabled ? "Pause" : "Resume"}
                      tone="btn small"
                    />
                    {routine.enabled ? (
                      <ActionButton
                        endpoint="/api/routines"
                        body={{ action: "run_now", id: routine.id }}
                        label="Run now"
                        tone="btn small"
                      />
                    ) : null}
                    <ActionButton
                      endpoint="/api/routines"
                      body={{ action: "delete", id: routine.id }}
                      label="Delete"
                      tone="btn danger small"
                      confirmText={`Delete the routine "${routine.name}"? Past passes and their tasks stay.`}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
          <p className="tiny faint" style={{ marginTop: 10 }}>
            Pause stops future passes. Run now asks the worker to start the next pass on its next tick; if the previous
            pass is still open, that cycle is skipped and moved forward.
          </p>
        </Panel>
      </div>

      <div className="grid two">
        <Panel title="Deployments" hint={feed.rows.length ? `${feed.rows.length} recent` : "none yet"}>
          <dl className="kv">
            <dt>Deployment centre</dt>
            <dd>{center.id === "coolify" ? "Coolify" : "not configured"}</dd>
            <dt>Application</dt>
            <dd className="mono tiny">{center.live?.name ?? (center.configured ? "not reporting" : "—")}</dd>
            <dt>Live copy</dt>
            <dd className="tiny">
              {center.live
                ? `${center.live.status}${center.live.url ? ` · ${center.live.url}` : " · no domain"}`
                : "—"}
            </dd>
            <dt>Updates</dt>
            <dd className="tiny faint">
              One application is rebuilt in place: same domain, same data volume, so the site is never served from two
              copies at once.
            </dd>
          </dl>
          <p className="tiny faint" style={{ marginTop: 10 }}>{center.note}</p>
          {center.configured ? (
            <div className="row" style={{ marginTop: 10 }}>
              <DeploymentUpdateButton />
            </div>
          ) : null}
          {feed.rows.length === 0 ? (
            <Empty>No deployment has been recorded yet.</Empty>
          ) : (
            <ul className="list">
              {feed.rows.map((row) => (
                <li key={`${row.source}-${row.commit}-${row.startedAt}`}>
                  <span>
                    <span className="mono tiny">{row.commit.slice(0, 7) || "unknown"}</span>
                    <span className="tiny faint"> · {row.source}</span>
                    <br />
                    <span className="tiny faint">
                      {row.finishedAt
                        ? `${row.durationMs !== undefined ? `${Math.round(row.durationMs / 1000)}s` : "finished"} · ${relativeTime(row.finishedAt)}`
                        : `started ${relativeTime(row.startedAt)}`}
                    </span>
                  </span>
                  <Badge
                    tone={
                      row.status === "succeeded" || row.status === "finished"
                        ? "ok"
                        : row.status === "failed"
                          ? "bad"
                          : row.status === "running" || row.status === "in_progress"
                            ? "info"
                            : "warn"
                    }
                  >
                    {row.status}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Public site" hint="Watched, not assumed">
          <dl className="kv">
            <dt>URL</dt>
            <dd className="mono tiny" style={{ wordBreak: "break-word" }}>{publicSiteUrl()}</dd>
            <dt>Last probe</dt>
            <dd>
              {siteProbe
                ? `${siteProbe.ok ? "reachable" : "not answering"} · ${relativeTime(siteProbe.checkedAt)}`
                : "never checked"}
            </dd>
            <dt>Detail</dt>
            <dd className="tiny faint">{siteProbe?.detail ?? "—"}</dd>
          </dl>
          <div className="row" style={{ marginTop: 10 }}>
            <SiteProbeButton />
          </div>
          <p className="tiny faint" style={{ marginTop: 10 }}>
            The site serves the newest version that passed its checks, so a failed improvement cannot take it offline.
            The availability check runs on a routine every fifteen minutes and reports instead of guessing.
          </p>
        </Panel>

        <Panel title="Operating reports" hint={`${reports.length}`}>
          {reports.length === 0 ? <Empty>No reports yet.</Empty> : (
            <ul className="list">
              {reports.map((report) => (
                <li key={report.id}>
                  <span className="small">{report.title}</span>
                  <span className="tiny faint">{relativeTime(report.createdAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Licensing and dependency path" hint="Read docs/LICENSING.md">
          <p className="small muted">
            {getBrand().name} is MIT-licensed application code, written for this project. It uses CopilotKit packages
            (MIT, pinned 1.93.1) for chat and AG-UI interaction, Next.js (MIT) and better-sqlite3 (MIT).
          </p>
          <p className="small muted">
            The upstream templates (OpenBot, OpenDuet, OpenMuse, OpenDots, Suparagent) are MIT or Apache-2.0
            application templates pinned as git submodules under <code>{templates.root}/</code>;{" "}
            {templates.checkedOut > 0
              ? `${templates.checkedOut} of ${templates.templates.length} are checked out in this working tree.`
              : "their source is not included in this image."}{" "}
            <Link href="/marketplace">Open the Marketplace →</Link>{" "}
            Several upstream templates depend on <strong>CopilotKit Intelligence</strong>, which is separately licensed
            and not redistributed here. This app connects to a self-hosted Intelligence deployment for the owner
            chat when configured, and works without it.
          </p>
          <dl className="kv">
            <dt>Voice</dt>
            <dd>{voice.tts.configured ? `${voice.tts.provider} (${voice.tts.engine})` : "not configured"}</dd>
            <dt>Mobile</dt>
            <dd>installable PWA (manifest + service worker)</dd>
            <dt>Marketplace</dt>
            <dd>
              <Link href="/marketplace">{templates.templates.length} pinned upstream templates →</Link>
            </dd>
            <dt>Email</dt>
            <dd>{emailConfigured ? "SMTP relay configured" : "not configured"}</dd>
            <dt>Public deployment</dt>
            <dd>
              {center.configured
                ? `Coolify (${center.live?.name ?? config.deployment.coolify.appName})`
                : "not configured"}
            </dd>
          </dl>
          <p className="tiny faint" style={{ marginTop: 10 }}>
            Paths without a provider still return an explicit blocked state rather than a simulated success.
          </p>
        </Panel>
      </div>
    </div>
  );
}
