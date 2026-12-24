import { createHash, createPublicKey, randomBytes, verify as verifySignature } from "node:crypto";
import { getConfig } from "@/lib/config";

/**
 * Sign-in through Authentik at auth.innotel.us.
 *
 * The console no longer asks for a password of its own: it sends the browser to
 * Authentik, which authenticates the person, and comes back with a signed identity
 * token. Only a token that this application asked for is accepted — the nonce and
 * PKCE verifier live in a short-lived HttpOnly cookie, so a token minted for another
 * application or another browser cannot be replayed here.
 *
 * Configured entirely from the environment; when the three Authentik values are
 * absent the console falls back to its own password form (local development).
 */
const DISCOVERY_TTL_MS = 10 * 60 * 1000;
const CLOCK_SKEW_MS = 60 * 1000;

export const SSO_STATE_COOKIE = "oc_sso";
export const SSO_STATE_TTL_SECONDS = 10 * 60;

export interface SsoConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  publicUrl: string;
  /** Addresses allowed to open the console, lower-cased. */
  allowedEmails: string[];
}

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}

export function getSsoConfig(): SsoConfig | null {
  const config = getConfig();
  // Crewline-only mode signs in with the local owner password only; Authentik
  // is never offered, even when its variables are still present in the env.
  if (config.crewline.enabled) return null;

  const issuer = process.env.AUTHENTIK_ISSUER_URL?.trim();
  const clientId = process.env.AUTHENTIK_CLIENT_ID?.trim();
  const clientSecret = process.env.AUTHENTIK_CLIENT_SECRET?.trim();
  if (!issuer || !clientId || !clientSecret) return null;

  const publicUrl = config.publicUrl;
  const configuredAllowed = process.env.OPENCO_SSO_ALLOWED_EMAILS?.trim();
  const allowed = (configuredAllowed || [config.ownerEmail, ...DEFAULT_SSO_EMAILS].join(","))
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);

  return {
    issuer: `${issuer.replace(/\/+$/, "")}/`,
    clientId,
    clientSecret,
    publicUrl,
    allowedEmails: allowed.length > 0 ? allowed : [config.ownerEmail.toLowerCase()],
  };
}

/** Identities the single-owner installation accepts beyond the owner member. */
export const DEFAULT_SSO_EMAILS = ["admin@innotel.us", "dhunter@innotel.us"];

/** Hostname of the identity provider, for copy shown on the sign-in page. */
export function providerHostFromIssuer(issuer: string): string {
  try {
    return new URL(issuer).host || "auth.innotel.us";
  } catch {
    return "auth.innotel.us";
  }
}

/**
 * Does this authenticated identity belong to the owner? `*` accepts any identity
 * Authentik has already verified, for a single-owner installation whose IdP
 * account uses an address the operator does not want to list one by one.
 */
export function isAllowedIdentity(config: SsoConfig, email: string): boolean {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  return config.allowedEmails.includes("*") || config.allowedEmails.includes(normalized);
}

/**
 * The origin the browser actually used, when it is a public one.
 *
 * The console is reachable under more than one name — the deployment's own domain and
 * the public front's — and the sign-in has to come back to the name the person started
 * on. A fixed origin sends the callback (and the session cookie) to the other name,
 * so the browser arrives signed out of the site it came from. The proxy puts the name
 * the browser used in the forwarded headers; a loopback, private or bare service name
 * means there is no proxy in front of this request (local development, or a direct
 * container call), and the configured public URL is then the only sensible answer.
 */
export function originFromHeaders(headers: Headers): string | null {
  const host = (headers.get("x-forwarded-host") ?? headers.get("host") ?? "").split(",")[0]?.trim();
  if (!host) return null;
  const proto = (headers.get("x-forwarded-proto") ?? "").split(",")[0]?.trim() || "https";
  if (proto !== "https" && proto !== "http") return null;
  const hostname = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || isPrivateHostname(hostname)) return null;
  return `${proto}://${host}`;
}

function isPrivateHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) return true;
  if (hostname === "::1" || hostname === "0.0.0.0") return true;
  // A bare name with no dot is a container or service name, never a public domain.
  if (!hostname.includes(".") && !hostname.includes(":")) return true;
  if (/^127\./.test(hostname)) return true;
  if (/^10\./.test(hostname)) return true;
  if (/^192\.168\./.test(hostname)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(hostname)) return true;
  if (/^169\.254\./.test(hostname)) return true;
  return false;
}

/** Where the identity provider sends the browser back: this origin, or the configured one. */
export function redirectUri(config: SsoConfig, origin?: string | null): string {
  const base = (origin?.trim() || config.publicUrl).replace(/\/+$/, "");
  return `${base}/api/auth/sso/callback`;
}

let discoveryCache: { key: string; at: number; value: Discovery } | null = null;

export async function discover(config: SsoConfig): Promise<Discovery> {
  if (discoveryCache && discoveryCache.key === config.issuer && Date.now() - discoveryCache.at < DISCOVERY_TTL_MS) {
    return discoveryCache.value;
  }
  const response = await fetch(`${config.issuer}.well-known/openid-configuration`, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`The identity provider could not be reached (${response.status}).`);
  }
  const value = (await response.json()) as Discovery;
  discoveryCache = { key: config.issuer, at: Date.now(), value };
  return value;
}

let jwksCache: { key: string; at: number; value: { keys: JsonWebKey[] } } | null = null;

