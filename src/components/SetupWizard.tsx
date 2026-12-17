"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { CompanyProfile } from "@/lib/domain/setup";
import OpenMausAvatar, { type AvatarState } from "@/components/OpenMausAvatar";
import { useVoiceInput, useVoiceOutput } from "@/lib/client/voice";

type FieldKey = "companyName" | "address" | "phone" | "website" | "mission" | "businessIdea" | "assistantName";
type Answers = Record<FieldKey, string>;

interface Question {
  key: FieldKey;
  label: string;
  question: string;
  placeholder: string;
  multiline?: boolean;
  required?: boolean;
}

const QUESTIONS: Question[] = [
  {
    key: "companyName",
    label: "Company name",
    question: "What is the name of the company?",
    placeholder: "Innotel Labs",
    required: true,
  },
  {
    key: "address",
    label: "Address",
    question: "What is the company address?",
    placeholder: "Street, city, country",
  },
  {
    key: "phone",
    label: "Phone number",
    question: "What is the company phone number?",
    placeholder: "+1 555 0100",
  },
  {
    key: "website",
    label: "Website address",
    question: "What is the company website address?",
    placeholder: "https://example.com",
  },
  {
    key: "mission",
    label: "Mission statement",
    question: "What is the mission statement?",
    placeholder: "What the company exists to do",
    multiline: true,
    required: true,
  },
  {
    key: "businessIdea",
    label: "Business idea",
    question: "What is the business idea?",
    placeholder: "What the company sells and who it serves",
    multiline: true,
    required: true,
  },
  {
    key: "assistantName",
    label: "Assistant's name",
    question: "What will the assistant's name be?",
    placeholder: "OpenMaus",
    required: true,
  },
];

function answersFrom(profile: CompanyProfile): Answers {
  return {
    companyName: profile.companyName,
    address: profile.address,
    phone: profile.phone,
    website: profile.website,
    mission: profile.mission,
    businessIdea: profile.businessIdea,
    assistantName: profile.assistantName,
  };
}

/**
 * First setup with OpenMaus. The assistant asks the owner one question at a
 * time; the owner can type or speak each answer. The Setup button reopens the
 * same questions later so every answer can be changed.
 */
