import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { createSession, hashPassword, resolveSessionToken, verifyPassword } from "../src/lib/auth";
import { getBrand } from "../src/lib/brand";
import { getConfig } from "../src/lib/config";
import { crewlineHostFrom, frameAncestorsHeader, parseFrameAncestors } from "../src/lib/crewline";
import { closeDb, getDb, newId, nowIso } from "../src/lib/db";
import { getHumanMemberByEmail, getOwner, getPasswordHash } from "../src/lib/domain/repo";
import { publicOrigin } from "../src/lib/origin";
import { getSsoConfig } from "../src/lib/sso";
import { proxy } from "../src/proxy";
import { seedCompany } from "../scripts/seed";
import { ensureCrewlineOwner } from "../scripts/crewline-owner";
import { cleanup } from "./helpers";

/**
 * Crewline-only mode: when CREWLINE_HOST is set the console is Crewline Company
 * OS — Crewline branding, links on the Crewline host, Crewline-only framing,
 * and an owner account kept on CREWLINE_ADMIN_EMAIL / CREWLINE_ADMIN_PASSWORD.
 * Sign-in follows Authentik SSO when its three values are set, in Crewline mode
 * too; the local owner password is used only when they are absent.
 */
const KEYS = [
  "CREWLINE_HOST",
  "CREWLINE_STANDALONE",
  "CREWLINE_FRAME_ANCESTORS",
  "CREWLINE_ADMIN_EMAIL",
  "CREWLINE_ADMIN_PASSWORD",
  "OPENCO_PUBLIC_URL",
  "AUTHENTIK_ISSUER_URL",
  "AUTHENTIK_CLIENT_ID",
  "AUTHENTIK_CLIENT_SECRET",
  "OPENCOMPANY_COMPANY_SLUG",
] as const;

type Key = (typeof KEYS)[number];

