/**
 * Password attempt policy (M7). Kept in core so the rule is testable without a
 * request, a database or NextAuth.
 */
export const LOGIN_FAILURE_LIMIT = 5;
export const LOGIN_FAILURE_WINDOW_MINUTES = 15;
/** Attempt rows are kept for a week, so the table cannot grow without bound. */
export const LOGIN_ATTEMPT_RETENTION_DAYS = 7;

export function isLoginLocked(recentFailures: number): boolean {
  return recentFailures >= LOGIN_FAILURE_LIMIT;
}

/**
 * Step-up throttling (gate 39). A stolen session must not be able to spend the
 * account-wide failure budget: one session is throttled after three failures, so
 * the owner's own session keeps working and only the thief is refused. An
 * address gets a larger allowance, because behind one NAT several people can
 * share it.
 *
 * The session limit sits below `LOGIN_FAILURE_LIMIT`, so one session can never
 * reach the account lock on its own. The address allowance is larger on purpose:
 * one NAT can carry several accounts, so it protects the address rather than an
 * account, and the account cap is what still stops an attempt spread over many
 * sessions and addresses that no single throttle explains.
 */
export const STEP_UP_SESSION_FAILURE_LIMIT = 3;
export const STEP_UP_IP_FAILURE_LIMIT = 10;

export type StepUpThrottleScope = "SESSION" | "IP";

/** Which throttle, if any, refuses this attempt. Session is checked first. */
export function stepUpThrottleScope(input: {
  sessionFailures: number;
  ipFailures: number;
}): StepUpThrottleScope | null {
  if (input.sessionFailures >= STEP_UP_SESSION_FAILURE_LIMIT) return "SESSION";
  if (input.ipFailures >= STEP_UP_IP_FAILURE_LIMIT) return "IP";
  return null;
}
