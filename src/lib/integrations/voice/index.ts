import { getConfig } from "@/lib/config";

/**
 * Voice output and input.
 *
 * - `deepgram` uses Deepgram Aura-2 voices, either with a direct
 *   DEEPGRAM_API_KEY or through the existing OpenAI-compatible gateway, which
 *   serves `deepgram/*` speech models. This is the realistic default voice.
 * - `telno` (also spelled `echo`) uses the Telno estate's Echo voice studio:
 *   it saves a voice, renders speech as a background "generation" and serves
 *   the finished WAV. Configure OPENCOMPANY_TELNO_API_KEY with an Echo API key
 *   and OPENCOMPANY_TTS_URL with the Echo address (default https://echo.innotel.tech).
 * - `speaches` (MIT) exposes OpenAI-compatible `/v1/audio/speech` (Kokoro and
 *   Piper voices) and `/v1/audio/transcriptions` (faster-whisper).
 * - `chatterbox` exposes the same speech shape for cloned voices.
 * - `whispercpp` is whisper.cpp's own `/inference` endpoint.
 * - `auto` prefers Deepgram when a key or the gateway is available, then Telno,
 *   then the configured local server.
 */

export type SpeechFormat = "wav" | "mp3" | "opus" | "flac";

export class VoiceNotConfigured extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceNotConfigured";
  }
}

function resolveSpeechProvider(): string {
  const config = getConfig();
  const voice = config.integrations.voice;
  if (voice.provider === "deepgram") return "deepgram";
  if (voice.provider === "telno" || voice.provider === "echo") return "telno";
  if (voice.provider === "auto") {
    if (voice.deepgram.apiKey || config.openai.apiKey) return "deepgram";
    if (voice.telno.apiKey) return "telno";
    if (voice.baseUrl) return "speaches";
    return "none";
  }
  return voice.provider;
}

const TELNO_ENGINES = new Set(["nano", "turbo", "multilingual"]);

type TelnoEngine = "nano" | "turbo" | "multilingual";

function telnoEngine(): TelnoEngine {
  const engine = getConfig().integrations.voice.telno.engine;
  return TELNO_ENGINES.has(engine) ? (engine as TelnoEngine) : "nano";
}

/** Echo voice ids are hex strings; the Speaches default is not one of them. */
function telnoVoiceIdFromConfig(): string {
  const value = getConfig().integrations.voice.telno.voiceId.trim();
  return value && value !== "af_heart" ? value : "";
}

export function voiceStatus() {
  const config = getConfig();
  const voice = config.integrations.voice;
  const provider = resolveSpeechProvider();
  const usingDeepgram = provider === "deepgram";
  const usingTelno = provider === "telno";
  const gatewayDeepgram = usingDeepgram && !voice.deepgram.apiKey && Boolean(config.openai.apiKey);
  return {
    tts: {
      provider: usingDeepgram
        ? "deepgram"
        : usingTelno
          ? "telno"
          : provider === "none"
            ? voice.provider
            : provider,
      engine: usingDeepgram
        ? gatewayDeepgram
          ? "deepgram-gateway"
          : "deepgram-direct"
        : usingTelno
          ? "telno-echo"
          : provider,
      configured: usingDeepgram
        ? Boolean(voice.deepgram.apiKey || config.openai.apiKey)
        : usingTelno
          ? Boolean(voice.telno.apiKey && voice.telno.baseUrl)
          : Boolean(voice.baseUrl),
      baseUrl: usingDeepgram
        ? voice.deepgram.apiKey
          ? voice.deepgram.baseUrl
          : config.openai.baseUrl
        : usingTelno
          ? voice.telno.baseUrl
          : voice.baseUrl,
      model: usingDeepgram
        ? voice.deepgram.model
        : usingTelno
          ? telnoEngine()
          : voice.model || defaultSpeechModel(provider),
      voice: usingDeepgram ? voice.deepgram.model : usingTelno ? telnoVoiceIdFromConfig() || "auto" : voice.voice,
    },
    stt: {
      provider: voice.sttProvider,
      configured: Boolean(voice.sttBaseUrl),
      baseUrl: voice.sttBaseUrl,
      model: voice.sttModel,
    },
  };
}

