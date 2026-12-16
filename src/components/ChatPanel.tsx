"use client";

import { CopilotKit, useCopilotAction, useCopilotReadable } from "@copilotkit/react-core";
import { CopilotChat } from "@copilotkit/react-ui";
import "@copilotkit/react-ui/styles.css";
import { useRouter } from "next/navigation";
import QuickActions from "@/components/QuickActions";

/**
 * Owner chat surface. CopilotKit supplies the conversation and streaming; every
 * action it can take calls the same server endpoints as the buttons, so the
 * backend remains authoritative and no business rule lives in the model.
 */
function OwnerActions({ snapshot }: { snapshot: Record<string, unknown> }) {
  const router = useRouter();

  useCopilotReadable({
    description: "Current company state: mission, goals, decisions, budget, employees and tasks.",
    value: snapshot,
  });

  useCopilotAction({
    name: "submit_customer_brief",
    description:
      "Submit a new owner goal to the AI company. Saves the customer requirements as knowledge and asks the CEO to plan. Requires the owner's authority.",
    parameters: [
      { name: "title", type: "string", description: "Goal title", required: true },
      { name: "brief", type: "string", description: "The owner's instruction", required: true },
      { name: "requirements", type: "string", description: "Customer requirements document", required: true },
    ],
    handler: async ({ title, brief, requirements }: { title: string; brief: string; requirements: string }) => {
      const response = await fetch("/api/brief", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title, brief, requirements }),
      });
      const payload = await response.json();
      router.refresh();
      return response.ok
        ? `Brief saved. Plan task ${payload.taskId}; the plan will wait in Decisions.`
        : `Rejected: ${payload.error}`;
    },
  });

  useCopilotAction({
    name: "decide_pending_request",
    description: "Approve, reject or request a revision on a decision that is waiting for the owner.",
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
      const response = await fetch(`/api/decisions/${decisionId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, note }),
      });
      const payload = await response.json();
      router.refresh();
      return response.ok ? `Decision ${action}d.` : `Rejected: ${payload.error}`;
    },
  });

  useCopilotAction({
    name: "stop_the_company",
    description: "Emergency stop: halt all new agent work immediately. Requires owner authority.",
    parameters: [{ name: "reason", type: "string", description: "Why work is stopping", required: true }],
    handler: async ({ reason }: { reason: string }) => {
      const response = await fetch("/api/company", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "halt", reason }),
      });
      const payload = await response.json();
      router.refresh();
      return response.ok
        ? `Company halted. ${payload.inFlightNote ?? ""}`
        : `Rejected: ${payload.error}`;
    },
  });

  useCopilotAction({
    name: "ask_openmaus_bot",
    description:
      "Send work to a bot on the connected OpenMausBot harness. The bot runs in its own thread; this returns the receipt, not the finished work.",
    parameters: [
      { name: "botId", type: "string", description: "OpenMausBot bot id from the integrations status", required: true },
      { name: "text", type: "string", description: "The instruction for that bot", required: true },
    ],
    handler: async ({ botId, text }: { botId: string; text: string }) => {
      const response = await fetch("/api/integrations/openmaus", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "send", botId, text }),
      });
      const payload = await response.json();
      return response.ok
        ? `OpenMausBot accepted the turn (${payload.receipt?.messageId ?? "queued"}).`
        : `Rejected: ${payload.error}`;
    },
  });

  useCopilotAction({
    name: "read_reply_aloud",
    description:
      "Read a reply aloud through the owner's own open-source speech server (Speaches or Chatterbox). No hosted voice account is used.",
    parameters: [
      { name: "text", type: "string", description: "The text to speak", required: true },
      { name: "voice", type: "string", description: "Optional voice id", required: false },
    ],
    handler: async ({ text, voice }: { text: string; voice?: string }) => {
      const response = await fetch("/api/voice/tts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, voice }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        return `Voice unavailable: ${payload.error ?? response.status}`;
      }
      const url = URL.createObjectURL(await response.blob());
      const audio = new Audio(url);
      audio.onended = () => URL.revokeObjectURL(url);
      await audio.play();
      return "Speaking it through the local speech server.";
    },
  });

  useCopilotAction({
    name: "open_bot_desktop",
    description:
      "Give a bot its own isolated Linux desktop (a self-hosted container with a browser desktop and terminal) and open it.",
    parameters: [
      { name: "key", type: "string", description: "Employee id or a stable desktop name", required: true },
    ],
    handler: async ({ key }: { key: string }) => {
      const response = await fetch("/api/computers/desktop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "provision", key }),
      });
      const payload = await response.json();
      if (!response.ok) return `Desktop unavailable: ${payload.error}`;
      const url = payload.desktop?.url as string | undefined;
      if (url) window.open(url, "_blank", "noopener,noreferrer");
      return url ? `Desktop ready at ${url}.` : "Desktop started, but no public address is configured.";
    },
  });

  return null;
}

export default function ChatPanel({
  snapshot,
  enabled,
  reason,
  halted = false,
  pendingCount = 0,
}: {
  snapshot: Record<string, unknown>;
  enabled: boolean;
  reason?: string;
  halted?: boolean;
  pendingCount?: number;
}) {
  if (!enabled) {
    return (
      <>
        <QuickActions halted={halted} pendingCount={pendingCount} />
        <div className="chat-wrap">
          <div className="chat-fallback">
            <p style={{ marginTop: 0 }}>Owner chat is not configured.</p>
            <p className="small">{reason ?? "Set OPENMAUSBOT_URL or OPENAI_API_KEY to enable the CopilotKit assistant."}</p>
            <p className="small">
              Everything in the product still works without it: briefs, decisions, approvals, reviews and reports use
              the forms and buttons, and quick actions above use the same server rules.
            </p>
          </div>
        </div>
      </>
    );
  }
  return (
    <>
      <QuickActions halted={halted} pendingCount={pendingCount} />
      <div className="chat-wrap">
        <CopilotKit runtimeUrl="/api/copilotkit" showDevConsole={false}>
          <OwnerActions snapshot={snapshot} />
          <CopilotChat
            labels={{
              title: "Owner console",
              initial:
                "I'm Dean, your OpenMaus root controller and company interface. Ask what the team is doing, submit a brief, approve a pending action, or stop the company.",
            }}
          />
        </CopilotKit>
      </div>
    </>
  );
}
