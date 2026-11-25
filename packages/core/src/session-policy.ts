/**
 * Session lifetime policy (gate 40). Kept in core so the two deadlines are a
 * rule that can be tested without a request, a database or NextAuth.
 *
 * - **Idle**: a session that has not been used for 30 minutes ends. This is the
 *   bound that stops a cookie left in a shared browser from living all day.
 * - **Absolute**: a session ends eight hours after it was created no matter how
 *   busy it was, so a token cannot be renewed forever. Eight hours matches the
 *   JWT lifetime Auth.js is configured with, which keeps the two answers equal.
 *
 * A session's `lastSeenAt` is only rewritten once a minute: a write on every
 * request would make every page load a mutation.
 */
export const SESSION_IDLE_TIMEOUT_MINUTES = 30;
export const SESSION_ABSOLUTE_TIMEOUT_HOURS = 8;
export const SESSION_TOUCH_INTERVAL_SECONDS = 60;

/**
 * How long a spent session row survives its absolute deadline (gate 43).
 *
 * Past `expiresAt` the row cannot authenticate anything — every read checks that
 * deadline — so what remains is history: useful for a short while when something
 * looks wrong, worthless afterwards. `pruneSessions` deletes on this boundary and
 * the worker's cron tick calls it, otherwise the table only ever grows: one row
 * per sign-in, forever.
 *
 * A month is chosen to be comfortably longer than the dead rows could ever matter,
 * and far longer than the eight-hour session itself so nothing is deleted while it
 * could still be resumed.
 */
export const SESSION_RETENTION_DAYS = 30;

export type SessionState = "ACTIVE" | "IDLE_EXPIRED" | "ABSOLUTE_EXPIRED" | "REVOKED";

/**
 * Why this session may not be used, or `ACTIVE`. Revocation wins over the
 * deadlines so the owner's kill is what the device list reports.
 */
export function sessionState(input: {
  now: Date;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  revokedAt?: Date | null;
}): SessionState {
  if (input.revokedAt) return "REVOKED";
  if (input.now.getTime() >= input.expiresAt.getTime()) return "ABSOLUTE_EXPIRED";
  const idleMs = SESSION_IDLE_TIMEOUT_MINUTES * 60_000;
  if (input.now.getTime() - input.lastSeenAt.getTime() >= idleMs) return "IDLE_EXPIRED";
  return "ACTIVE";
}

/** The absolute deadline stamped on a session when it is created. */
export function sessionExpiryFrom(createdAt: Date): Date {
  return new Date(createdAt.getTime() + SESSION_ABSOLUTE_TIMEOUT_HOURS * 60 * 60_000);
}

/** Whether a read should also move `lastSeenAt` forward (at most once a minute). */
export function shouldTouchSession(lastSeenAt: Date, now: Date): boolean {
  return now.getTime() - lastSeenAt.getTime() >= SESSION_TOUCH_INTERVAL_SECONDS * 1000;
}
