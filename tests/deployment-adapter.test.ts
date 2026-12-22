import assert from "node:assert/strict";
import test from "node:test";
import { coolifyNote } from "../src/lib/engine/coolify";
import { externalActionAdapter } from "../src/lib/engine/external";

const KEYS = [
  "OPENCOMPANY_DEPLOY_PROVIDER",
  "VERCEL_TOKEN",
  "VERCEL_PROJECT_ID",
  "COOLIFY_BASE_URL",
  "COOLIFY_URL",
  "COOLIFY_TOKEN",
  "COOLIFY_APP_UUID",
] as const;

/** Run with a clean, explicit deployment environment, then restore it. */
function withEnv(values: Record<string, string | undefined>, run: () => void) {
  const previous = new Map(KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    run();
  } finally {
    for (const key of KEYS) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("a fresh install has no deployment provider and says so", () => {
  withEnv({}, () => {
    const unavailable = externalActionAdapter("deployment_package");
    assert.equal(unavailable.configured, false);
    assert.equal(unavailable.id, "none");
    assert.match(unavailable.note, /No public deployment provider/i);
    assert.match(unavailable.note, /OPENCOMPANY_DEPLOY_PROVIDER=vercel/);
  });
});

test("Vercel is configured only when it is selected and has both ids", () => {
  withEnv({ OPENCOMPANY_DEPLOY_PROVIDER: "vercel", VERCEL_TOKEN: "test-token-value" }, () => {
    assert.equal(externalActionAdapter("deployment_package").configured, false);
  });
  withEnv({ OPENCOMPANY_DEPLOY_PROVIDER: "vercel", VERCEL_PROJECT_ID: "prj_test" }, () => {
    assert.equal(externalActionAdapter("deployment_package").configured, false);
  });
  withEnv(
    { OPENCOMPANY_DEPLOY_PROVIDER: "vercel", VERCEL_TOKEN: "test-token-value", VERCEL_PROJECT_ID: "prj_test" },
    () => {
      const configured = externalActionAdapter("deployment_package");
      assert.equal(configured.configured, true);
      assert.equal(configured.id, "vercel");
      assert.doesNotMatch(configured.note, /test-token-value/);
    },
  );
});

test("an unsupported deployment provider fails closed", () => {
  withEnv({ OPENCOMPANY_DEPLOY_PROVIDER: "unknown-host" }, () => {
    const adapter = externalActionAdapter("deployment_package");
    assert.equal(adapter.configured, false);
    assert.match(adapter.note, /No adapter is installed/i);
  });
});

test("Coolify asks for its application uuid before it claims to be configured", () => {
  withEnv(
    {
      OPENCOMPANY_DEPLOY_PROVIDER: "coolify",
      COOLIFY_BASE_URL: "http://192.0.2.10:8000",
      COOLIFY_TOKEN: "test-token-value",
    },
    () => {
      const adapter = externalActionAdapter("deployment_package");
      assert.equal(adapter.id, "coolify");
      assert.equal(adapter.configured, false);
      assert.match(adapter.note, /COOLIFY_APP_UUID/);
      assert.doesNotMatch(adapter.note, /test-token-value/);
    },
  );
});

test("a configured Coolify publishes approved deliverables as public read-only links", () => {
  withEnv(
    {
      OPENCOMPANY_DEPLOY_PROVIDER: "coolify",
      COOLIFY_BASE_URL: "http://192.0.2.10:8000/",
      COOLIFY_TOKEN: "test-token-value",
      COOLIFY_APP_UUID: "app_uuid_test",
    },
    () => {
      const adapter = externalActionAdapter("deployment_package");
      assert.equal(adapter.id, "coolify");
      assert.equal(adapter.configured, true);
      assert.match(adapter.note, /read-only public link/i);
      // The trailing slash was stripped, so the note names the host cleanly.
      assert.match(coolifyNote(), /8000 owns application app_uuid_test/);
    },
  );
});

test("email actions use the SMTP relay when it is configured", () => {
  const keys = ["SMTP_HOST", "SMTP_PORT", "SMTP_FROM", "SMTP_USER"] as const;
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    const missing = externalActionAdapter("external_communication");
    assert.equal(missing.configured, false);
    assert.match(missing.note, /No email provider/i);

    process.env.SMTP_HOST = "mail.example.test";
    process.env.SMTP_PORT = "587";
    process.env.SMTP_FROM = "openco@example.test";
    const configured = externalActionAdapter("email");
    assert.equal(configured.configured, true);
    assert.equal(configured.id, "email");
    assert.match(configured.note, /mail\.example\.test/);
  } finally {
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
