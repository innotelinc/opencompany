/**
 * Spending limits for AI employees.
 *
 * A new employee starts with 100,000 cents ($1,000) per action. The owner can
 * edit the limit at any time from the roster or the API. The yearly company
 * budget remains a planning figure: it records spend and never gates work.
 */
export const DEFAULT_EMPLOYEE_SPEND_LIMIT_CENTS = 100_000;
export const MAX_EMPLOYEE_SPEND_LIMIT_CENTS = 100_000_000;

export function clampSpendLimitCents(
  value: unknown,
  fallback = DEFAULT_EMPLOYEE_SPEND_LIMIT_CENTS,
): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(MAX_EMPLOYEE_SPEND_LIMIT_CENTS, Math.round(parsed)));
}

export function formatCents(cents: number): string {
  return `${(centSafe(cents) / 100).toFixed(2)} USD`;
}

function centSafe(value: number): number {
  return Number.isFinite(value) ? value : 0;
}
