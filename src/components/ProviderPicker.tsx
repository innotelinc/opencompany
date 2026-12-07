"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { GatewayProvider } from "@/lib/engine/gateway-models";
import { describeModelStatus, splitProvidersByHealth, type ModelHealth } from "@/lib/engine/model-status";

/**
 * Choose a model from the gateway's own catalogue.
 *
 * Providers come from `/v1/models`, so a retired route (the old `agy/…`
 * antigravity connection, for example) cannot be selected. The catalogue keeps
 * listing routes that answer 404 or 503, so a check asks each provider for one
 * token and the routes that cannot answer are dropped from the picker.
 */
/** How many dropped providers the note names before counting the rest. */
const HIDDEN_SHOWN = 6;

export function ProviderPicker({
  providers,
  health,
  selected,
  baseUrl,
  catalogueError,
}: {
  providers: GatewayProvider[];
  health: Record<string, ModelHealth>;
  selected: string;
  baseUrl: string;
  catalogueError?: string;
}) {
  const router = useRouter();
  const { visible, hidden } = splitProvidersByHealth(providers, health, selected);
  const initialProvider = selected.includes("/") ? selected.slice(0, selected.indexOf("/")) : visible[0]?.id ?? "";
  const [providerId, setProviderId] = useState(initialProvider);
  const [model, setModel] = useState(selected);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [pending, startTransition] = useTransition();

  const group = visible.find((entry) => entry.id === providerId) ?? visible[0];
  const models = group?.models ?? [];
  const activeProvider = group?.id ?? "";
  // After a check some routes disappear; never select one that is no longer offered.
  const activeModel = models.includes(model) ? model : models[0] ?? "";
  const selectedHealth = activeModel ? health[activeModel] : undefined;

  function chooseProvider(next: string) {
    setProviderId(next);
    setMessage(null);
    const first = visible.find((entry) => entry.id === next)?.models[0];
    if (first) setModel(first);
  }

  async function check() {
    setChecking(true);
    setMessage(null);
    try {
      const response = await fetch("/api/provider/check", { method: "POST" });
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        checked?: number;
        live?: number;
        hidden?: number;
      };
      if (!response.ok || !payload.ok) {
        setMessage(payload.error ?? `The check failed (${response.status}).`);
        return;
      }
      setMessage(
        `${payload.checked ?? 0} routes checked: ${payload.live ?? 0} answered, ${payload.hidden ?? 0} provider(s) dropped.`,
      );
      startTransition(() => router.refresh());
    } catch (error) {
      setMessage(String(error));
    } finally {
      setChecking(false);
    }
  }

  async function save() {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch("/api/provider", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: activeModel }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        status?: ModelHealth["status"];
        detail?: string;
      };
      if (!response.ok || !payload.ok) {
        setMessage(payload.error ?? `Could not save the model (${response.status}).`);
        return;
      }
      if (payload.status && payload.status !== "live") {
        setMessage(
          `${activeModel} saved, but the route ${describeModelStatus({ model: activeModel, status: payload.status, at: "", detail: "" })}: ${payload.detail ?? ""}`.trim(),
        );
      } else {
        setMessage(`${activeModel} answered the gateway and is saved. Dispatch resumes on the next tick.`);
      }
      startTransition(() => router.refresh());
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  }

  if (providers.length === 0) {
    return (
      <p className="small muted" style={{ margin: 0 }}>
        {catalogueError ?? "The gateway returned no chat models."} The configured model stays{" "}
        <code className="mono tiny">{selected}</code>.
      </p>
    );
  }

  return (
    <div className="stack" style={{ gap: 10, marginBottom: 12 }}>
      <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
        <div className="field" style={{ margin: 0 }}>
          <label htmlFor="provider-choice">Provider</label>
          <select id="provider-choice" value={activeProvider} onChange={(event) => chooseProvider(event.target.value)}>
            {visible.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.label} ({entry.models.length})
                {health[entry.models[0]]?.status === "busy" ? " · quota limited" : ""}
                {health[entry.models[0]]?.status === "blocked" ? " · no credits" : ""}
              </option>
            ))}
          </select>
        </div>
        <div className="field" style={{ margin: 0, minWidth: 280 }}>
          <label htmlFor="provider-model">Model</label>
          <select id="provider-model" value={activeModel} onChange={(event) => setModel(event.target.value)}>
            {models.map((id) => (
              <option key={id} value={id}>
                {id}
                {health[id]?.status === "busy" ? " · quota limited" : ""}
                {health[id]?.status === "blocked" ? " · no credits" : ""}
              </option>
            ))}
          </select>
        </div>
        <button className="btn primary small" type="button" disabled={busy || pending || !activeModel} onClick={save}>
          {busy ? "Checking route…" : "Use this model"}
        </button>
        <button className="btn small" type="button" disabled={checking || busy} onClick={check}>
          {checking ? "Checking…" : "Check availability"}
        </button>
      </div>
      <p className="tiny faint" style={{ margin: 0 }}>
        Catalogue read from <code className="mono tiny">{baseUrl}/models</code>. The choice is stored with the company and
        applies to the next run without a redeploy.
        {selectedHealth
          ? ` Last check: ${activeModel} ${describeModelStatus(selectedHealth)} — ${selectedHealth.detail}`
          : ""}
      </p>
      {hidden.length ? (
        <p className="tiny faint" style={{ margin: 0 }}>
          Not offered, because a one-token check did not get an answer:{" "}
          {hidden.slice(0, HIDDEN_SHOWN).map((entry, index) => (
            <span key={entry.id}>
              {index ? " · " : ""}
              <span className="mono tiny">{entry.id}</span> ({entry.reason.slice(0, 90)})
            </span>
          ))}
          {hidden.length > HIDDEN_SHOWN ? <> · +{hidden.length - HIDDEN_SHOWN} more</> : null}
        </p>
      ) : null}
      {message ? <span className="tiny faint">{message}</span> : null}
    </div>
  );
}
