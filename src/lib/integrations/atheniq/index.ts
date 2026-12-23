import { getConfig } from "@/lib/config";
import { ATHENIQ_ACTIONS, AthenIQClient, type AthenIQSnapshot } from "./client";

export {
  ATHENIQ_ACTIONS,
  AthenIQClient,
  AthenIQError,
  normalizeAthenIQBaseUrl,
} from "./client";
export type { AthenIQAction, AthenIQOptions, AthenIQSnapshot } from "./client";
export { isAtheniqTask } from "./task";

/** True when the bridge URL and bearer token are both present. */
export function atheniqConfigured(): boolean {
  const config = getConfig().integrations.atheniq;
  return Boolean(config.baseUrl && config.token);
}

/** Redacted readiness, safe for status screens. No token is returned. */
export function atheniqStatus() {
  const config = getConfig().integrations.atheniq;
  return {
    configured: atheniqConfigured(),
    baseUrl: config.baseUrl,
    authenticated: Boolean(config.token),
    staffEnabled: config.staffEnabled,
    actions: [...ATHENIQ_ACTIONS],
  };
}

export function atheniqClient(overrides: Partial<{ baseUrl: string; token: string; timeoutMs: number; fetchImpl: (input: string, init?: RequestInit) => Promise<Response> }> = {}) {
  const config = getConfig().integrations.atheniq;
  return new AthenIQClient({
    baseUrl: overrides.baseUrl ?? config.baseUrl,
    token: overrides.token ?? config.token,
    timeoutMs: overrides.timeoutMs ?? config.timeoutMs,
    fetchImpl: overrides.fetchImpl,
  });
}

export async function atheniqSnapshot(): Promise<AthenIQSnapshot> {
  return atheniqClient().status();
}

export async function atheniqAct(action: string, payload: Record<string, unknown> = {}) {
  return atheniqClient().act(action, payload);
}
