import Link from "next/link";
import { redirect } from "next/navigation";
import { tryGetSession } from "@/lib/session";
import { searchCompany } from "@/lib/domain/search";
import { Badge, Empty, Panel } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[] }>;
}) {
  const session = await tryGetSession();
  if (!session) redirect("/signin");
  const params = await searchParams;
  const raw = Array.isArray(params.q) ? params.q[0] ?? "" : params.q ?? "";
  const query = raw.trim();
  const results = query ? searchCompany(session.company.id, query) : null;

  return (
    <div className="stack" style={{ gap: 20 }}>
      <header className="page-head">
        <div>
          <p className="eyebrow">Search</p>
          <h1>Find anything the company knows or did</h1>
          <p>
            One search covers tasks, goals, projects, deliverables, knowledge, decisions, people and the audit trail.
            Results only include this company&apos;s records.
          </p>
        </div>
      </header>

      <Panel title="Search the company" hint="One term at a time">
        <form method="get" action="/search" className="row" style={{ gap: 8, alignItems: "flex-end" }}>
          <div className="field" style={{ marginBottom: 0, flex: 1, minWidth: 220 }}>
            <label htmlFor="company-search">Words to look for</label>
            <input
              id="company-search"
              name="q"
              type="search"
              defaultValue={query}
              placeholder="e.g. invoice, Mars, availability"
              maxLength={120}
              autoComplete="off"
            />
          </div>
          <button className="btn primary" type="submit">
            Search
          </button>
        </form>
      </Panel>

      {results ? (
        results.hint ? (
          <Panel>
            <Empty>{results.hint}</Empty>
            {results.query.length > 0 && results.query.length < 2 ? (
              <p className="tiny faint" style={{ marginTop: 8 }}>
                For example, <Link href="/search?q=site">site</Link> or{" "}
                <Link href="/search?q=decision">decision</Link>.
              </p>
            ) : null}
          </Panel>
        ) : (
          <Panel title="Results" hint={`${results.total} match(es) for “${results.query}”`}>
            <div className="stack" style={{ gap: 18 }}>
              {results.groups.map((section) => (
                <section key={section.key}>
                  <div className="spread" style={{ alignItems: "baseline" }}>
                    <h2 style={{ margin: 0, fontSize: 15 }}>{section.label}</h2>
                    <span className="tiny faint">
                      {section.hits.length < section.total
                        ? `showing ${section.hits.length} of ${section.total}`
                        : `${section.total} match(es)`}
                    </span>
                  </div>
                  <ul className="list" style={{ marginTop: 10 }}>
                    {section.hits.map((hit) => (
                      <li key={hit.id}>
                        <span style={{ minWidth: 0 }}>
                          <Link className="small" href={hit.href}>
                            {hit.title}
                          </Link>
                          <br />
                          <span className="tiny faint">{hit.detail}</span>
                        </span>
                        {hit.badge ? <Badge tone="default">{hit.badge}</Badge> : null}
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          </Panel>
        )
      ) : (
        <Panel>
          <Empty>Enter a word or phrase above to search.</Empty>
        </Panel>
      )}
    </div>
  );
}
