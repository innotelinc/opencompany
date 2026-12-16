"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";

/**
 * One-tap actions under the chat: status, approve the next decision, pause or
 * resume work, and open the brief form. Every button calls the same server
 * endpoints as the full controls, so authority stays on the server.
 */
export default function QuickActions({ halted, pendingCount }: { halted: boolean; pendingCount: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  async function run(label: string, action: () => Promise<string>) {
    setBusy(label);
    setMessage(null);
    try {
      const result = await action();
      setMessage(result);
      if (result !== "Approval cancelled.") startTransition(() => router.refresh());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  async function showStatus(): Promise<string> {
    const response = await fetch("/api/live", { cache: "no-store" });
    const payload = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      counts?: Record<string, number>;
      worker?: { alive?: boolean };
    };
    if (!response.ok || payload.ok === false) throw new Error(payload.error ?? `Request failed (${response.status}).`);
    const counts = payload.counts ?? {};
    const blocked = counts.blocked ? ` · ${counts.blocked} blocked` : "";
    return `${counts.working ?? 0} working · ${counts.running ?? 0} running · ${counts.open ?? 0} open · ${counts.completed ?? 0} done${blocked} · worker ${payload.worker?.alive ? "live" : "offline"}.`;
  }

  async function approveNext(): Promise<string> {
    const response = await fetch("/api/approvals", { cache: "no-store" });
    const payload = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      pending?: { id: string; title: string; action: Record<string, unknown> }[];
    };
    const next = payload.pending?.[0];
    if (!next) return "Nothing is waiting for a decision.";
    if (!window.confirm(`Approve: ${next.title}?`)) return "Approval cancelled.";
    const decide = await fetch(`/api/decisions/${next.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "approve",
        note: "Approved from quick actions.",
        actionDetails: next.action,
      }),
    });
    const result = (await decide.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!decide.ok || result.ok === false) throw new Error(result.error ?? `Request failed (${decide.status}).`);
    return `Approved: ${next.title}.`;
  }

  async function toggleWork(): Promise<string> {
    const resume = halted;
    if (!resume && !window.confirm("Pause all new work? Running work is asked to stop.")) return "Approval cancelled.";
    const response = await fetch("/api/company", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: resume ? "resume" : "halt",
        reason: "Paused from quick actions in the console.",
      }),
    });
    const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!response.ok || payload.ok === false) throw new Error(payload.error ?? `Request failed (${response.status}).`);
    return resume ? "Work resumed." : "Company paused. No new work will start.";
  }

  function openBrief(): string {
    window.dispatchEvent(new CustomEvent("opencompany:open-brief"));
    document.getElementById("owner-console")?.scrollIntoView({ behavior: "smooth", block: "start" });
    return "Brief form opened below.";
  }

  return (
    <div className="quick-actions" aria-label="Quick actions">
      <button type="button" className="chip" disabled={busy !== null} onClick={() => run("status", showStatus)}>
        {busy === "status" ? "Reading…" : "Status"}
      </button>
      <button type="button" className="chip" disabled={busy !== null} onClick={() => run("approve", approveNext)}>
        {busy === "approve" ? "Approving…" : `Approve next${pendingCount > 0 ? ` (${pendingCount})` : ""}`}
      </button>
      <button
        type="button"
        className={`chip${halted ? " on danger" : ""}`}
        disabled={busy !== null}
        onClick={() => run("pause", toggleWork)}
      >
        {busy === "pause" ? "Working…" : halted ? "Resume work" : "Pause work"}
      </button>
      <button type="button" className="chip" disabled={busy !== null || pending} onClick={() => run("brief", async () => openBrief())}>
        New brief
      </button>
      {message ? (
        <span className="quick-note" role="status">
          {message}
        </span>
      ) : null}
    </div>
  );
}
