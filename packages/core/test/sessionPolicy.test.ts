import { describe, expect, it } from "vitest";
import {
  SESSION_ABSOLUTE_TIMEOUT_HOURS,
  SESSION_IDLE_TIMEOUT_MINUTES,
  SESSION_TOUCH_INTERVAL_SECONDS,
  sessionExpiryFrom,
  sessionState,
  shouldTouchSession,
} from "../src/session-policy.js";

const created = new Date("2026-11-25T09:00:00.000Z");
const minutes = (n: number) => new Date(created.getTime() + n * 60_000);

function stateAt(now: Date, overrides: Partial<Parameters<typeof sessionState>[0]> = {}) {
  return sessionState({
    now,
    createdAt: created,
    lastSeenAt: created,
    expiresAt: sessionExpiryFrom(created),
    revokedAt: null,
    ...overrides,
  });
}

describe("gate 40: idle and absolute session timeouts", () => {
  it("keeps a session that is being used inside both windows", () => {
    expect(stateAt(minutes(1))).toBe("ACTIVE");
    expect(stateAt(minutes(SESSION_IDLE_TIMEOUT_MINUTES - 1))).toBe("ACTIVE");
    // A used session moves both its idle clock and its view of "now".
    const used = minutes(SESSION_ABSOLUTE_TIMEOUT_HOURS * 60 - 1);
    expect(stateAt(used, { lastSeenAt: new Date(used.getTime() - 5 * 60_000) })).toBe("ACTIVE");
  });

  it("ends a session that has been idle for the idle window", () => {
    expect(stateAt(minutes(SESSION_IDLE_TIMEOUT_MINUTES))).toBe("IDLE_EXPIRED");
    // Being touched recently does not save it from the absolute deadline.
    const late = created.getTime() + SESSION_ABSOLUTE_TIMEOUT_HOURS * 60 * 60_000;
    expect(
      stateAt(new Date(late + 1), { lastSeenAt: new Date(late) }),
    ).toBe("ABSOLUTE_EXPIRED");
  });

  it("ends a session at the absolute deadline however busy it was", () => {
    const deadline = sessionExpiryFrom(created);
    expect(deadline.getTime()).toBe(
      created.getTime() + SESSION_ABSOLUTE_TIMEOUT_HOURS * 60 * 60_000,
    );
    expect(
      stateAt(new Date(deadline.getTime() - 1_000), { lastSeenAt: new Date(deadline.getTime() - 1_000) }),
    ).toBe("ACTIVE");
    expect(
      stateAt(deadline, { lastSeenAt: new Date(deadline.getTime() - 1_000) }),
    ).toBe("ABSOLUTE_EXPIRED");
  });

  it("reports revocation ahead of either deadline", () => {
    const revokedAt = minutes(2);
    expect(stateAt(minutes(3), { revokedAt })).toBe("REVOKED");
    // Even an expired session reports the owner's kill, which is what the device
    // list shows for a device they removed.
    expect(stateAt(minutes(60 * 24), { revokedAt })).toBe("REVOKED");
  });

  it("moves lastSeenAt at most once a minute", () => {
    expect(shouldTouchSession(created, new Date(created.getTime() + 1_000))).toBe(false);
    expect(
      shouldTouchSession(created, new Date(created.getTime() + SESSION_TOUCH_INTERVAL_SECONDS * 1000 - 1)),
    ).toBe(false);
    expect(
      shouldTouchSession(created, new Date(created.getTime() + SESSION_TOUCH_INTERVAL_SECONDS * 1000)),
    ).toBe(true);
  });
});
