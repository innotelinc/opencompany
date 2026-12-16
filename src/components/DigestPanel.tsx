"use client";

import { useState } from "react";

interface Digest {
  title: string;
  bodyMd: string;
  generatedAt: string;
}

/** Preview the daily digest or email it to the owner through the estate relay. */
export default function DigestPanel() {
  const [digest, setDigest] = useState<Digest | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function preview() {
    setBusy("preview");
    setMessage(null);
    try {
      const response = await fetch("/api/digest", { cache: "no-store" });
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        digest?: Digest;
      };
      if (!response.ok || payload.ok === false || !payload.digest) {
        setMessage(payload.error ?? `Request failed (${response.status}).`);
        return;
      }
      setDigest(payload.digest);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  async function email() {
    setBusy("email");
    setMessage(null);
    try {
      const response = await fetch("/api/digest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "send" }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        to?: string;
        digest?: Digest;
      };
      if (!response.ok || payload.ok === false) {
        setMessage(payload.error ?? `Request failed (${response.status}).`);
        return;
      }
      if (payload.digest) setDigest(payload.digest);
      setMessage(`Digest emailed to ${payload.to ?? "the owner"}.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="stack" style={{ gap: 10 }}>
      <p className="small muted" style={{ margin: 0 }}>
        A short report from recorded facts: work completed, decisions waiting, blocked tasks, spending and team state.
      </p>
      <div className="row">
        <button className="btn small" type="button" disabled={busy !== null} onClick={preview}>
          {busy === "preview" ? "Building…" : "Preview digest"}
        </button>
        <button className="btn small primary" type="button" disabled={busy !== null} onClick={email}>
          {busy === "email" ? "Sending…" : "Email digest to me"}
        </button>
      </div>
      {message ? <p className="tiny faint" style={{ margin: 0 }}>{message}</p> : null}
      {digest ? <pre className="digest-preview">{digest.bodyMd}</pre> : null}
    </div>
  );
}
