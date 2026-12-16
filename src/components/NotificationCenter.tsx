"use client";

import { useEffect, useRef, useState } from "react";

interface PendingDecision {
  id: string;
  title: string;
}

/**
 * Browser alerts for owner actions. When the owner turns alerts on, the console
 * asks the browser for permission and shows a notification for each decision
 * that appears while the page is open. The manifest makes the site installable
 * on a phone home screen, where these notifications feel like an app.
 */
export default function NotificationCenter() {
  const [supported, setSupported] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission>("default");
  const [note, setNote] = useState<string | null>(null);
  const seen = useRef<Set<string>>(new Set());
  const primed = useRef(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if ("Notification" in window) {
      setSupported(true);
      setPermission(window.Notification.permission);
    }
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    if (permission !== "granted") return;
    let alive = true;

    const check = async () => {
      try {
        const response = await fetch("/api/approvals", { cache: "no-store" });
        if (!response.ok) return;
        const payload = (await response.json().catch(() => ({}))) as {
          pending?: PendingDecision[];
        };
        const pending = Array.isArray(payload.pending) ? payload.pending : [];
        if (!alive) return;
        if (!primed.current) {
          pending.forEach((item) => seen.current.add(item.id));
          primed.current = true;
          return;
        }
        for (const item of pending) {
          if (seen.current.has(item.id)) continue;
          seen.current.add(item.id);
          try {
            const notification = new window.Notification("Waiting on you", {
              body: item.title,
              tag: `openco-${item.id}`,
              icon: "/icon.svg",
              data: { url: "/decisions" },
            });
            notification.onclick = () => {
              window.focus();
              window.location.href = "/decisions";
              notification.close();
            };
          } catch {
            // Some browsers reject page-level notifications; the in-app popup still shows.
          }
        }
      } catch {
        // Network hiccups are ignored; the next poll tries again.
      }
    };

    void check();
    const timer = setInterval(check, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [permission]);

  if (!supported) return null;

  if (permission === "granted") {
    return (
      <span className="alert-pill" title="Browser alerts are on for decisions that need you">
        Alerts on
      </span>
    );
  }
  if (permission === "denied") {
    return (
      <span className="alert-pill muted" title="Allow notifications for this site in your browser settings">
        Alerts blocked
      </span>
    );
  }

  return (
    <span className="row" style={{ gap: 6 }}>
      <button
        type="button"
        className="alert-toggle"
        onClick={async () => {
          try {
            const result = await window.Notification.requestPermission();
            setPermission(result);
            if (result === "granted") {
              try {
                new window.Notification("Alerts enabled", {
                  body: "OPENco. will tell you when work needs your decision.",
                  icon: "/icon.svg",
                });
              } catch {
                // Permission is granted; the next decision will show a notification.
              }
            } else if (result === "denied") {
              setNote("Blocked in browser settings.");
            }
          } catch {
            setNote("Alerts are not available in this browser.");
          }
        }}
      >
        Enable alerts
      </button>
      {note ? <span className="tiny faint">{note}</span> : null}
    </span>
  );
}
