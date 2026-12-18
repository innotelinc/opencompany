"use client";

import { CopilotKit, useCopilotAction, useCopilotReadable } from "@copilotkit/react-core";
import { CopilotChat } from "@copilotkit/react-ui";
import "@copilotkit/react-ui/styles.css";
import { useRouter } from "next/navigation";

/**
 * Owner chat that uses CopilotKit. The runtime at /api/copilotkit sends each
 * message to the OpenMaus root controller first, then through the OpenCompany
 * MCP tools and audit trail, with the company model as the fallback.
 *
 * Every action goes through /api/assistant in two server-checked steps: the
 * server issues a short-lived confirmation bound to the owner, action and exact
 * arguments, the owner confirms the server's summary, then the server runs the
 * action once and audits the result. Business rules stay on the server.
 */
type OwnerActionResponse = {
  ok?: boolean;
  error?: string;
  needsConfirmation?: boolean;
  confirmationToken?: string;
  summary?: string;
  message?: string;
  data?: Record<string, unknown>;
  audioBase64?: string;
  audioMime?: string;
};

type OwnerActionOutcome =
  | { ok: true; payload: OwnerActionResponse }
  | { ok: false; message: string };

async function runOwnerAction(action: string, args: Record<string, unknown>): Promise<OwnerActionOutcome> {
  const headers = { "content-type": "application/json" };
  const preparedResponse = await fetch("/api/assistant", {
    method: "POST",
    headers,
    body: JSON.stringify({ action, args }),
  });
  const prepared = (await preparedResponse.json().catch(() => ({}))) as OwnerActionResponse;
  if (!preparedResponse.ok || prepared.ok === false) {
    return {
      ok: false,
      message: `Rejected: ${prepared.error ?? `request failed (${preparedResponse.status})`}`,
    };
  }
  if (!prepared.confirmationToken) {
    return { ok: false, message: "Rejected: the server did not issue a confirmation." };
  }
  if (!window.confirm(prepared.summary ?? `Confirm ${action}?`)) {
    return { ok: false, message: "Cancelled: the owner did not confirm the action." };
  }
  const confirmedResponse = await fetch("/api/assistant", {
    method: "POST",
    headers,
    body: JSON.stringify({ action, args, confirmationToken: prepared.confirmationToken }),
  });
  const confirmed = (await confirmedResponse.json().catch(() => ({}))) as OwnerActionResponse;
  if (!confirmedResponse.ok || confirmed.ok === false) {
    return {
      ok: false,
      message: `Rejected: ${confirmed.error ?? `request failed (${confirmedResponse.status})`}`,
    };
  }
  return { ok: true, payload: confirmed };
}

