"use client";

import { useCallback, useEffect, useRef, useState } from "react";

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
  message?: string;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function recognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

function recognitionErrorMessage(code: string | undefined): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone access was refused. Allow the microphone in your browser and try again.";
    case "no-speech":
      return "No speech was heard. Try again.";
    case "audio-capture":
      return "No microphone was found.";
    case "network":
      return "Speech recognition needs a network connection in this browser.";
    case "language-not-supported":
      return "Speech recognition does not support this language.";
    default:
      return "Speech recognition stopped. Try again.";
  }
}

/**
 * Browser speech input. Recognized words arrive in onFinal; the browser asks
 * for microphone permission the first time. No hosted speech account is used.
 */
export function useVoiceInput(options: { onFinal: (text: string) => void; lang?: string }) {
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [supported, setSupported] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const finalRef = useRef(options.onFinal);
  finalRef.current = options.onFinal;
  const langRef = useRef(options.lang ?? "en-US");
  langRef.current = options.lang ?? "en-US";

  useEffect(() => {
    setSupported(Boolean(recognitionCtor()));
    return () => {
      try {
        recognitionRef.current?.abort();
      } catch {
        /* already stopped */
      }
      recognitionRef.current = null;
    };
  }, []);

  const stop = useCallback(() => {
    const recognition = recognitionRef.current;
    if (!recognition) {
      setListening(false);
      return;
    }
    try {
      recognition.stop();
    } catch {
      /* already stopped */
    }
  }, []);

  const start = useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor) {
      setSupported(false);
      setError("This browser does not support speech input. Use Chrome or Edge, or type instead.");
      return;
    }
    setError(null);
    setInterim("");
    try {
      recognitionRef.current?.abort();
    } catch {
      /* ignore */
    }
    const recognition = new Ctor();
    recognition.lang = langRef.current;
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.onresult = (event) => {
      let finalText = "";
      let draft = "";
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        const transcript = result?.[0]?.transcript ?? "";
        if (result?.isFinal) finalText += transcript;
        else draft += transcript;
      }
      if (draft) setInterim(draft.trim());
      if (finalText.trim()) {
        setInterim("");
        finalRef.current(finalText.trim());
      }
    };
    recognition.onerror = (event) => {
      if (event.error === "aborted") return;
      setError(recognitionErrorMessage(event.error));
    };
    recognition.onend = () => {
      setListening(false);
      if (recognitionRef.current === recognition) recognitionRef.current = null;
    };
    recognitionRef.current = recognition;
    try {
      recognition.start();
      setListening(true);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Speech recognition could not start.");
      setListening(false);
    }
  }, []);

  const toggle = useCallback(() => {
    if (listening) stop();
    else start();
  }, [listening, start, stop]);

  const clearError = useCallback(() => setError(null), []);
  return { supported, listening, interim, error, start, stop, toggle, clearError };
}

/**
 * Voice output: the configured realistic server voice (/api/voice/tts, for
 * example Deepgram Aura-2) plays first. The browser's speech synthesis is the
 * fallback when no server voice is configured or reachable.
 */
export function useVoiceOutput() {
  const [speaking, setSpeaking] = useState(false);
  const [supported, setSupported] = useState(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const urlRef = useRef<string | null>(null);

  const finish = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setSpeaking(false);
  }, []);

  const cancel = useCallback(() => {
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* ignore */
      }
    }
    if (audioRef.current) {
      try {
        audioRef.current.pause();
      } catch {
        /* ignore */
      }
      audioRef.current = null;
    }
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    }
    finish();
  }, [finish]);

  useEffect(() => () => cancel(), [cancel]);

  const speak = useCallback(
    async (text: string) => {
      const clean = text
        .replace(/```[\s\S]*?```/g, " code block ")
        .replace(/[#*_`>]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (!clean) return;
      cancel();
      const spoken = clean.slice(0, 1_200);

      // Play the realistic server voice first (Deepgram Aura-2 or another
      // configured speech server). Only use the browser voice if it is absent.
      try {
        const response = await fetch("/api/voice/tts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: spoken, format: "mp3" }),
        });
        if (response.ok) {
          const url = URL.createObjectURL(await response.blob());
          urlRef.current = url;
          const audio = new Audio(url);
          audioRef.current = audio;
          audio.onended = () => {
            if (urlRef.current === url) {
              URL.revokeObjectURL(url);
              urlRef.current = null;
            }
            finish();
          };
          setSpeaking(true);
          setSupported(true);
          await audio.play();
          return;
        }
      } catch {
        /* fall through to the browser voice */
      }

      if (
        typeof window !== "undefined" &&
        "speechSynthesis" in window &&
        typeof SpeechSynthesisUtterance !== "undefined"
      ) {
        try {
          const utterance = new SpeechSynthesisUtterance(spoken);
          utterance.lang = "en-US";
          utterance.rate = 1.02;
          utterance.pitch = 1.05;
          const voices = window.speechSynthesis.getVoices();
          const english = voices.filter((voice) => voice.lang?.toLowerCase().startsWith("en"));
          const preferred =
            english.find((voice) => /google|natural|samantha|aria|daniel|zira/i.test(voice.name)) ?? english[0];
          if (preferred) utterance.voice = preferred;
          utterance.onstart = () => setSpeaking(true);
          utterance.onend = () => finish();
          utterance.onerror = () => finish();
          setSpeaking(true);
          window.speechSynthesis.speak(utterance);
          timerRef.current = setTimeout(finish, Math.min(90_000, 2_500 + spoken.length * 60));
          setSupported(true);
          return;
        } catch {
          /* no browser voice available */
        }
      }
      setSpeaking(false);
      setSupported(false);
    },
    [cancel, finish],
  );

  return { speak, cancel, speaking, supported };
}
