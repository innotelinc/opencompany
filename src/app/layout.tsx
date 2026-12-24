import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";
import "./approvals.css";
import { tryGetSession } from "@/lib/session";
import { getBrand } from "@/lib/brand";
import { getConfig, liveModelConfigured } from "@/lib/config";
import { listDecisions } from "@/lib/domain/repo";
import { workerStatus } from "@/lib/domain/ops";
import LiveStrip from "@/components/LiveStrip";
import ApprovalPopup from "@/components/ApprovalPopup";
import { SignOutButton } from "@/components/SignInForm";
import { NavLink } from "@/components/NavLink";

export async function generateMetadata(): Promise<Metadata> {
  const brand = getBrand();
  return {
    title: brand.title,
    description: brand.description,
    applicationName: brand.name,
    manifest: "/manifest.webmanifest",
  };
}

export const dynamic = "force-dynamic";

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const session = await tryGetSession();
  const brand = getBrand();
  const mode = liveModelConfigured() ? "LIVE" : "SIMULATED";
  const config = getConfig();
  const pending = session ? listDecisions(session.company.id, "pending") : [];
  const worker = session ? workerStatus() : null;

  return (
    <html lang="en">
      <body>
        <div className="shell">
          <aside className="sidebar">
            <Link href="/" className="brand" style={{ textDecoration: "none", color: "inherit" }}>
              <span className="brand-mark">{brand.mark}</span>
              <span>
                <span className="brand-name">{brand.name}</span>
                <br />
                <span className="brand-sub">{brand.tagline}</span>
              </span>
            </Link>

            {session ? <p className="sidebar-mission">{session.company.mission}</p> : null}

            <nav className="nav">
              <NavLink href="/">Boardroom</NavLink>
              <NavLink href="/assistant">CopilotKit</NavLink>
              <NavLink href="/search">Search</NavLink>
              <NavLink href="/decisions">
                Decisions {pending.length > 0 ? <span className="nav-count">{pending.length}</span> : null}
              </NavLink>
              <NavLink href="/deliverables">Deliverables</NavLink>
              <NavLink href="/organization">Organization</NavLink>
              <NavLink href="/projects">Projects</NavLink>
              <NavLink href="/computers">Computers</NavLink>
              <NavLink href="/knowledge">Knowledge</NavLink>
              <NavLink href="/marketplace">Marketplace</NavLink>
              <NavLink href="/insights">Insights</NavLink>
              <NavLink href="/company">Company setup</NavLink>
              <NavLink href="/admin">Administration</NavLink>
              <a href="/site" target="_blank" rel="noreferrer" style={{ opacity: 0.85 }}>
                Public site ↗
              </a>
            </nav>

            <div className="sidebar-foot">
              <span>
                {session ? session.company.name : "No company"} ·{" "}
                <span className={mode === "LIVE" ? "badge ok" : "badge sim"}>{mode}</span>
              </span>
              <span className="tiny faint">{brand.credit}</span>
              <span className="tiny">
                {worker?.alive ? `Worker alive (${worker.ageSeconds}s)` : "Worker offline — work will not advance"}
              </span>
              <span className="tiny">
                Backend: {config.agentBackend} · owner {session?.owner.email ?? "—"}
              </span>
              {session ? <SignOutButton /> : null}
            </div>
          </aside>
          <main className="main">
            {session ? <LiveStrip /> : null}
            {session ? <ApprovalPopup /> : null}
            {children}
          </main>
        </div>
      </body>
    </html>
  );
}
