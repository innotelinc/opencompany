/**
 * Keep the owner account on the Crewline identity in Crewline-only mode.
 *
 *   npm run auth:crewline
 *
 * Runs on every container start. When CREWLINE_HOST (or CREWLINE_STANDALONE=1)
 * is set, it moves the single owner member to CREWLINE_ADMIN_EMAIL (default
 * owner@crewline.local) and, when CREWLINE_ADMIN_PASSWORD is set, stores its
 * scrypt hash and signs out older sessions. Every other member keeps its
 * history but loses its password and live sessions, so only the Crewline
 * owner can sign in. The password is never printed. Without Crewline mode it
 * does nothing.
 */
import { hashPassword, revokeOtherSessions, verifyPassword } from "../src/lib/auth";
import { getConfig } from "../src/lib/config";
import { closeDb } from "../src/lib/db";
import {
  findOwner,
  getCompanyBySlug,
  getHumanMemberByEmail,
  getPasswordHash,
  listHumanMembers,
  setHumanMemberIdentity,
  setPasswordHash,
} from "../src/lib/domain/repo";

export interface CrewlineOwnerOutcome {
  applied: boolean;
  reason?: string;
  email?: string;
  movedFrom?: string;
  passwordChanged?: boolean;
  revokedSessions?: number;
  /** Other members that lost their password and live sessions. */
  lockedOut?: string[];
}

export function ensureCrewlineOwner(): CrewlineOwnerOutcome {
  const config = getConfig();
  if (!config.crewline.enabled) return { applied: false, reason: "Crewline mode is off." };

  const company = getCompanyBySlug(config.companySlug);
  if (!company) {
    return {
      applied: false,
      reason: `Company "${config.companySlug}" does not exist yet. Run npm run db:seed first.`,
    };
  }

  const email = config.crewline.adminEmail;
  let member = getHumanMemberByEmail(company.id, email);
  let movedFrom: string | undefined;
  if (!member) {
    // A previous deployment signed in with the old owner address. Move that
    // workspace owner to the Crewline identity, as the dedicated workspace does.
    const owner = findOwner(company.id);
    if (!owner) {
      return { applied: false, reason: "The company has no human member yet. Run npm run db:seed first." };
    }
    movedFrom = owner.email;
    if (!setHumanMemberIdentity(owner.id, { email, name: "Crewline workspace owner" })) {
      return { applied: false, reason: "Could not move the owner account." };
    }
    member = getHumanMemberByEmail(company.id, email);
  }
  if (!member) return { applied: false, reason: "The owner account was not found after the update." };

  // Only the Crewline owner signs in to this workspace. Any other member is
  // kept for history, but its password and live sessions are removed so an old
  // account or a shared password can no longer open the console.
  const lockedOut: string[] = [];
  for (const other of listHumanMembers(company.id)) {
    if (other.id === member.id) continue;
    const hadPassword = getPasswordHash(other.id) !== null;
    if (hadPassword) setPasswordHash(other.id, null);
    const revoked = revokeOtherSessions(other.id);
    if (hadPassword || revoked > 0) lockedOut.push(other.email);
  }

  const password = config.crewline.adminPassword;
  if (!password) {
    return {
      applied: true,
      email: member.email,
      movedFrom,
      passwordChanged: false,
      lockedOut,
      reason: "CREWLINE_ADMIN_PASSWORD is not set; the owner password was left unchanged.",
    };
  }
  // The same password on every start is a no-op, so a restart does not sign
  // the owner out. A new password replaces the hash and ends older sessions.
  if (verifyPassword(password, getPasswordHash(member.id))) {
    return { applied: true, email: member.email, movedFrom, passwordChanged: false, lockedOut };
  }
  if (!setPasswordHash(member.id, hashPassword(password))) {
    return { applied: false, reason: "Could not save the owner password." };
  }
  const revokedSessions = revokeOtherSessions(member.id);
  return { applied: true, email: member.email, movedFrom, passwordChanged: true, revokedSessions, lockedOut };
}

function main(): void {
  const outcome = ensureCrewlineOwner();
  if (!outcome.applied) {
    console.log(`[crewline-owner] skipped: ${outcome.reason ?? "not applied"}`);
  } else {
    const parts = [`owner ${outcome.email}`];
    if (outcome.movedFrom) parts.push(`moved from ${outcome.movedFrom}`);
    parts.push(
      outcome.passwordChanged
        ? `password updated${outcome.revokedSessions ? `, ${outcome.revokedSessions} session(s) revoked` : ""}`
        : "password unchanged",
    );
    if (outcome.lockedOut && outcome.lockedOut.length > 0) {
      parts.push(`${outcome.lockedOut.length} other member(s) locked out`);
    }
    console.log(`[crewline-owner] ${parts.join("; ")}`);
    if (outcome.reason) console.log(`[crewline-owner] ${outcome.reason}`);
  }
  closeDb();
}

if (process.argv[1]?.includes("crewline-owner")) {
  try {
    main();
  } catch (error) {
    console.error(`[crewline-owner] ${error instanceof Error ? error.message : String(error)}`);
    closeDb();
    process.exit(1);
  }
}