function OwnerActions({ snapshot }: { snapshot: Record<string, unknown> }) {
  const router = useRouter();

  useCopilotReadable({
    description: "Current company state: mission, goals, decisions, budget, employees and tasks.",
    value: snapshot,
  });

  useCopilotAction({
    name: "submit_customer_brief",
    description:
      "Submit a new owner goal to the AI company. Saves the customer requirements as knowledge and asks the CEO to plan. Requires the owner's confirmation.",
    parameters: [
      { name: "title", type: "string", description: "Goal title", required: true },
      { name: "brief", type: "string", description: "The owner's instruction", required: true },
      { name: "requirements", type: "string", description: "Customer requirements document", required: true },
    ],
    handler: async ({ title, brief, requirements }: { title: string; brief: string; requirements: string }) => {
      const outcome = await runOwnerAction("submit_customer_brief", { title, brief, requirements });
      if (!outcome.ok) return outcome.message;
      router.refresh();
      return outcome.payload.message ?? "Brief saved.";
    },
  });

  useCopilotAction({
    name: "decide_pending_request",
    description:
      "Approve, reject or request a revision on a decision that is waiting for the owner. Requires the owner's confirmation.",
    parameters: [
      { name: "decisionId", type: "string", description: "Decision id", required: true },
      {
        name: "action",
        type: "string",
        description: "approve, reject or revise",
        required: true,
      },
      { name: "note", type: "string", description: "Reason or requested change", required: false },
    ],
    handler: async ({ decisionId, action, note }: { decisionId: string; action: string; note?: string }) => {
      const outcome = await runOwnerAction("decide_pending_request", { decisionId, action, note });
      if (!outcome.ok) return outcome.message;
      router.refresh();
      return outcome.payload.message ?? `Decision ${action}d.`;
    },
  });

  useCopilotAction({
    name: "stop_the_company",
    description:
      "Emergency stop: halt all new agent work immediately. Requires the owner's confirmation and owner authority.",
    parameters: [{ name: "reason", type: "string", description: "Why work is stopping", required: true }],
    handler: async ({ reason }: { reason: string }) => {
      const outcome = await runOwnerAction("stop_the_company", { reason });
      if (!outcome.ok) return outcome.message;
      router.refresh();
      return outcome.payload.message ?? "Company halted.";
    },
  });

  useCopilotAction({
    name: "ask_openmaus_bot",
    description:
      "Send work to a bot on the connected OpenMausBot harness. The bot runs in its own thread; this returns the receipt, not the finished work. Requires the owner's confirmation.",
    parameters: [
      { name: "botId", type: "string", description: "OpenMausBot bot id from the integrations status", required: true },
      { name: "text", type: "string", description: "The instruction for that bot", required: true },
    ],
    handler: async ({ botId, text }: { botId: string; text: string }) => {
      const outcome = await runOwnerAction("ask_openmaus_bot", { botId, text });
      if (!outcome.ok) return outcome.message;
      return outcome.payload.message ?? "OpenMausBot accepted the turn.";
    },
  });

  useCopilotAction({
    name: "read_reply_aloud",
    description:
      "Read a reply aloud through the owner's own speech server (Speaches, Chatterbox or the configured Deepgram voice). No hosted voice account is required. Requires the owner's confirmation.",
    parameters: [
      { name: "text", type: "string", description: "The text to speak", required: true },
      { name: "voice", type: "string", description: "Optional voice id", required: false },
    ],
    handler: async ({ text, voice }: { text: string; voice?: string }) => {
      const outcome = await runOwnerAction("read_reply_aloud", { text, voice });
      if (!outcome.ok) return outcome.message;
      const audioBase64 = outcome.payload.audioBase64;
      if (!audioBase64) return outcome.payload.message ?? "Voice unavailable.";
      const binary = window.atob(audioBase64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      const blob = new Blob([bytes], { type: outcome.payload.audioMime ?? "audio/mpeg" });
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.onended = () => URL.revokeObjectURL(url);
      await audio.play();
      return outcome.payload.message ?? "Speaking it through the configured voice server.";
    },
  });

  useCopilotAction({
    name: "open_bot_desktop",
    description:
      "Give a bot its own isolated Linux desktop (a self-hosted container with a browser desktop and terminal) and open it. Requires the owner's confirmation.",
    parameters: [
      { name: "key", type: "string", description: "Employee id or a stable desktop name", required: true },
    ],
    handler: async ({ key }: { key: string }) => {
      const outcome = await runOwnerAction("open_bot_desktop", { key });
      if (!outcome.ok) return outcome.message;
      const desktop = outcome.payload.data?.desktop as { url?: string } | undefined;
      const url = typeof desktop?.url === "string" ? desktop.url : undefined;
      if (url) window.open(url, "_blank", "noopener,noreferrer");
      return outcome.payload.message ?? (url ? `Desktop ready at ${url}.` : "Desktop started.");
    },
  });

  return null;
}

export default function CopilotKitChat({
  snapshot,
  enabled,
  reason,
  assistantName,
}: {
  snapshot: Record<string, unknown>;
  enabled: boolean;
  reason?: string;
  assistantName: string;
}) {
  if (!enabled) {
    return (
      <div className="copilot-pane">
        <div className="chat-fallback">
          <p style={{ marginTop: 0 }}>Owner chat is not configured.</p>
          <p className="small">{reason ?? "Set OPENMAUSBOT_URL or OPENAI_API_KEY to enable CopilotKit."}</p>
          <p className="small">
            Everything in the product still works without it: briefs, decisions, approvals, reviews and reports use
            the forms and buttons, and the deterministic backend performs real file work and real checks.
          </p>
        </div>
      </div>
    );
  }
  return (
    <div className="copilot-pane">
      <CopilotKit runtimeUrl="/api/copilotkit" useSingleEndpoint showDevConsole={false}>
        <OwnerActions snapshot={snapshot} />
        <CopilotChat
          labels={{
            title: assistantName,
            initial:
              "I'm your company interface, connected to OpenMaus and OpenCompany. Ask what the team is doing, submit a brief, approve a pending action, or stop the company. Each owner action asks for your confirmation first.",
          }}
        />
      </CopilotKit>
    </div>
  );
}