export default function SetupWizard({
  profile,
  autoOpen = false,
  triggerLabel = "Setup",
  variant = "header",
}: {
  profile: CompanyProfile;
  autoOpen?: boolean;
  triggerLabel?: string;
  variant?: "header" | "panel";
}) {
  const router = useRouter();
  const [open, setOpen] = useState(autoOpen && !profile.completed);
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<Answers>(() => answersFrom(profile));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fieldPrefix = useId();
  const stepRef = useRef(step);
  stepRef.current = step;

  const voice = useVoiceInput({
    onFinal: (text) => {
      const question = QUESTIONS[stepRef.current];
      setAnswers((current) => ({ ...current, [question.key]: text }));
    },
  });
  const speech = useVoiceOutput();

  const question = QUESTIONS[step];
  const fieldId = `${fieldPrefix}-${question.key}`;
  const assistantLabel = answers.assistantName.trim() || profile.assistantName || "OpenMaus";
  const avatarState: AvatarState = voice.listening ? "listening" : speech.speaking ? "speaking" : busy ? "working" : "idle";

  function openWizard() {
    setAnswers(answersFrom(profile));
    setStep(0);
    setError(null);
    setOpen(true);
  }

  function closeWizard() {
    voice.stop();
    speech.cancel();
    setOpen(false);
  }

  function setValue(value: string) {
    setAnswers((current) => ({ ...current, [question.key]: value }));
    if (error) setError(null);
  }

  function next() {
    if (question.required && !answers[question.key].trim()) {
      setError(`Please answer: ${question.label}.`);
      return;
    }
    setError(null);
    voice.stop();
    speech.cancel();
    setStep((current) => Math.min(QUESTIONS.length - 1, current + 1));
  }

  function back() {
    setError(null);
    voice.stop();
    speech.cancel();
    setStep((current) => Math.max(0, current - 1));
  }

  async function save() {
    const missing = QUESTIONS.findIndex((candidate) => candidate.required && !answers[candidate.key].trim());
    if (missing >= 0) {
      setStep(missing);
      setError(`Please answer: ${QUESTIONS[missing].label}.`);
      return;
    }
    setBusy(true);
    setError(null);
    voice.stop();
    speech.cancel();
    try {
      const response = await fetch("/api/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(answers),
      });
      const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!response.ok || payload.ok === false) {
        throw new Error(payload.error ?? `Request failed (${response.status}).`);
      }
      setOpen(false);
      router.refresh();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className={`${variant === "header" ? "btn small" : "btn primary small"} setup-trigger`}
        onClick={openWizard}
        aria-haspopup="dialog"
      >
        {triggerLabel}
      </button>
      {open ? (
        <div
          className="setup-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeWizard();
          }}
        >
          <div
            className="setup-modal"
            role="dialog"
            aria-modal="true"
            aria-label="First setup with OpenMaus"
            data-testid="setup-dialog"
            onKeyDown={(event) => {
              if (event.key === "Escape") closeWizard();
            }}
          >
            <div className="setup-head">
              <OpenMausAvatar state={avatarState} name={assistantLabel} size="sm" />
              <div>
                <p className="eyebrow">Setup</p>
                <h2>{profile.completed ? "Company setup" : "First setup with OpenMaus"}</h2>
              </div>
              <button type="button" className="chip setup-close" onClick={closeWizard} aria-label="Close setup">
                Close
              </button>
            </div>

            <div className="setup-progress-row">
              <span className="tiny faint">
                Question {step + 1} of {QUESTIONS.length}
              </span>
              <div className="progress" role="progressbar" aria-valuenow={step + 1} aria-valuemin={1} aria-valuemax={QUESTIONS.length}>
                <span style={{ width: `${((step + 1) / QUESTIONS.length) * 100}%` }} />
              </div>
            </div>

            <div className="setup-bubble" role="status" aria-live="polite">
              <span className="setup-bubble-name">{assistantLabel}</span>
              <p>{question.question}</p>
              {question.key === "assistantName" ? <p className="setup-role">{profile.assistantRole}</p> : null}
            </div>

            <div className="field">
              <label htmlFor={fieldId}>{question.label}</label>
              {question.multiline ? (
                <textarea
                  key={question.key}
                  id={fieldId}
                  rows={4}
                  value={answers[question.key]}
                  placeholder={question.placeholder}
                  onChange={(event) => setValue(event.target.value)}
                  autoFocus
                />
              ) : (
                <input
                  key={question.key}
                  id={fieldId}
                  value={answers[question.key]}
                  placeholder={question.placeholder}
                  onChange={(event) => setValue(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      if (step < QUESTIONS.length - 1) next();
                      else void save();
                    }
                  }}
                  autoFocus
                />
              )}
            </div>

            <div className="setup-voice-row">
              <button
                type="button"
                className={`chip${voice.listening ? " on" : ""}`}
                onClick={voice.toggle}
                aria-label={voice.listening ? "Stop listening" : "Speak answer"}
                aria-pressed={voice.listening}
              >
                {voice.listening ? "Stop listening" : "Speak answer"}
              </button>
              <button
                type="button"
                className="chip"
                onClick={() => {
                  if (speech.speaking) speech.cancel();
                  else
                    void speech.speak(
                      question.question + (question.key === "assistantName" ? ` ${profile.assistantRole}` : ""),
                    );
                }}
                aria-label={speech.speaking ? "Stop voice" : "Hear question"}
              >
                {speech.speaking ? "Stop voice" : "Hear question"}
              </button>
              {voice.listening ? (
                <span className="tiny faint" role="status">
                  {voice.interim ? `"${voice.interim}"` : "Listening…"}
                </span>
              ) : null}
            </div>

            {voice.error ? (
              <p className="tiny" style={{ color: "var(--danger)", margin: 0 }} role="alert">
                {voice.error}
              </p>
            ) : null}
            {error ? (
              <p className="tiny" style={{ color: "var(--danger)", margin: 0 }} role="alert">
                {error}
              </p>
            ) : null}

            <div className="setup-actions">
              <button type="button" className="btn ghost small" onClick={back} disabled={step === 0 || busy}>
                Back
              </button>
              {step < QUESTIONS.length - 1 ? (
                <button type="button" className="btn primary small" onClick={next} disabled={busy}>
                  Next
                </button>
              ) : (
                <button type="button" className="btn primary small" onClick={() => void save()} disabled={busy}>
                  {busy ? "Saving…" : "Finish setup"}
                </button>
              )}
            </div>

            {!profile.completed ? (
              <p className="tiny faint setup-skip">
                You can close this and press Setup again later. The answers stay in this window until you finish.
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
