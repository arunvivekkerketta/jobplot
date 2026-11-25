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
 * Sign-in throttling by address (gate 41). The five-failure cap protects one
 * account from brute force, but on its own it is also a weapon: anyone who knows
 * an address can spend the victim's five attempts and lock them out.
 *
 * So a failure is also counted per (account, address) pair, and that count is
 * checked and recorded before the account counter can grow. One address can put
 * at most `LOGIN_FAILURE_IP_LIMIT` failures on an account — below the five-failure
 * cap — so a single source can no longer lock an owner out. The account cap stays
 * as the last resort for an attack spread over several addresses.
 *
 * `LOGIN_FAILURE_IP_TOTAL_LIMIT` is the second, wider guard: one address trying
 * many different accounts (spraying, or guessing which addresses exist) trips it
 * regardless of which account it is aiming at. It is larger because a shared NAT
 * can legitimately carry several people, and the pair limit is what keeps an
 * account safe in that case.
 */
export const LOGIN_FAILURE_IP_LIMIT = 3;
export const LOGIN_FAILURE_IP_TOTAL_LIMIT = 10;

export type LoginThrottleScope = "IP" | "IP_TOTAL";

/** Which address limit, if any, refuses this sign-in. The pair limit is narrower. */
export function loginThrottleScope(input: {
  pairFailures: number;
  ipFailures: number;
}): LoginThrottleScope | null {
  if (input.pairFailures >= LOGIN_FAILURE_IP_LIMIT) return "IP";
  if (input.ipFailures >= LOGIN_FAILURE_IP_TOTAL_LIMIT) return "IP_TOTAL";
  return null;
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
