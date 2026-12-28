import assert from "node:assert/strict";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
  buildEndSessionUrl,
  getSsoConfig,
  isAllowedIdentity,
  originFromHeaders,
  pkcePair,
  providerHostFromIssuer,
  redirectUri,
  safeNext,
  verifyIdToken,
} from "../src/lib/sso";

function b64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: "jwk" }) as JsonWebKey), kid: "test-key" };

function token(claims: Record<string, unknown>, kid = "test-key"): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const body = b64url(JSON.stringify(claims));
  const signer = createSign("sha256");
  signer.update(`${header}.${body}`);
  return `${header}.${body}.${b64url(signer.sign(privateKey))}`;
}

const valid = {
  iss: "https://auth.example/application/o/openco/",
  aud: "openco",
  exp: Math.floor(Date.now() / 1000) + 300,
  nonce: "nonce-value",
  email: "owner@openco.innotel.tech",
};

const options = { issuer: valid.iss, clientId: "openco", nonce: "nonce-value", jwks: { keys: [jwk] } };

const ssoConfig = {
  issuer: valid.iss,
  clientId: "openco",
  clientSecret: "secret",
  publicUrl: "https://openco.innotel.tech",
  allowedEmails: [],
};

const discovery = { end_session_endpoint: "https://auth.example/application/o/openco/end-session/" };

test("signing out hands the identity token back to the provider", () => {
  const url = new URL(buildEndSessionUrl(ssoConfig, discovery, "id-token") as string);
  assert.equal(url.origin + url.pathname, "https://auth.example/application/o/openco/end-session/");
  assert.equal(url.searchParams.get("id_token_hint"), "id-token");
  assert.equal(url.searchParams.get("post_logout_redirect_uri"), "https://openco.innotel.tech/signin");
});

test("the provider sign-out returns to the name the browser used", () => {
  const url = new URL(
    buildEndSessionUrl(ssoConfig, discovery, "id-token", "https://opencompany.innotel.site") as string,
  );
  assert.equal(url.searchParams.get("post_logout_redirect_uri"), "https://opencompany.innotel.site/signin");
});

test("there is no provider sign-out without a token or an endpoint", () => {
  assert.equal(buildEndSessionUrl(ssoConfig, discovery, null), null);
  assert.equal(buildEndSessionUrl(ssoConfig, {}, "id-token"), null);
});