/** A base URL may already end in `/v1`; never double it. */
export function apiRoot(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

function defaultSpeechModel(provider: string): string {
  if (provider === "chatterbox") return "chatterbox-turbo";
  return "speaches-ai/Kokoro-82M-v1.0-ONNX";
}

function timeout(): number {
  return getConfig().integrations.voice.timeoutMs;
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  return AbortSignal.any([AbortSignal.timeout(timeout()), ...(signal ? [signal] : [])]);
}

async function synthesizeDeepgram(input: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; mime: string }> {
  const config = getConfig();
  const voice = config.integrations.voice;
  const model = voice.deepgram.model;

  let response: Response;
  if (voice.deepgram.apiKey) {
    // Direct Deepgram Speech API. MP3 plays in every browser.
    const url = `${voice.deepgram.baseUrl}/speak?model=${encodeURIComponent(model)}&encoding=mp3`;
    response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Token ${voice.deepgram.apiKey}`,
        "content-type": "application/json",
        accept: "audio/mpeg",
      },
      body: JSON.stringify({ text: input }),
      signal: requestSignal(signal),
    });
  } else if (config.openai.apiKey) {
    // Use the existing gateway, which serves `deepgram/*` Aura-2 voices.
    const gatewayModel = model.includes("/") ? model : `deepgram/${model}`;
    response = await fetch(`${config.openai.baseUrl}/audio/speech`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.openai.apiKey}`,
        "content-type": "application/json",
        accept: "audio/mpeg",
      },
      body: JSON.stringify({ model: gatewayModel, input, response_format: "mp3" }),
      signal: requestSignal(signal),
    });
  } else {
    throw new VoiceNotConfigured(
      "Deepgram voice is not configured. Set DEEPGRAM_API_KEY, or use the OpenAI-compatible gateway key, or set OPENCOMPANY_TTS_PROVIDER=speaches with OPENCOMPANY_TTS_URL.",
    );
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Speech synthesis failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
  }
  const header = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const mime = header.startsWith("audio/") ? header : "audio/mpeg";
  return { bytes: new Uint8Array(await response.arrayBuffer()), mime };
}

function telnoRequest(path: string, apiKey: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
  const config = getConfig().integrations.voice.telno;
  return fetch(`${config.baseUrl}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${apiKey}`,
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
    cache: "no-store",
    signal: AbortSignal.any([AbortSignal.timeout(config.timeoutMs), ...(signal ? [signal] : [])]),
  });
}

async function telnoVoiceId(apiKey: string, requested?: string, signal?: AbortSignal): Promise<string> {
  const explicit = (requested ?? "").trim();
  if (explicit && explicit !== "af_heart") return explicit;
  const configured = telnoVoiceIdFromConfig();
  if (configured) return configured;
  const response = await telnoRequest("/api/voices", apiKey, {}, signal);
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Telno Echo voice list failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
  }
  const voices = (await response.json()) as Array<{ id?: unknown }>;
  const id = voices.find((voice) => typeof voice?.id === "string" && voice.id.trim())?.id;
  if (typeof id !== "string") {
    throw new VoiceNotConfigured(
      "No voice is saved in Telno Echo. Add a voice in Echo, or set OPENCOMPANY_TTS_VOICE to an Echo voice id.",
    );
  }
  return id;
}

async function synthesizeTelno(
  input: string,
  options: { voice?: string; signal?: AbortSignal },
): Promise<{ bytes: Uint8Array; mime: string }> {
  const config = getConfig().integrations.voice.telno;
  if (!config.apiKey) {
    throw new VoiceNotConfigured(
      "Telno voice is not configured. Set OPENCOMPANY_TELNO_API_KEY to an Echo API key.",
    );
  }
  if (!config.baseUrl) {
    throw new VoiceNotConfigured(
      "Telno voice is not configured. Set OPENCOMPANY_TTS_URL to the Echo address.",
    );
  }
  const voiceId = await telnoVoiceId(config.apiKey, options.voice, options.signal);
  const created = await telnoRequest(
    "/api/generations",
    config.apiKey,
    {
      method: "POST",
      body: JSON.stringify({ voice_id: voiceId, engine: telnoEngine(), text: input }),
    },
    options.signal,
  );
  if (!created.ok) {
    const detail = await created.text().catch(() => "");
    throw new Error(`Telno Echo generation failed (${created.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
  }
  const job = (await created.json()) as { id?: unknown; status?: unknown; error?: unknown };
  if (typeof job.id !== "string" || !job.id) throw new Error("Telno Echo did not return a generation id.");

  const deadline = Date.now() + config.timeoutMs;
  let status = String(job.status ?? "queued");
  let error = job.error ? String(job.error) : "";
  while (status !== "done") {
    if (["error", "failed", "canceled", "cancelled"].includes(status)) {
      throw new Error(`Telno Echo generation ended as ${status}${error ? `: ${error.slice(0, 200)}` : ""}`);
    }
    if (Date.now() > deadline) throw new Error("Telno Echo generation did not finish in time.");
    await new Promise((resolve) => setTimeout(resolve, config.pollMs));
    const polled = await telnoRequest(
      `/api/generations/${encodeURIComponent(job.id)}`,
      config.apiKey,
      {},
      options.signal,
    );
    if (!polled.ok) {
      const detail = await polled.text().catch(() => "");
      throw new Error(`Telno Echo status check failed (${polled.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }
    const state = (await polled.json()) as { status?: unknown; error?: unknown };
    status = String(state.status ?? status);
    if (state.error) error = String(state.error);
  }

  const audio = await telnoRequest(
    `/api/generations/${encodeURIComponent(job.id)}/audio`,
    config.apiKey,
    { headers: { accept: "audio/wav" } },
    options.signal,
  );
  if (!audio.ok) {
    const detail = await audio.text().catch(() => "");
    throw new Error(`Telno Echo audio download failed (${audio.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
  }
  const header = (audio.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const mime = header.startsWith("audio/") ? header : "audio/wav";
  return { bytes: new Uint8Array(await audio.arrayBuffer()), mime };
}

export async function synthesize(
  text: string,
  options: { voice?: string; format?: SpeechFormat; signal?: AbortSignal } = {},
): Promise<{ bytes: Uint8Array; mime: string }> {
  const input = text.trim();
  if (!input) throw new Error("There is no text to speak.");
  if (input.length > 5_000) throw new Error("That reply is too long to speak in one request.");

  const config = getConfig().integrations.voice;
  const provider = resolveSpeechProvider();
  if (provider === "deepgram") return synthesizeDeepgram(input, options.signal);
  if (provider === "telno") return synthesizeTelno(input, { voice: options.voice, signal: options.signal });

  if (!config.baseUrl) {
    throw new VoiceNotConfigured(
      "Voice is not configured. Set OPENCOMPANY_TTS_PROVIDER=deepgram (gateway or DEEPGRAM_API_KEY), OPENCOMPANY_TTS_PROVIDER=telno with OPENCOMPANY_TELNO_API_KEY, or OPENCOMPANY_TTS_URL to a Speaches or Chatterbox server.",
    );
  }
  const format = options.format ?? "mp3";
  const voice = options.voice?.trim() || config.voice;
  const response = await fetch(`${apiRoot(config.baseUrl)}/audio/speech`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: `audio/${format}` },
    body: JSON.stringify({
      model: config.model || defaultSpeechModel(provider),
      input,
      voice,
      response_format: format,
    }),
    signal: requestSignal(options.signal),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Speech synthesis failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
  }
  const header = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const mime = header.startsWith("audio/") ? header : `audio/${format}`;
  return { bytes: new Uint8Array(await response.arrayBuffer()), mime };
}

export async function transcribe(
  audio: Uint8Array,
  options: { mime?: string; filename?: string; language?: string; signal?: AbortSignal } = {},
): Promise<{ text: string }> {
  const config = getConfig().integrations.voice;
  if (!config.sttBaseUrl) {
    throw new VoiceNotConfigured(
      "Speech recognition is not configured. Set OPENCOMPANY_STT_URL to a Speaches or whisper.cpp server.",
    );
  }
  if (audio.byteLength === 0) throw new Error("The recording is empty.");

  const form = new FormData();
  const mime = options.mime ?? "audio/wav";
  // Copy into a plain Uint8Array<ArrayBuffer>: the incoming view may be backed
  // by a SharedArrayBuffer, which BlobPart does not accept.
  const copy = new Uint8Array(audio.byteLength);
  copy.set(audio);
  form.append("file", new Blob([copy.buffer], { type: mime }), options.filename ?? "speech.wav");
  if (options.language) form.append("language", options.language);

  const whisper = config.sttProvider === "whispercpp";
  const url = whisper ? `${config.sttBaseUrl}/inference` : `${apiRoot(config.sttBaseUrl)}/audio/transcriptions`;
  form.append("model", config.sttModel);
  if (whisper) form.append("response_format", "json");

  const response = await fetch(url, {
    method: "POST",
    body: form,
    signal: requestSignal(options.signal),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Speech recognition failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
  }
  const body = (await response.json()) as { text?: unknown };
  return { text: typeof body.text === "string" ? body.text.trim() : "" };
}
