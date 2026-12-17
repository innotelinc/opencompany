import { getConfig } from "@/lib/config";

/**
 * Voice output and input.
 *
 * - `deepgram` uses Deepgram Aura-2 voices, either with a direct
 *   DEEPGRAM_API_KEY or through the existing OpenAI-compatible gateway, which
 *   serves `deepgram/*` speech models. This is the realistic default voice.
 * - `speaches` (MIT) exposes OpenAI-compatible `/v1/audio/speech` (Kokoro and
 *   Piper voices) and `/v1/audio/transcriptions` (faster-whisper).
 * - `chatterbox` exposes the same speech shape for cloned voices.
 * - `whispercpp` is whisper.cpp's own `/inference` endpoint.
 * - `auto` prefers Deepgram when a key or the gateway is available, then the
 *   configured local server.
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
  if (voice.provider === "auto") {
    if (voice.deepgram.apiKey || config.openai.apiKey) return "deepgram";
    if (voice.baseUrl) return "speaches";
    return "none";
  }
  return voice.provider;
}

export function voiceStatus() {
  const config = getConfig();
  const voice = config.integrations.voice;
  const provider = resolveSpeechProvider();
  const usingDeepgram = provider === "deepgram";
  const gatewayDeepgram = usingDeepgram && !voice.deepgram.apiKey && Boolean(config.openai.apiKey);
  return {
    tts: {
      provider: usingDeepgram ? "deepgram" : provider === "none" ? voice.provider : provider,
      engine: usingDeepgram ? (gatewayDeepgram ? "deepgram-gateway" : "deepgram-direct") : provider,
      configured: usingDeepgram
        ? Boolean(voice.deepgram.apiKey || config.openai.apiKey)
        : Boolean(voice.baseUrl),
      baseUrl: usingDeepgram
        ? voice.deepgram.apiKey
          ? voice.deepgram.baseUrl
          : config.openai.baseUrl
        : voice.baseUrl,
      model: usingDeepgram ? voice.deepgram.model : voice.model || defaultSpeechModel(provider),
      voice: usingDeepgram ? voice.deepgram.model : voice.voice,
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

  if (!config.baseUrl) {
    throw new VoiceNotConfigured(
      "Voice is not configured. Set OPENCOMPANY_TTS_PROVIDER=deepgram (gateway or DEEPGRAM_API_KEY) or OPENCOMPANY_TTS_URL to a Speaches or Chatterbox server.",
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
