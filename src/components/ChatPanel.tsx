"use client";

import Link from "next/link";
import type { DeckCommand } from "@/lib/domain/deck";
import CommandDeck from "@/components/CommandDeck";
import QuickActions from "@/components/QuickActions";

/**
 * Owner chat wrapper: the quick actions row plus the persistent OpenMaus
 * command deck. CopilotKit has its own page at /assistant, linked from the tab
 * so the dashboard's first render does not load the large CopilotKit bundle.
 * Business rules stay on the server; this surface only sends directions and
 * shows the saved state and updates.
 */
export default function ChatPanel({
  initialCommands,
  assistantName,
  profileCompleted,
  enabled,
  reason,
  halted = false,
  pendingCount = 0,
}: {
  initialCommands: DeckCommand[];
  assistantName: string;
  profileCompleted: boolean;
  enabled: boolean;
  reason?: string;
  halted?: boolean;
  pendingCount?: number;
}) {
  return (
    <>
      <QuickActions halted={halted} pendingCount={pendingCount} />
      <div className="chat-wrap">
        <div className="chat-mode-tabs" role="tablist" aria-label="Owner chat surface">
          <button
            type="button"
            role="tab"
            aria-selected="true"
            className="chip on"
          >
            OpenMaus deck
          </button>
          <Link href="/assistant" role="tab" aria-selected="false" className="chip">
            CopilotKit ↗
          </Link>
        </div>
        <div className="chat-pane">
          <CommandDeck
            initialCommands={initialCommands}
            assistantName={assistantName}
            profileCompleted={profileCompleted}
            enabled={enabled}
            reason={reason}
          />
        </div>
      </div>
    </>
  );
}
