"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { DeliverableReviewItem } from "@/lib/domain/review";
import { DecisionActions } from "@/components/OwnerConsole";
import ShareLinkManager from "@/components/ShareLinkManager";
import { relativeTime } from "@/lib/time";

/**
 * Review each deliverable in one place: open the preview, read the checks, act
 * on a waiting decision, pin a safe public-site version, or make a read-only
 * client link.
 */
export default function DeliverablesPanel({ items }: { items: DeliverableReviewItem[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  async function setActiveSiteVersion(versionId: string | null, versionLabel: string) {
    const question = versionId
      ? `Serve ${versionLabel} on the public site now?`
      : "Return the public site to the newest passing version?";
    if (!window.confirm(question)) return;
    setBusy(versionId ?? "latest");
    setError(null);
    try {
      const response = await fetch("/api/public-site/active", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(versionId ? { action: "pin", versionId } : { action: "latest" }),
      });
      const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!response.ok || payload.ok === false) {
        setError(payload.error ?? `Request failed (${response.status}).`);
        return;
      }
      startTransition(() => router.refresh());
    } finally {
      setBusy(null);
    }
  }

  if (items.length === 0) {
    return (
      <p className="small muted" style={{ margin: 0 }}>
        No deliverables yet. When an employee finishes checked work, it appears here for review.
      </p>
    );
  }

  return (
    <div className="deliverable-list">
      {error ? (
        <p className="tiny" style={{ color: "var(--danger)", margin: 0 }}>
          {error}
        </p>
      ) : null}
      {items.map((item) => {
        const latest = item.latest;
        const passedChecks = latest?.checks.filter((check) => check.passed).length ?? 0;
        const totalChecks = latest?.checks.length ?? 0;
        const canShare = item.versions.some((version) => version.checksPassed);
        return (
          <article key={item.id} id={`deliverable-${item.id}`} className="deliverable-card">
            <div className="deliverable-head">
              <div>
                <h3>{item.name}</h3>
                <div className="tiny faint">
                  {item.kind} · {latest ? `latest v${latest.version} · ${relativeTime(latest.createdAt)}` : "no version yet"}
                </div>
              </div>
              <div className="row" style={{ gap: 6 }}>
                {latest ? (
                  <span className={`badge ${latest.checksPassed ? "ok" : "bad"}`}>
                    {latest.checksPassed ? "checks passed" : "checks failed"}
                  </span>
                ) : null}
                {item.pendingDecision ? <span className="badge warn">needs review</span> : null}
                {item.isPublicSite && item.pinnedVersionId ? <span className="badge info">pinned</span> : null}
              </div>
            </div>

            {latest ? (
              <>
                {latest.notes ? <p className="small muted deliverable-notes">{latest.notes}</p> : null}
                <div className="row deliverable-actions">
                  <a
                    className="btn small primary"
                    href={`/api/preview/${item.id}/${latest.entryFile}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open preview
                  </a>
                  {item.isPublicSite && latest.checksPassed && item.activeVersionId === latest.id ? (
                    <a className="btn small ghost" href="/site" target="_blank" rel="noreferrer">
                      Open live site
                    </a>
                  ) : null}
                  <span className="tiny faint">
                    {passedChecks}/{totalChecks} checks passed · {latest.entryFile}
                  </span>
                </div>
                {totalChecks > 0 ? (
                  <details className="deliverable-checks">
                    <summary>Checks</summary>
                    <ul>
                      {latest.checks.map((check) => (
                        <li key={check.id || check.name} className={check.passed ? "ok" : "bad"}>
                          <span className="mono tiny">{check.name}</span>{" "}
                          <span className="tiny faint">{check.detail}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </>
            ) : null}

            {item.pendingDecision ? (
              <div className="decision-review">
                <div className="row" style={{ gap: 6 }}>
                  <span className="badge warn">{item.pendingDecision.kind.replace(/_/g, " ")}</span>
                  <span className="badge">{item.pendingDecision.risk} risk</span>
                </div>
                <h4>{item.pendingDecision.title}</h4>
                <p className="small muted">{item.pendingDecision.businessReason}</p>
                <details>
                  <summary>Exact proposed action</summary>
                  <pre className="mono pre tiny">{item.pendingDecision.actionJson}</pre>
                </details>
                <DecisionActions
                  decisionId={item.pendingDecision.id}
                  actionJson={item.pendingDecision.actionJson}
                />
              </div>
            ) : null}

            {item.isPublicSite && item.versions.length > 0 ? (
              <div className="version-list">
                <div className="spread">
                  <span className="tiny faint" style={{ textTransform: "uppercase", letterSpacing: "0.12em" }}>
                    Public site versions
                  </span>
                  {item.pinnedVersionId ? (
                    <button
                      className="btn small"
                      type="button"
                      disabled={busy !== null}
                      onClick={() => setActiveSiteVersion(null, "latest")}
                    >
                      {busy === "latest" ? "Working…" : "Return to newest passing"}
                    </button>
                  ) : null}
                </div>
                <ul>
                  {item.versions
                    .filter((version) => version.checksPassed)
                    .map((version) => (
                      <li key={version.id}>
                        <span className="small">
                          v{version.version}
                          <span className="tiny faint"> · {relativeTime(version.createdAt)}</span>
                          {version.id === item.activeVersionId ? <span className="badge ok"> serving</span> : null}
                        </span>
                        {version.id !== item.activeVersionId ? (
                          <button
                            className="btn ghost small"
                            type="button"
                            disabled={busy !== null}
                            onClick={() => setActiveSiteVersion(version.id, `version v${version.version}`)}
                          >
                            {busy === version.id ? "Working…" : "Serve this version"}
                          </button>
                        ) : null}
                      </li>
                    ))}
                </ul>
                <p className="tiny faint" style={{ margin: 0 }}>
                  Rollback is safe: only versions that passed their checks can be served.
                </p>
              </div>
            ) : null}

            {latest ? (
              <ShareLinkManager
                deliverableId={item.id}
                canShare={canShare}
                initialLinks={item.shareLinks}
              />
            ) : null}
          </article>
        );
      })}
    </div>
  );
}
