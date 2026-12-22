/**
 * Shared argument parsing for the temporary session command, so the guards live
 * in one place and can be tested without touching the database.
 */

export const DEFAULT_TTL_MINUTES = 15;
export const MAX_TTL_MINUTES = 60;

export function argument(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  return argv[index + 1];
}

export function flag(argv: string[], name: string): boolean {
  return argv.includes(name);
}

export const BREAK_GLASS_FLAG = "--break-glass";

/**
 * This command writes straight to the database and bypasses sign-in, so it runs
 * only when the caller names the risk on purpose. A missing flag is a refusal,
 * not a default.
 */
export function assertBreakGlass(argv: string[] = process.argv.slice(2)): void {
  if (!flag(argv, BREAK_GLASS_FLAG)) {
    throw new Error(
      `Refusing to run without ${BREAK_GLASS_FLAG}. This command bypasses sign-in and writes the database directly. Add ${BREAK_GLASS_FLAG} to confirm.`,
    );
  }
}

/** The session lifetime in whole minutes, bounded so a typo cannot leave a long cookie. */
export function ttlMinutesFromArgs(argv: string[] = process.argv.slice(2)): number {
  const raw = argument(argv, "--ttl-minutes") ?? process.env.OPENCO_SESSION_TTL_MINUTES ?? String(DEFAULT_TTL_MINUTES);
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_TTL_MINUTES) {
    throw new Error(`--ttl-minutes must be a whole number between 1 and ${MAX_TTL_MINUTES}.`);
  }
  return parsed;
}
