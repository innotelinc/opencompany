"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { GatewayProvider } from "@/lib/engine/gateway-models";

/**
 * Choose a model from the gateway's own catalogue.
 *
 * Providers come from `/v1/models`, so a retired route (the old `agy/…`
 * antigravity connection, for example) cannot be selected. Saving the choice
 * clears the provider fault and releases dispatch for the next tick.
 */
export function ProviderPicker({
  providers,
  selected,
  baseUrl,
  catalogueError,
}: {
  providers: GatewayProvider[];
  selected: string;
  baseUrl: string;
  catalogueError?: string;
}) {
  const router = useRouter();
  const initialProvider = selected.includes("/") ? selected.slice(0, selected.indexOf("/")) : providers[0]?.id ?? "";
  const [providerId, setProviderId] = useState(initialProvider);
  const [model, setModel] = useState(selected);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, startTransition] = useTransition();

  const group = providers.find((entry) => entry.id === providerId) ?? providers[0];
  const models = group?.models ?? [];

  function chooseProvider(next: string) {
    setProviderId(next);
    setMessage(null);
    const first = providers.find((entry) => entry.id === next)?.models[0];
    if (first) setModel(first);
  }

  async function save() {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch("/api/provider", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model }),
      });
      const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!response.ok || !payload.ok) {
        setMessage(payload.error ?? `Could not save the model (${response.status}).`);
        return;
      }
      setMessage(`${model} saved. Dispatch resumes on the next tick.`);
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
          <select id="provider-choice" value={providerId} onChange={(event) => chooseProvider(event.target.value)}>
            {providers.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.label} ({entry.models.length})
              </option>
            ))}
          </select>
        </div>
        <div className="field" style={{ margin: 0, minWidth: 280 }}>
          <label htmlFor="provider-model">Model</label>
          <select id="provider-model" value={model} onChange={(event) => setModel(event.target.value)}>
            {models.map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
        </div>
        <button className="btn primary small" type="button" disabled={busy || pending || !model} onClick={save}>
          {busy ? "Saving…" : "Use this model"}
        </button>
      </div>
      <p className="tiny faint" style={{ margin: 0 }}>
        Catalogue read from <code className="mono tiny">{baseUrl}/models</code>. The choice is stored with the company and
        applies to the next run without a redeploy.
      </p>
      {message ? <span className="tiny faint">{message}</span> : null}
    </div>
  );
}
