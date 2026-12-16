"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { ShareLink } from "@/lib/domain/share-links";
import { relativeTime } from "@/lib/time";

/**
 * Create and revoke read-only client links for a checked deliverable version.
 * The full link is shown once at creation; only its hash is stored on the server.
 */
export default function ShareLinkManager({
  deliverableId,
  canShare,
  initialLinks,
}: {
  deliverableId: string;
  canShare: boolean;
  initialLinks: ShareLink[];
}) {
  const router = useRouter();
  const [links, setLinks] = useState<ShareLink[]>(initialLinks);
  const [label, setLabel] = useState("");
  const [days, setDays] = useState("14");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  async function createLink() {
    setBusy(true);
    setError(null);
    setCreated(null);
    setCopied(false);
    try {
      const response = await fetch("/api/share", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deliverableId, expiresInDays: Number(days), label }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        url?: string;
        link?: ShareLink;
      };
      if (!response.ok || payload.ok === false || !payload.link || !payload.url) {
        setError(payload.error ?? `Request failed (${response.status}).`);
        return;
      }
      setLinks((current) => [payload.link!, ...current]);
      setCreated(`${window.location.origin}${payload.url}`);
      setLabel("");
      router.refresh();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    if (!window.confirm("Revoke this link? Anyone using it will lose access.")) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/share", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!response.ok || payload.ok === false) {
        setError(payload.error ?? `Request failed (${response.status}).`);
        return;
      }
      setLinks((current) =>
        current.map((link) => (link.id === id ? { ...link, revokedAt: new Date().toISOString() } : link)),
      );
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  if (!canShare) {
    return (
      <p className="tiny faint" style={{ margin: 0 }}>
        Client sharing needs a version that passed its checks.
      </p>
    );
  }

  return (
    <div className="share-box">
      <div className="row share-controls">
        <div className="field" style={{ margin: 0, minWidth: 130 }}>
          <label htmlFor={`share-label-${deliverableId}`}>Link label (optional)</label>
          <input
            id={`share-label-${deliverableId}`}
            value={label}
            placeholder="e.g. Client review"
            onChange={(event) => setLabel(event.target.value)}
          />
        </div>
        <div className="field" style={{ margin: 0, minWidth: 110 }}>
          <label htmlFor={`share-days-${deliverableId}`}>Expires in</label>
          <select id={`share-days-${deliverableId}`} value={days} onChange={(event) => setDays(event.target.value)}>
            <option value="1">1 day</option>
            <option value="7">7 days</option>
            <option value="14">14 days</option>
            <option value="30">30 days</option>
            <option value="90">90 days</option>
          </select>
        </div>
        <button className="btn small primary" type="button" disabled={busy} onClick={createLink}>
          {busy ? "Working…" : "Create client link"}
        </button>
      </div>
      {created ? (
        <div className="share-created">
          <input readOnly value={created} aria-label="New share link" onFocus={(event) => event.target.select()} />
          <button
            className="btn small"
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(created);
                setCopied(true);
              } catch {
                setError("Copy failed. Select the link and copy it by hand.");
              }
            }}
          >
            {copied ? "Copied" : "Copy"}
          </button>
          <span className="tiny faint">Shown once. Store it somewhere safe.</span>
        </div>
      ) : null}
      {error ? (
        <p className="tiny" style={{ color: "var(--danger)", margin: 0 }}>
          {error}
        </p>
      ) : null}
      {links.length > 0 ? (
        <ul className="share-links">
          {links.map((link) => {
            const expired = Date.parse(link.expiresAt) <= Date.now();
            const inactive = Boolean(link.revokedAt) || expired;
            return (
              <li key={link.id} className={inactive ? "inactive" : ""}>
                <span className="small">
                  {link.label || "Untitled link"}
                  <span className="tiny faint">
                    {" "}
                    · {link.revokedAt ? "revoked" : expired ? "expired" : `expires ${link.expiresAt.slice(0, 10)}`}
                    {link.lastViewedAt ? ` · last opened ${relativeTime(link.lastViewedAt)}` : " · not opened yet"}
                  </span>
                </span>
                {!inactive ? (
                  <button className="btn ghost small" type="button" disabled={busy} onClick={() => revoke(link.id)}>
                    Revoke
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="tiny faint" style={{ margin: 0 }}>
          No client links yet.
        </p>
      )}
    </div>
  );
}
