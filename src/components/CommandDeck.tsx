"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { DeckCommand } from "@/lib/domain/deck";
import OpenMausAvatar, { type AvatarState } from "@/components/OpenMausAvatar";
import { useVoiceInput, useVoiceOutput } from "@/lib/client/voice";

const STATUS_LABEL: Record<string, string> = {
  queued: "Queued",
  working: "Working",
  waiting: "Waiting for reply",
  done: "Done",
  failed: "Needs attention",
};

const STATUS_TONE: Record<string, string> = {
  queued: "info",
  working: "warn",
  waiting: "warn",
  done: "ok",
  failed: "bad",
};

function clock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.toISOString().slice(11, 16)} UTC`;
}

function DeckEntry({
  command,
  assistantName,
  onSpeak,
}: {
  command: DeckCommand;
  assistantName: string;
  onSpeak: (text: string) => void;
}) {
  const timeline = command.updates.filter(
    (update) =>
      update.kind !== "response" &&
      !(update.kind === "error" && command.error && update.message === command.error),
  );
  const errorText =
    command.error ??
    (command.status === "failed"
      ? [...command.updates]
          .reverse()
          .find((update) => update.kind === "error")?.message ?? null
      : null);
  const tone = STATUS_TONE[command.status] ?? "default";
  return (
    <article className={`deck-entry status-${command.status}`} data-command-id={command.id} data-status={command.status}>
      <div className="deck-owner">
        <span className="deck-who">You</span>
        <time dateTime={command.createdAt}>{clock(command.createdAt)}</time>
      </div>
      <div className="deck-direction">{command.body}</div>
      <div className="deck-state">
        <span className={`badge ${tone === "default" ? "" : tone}`}>{STATUS_LABEL[command.status] ?? command.status}</span>
      </div>
      {timeline.length > 0 ? (
        <ol className="deck-updates">
          {timeline.map((update) => (
            <li key={update.id} className={`deck-update ${update.kind}`}>
              <time dateTime={update.createdAt}>{clock(update.createdAt)}</time>
              <span>{update.message}</span>
            </li>
          ))}
        </ol>
      ) : null}
      {command.response ? (
        <div className="deck-response">
          <span className="deck-who">{assistantName}</span>
          <p>{command.response}</p>
          <div className="row">
            <button type="button" className="chip" onClick={() => onSpeak(command.response)}>
              Read aloud
            </button>
          </div>
        </div>
      ) : null}
      {errorText ? (
        <p className="deck-error" role="alert">
          {errorText}
        </p>
      ) : null}
    </article>
  );
}

/**
 * The persistent command deck.
 *
 * Directions and their replies live in SQLite. This component reads them from
 * /api/deck, posts new directions there, and polls for background updates. The
 * avatar shows the current state: listening, working, speaking or idle.
 */
export default function CommandDeck({
  initialCommands,
  assistantName,
  profileCompleted,
  enabled,
  reason,
}: {
  initialCommands: DeckCommand[];
  assistantName: string;
  profileCompleted: boolean;
  enabled: boolean;
  reason?: string;
}) {
  const [commands, setCommands] = useState<DeckCommand[]>(initialCommands);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [voiceOn, setVoiceOn] = useState(true);

  const speech = useVoiceOutput();
  const seenRef = useRef<Map<string, string>>(new Map(initialCommands.map((command) => [command.id, command.response])));
  const nearBottomRef = useRef(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const refreshRef = useRef<() => void>(() => undefined);
  const submitRef = useRef<(text: string) => void>(() => undefined);
  const speakRef = useRef<(text: string) => void>(() => undefined);
  const voiceOnRef = useRef(true);

  const voice = useVoiceInput({
    onFinal: (text) => {
      submitRef.current(text);
    },
  });

  voiceOnRef.current = voiceOn;
  speakRef.current = (text) => {
    void speech.speak(text);
  };

  useEffect(() => {
    try {
      if (window.localStorage.getItem("openmaq.deck.voice") === "0") setVoiceOn(false);
    } catch {
      /* private mode */
    }
  }, []);

  const applyCommands = useCallback((next: DeckCommand[]) => {
    let speakText: string | null = null;
    for (const command of next) {
      const previous = seenRef.current.get(command.id);
      if (command.response && previous !== undefined && previous !== command.response && voiceOnRef.current) {
        speakText = command.response;
      }
      seenRef.current.set(command.id, command.response);
    }
    setCommands(next);
    if (speakText) speakRef.current(speakText);
  }, []);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const response = await fetch("/api/deck", { cache: "no-store" });
        if (response.ok) {
          const payload = (await response.json()) as { ok?: boolean; commands?: DeckCommand[] };
          if (alive && payload.ok !== false && Array.isArray(payload.commands)) applyCommands(payload.commands);
        }
      } catch {
        /* keep the last list; the next poll tries again */
      } finally {
        if (alive) timer = setTimeout(load, 2_000);
      }
    };
    refreshRef.current = () => {
      void load();
    };
    timer = setTimeout(load, 600);
    const onVisible = () => {
      if (document.visibilityState === "visible") refreshRef.current();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      refreshRef.current = () => undefined;
    };
  }, [applyCommands]);

  useEffect(() => {
    const element = scrollRef.current;
    if (element && nearBottomRef.current) element.scrollTop = element.scrollHeight;
  }, [commands]);

  // Grow the direction box with its text so lines are not clipped, up to the CSS max-height.
  useEffect(() => {
    const element = composerRef.current;
    if (!element) return;
    element.style.height = "auto";
    const border = element.offsetHeight - element.clientHeight;
    const limit = 110;
    const full = element.scrollHeight + border;
    element.style.height = `${Math.min(full, limit)}px`;
    element.style.overflowY = full > limit ? "auto" : "hidden";
  }, [input]);

  const submit = useCallback(
    async (raw?: string) => {
      const text = (raw ?? input).trim();
      if (!text || sending) return;
      setSending(true);
      setFormError(null);
      voice.clearError();
      if (voice.listening) voice.stop();
      try {
        const response = await fetch("/api/deck", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
        });
        const payload = (await response.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          command?: DeckCommand;
        };
        if (!response.ok || payload.ok === false || !payload.command) {
          throw new Error(payload.error ?? `Request failed (${response.status}).`);
        }
        const created = payload.command;
        seenRef.current.set(created.id, created.response);
        setCommands((current) =>
          current.some((command) => command.id === created.id)
            ? current.map((command) => (command.id === created.id ? created : command))
            : [...current, created],
        );
        setInput("");
        nearBottomRef.current = true;
        setTimeout(() => refreshRef.current(), 500);
      } catch (error) {
        setFormError(error instanceof Error ? error.message : String(error));
      } finally {
        setSending(false);
      }
    },
    [input, sending, voice],
  );
  submitRef.current = (text: string) => {
    void submit(text);
  };

  const active = commands.some((command) =>
    ["queued", "working", "waiting"].includes(command.status),
  );
  const avatarState: AvatarState = voice.listening
    ? "listening"
    : speech.speaking
      ? "speaking"
      : active || sending
        ? "working"
        : "idle";
  const statusText = voice.listening
    ? voice.interim
      ? `${assistantName}: "${voice.interim}"`
      : `${assistantName} is listening…`
    : speech.speaking
      ? `${assistantName} is speaking`
      : active || sending
        ? `${assistantName} is working on your direction`
        : profileCompleted
          ? `${assistantName} is ready`
          : `${assistantName} is ready. Finish setup to add the company details.`;

  function toggleVoice() {
    setVoiceOn((current) => {
      const next = !current;
      if (!next) speech.cancel();
      try {
        window.localStorage.setItem("openmaq.deck.voice", next ? "1" : "0");
      } catch {
        /* private mode */
      }
      return next;
    });
  }

  function toggleListening() {
    if (voice.listening) {
      voice.stop();
      return;
    }
    voice.clearError();
    setInput("");
    voice.start();
  }

  return (
    <div className="command-deck" data-testid="command-deck">
      <div className="deck-stage">
        <OpenMausAvatar state={avatarState} name={assistantName} size="md" />
        <div className="deck-stage-text">
          <div className="deck-assistant-name">
            {assistantName}
            <span className={`badge ${avatarState === "idle" ? "" : avatarState === "listening" ? "info" : "warn"}`}>
              {avatarState}
            </span>
          </div>
          <div className="deck-status" role="status" aria-live="polite">
            {statusText}
          </div>
          {!enabled ? (
            <div className="deck-hint">
              {reason ?? "No live assistant backend is configured. Directions are saved and answered with company status."}
            </div>
          ) : null}
        </div>
        <div className="deck-stage-controls">
          <button
            type="button"
            className={`chip${voiceOn ? " on" : ""}`}
            onClick={toggleVoice}
            aria-pressed={voiceOn}
            title="Turn spoken replies on or off"
          >
            {voiceOn ? "Voice on" : "Voice off"}
          </button>
        </div>
      </div>

      <div
        className="deck-scroll"
        ref={scrollRef}
        onScroll={() => {
          const element = scrollRef.current;
          if (element) nearBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
        }}
      >
        {commands.length === 0 ? (
          <div className="deck-empty">
            No directions yet. Type below or press Talk and speak. {assistantName} keeps the direction here and shows
            updates while it works.
          </div>
        ) : (
          commands.map((command) => (
            <DeckEntry
              key={command.id}
              command={command}
              assistantName={assistantName}
              onSpeak={(text) => {
                void speech.speak(text);
              }}
            />
          ))
        )}
      </div>

      {voice.error ? (
        <p className="deck-voice-error" role="alert">
          {voice.error}
        </p>
      ) : null}
      {formError ? (
        <p className="deck-error" role="alert">
          {formError}
        </p>
      ) : null}

      <form
        className="deck-composer"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <textarea
          ref={composerRef}
          aria-label="Direction for the assistant"
          placeholder="Give a direction…"
          value={input}
          rows={1}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        <div className="deck-composer-actions">
          <button
            type="button"
            className={`chip deck-mic${voice.listening ? " on" : ""}`}
            onClick={toggleListening}
            aria-label={voice.listening ? "Stop listening" : "Speak a direction"}
            aria-pressed={voice.listening}
            disabled={sending}
            title={voice.supported ? "Speak a direction with your microphone" : "Speech input works in Chrome and Edge"}
          >
            {voice.listening ? "Listening…" : "Talk"}
          </button>
          <button type="submit" className="btn primary small" disabled={sending || !input.trim()}>
            {sending ? "Sending…" : "Send"}
          </button>
        </div>
      </form>
    </div>
  );
}