export async function loadJwks(uri: string): Promise<{ keys: JsonWebKey[] }> {
  if (jwksCache && jwksCache.key === uri && Date.now() - jwksCache.at < DISCOVERY_TTL_MS) return jwksCache.value;
  const response = await fetch(uri, { cache: "no-store" });
  if (!response.ok) throw new Error(`The identity provider's keys could not be read (${response.status}).`);
  const value = (await response.json()) as { keys: JsonWebKey[] };
  jwksCache = { key: uri, at: Date.now(), value };
  return value;
}

/** A PKCE pair: the browser keeps the verifier, the provider sees only its hash. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export interface SsoState {
  state: string;
  nonce: string;
  verifier: string;
  next: string;
}

export function newState(next: string | null | undefined): SsoState {
  return {
    state: randomBytes(16).toString("base64url"),
    nonce: randomBytes(16).toString("base64url"),
    verifier: pkcePair().verifier,
    next: safeNext(next),
  };
}

/** Only a path on this application is a safe place to land after sign-in. */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith("/") || next.startsWith("//")) return "/";
  return next;
}

export function encodeState(state: SsoState): string {
  return Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
}

export function decodeState(value: string | undefined): SsoState | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as SsoState;
    if (!parsed.state || !parsed.nonce || !parsed.verifier) return null;
    return { ...parsed, next: safeNext(parsed.next) };
  } catch {
    return null;
  }
}

export function authorizeUrl(
  config: SsoConfig,
  discovery: Discovery,
  state: SsoState,
  origin?: string | null,
): string {
  const challenge = createHash("sha256").update(state.verifier).digest("base64url");
  const url = new URL(discovery.authorization_endpoint);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri(config, origin));
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state.state);
  url.searchParams.set("nonce", state.nonce);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export interface VerifiedClaims {
  iss: string;
  aud: string | string[];
  exp: number;
  email?: string;
  email_verified?: boolean;
  name?: string;
  preferred_username?: string;
  nonce?: string;
}

/**
 * Check a token the provider signed: its signature against the published keys, and
 * that it was issued by this provider, for this application, still valid, and in
 * answer to this very sign-in.
 */
export async function verifyIdToken(
  idToken: string,
  options: { issuer: string; clientId: string; nonce: string; jwks: { keys: JsonWebKey[] } },
): Promise<VerifiedClaims> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("The identity token is malformed.");

  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as { alg?: string; kid?: string };
  if (header.alg !== "RS256") throw new Error("The identity token uses an unsupported signature.");

  const jwk =
    options.jwks.keys.find((candidate) => (candidate as { kid?: string }).kid === header.kid) ?? options.jwks.keys[0];
  if (!jwk) throw new Error("The identity token's signing key is not published.");

  const key = createPublicKey({ key: jwk as unknown as import("node:crypto").JsonWebKey, format: "jwk" });
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
  if (!verifySignature("sha256", signed, key, Buffer.from(parts[2], "base64url"))) {
    throw new Error("The identity token's signature does not verify.");
  }

  const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as VerifiedClaims;

  if (claims.iss !== options.issuer) throw new Error("The identity token came from another issuer.");
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audience.includes(options.clientId)) throw new Error("The identity token was issued for another application.");
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= Date.now() - CLOCK_SKEW_MS) {
    throw new Error("The identity token has expired.");
  }
  if (claims.nonce !== options.nonce) throw new Error("The identity token does not belong to this sign-in.");

  return claims;
}

/**
 * Where signing out has to go. The provider is given the identity token it issued for
 * this browser, so it ends that session as well — clearing only the console's cookie
 * would leave Authentik signed in and skip the password on the next visit.
 */
export function buildEndSessionUrl(
  config: SsoConfig,
  discovery: Pick<Discovery, "end_session_endpoint">,
  idToken: string | null,
  origin?: string | null,
): string | null {
  if (!idToken || !discovery.end_session_endpoint) return null;
  const base = (origin?.trim() || config.publicUrl).replace(/\/+$/, "");
  const url = new URL(discovery.end_session_endpoint);
  url.searchParams.set("id_token_hint", idToken);
  url.searchParams.set("post_logout_redirect_uri", `${base}/signin`);
  return url.toString();
}

/** The same, resolving the endpoint first; an unreachable provider never blocks sign-out. */
export async function endSessionUrl(
  config: SsoConfig | null,
  idToken: string | null,
  origin?: string | null,
): Promise<string | null> {
  if (!config || !idToken) return null;
  try {
    return buildEndSessionUrl(config, await discover(config), idToken, origin);
  } catch (error) {
    // The local session is already gone; at worst the person finishes signing out at
    // Authentik itself, so this is a log line rather than a failed sign-out.
    console.warn("[opencompany:sso] could not build the sign-out url", error);
    return null;
  }
}

/**
 * Break-glass. While single sign-on is configured the console's own password is closed;
 * an operator reopens it deliberately — `OPENCO_PASSWORD_SIGNIN=1` — for an outage, and
 * closes it again afterwards. See docs/OPERATIONS.md, “When Authentik is unavailable”.
 */
export function passwordSigninAllowed(): boolean {
  return process.env.OPENCO_PASSWORD_SIGNIN === "1";
}

/** Exchange the one-time code for tokens, authenticating as this application. */
export async function exchangeCode(
  config: SsoConfig,
  discovery: Discovery,
  code: string,
  verifier: string,
  origin?: string | null,
): Promise<{ id_token?: string; access_token?: string }> {
  const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`, "utf8").toString("base64");
  const response = await fetch(discovery.token_endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${basic}`,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri(config, origin),
      code_verifier: verifier,
    }),
    cache: "no-store",
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`The identity provider refused the sign-in (${response.status}${detail ? `: ${detail.slice(0, 120)}` : ""}).`);
  }
  return (await response.json()) as { id_token?: string; access_token?: string };
}
