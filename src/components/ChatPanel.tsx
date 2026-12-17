"use client";

import type { DeckCommand } from "@/lib/domain/deck";
import CommandDeck from "@/components/CommandDeck";
import QuickActions from "@/components/QuickActions";

/**
 * Owner command deck wrapper: the quick actions row plus the persistent deck.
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
        <CommandDeck
          initialCommands={initialCommands}
          assistantName={assistantName}
          profileCompleted={profileCompleted}
          enabled={enabled}
          reason={reason}
        />
      </div>
    </>
  );
}
