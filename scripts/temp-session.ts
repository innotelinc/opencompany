/**
 * Create one short-lived session for a human member, for testing when sign-in
 * through the identity provider is closed. This is a break-glass path: it works
 * even when single sign-on is configured, so it must not become routine.
 *
 *   OPENCO_MEMBER_EMAIL=dhunter@innotel.us npm run auth:temp-session -- --break-glass
 *   npm run auth:temp-session -- --break-glass --ttl-minutes 15
 *   npm run auth:temp-session -- --break-glass --delete sess_tmp_...
 *
 * Without --break-glass the command refuses to run, so it only mints a session
 * when the caller asks for one by name.
 *
 * Prints a raw session token, which you copy at once. The database keeps only its SHA-256, exactly
 * like a normal sign-in. The session expires on its own after the TTL; delete it
 * early with --delete when you are done.
 */
import { randomBytes } from "node:crypto";
import { closeDb, getDb, sha256 } from "../src/lib/db";
import { getConfig } from "../src/lib/config";
import { getCompanyBySlug, getHumanMemberByEmail } from "../src/lib/domain/repo";
import { SESSION_COOKIE, revokeSessionById } from "../src/lib/auth";
import { argument, assertBreakGlass, flag, ttlMinutesFromArgs } from "./temp-session-lib";

async function main(): Promise<void> {
  assertBreakGlass(process.argv);

  const company = getCompanyBySlug(getConfig().companySlug);
  if (!company) throw new Error("Company not found. Run db:seed first.");

  const email = (process.env.OPENCO_MEMBER_EMAIL ?? process.env.OPENCOMPANY_MEMBER_EMAIL ?? "").trim();
  if (!email) {
    throw new Error("Set OPENCO_MEMBER_EMAIL to the human member email, e.g. dhunter@innotel.us");
  }
  const member = getHumanMemberByEmail(company.id, email);
  if (!member) throw new Error(`No human member with email ${email} in ${company.slug}.`);

  if (flag(process.argv, "--delete")) {
    const id = argument(process.argv, "--delete");
    if (!id) throw new Error("--delete needs a session id.");
    const removed = revokeSessionById(member.id, id);
    console.log(removed ? `session ${id} deleted` : `no open session ${id} for this person`);
    closeDb();
    return;
  }

  const minutes = ttlMinutesFromArgs();
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + minutes * 60 * 1000).toISOString();
  const id = `sess_tmp_${now.getTime().toString(36)}_${randomBytes(6).toString("hex")}`;

  getDb()
    .prepare(
      `INSERT INTO auth_sessions (id, company_id, human_member_id, token_hash, created_at, expires_at, last_seen_at, user_agent, id_token)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      company.id,
      member.id,
      sha256(token),
      now.toISOString(),
      expiresAt,
      now.toISOString(),
      `temp session ${minutes}m`,
      null,
    );

  console.log(`Session ${id} for ${member.email} in ${company.slug}, expires ${expiresAt}.`);
  console.log(`Cookie name: ${SESSION_COOKIE}`);
  console.log("Token (show once; keep it out of logs and tickets):");
  console.log(token);
  console.log(`Delete early: npm run auth:temp-session -- --break-glass --delete ${id}`);
  closeDb();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
