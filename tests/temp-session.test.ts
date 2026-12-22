import "./helpers";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeDb, getDb, sha256 } from "../src/lib/db";
import { resolveSessionToken } from "../src/lib/auth";
import { getOwner } from "../src/lib/domain/repo";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";
import {
  assertBreakGlass,
  BREAK_GLASS_FLAG,
  ttlMinutesFromArgs,
  DEFAULT_TTL_MINUTES,
  MAX_TTL_MINUTES,
} from "../scripts/temp-session-lib";

/**
 * The temporary session command is a break-glass path: it writes a session row
 * directly and bypasses single sign-on. These checks run the real command
 * against an isolated database and pin its safety rules: it refuses to run
 * without --break-glass (before opening any database), and it stores only the
 * token's SHA-256.
 */

const companyId = seedCompany();
const owner = getOwner(companyId);
const tsxCli = path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
const script = path.join(process.cwd(), "scripts", "temp-session.ts");

function runScript(args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [tsxCli, script, ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, OPENCO_MEMBER_EMAIL: owner.email, ...env },
  });
}

test.after(() => {
  closeDb();
  cleanup();
});

test("the command refuses to run without the explicit break-glass flag", () => {
  for (const argv of [[], ["--ttl-minutes", "15"], ["--delete", "sess_tmp_x"], ["--break-glass=false"]]) {
    assert.throws(
      () => assertBreakGlass(argv),
      new RegExp(BREAK_GLASS_FLAG),
      `argv ${JSON.stringify(argv)} must be refused`,
    );
  }
  for (const argv of [
    [BREAK_GLASS_FLAG],
    [BREAK_GLASS_FLAG, "--ttl-minutes", "15"],
    [BREAK_GLASS_FLAG, "--delete", "sess_tmp_x"],
  ]) {
    assert.doesNotThrow(() => assertBreakGlass(argv), `argv ${JSON.stringify(argv)} must be accepted`);
  }

  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencompany-temp-session-"));
  try {
    const dbPath = path.join(emptyDir, "never-created.db");
    for (const args of [["--ttl-minutes", "15"], ["--delete", "sess_tmp_x"]]) {
      const result = runScript(args, { OPENCOMPANY_DB: dbPath, OPENCOMPANY_DATA_DIR: emptyDir });
      assert.equal(result.status, 1, `args ${JSON.stringify(args)} must exit 1`);
      assert.match(result.stderr, /Refusing to run without --break-glass/);
      assert.equal(fs.existsSync(dbPath), false, "the refusal happens before the database is opened");
    }
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("the real command mints a hashed session and only deletes it with the flag", () => {
  const before = Date.now();
  const mint = runScript([BREAK_GLASS_FLAG, "--ttl-minutes", "5"]);
  assert.equal(mint.status, 0, mint.stderr);

  const lines = mint.stdout.trim().split(/\r?\n/);
  const header = lines[0].match(/^Session (sess_tmp_\S+) for .* in .+, expires (.+)\.$/);
  assert.ok(header, `unexpected header: ${lines[0]}`);
  const [, sessionId, expiresAt] = header;
  const tokenIndex = lines.findIndex((line) => line.startsWith("Token (show once"));
  assert.ok(tokenIndex >= 0, "the command names the token line");
  const token = lines[tokenIndex + 1];
  assert.match(token, /^[A-Za-z0-9_-]{43}$/, "the token is 32 random bytes in base64url");

  const ttlMs = Date.parse(expiresAt) - before;
  assert.ok(
    ttlMs >= 5 * 60 * 1000 && ttlMs < 5 * 60 * 1000 + 30_000,
    `the session lifetime is about 5 minutes (got ${ttlMs}ms)`,
  );
  assert.match(
    mint.stdout,
    new RegExp(`Delete early: npm run auth:temp-session -- --break-glass --delete ${sessionId}`),
  );

  const row = getDb()
    .prepare("SELECT human_member_id, token_hash, expires_at FROM auth_sessions WHERE id = ?")
    .get(sessionId) as { human_member_id: string; token_hash: string; expires_at: string } | undefined;
  assert.ok(row, "the session row exists");
  assert.equal(row.human_member_id, owner.id);
  assert.equal(row.token_hash, sha256(token), "the database stores the token's SHA-256");
  assert.notEqual(row.token_hash, token, "the raw token is not stored");
  assert.equal(row.expires_at, expiresAt);
  assert.equal(resolveSessionToken(token)?.memberId, owner.id, "the printed token signs in like a normal session");

  const refusedDelete = runScript(["--delete", sessionId]);
  assert.equal(refusedDelete.status, 1);
  assert.match(refusedDelete.stderr, /Refusing to run without --break-glass/);
  assert.ok(
    getDb().prepare("SELECT 1 FROM auth_sessions WHERE id = ?").get(sessionId),
    "a delete without the flag leaves the row",
  );

  const deleted = runScript([BREAK_GLASS_FLAG, "--delete", sessionId]);
  assert.equal(deleted.status, 0, deleted.stderr);
  assert.match(deleted.stdout, new RegExp(`session ${sessionId} deleted`));
  assert.equal(
    getDb().prepare("SELECT 1 FROM auth_sessions WHERE id = ?").get(sessionId),
    undefined,
    "the row is gone",
  );
  assert.equal(resolveSessionToken(token), null, "the token stops resolving");
});

test("the TTL bounds are enforced as whole minutes", () => {
  for (const raw of ["1", "15", "60"]) {
    assert.equal(ttlMinutesFromArgs(["--ttl-minutes", raw]), Number(raw));
  }
  for (const raw of ["0", "61", "-5", "2.5", "abc"]) {
    assert.throws(
      () => ttlMinutesFromArgs(["--ttl-minutes", raw]),
      new RegExp(`whole number between 1 and ${MAX_TTL_MINUTES}`),
    );
  }
  assert.equal(ttlMinutesFromArgs([]), DEFAULT_TTL_MINUTES, "the default TTL is 15 minutes");
});

test("the TTL falls back to the environment value", () => {
  const previous = process.env.OPENCO_SESSION_TTL_MINUTES;
  process.env.OPENCO_SESSION_TTL_MINUTES = "30";
  try {
    assert.equal(ttlMinutesFromArgs([]), 30);
  } finally {
    if (previous === undefined) delete process.env.OPENCO_SESSION_TTL_MINUTES;
    else process.env.OPENCO_SESSION_TTL_MINUTES = previous;
  }
});