/** Set only the named variables for one test, then put every value back. */
function withEnv(values: Partial<Record<Key, string | undefined>>, run: () => void): void {
  const saved = new Map<Key, string | undefined>();
  for (const key of Object.keys(values) as Key[]) {
    saved.set(key, process.env[key]);
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const companyId = seedCompany();
const originalOwner = getOwner(companyId);

test.after(() => {
  closeDb();
  cleanup();
});

test("Crewline host and frame-ancestor values are normalised and safe", () => {
  assert.equal(crewlineHostFrom(" https://OpenCompany.innotel.tech/path "), "opencompany.innotel.tech");
  assert.equal(crewlineHostFrom("opencompany.innotel.tech"), "opencompany.innotel.tech");
  assert.equal(crewlineHostFrom(""), "");

  assert.deepEqual(
    parseFrameAncestors(
      "https://crewline.innotel.tech/, https://crewline.innotel.tech/console javascript:alert(1) " +
        "https://user:pass@evil.test https://evil.test;drop http://crewline.local",
    ),
    ["https://crewline.innotel.tech", "http://crewline.local"],
  );
  assert.deepEqual(parseFrameAncestors(""), []);
  assert.deepEqual(parseFrameAncestors(undefined), []);
  assert.equal(frameAncestorsHeader([]), null);
  assert.equal(
    frameAncestorsHeader(["https://crewline.innotel.tech"]),
    "frame-ancestors 'self' https://crewline.innotel.tech",
  );
});

test("without CREWLINE_HOST the console keeps the OPENco. brand and Authentik sign-in", () => {
  withEnv(
    {
      CREWLINE_HOST: undefined,
      CREWLINE_STANDALONE: undefined,
      CREWLINE_FRAME_ANCESTORS: undefined,
      CREWLINE_ADMIN_EMAIL: undefined,
      CREWLINE_ADMIN_PASSWORD: undefined,
      OPENCO_PUBLIC_URL: undefined,
      AUTHENTIK_ISSUER_URL: "https://auth.innotel.us/application/o/openco/",
      AUTHENTIK_CLIENT_ID: "openco",
      AUTHENTIK_CLIENT_SECRET: "secret",
    },
    () => {
      const config = getConfig();
      assert.equal(config.crewline.enabled, false);
      assert.equal(config.ownerEmail, "owner@test-studio.test");
      assert.equal(config.publicUrl, "https://opencompany.innotel.site");

      const brand = getBrand();
      assert.equal(brand.key, "openco");
      assert.equal(brand.name, "OPENco.");
      assert.equal(brand.mark, "O");
      assert.equal(brand.credit, "by Innotel Labs");
      assert.equal(brand.signInTitle, "Sign in — OPENco.");

      assert.equal(getSsoConfig()?.issuer, "https://auth.innotel.us/application/o/openco/");

      // An internal request URL never becomes a browser redirect target.
      assert.equal(publicOrigin(new Headers({ host: "localhost:3000" })), "https://opencompany.innotel.site");

      const response = proxy(new NextRequest("https://opencompany.innotel.site/signin"));
      assert.equal(response.headers.get("content-security-policy"), null);
      const login = proxy(new NextRequest("https://opencompany.innotel.site/login"));
      assert.equal(login.status, 307);
      assert.equal(new URL(login.headers.get("location") ?? "", "https://opencompany.innotel.site").pathname, "/signin");
      assert.equal(
        new URL(login.headers.get("location") ?? "", "https://opencompany.innotel.site").search,
        "",
        "/login does not send the sign-in back to the missing /login page",
      );
    },
  );
});

test("CREWLINE_HOST switches to Crewline branding and framing and keeps Authentik sign-in", () => {
  withEnv(
    {
      CREWLINE_HOST: "https://opencompany.innotel.tech/",
      CREWLINE_STANDALONE: undefined,
      CREWLINE_FRAME_ANCESTORS: "https://crewline.innotel.tech",
      CREWLINE_ADMIN_EMAIL: "owner@crewline.local",
      CREWLINE_ADMIN_PASSWORD: "secret-password-value",
      OPENCO_PUBLIC_URL: undefined,
      AUTHENTIK_ISSUER_URL: "https://auth.innotel.us/application/o/openco/",
      AUTHENTIK_CLIENT_ID: "openco",
      AUTHENTIK_CLIENT_SECRET: "secret",
    },
    () => {
      const config = getConfig();
      assert.equal(config.crewline.enabled, true);
      assert.equal(config.crewline.host, "opencompany.innotel.tech");
      assert.equal(config.crewline.origin, "https://opencompany.innotel.tech");
      assert.equal(config.ownerEmail, "owner@crewline.local");
      assert.equal(config.publicUrl, "https://opencompany.innotel.tech");
      assert.equal(config.integrations.openmaus.publicUrl, "https://opencompany.innotel.tech");

      assert.equal(
        getSsoConfig()?.issuer,
        "https://auth.innotel.us/application/o/openco/",
        "Authentik SSO stays on in Crewline mode when its variables are set",
      );

      // Sign-out and approval redirects go to the public Crewline host, not to the
      // internal request URL the proxy forwards.
      assert.equal(
        publicOrigin(new Headers({ host: "localhost:3000", "x-forwarded-proto": "https" })),
        "https://opencompany.innotel.tech",
      );
      assert.equal(
        publicOrigin(new Headers({ host: "opencompany.innotel.tech", "x-forwarded-proto": "https" })),
        "https://opencompany.innotel.tech",
      );

      const brand = getBrand();
      assert.equal(brand.key, "crewline");
      assert.equal(brand.name, "Crewline");
      assert.equal(brand.mark, "CR");
      assert.equal(brand.tagline, "Company OS");
      assert.equal(brand.signInTitle, "Sign in — Crewline");
      const visible = [brand.title, brand.description, brand.credit, brand.signInTitle].join(" ");
      assert.doesNotMatch(visible, /OPENco|Innotel|Denovo/i, "no old brand or Denovo text on the Crewline console");

      const signin = proxy(new NextRequest("https://opencompany.innotel.tech/signin"));
      assert.equal(
        signin.headers.get("content-security-policy"),
        "frame-ancestors 'self' https://crewline.innotel.tech",
      );

      const login = proxy(new NextRequest("https://opencompany.innotel.tech/login"));
      assert.equal(login.status, 307);
      assert.equal(new URL(login.headers.get("location") ?? "", "https://opencompany.innotel.tech").pathname, "/signin");

      const home = proxy(new NextRequest("https://opencompany.innotel.tech/"));
      assert.equal(home.status, 307);
      const target = new URL(home.headers.get("location") ?? "", "https://opencompany.innotel.tech");
      assert.equal(target.pathname, "/signin");
    },
  );
});

test("CREWLINE_STANDALONE=1 turns on Crewline branding even without a public host", () => {
  withEnv(
    {
      CREWLINE_HOST: undefined,
      CREWLINE_STANDALONE: "1",
      CREWLINE_ADMIN_EMAIL: undefined,
      OPENCO_PUBLIC_URL: undefined,
      AUTHENTIK_ISSUER_URL: "https://auth.innotel.us/application/o/openco/",
      AUTHENTIK_CLIENT_ID: "openco",
      AUTHENTIK_CLIENT_SECRET: "secret",
    },
    () => {
      const config = getConfig();
      assert.equal(config.crewline.enabled, true);
      assert.equal(config.crewline.host, "");
      assert.equal(config.ownerEmail, "owner@crewline.local", "default Crewline admin email");
      assert.equal(getSsoConfig()?.issuer, "https://auth.innotel.us/application/o/openco/");
      assert.equal(getBrand().key, "crewline");
    },
  );
});

test("Crewline mode keeps the local password form only when Authentik is not configured", () => {
  withEnv(
    {
      CREWLINE_HOST: "opencompany.innotel.tech",
      CREWLINE_STANDALONE: undefined,
      AUTHENTIK_ISSUER_URL: undefined,
      AUTHENTIK_CLIENT_ID: undefined,
      AUTHENTIK_CLIENT_SECRET: undefined,
    },
    () => {
      assert.equal(getConfig().crewline.enabled, true);
      assert.equal(getSsoConfig(), null);
    },
  );
});

test("the boot script moves the owner to the Crewline identity and sets the password", () => {
  withEnv(
    {
      CREWLINE_HOST: "opencompany.innotel.tech",
      CREWLINE_FRAME_ANCESTORS: "https://crewline.innotel.tech",
      CREWLINE_ADMIN_EMAIL: "owner@crewline.local",
      CREWLINE_ADMIN_PASSWORD: "Crewline!2026-test",
      OPENCO_PUBLIC_URL: undefined,
      AUTHENTIK_ISSUER_URL: undefined,
      AUTHENTIK_CLIENT_ID: undefined,
      AUTHENTIK_CLIENT_SECRET: undefined,
    },
    () => {
      // Another old owner account with a password and a live session.
      const oldMemberId = newId("hum");
      getDb()
        .prepare(
          "INSERT INTO human_members (id, company_id, name, email, role, authority, created_at, password_hash) VALUES (?,?,?,?,?,?,?,?)",
        )
        .run(
          oldMemberId,
          companyId,
          "Old owner",
          "old-owner@test-studio.test",
          "owner",
          "owner",
          nowIso(),
          hashPassword("Old-owner!2026"),
        );
      const oldSession = createSession({ companyId, memberId: oldMemberId, userAgent: "test" });

      const first = ensureCrewlineOwner();
      assert.equal(first.applied, true);
      assert.equal(first.movedFrom, originalOwner.email);
      assert.equal(first.email, "owner@crewline.local");
      assert.equal(first.passwordChanged, true);

      // Only the Crewline owner can sign in: the other member keeps its history
      // but loses its password and its live session.
      assert.deepEqual(first.lockedOut, ["old-owner@test-studio.test"]);
      assert.equal(getPasswordHash(oldMemberId), null);
      assert.equal(verifyPassword("Old-owner!2026", getPasswordHash(oldMemberId)), false);
      assert.equal(resolveSessionToken(oldSession.token), null);
      assert.ok(getHumanMemberByEmail(companyId, "old-owner@test-studio.test"));

      assert.equal(getHumanMemberByEmail(companyId, originalOwner.email), null, "the old owner email is gone");
      const owner = getHumanMemberByEmail(companyId, "owner@crewline.local");
      assert.ok(owner, "the owner member now signs in as the Crewline admin");
      assert.equal(owner.id, originalOwner.id);
      assert.equal(verifyPassword("Crewline!2026-test", getPasswordHash(owner.id)), true);

      // The same variables on the next start keep the session and the hash.
      const session = createSession({ companyId, memberId: owner.id, userAgent: "test" });
      const again = ensureCrewlineOwner();
      assert.equal(again.applied, true);
      assert.equal(again.movedFrom, undefined);
      assert.equal(again.passwordChanged, false);
      assert.ok(resolveSessionToken(session.token), "an unchanged password does not sign the owner out");

      // A new CREWLINE_ADMIN_PASSWORD replaces the hash and ends older sessions.
      process.env.CREWLINE_ADMIN_PASSWORD = "Crewline!2026-next";
      const rotated = ensureCrewlineOwner();
      assert.equal(rotated.applied, true);
      assert.equal(rotated.passwordChanged, true);
      assert.equal(rotated.revokedSessions, 1);
      assert.equal(resolveSessionToken(session.token), null);
      assert.equal(verifyPassword("Crewline!2026-next", getPasswordHash(owner.id)), true);
      assert.equal(verifyPassword("Crewline!2026-test", getPasswordHash(owner.id)), false);
    },
  );
});

test("the boot script does nothing outside Crewline mode or when the company is missing", () => {
  withEnv({ CREWLINE_HOST: undefined, CREWLINE_STANDALONE: undefined }, () => {
    const off = ensureCrewlineOwner();
    assert.equal(off.applied, false);
    assert.match(off.reason ?? "", /off/i);
  });

  withEnv(
    { CREWLINE_HOST: "opencompany.innotel.tech", OPENCOMPANY_COMPANY_SLUG: "no-such-company" },
    () => {
      const missing = ensureCrewlineOwner();
      assert.equal(missing.applied, false);
      assert.match(missing.reason ?? "", /does not exist/i);
    },
  );

  // A company with no human member yet must not crash the boot script.
  const emptyCompanyId = newId("co");
  getDb()
    .prepare("INSERT INTO companies (id, slug, name, mission, operating_principles, created_at) VALUES (?,?,?,?,?,?)")
    .run(emptyCompanyId, "empty-company", "Empty company", "", "", nowIso());
  try {
    withEnv(
      { CREWLINE_HOST: "opencompany.innotel.tech", OPENCOMPANY_COMPANY_SLUG: "empty-company" },
      () => {
        const empty = ensureCrewlineOwner();
        assert.equal(empty.applied, false);
        assert.match(empty.reason ?? "", /no human member/i);
      },
    );
  } finally {
    getDb().prepare("DELETE FROM companies WHERE id = ?").run(emptyCompanyId);
  }
});
