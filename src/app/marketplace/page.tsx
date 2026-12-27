import { redirect } from "next/navigation";
import { tryGetSession } from "@/lib/session";
import { upstreamCatalogue } from "@/lib/domain/upstream";
import { Badge, Panel } from "@/components/ui";

export const dynamic = "force-dynamic";

/**
 * Upstream template marketplace. Lists the MIT and Apache-2.0 application
 * templates this project learned from, pinned as read-only git submodules.
 */
export default async function MarketplacePage() {
  const session = await tryGetSession();
  if (!session) redirect("/signin");
  const catalogue = upstreamCatalogue();

  return (
    <div className="stack" style={{ gap: 20 }}>
      <header className="page-head">
        <div>
          <p className="eyebrow">Marketplace</p>
          <h1>Upstream application templates</h1>
          <p>
            Five MIT and Apache-2.0 templates are pinned as git submodules under <code>{catalogue.root}/</code>.
            Each keeps its own license. No upstream source is modified or imported at build time, and CopilotKit
            Intelligence — which several of the upstream templates use — is separately licensed and not redistributed
            here; OpenCompany can connect to a self-hosted Intelligence deployment for the owner chat.
          </p>
        </div>
        <Badge tone={catalogue.checkedOut === catalogue.templates.length ? "ok" : "info"}>
          {catalogue.checkedOut === 0
            ? `${catalogue.templates.length} pinned submodules`
            : `${catalogue.checkedOut} of ${catalogue.templates.length} checked out`}
        </Badge>
      </header>

      <div className="grid two">
        {catalogue.templates.map((template) => (
          <Panel
            key={template.id}
            title={template.name}
            hint={template.license}
            action={
              <Badge tone={template.checkedOut ? "ok" : "info"}>
                {template.checkedOut ? "checked out" : "pinned in git"}
              </Badge>
            }
          >
            <p className="small muted" style={{ marginTop: 0 }}>{template.description}</p>
            <dl className="kv">
              <dt>Repository</dt>
              <dd className="tiny">
                <a href={template.repo} target="_blank" rel="noreferrer">
                  {template.repo.replace(/^https:\/\//, "")} ↗
                </a>
              </dd>
              <dt>License</dt>
              <dd>
                <Badge tone={template.license === "MIT" ? "info" : "warn"}>{template.license}</Badge>
                {template.checkedOut && !template.hasLicense ? (
                  <span className="tiny faint"> · license file not found</span>
                ) : null}
              </dd>
              <dt>Pinned revision</dt>
              <dd className="mono tiny">{template.revision.slice(0, 12)}</dd>
              <dt>Path</dt>
              <dd className="mono tiny">{template.path}</dd>
              <dt>Used for</dt>
              <dd className="tiny faint">{template.usedFor}</dd>
            </dl>
          </Panel>
        ))}
      </div>

      <Panel title="Setup and wiring" hint="Submodules">
        <p className="small muted" style={{ marginTop: 0 }}>
          Every upstream repository is registered in <code>.gitmodules</code>. In a developer checkout, initialize
          the pinned copies with <code>npm run upstream:init</code> or:
        </p>
        <pre className="pre small muted" style={{ overflow: "auto" }}>{`git submodule update --init --depth 1 upstream/openbot upstream/openduet upstream/openmuse upstream/opendots upstream/suparagent`}</pre>
        <p className="small muted">
          The marketplace reads a committed catalogue (<code>src/lib/domain/upstream.ts</code>) and reports which
          pinned copies are present in the working tree. The application image carries the catalogue and repository
          links, not the upstream source. Nothing here copies or executes upstream code. The same catalogue is
          available as JSON at <code>GET /api/marketplace</code>.
        </p>
      </Panel>
    </div>
  );
}
