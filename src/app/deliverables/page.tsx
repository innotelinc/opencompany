import { redirect } from "next/navigation";
import { tryGetSession } from "@/lib/session";
import { reviewDeliverables } from "@/lib/domain/review";
import { Badge, Panel } from "@/components/ui";
import DeliverablesPanel from "@/components/DeliverablesPanel";

export const dynamic = "force-dynamic";

export default async function DeliverablesPage() {
  const session = await tryGetSession();
  if (!session) redirect("/signin");
  const items = reviewDeliverables(session.company.id);
  const waiting = items.filter((item) => item.pendingDecision).length;
  const passing = items.filter((item) => item.latest?.checksPassed).length;

  return (
    <div className="stack" style={{ gap: 20 }}>
      <header className="page-head">
        <div>
          <p className="eyebrow">Deliverables</p>
          <h1>Review, share and roll back work</h1>
          <p>
            Every deliverable keeps immutable versions. Automated checks decide what can be shared or served; you
            decide what ships, and you can pin an older checked version of the public site at any time.
          </p>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Badge tone={waiting > 0 ? "warn" : "ok"}>{waiting} waiting for review</Badge>
          <Badge tone="info">{passing} passing</Badge>
          <a className="btn small" href="/site" target="_blank" rel="noreferrer">
            Open public site ↗
          </a>
        </div>
      </header>

      <Panel title="All deliverables" hint={`${items.length} total`}>
        <DeliverablesPanel items={items} />
      </Panel>
    </div>
  );
}
