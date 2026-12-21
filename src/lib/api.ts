import { NextResponse } from "next/server";
import { UnauthorizedError } from "@/lib/session";

/** Request bodies are small JSON command payloads; none needs more than this. */
const MAX_JSON_BODY_BYTES = 1_000_000;

export class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body is larger than ${MAX_JSON_BODY_BYTES} bytes.`);
    this.name = "PayloadTooLargeError";
  }
}

function failAndClose(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  return reader.cancel().catch(() => undefined);
}

async function readBodyText(request: Request): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_JSON_BODY_BYTES) {
    throw new PayloadTooLargeError();
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_JSON_BODY_BYTES) {
      await failAndClose(reader);
      throw new PayloadTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function fail(message: string, status = 400) {
  return NextResponse.json({ ok: false, error: message }, { status });
}

/**
 * Read a JSON command body with a size cap. A body that is absent, malformed
 * or not a JSON object becomes an empty object, so `body.action` never throws;
 * a body over the cap raises PayloadTooLargeError, which `unexpected` answers
 * with HTTP 413.
 */
export async function readJson<T = Record<string, unknown>>(request: Request): Promise<T> {
  try {
    const text = await readBodyText(request);
    if (!text.trim()) return {} as T;
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as T)
      : ({} as T);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) throw error;
    return {} as T;
  }
}

export function unexpected(error: unknown) {
  if (error instanceof UnauthorizedError) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 401 });
  }
  if (error instanceof PayloadTooLargeError) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 413 });
  }
  const message = error instanceof Error ? error.message : String(error);
  console.error("[opencompany:api]", error);
  return NextResponse.json({ ok: false, error: message }, { status: 500 });
}

export function ok(data: Record<string, unknown> = {}) {
  return NextResponse.json({ ok: true, ...data });
}
