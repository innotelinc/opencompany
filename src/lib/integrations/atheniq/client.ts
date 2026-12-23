/**
 * Client for atheniq-mcp, the bridge that holds the AthenIQ institution admin
 * token. The bridge exposes one snapshot read (`GET /atheniq`) and an
 * allow-listed action surface (`POST /atheniq/action`); this client never talks
 * to the institution or LMS directly and never sees their tokens.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface AthenIQOptions {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export interface AthenIQSnapshot {
  ok?: boolean;
  configured?: boolean;
  at?: string;
  channels?: Record<string, string>;
  lms?: Record<string, unknown>;
  institution?: Record<string, unknown>;
  summary?: Record<string, unknown>;
  catalog?: Record<string, unknown>;
  sync?: Record<string, unknown>;
  site?: Record<string, unknown>;
  courses?: unknown[];
  applications?: unknown[];
  students?: unknown[];
  enrollments?: unknown[];
  capabilities?: Record<string, unknown>;
  error?: string;
}

/**
 * Every action atheniq-mcp accepts at POST /atheniq/action. Reads are covered by
 * the whole snapshot (`status`), so the action list holds the bridge's writes
 * and its LMS/design bridges.
 */
export const ATHENIQ_ACTIONS = [
  "site_update",
  "course_create",
  "course_update",
  "course_status",
  "course_delete",
  "course_sync",
  "application_decide",
  "student_register",
  "student_reset",
  "enrollment_complete",
  "lms_courses",
  "lms_course_create",
  "lms_course_update",
  "lms_enrol",
  "design_brief",
] as const;

export type AthenIQAction = (typeof ATHENIQ_ACTIONS)[number];

/** Accept the base URL or a pasted endpoint URL (`/mcp`, `/atheniq`, `/atheniq/action`). */
export function normalizeAthenIQBaseUrl(raw: string): string {
  return raw
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/(?:mcp|atheniq\/action|atheniq)$/i, "")
    .replace(/\/+$/, "");
}

export class AthenIQError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "AthenIQError";
    this.status = status;
  }
}

export class AthenIQClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: AthenIQOptions) {
    this.baseUrl = normalizeAthenIQBaseUrl(options.baseUrl);
    this.token = options.token?.trim() ?? "";
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? 30_000);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.baseUrl) {
      throw new AthenIQError(
        "The AthenIQ bridge is not configured. Set ATHENIQ_MCP_URL and ATHENIQ_MCP_TOKEN.",
      );
    }
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["content-type"] = "application/json";

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new AthenIQError(`Could not reach the AthenIQ bridge at ${this.baseUrl}: ${detail}`);
    }

    const text = await response.text().catch(() => "");
    let data: Record<string, unknown> = {};
    if (text) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        // The status below carries the useful failure; keep the raw text out of logs.
      }
    }
    if (!response.ok) {
      const message =
        typeof data.error === "string" && data.error.trim()
          ? data.error
          : `The AthenIQ bridge answered HTTP ${response.status} for ${method} ${path}.`;
      throw new AthenIQError(message.slice(0, 500), response.status);
    }
    // GET /atheniq reports an upstream failure as HTTP 200 with ok:false, and
    // an unconfigured bridge as ok:true with configured:false. Neither is a
    // live institute snapshot, so both must fail.
    if (data.ok === false || data.configured === false) {
      const message =
        typeof data.error === "string" && data.error.trim()
          ? data.error
          : data.ok === false
            ? "The AthenIQ bridge reported an error."
            : "The AthenIQ bridge is not configured. Set ATHENIQ_ADMIN_URL and its admin token on atheniq-mcp.";
      throw new AthenIQError(message.slice(0, 500), response.status);
    }
    return data as T;
  }

  health(): Promise<Record<string, unknown>> {
    return this.request("GET", "/health");
  }

  /** The whole institute: site, catalog, sync, courses, applications, students, enrollments. */
  status(): Promise<AthenIQSnapshot> {
    return this.request("GET", "/atheniq");
  }

  /** Apply one allow-listed AthenIQ action and return the bridge receipt. */
  async act(action: string, payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const name = action.trim();
    if (!(ATHENIQ_ACTIONS as readonly string[]).includes(name)) {
      throw new AthenIQError(
        `action must be one of: ${ATHENIQ_ACTIONS.join(", ")}. Use status to read the institute.`,
      );
    }
    const fields =
      payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    return this.request("POST", "/atheniq/action", { ...fields, action: name });
  }
}