test("password sign-in is refused whenever single sign-on is configured", async () => {
  const keys = [
    "AUTHENTIK_ISSUER_URL",
    "AUTHENTIK_CLIENT_ID",
    "AUTHENTIK_CLIENT_SECRET",
    "CREWLINE_HOST",
    "CREWLINE_STANDALONE",
    "OPENCO_PASSWORD_SIGNIN",
  ] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.AUTHENTIK_ISSUER_URL = "https://auth.innotel.us/application/o/openco/";
  process.env.AUTHENTIK_CLIENT_ID = "openco";
  process.env.AUTHENTIK_CLIENT_SECRET = "secret";
  process.env.CREWLINE_HOST = "opencompany.innotel.tech";
  delete process.env.CREWLINE_STANDALONE;
  process.env.OPENCO_PASSWORD_SIGNIN = "1";
  try {
    assert.ok(getSsoConfig(), "single sign-on is active in Crewline mode too");
    const { POST } = await import("../src/app/api/auth/signin/route");
    const response = await POST(
      new Request("https://opencompany.innotel.site/api/auth/signin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "owner@openco.innotel.tech", password: "long-enough-password" }),
      }),
    );
    assert.equal(response.status, 403);
    const body = (await response.json()) as { error?: string };
    assert.match(body.error ?? "", /Authentik single sign-on/);
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("the PKCE challenge is the hash of the verifier", () => {
  const { verifier, challenge } = pkcePair();
  assert.equal(challenge, createHash("sha256").update(verifier).digest("base64url"));
  assert.notEqual(pkcePair().verifier, verifier);
});

test("only a local path is accepted as the place to land after sign-in", () => {
  assert.equal(safeNext("/projects/7"), "/projects/7");
  assert.equal(safeNext("//evil.example"), "/");
  assert.equal(safeNext("https://evil.example"), "/");
  assert.equal(safeNext(undefined), "/");
});

test("a token this application asked for verifies", async () => {
  const claims = await verifyIdToken(token(valid), options);
  assert.equal(claims.email, "owner@openco.innotel.tech");
});

test("a token for another sign-in is refused", async () => {
  await assert.rejects(() => verifyIdToken(token({ ...valid, nonce: "other" }), options), /does not belong/);
});

test("a token for another application is refused", async () => {
  await assert.rejects(() => verifyIdToken(token({ ...valid, aud: "someone-else" }), options), /another application/);
});

test("an expired token is refused", async () => {
  await assert.rejects(
    () => verifyIdToken(token({ ...valid, exp: Math.floor(Date.now() / 1000) - 600 }), options),
    /expired/,
  );
});

test("a token from another issuer is refused", async () => {
  await assert.rejects(
    () => verifyIdToken(token({ ...valid, iss: "https://auth.example/application/o/other/" }), options),
    /another issuer/,
  );
});

test("a tampered token fails its signature", async () => {
  const [header, , signature] = token(valid).split(".");
  const forged = b64url(JSON.stringify({ ...valid, email: "attacker@example.com" }));
  await assert.rejects(
    () => verifyIdToken(`${header}.${forged}.${signature}`, options),
    /signature does not verify/,
  );
});

test("an unsigned token is refused outright", async () => {
  const none = b64url(JSON.stringify({ alg: "none", typ: "JWT" }));
  const body = b64url(JSON.stringify(valid));
  await assert.rejects(() => verifyIdToken(`${none}.${body}.`, options), /unsupported signature/);
});

test("the sign-in returns to the hostname the browser used", () => {
  assert.equal(
    originFromHeaders(new Headers({ host: "opencompany.innotel.site", "x-forwarded-proto": "https" })),
    "https://opencompany.innotel.site",
  );
  assert.equal(originFromHeaders(new Headers({ host: "openco.innotel.tech:8443" })), "https://openco.innotel.tech:8443");
});

test("a proxy that rewrites the forwarded proto to http cannot downgrade a public origin", () => {
  const headers = new Headers({
    host: "192.168.1.52:3001",
    "x-forwarded-host": "opencompany.innotel.site",
    "x-forwarded-proto": "http",
  });
  assert.equal(originFromHeaders(headers), "https://opencompany.innotel.site");
});

test("the forwarded name wins over the internal one behind a proxy", () => {
  const headers = new Headers({
    host: "192.168.1.52:3001",
    "x-forwarded-host": "openco.innotel.tech",
    "x-forwarded-proto": "https",
  });
  assert.equal(originFromHeaders(headers), "https://openco.innotel.tech");
});

test("a loopback, private or service name is not a public origin", () => {
  const hosts = ["localhost:3000", "127.0.0.1:3000", "192.168.1.52:3001", "10.0.4.9", "172.20.0.2", "opencompany:3000"];
  for (const host of hosts) assert.equal(originFromHeaders(new Headers({ host })), null, host);
});

test("single sign-on defaults to Authentik at auth.innotel.us and the OpenCompany address", () => {
  const keys = [
    "AUTHENTIK_ISSUER_URL",
    "AUTHENTIK_CLIENT_ID",
    "AUTHENTIK_CLIENT_SECRET",
    "OPENCO_PUBLIC_URL",
    "OPENCO_SSO_ALLOWED_EMAILS",
    "OPENCOMPANY_OWNER_EMAIL",
  ] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.AUTHENTIK_ISSUER_URL = "https://auth.innotel.us/application/o/openco/";
  process.env.AUTHENTIK_CLIENT_ID = "openco";
  process.env.AUTHENTIK_CLIENT_SECRET = "secret";
  delete process.env.OPENCO_PUBLIC_URL;
  delete process.env.OPENCO_SSO_ALLOWED_EMAILS;
  process.env.OPENCOMPANY_OWNER_EMAIL = "owner@openco.innotel.tech";
  try {
    const config = getSsoConfig()!;
    assert.equal(config.issuer, "https://auth.innotel.us/application/o/openco/");
    assert.equal(config.publicUrl, "https://opencompany.innotel.site");
    assert.equal(providerHostFromIssuer(config.issuer), "auth.innotel.us");
    assert.ok(config.allowedEmails.includes("owner@openco.innotel.tech"));
    assert.ok(config.allowedEmails.includes("admin@innotel.us"));
    assert.ok(config.allowedEmails.includes("dhunter@innotel.us"));
    assert.equal(isAllowedIdentity(config, "someone@else.test"), false);
    assert.equal(isAllowedIdentity({ ...config, allowedEmails: ["*"] }, "anyone@innotel.us"), true);
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("the callback address follows the request, falling back to the configuration", () => {
  const config = {
    issuer: "https://auth.example/application/o/openco/",
    clientId: "openco",
    clientSecret: "secret",
    publicUrl: "https://openco.innotel.tech",
    allowedEmails: ["owner@example.com"],
  };
  assert.equal(redirectUri(config), "https://openco.innotel.tech/api/auth/sso/callback");
  assert.equal(redirectUri(config, null), "https://openco.innotel.tech/api/auth/sso/callback");
  assert.equal(
    redirectUri(config, "https://opencompany.innotel.site/"),
    "https://opencompany.innotel.site/api/auth/sso/callback",
  );
});
