import { afterAll, describe, expect, it, vi } from "vitest";
import {
  LOGIN_FAILURE_LIMIT,
  LOGIN_FAILURE_WINDOW_MINUTES,
  STEP_UP_IP_FAILURE_LIMIT,
  STEP_UP_SESSION_FAILURE_LIMIT,
} from "@jobpilot/core";
import {
  changePassword,
  consumePasswordResetToken,
  createPasswordResetToken,
  createSession,
  listSessions,
  prisma,
  reauthenticate,
  signInWithPassword,
  verifyPassword,
} from "../src/index.js";

// These cases hit a local Postgres, which regularly takes longer than the 5s
// default on this machine.
vi.setConfig({ testTimeout: 30_000 });

const stamp = `password-${Date.now()}`;
let counter = 0;
const userIds: string[] = [];

const OLD_PASSWORD = "old-password-1234";
const NEW_PASSWORD = "new-password-5678";
const RESET_PASSWORD = "reset-password-9012";

async function makeUser(password = OLD_PASSWORD): Promise<string> {
  counter += 1;
  const email = `${stamp}-${counter}@jobpilot.test`;
  const passwordHash = await prisma.user.create({
    data: {
      email,
      passwordHash: await hashFor(password),
    },
    select: { id: true },
  });
  userIds.push(passwordHash.id);
  return passwordHash.id;
}

/** Uses the same argon2 hashing the product path uses. */
async function hashFor(password: string): Promise<string> {
  const { hashPassword } = await import("../src/index.js");
  return hashPassword(password);
}

async function emailOf(userId: string): Promise<string> {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { email: true },
  });
  return user.email;
}

/**
 * A fresh session and address per call. Both step-up throttles count across
 * accounts — the key is the cookie hash or the address, not the user — so a
 * shared literal here would let one case's failures throttle another case's.
 */
let stepUpSeq = 0;
function stepUpArgs(): { sessionKey: string; ip: string } {
  stepUpSeq += 1;
  return { sessionKey: `pw-session-${stamp}-${stepUpSeq}`, ip: `192.0.2.${stepUpSeq}` };
}

/** `change` with its own session and address, for the single-attempt cases. */
function change(input: {
  userId: string;
  currentPassword: string;
  newPassword: string;
  sessionKey?: string;
  ip?: string | null;
}) {
  return changePassword({ ...stepUpArgs(), ...input });
}

afterAll(async () => {
  await prisma.passwordResetToken.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
  // The step-up rows are keyed by session and address, not by account, so a
  // leftover row would count against the next run's budget.
  await prisma.stepUpAttempt.deleteMany({ where: { userId: { in: userIds } } });
  // Audit rows are append-only now: cleanup leaves them in place.
  await prisma.loginAttempt.deleteMany({ where: { email: { contains: stamp } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe("password change requires re-authentication", () => {
  it("refuses a wrong current password without touching the stored hash", async () => {
    const userId = await makeUser();
    const before = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { passwordHash: true, sessionVersion: true },
    });

    const result = await change({
      userId,
      currentPassword: "not-the-current-password",
      newPassword: NEW_PASSWORD,
    });
    expect(result).toEqual({ status: "WRONG_PASSWORD" });

    const after = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { passwordHash: true, sessionVersion: true },
    });
    expect(after.passwordHash).toBe(before.passwordHash);
    expect(after.sessionVersion).toBe(before.sessionVersion);
    expect(await verifyPassword(after.passwordHash, OLD_PASSWORD)).toBe(true);

    // The refusal is audited, and the audit row carries no credential material.
    const audits = await prisma.auditLog.findMany({
      where: { action: "password.change.failed", actorUserId: userId },
      select: { payload: true },
    });
    expect(audits.length).toBe(1);
    const serialized = JSON.stringify(audits[0]?.payload);
    expect(serialized).not.toContain(before.passwordHash);
    expect(serialized).not.toContain("not-the-current-password");
  });

  it("locks re-authentication after the sign-in failure limit", async () => {
    const userId = await makeUser();
    const email = await emailOf(userId);

    // One failure from each of five sessions on five addresses. No single session
    // or address throttle explains that, so the account lock is what stops it: it
    // stays the last resort for a password change too (gate 48).
    for (let attempt = 0; attempt < LOGIN_FAILURE_LIMIT; attempt += 1) {
      expect(
        await change({
          userId,
          currentPassword: "not-the-current-password",
          newPassword: NEW_PASSWORD,
        }),
      ).toEqual({ status: "WRONG_PASSWORD" });
    }

    // Even the correct password is refused now: a stolen session cannot keep
    // guessing through this endpoint while sign-in itself is locked.
    expect(
      await change({ userId, currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD }),
    ).toEqual({ status: "LOCKED" });

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { passwordHash: true, sessionVersion: true },
    });
    expect(stored.sessionVersion).toBe(0);
    expect(await verifyPassword(stored.passwordHash, OLD_PASSWORD)).toBe(true);

    // Five logged failures, and the locked attempt did not add a sixth.
    expect(await prisma.loginAttempt.count({ where: { email, ok: false } })).toBe(
      LOGIN_FAILURE_LIMIT,
    );
    // No successful change happened while locked.
    expect(
      await prisma.auditLog.count({ where: { action: "password.change", actorUserId: userId } }),
    ).toBe(0);

    // Once the window passes, the real password works again.
    await prisma.loginAttempt.updateMany({
      where: { email, ok: false },
      data: { at: new Date(Date.now() - (LOGIN_FAILURE_WINDOW_MINUTES + 1) * 60_000) },
    });
    expect(
      await change({ userId, currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD }),
    ).toMatchObject({ status: "UPDATED", sessionVersion: 1 });
  });

  it("parallel wrong attempts cannot record more than the failure limit", async () => {
    const userId = await makeUser();
    const email = await emailOf(userId);

    const { sessionKey, ip } = stepUpArgs();

    // Every attempt starts before any of them has recorded a failure, all from
    // one session on one address. The session limit is what the burst meets
    // first; the row lock makes count+verify+insert one critical section, so the
    // checked attempts cannot exceed it. Under the old account-only policy this
    // burst filled the account allowance and locked the owner out (gate 48).
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        changePassword({
          userId,
          currentPassword: "not-the-current-password",
          newPassword: NEW_PASSWORD,
          sessionKey,
          ip,
        }),
      ),
    );

    // Checked failures, throttled rest — never more checked than the limit.
    expect(results.filter((result) => result.status === "WRONG_PASSWORD")).toHaveLength(
      STEP_UP_SESSION_FAILURE_LIMIT,
    );
    const throttled = results.filter((result) => result.status === "THROTTLED");
    expect(throttled).toHaveLength(12 - STEP_UP_SESSION_FAILURE_LIMIT);
    expect(
      throttled.every((result) => result.status === "THROTTLED" && result.scope === "SESSION"),
    ).toBe(true);

    // Only the checked failures reached the account budget, which is why the
    // owner is not locked out by a stolen session's burst.
    expect(await prisma.loginAttempt.count({ where: { email, ok: false } })).toBe(
      STEP_UP_SESSION_FAILURE_LIMIT,
    );
    expect(
      await prisma.auditLog.count({
        where: { action: "password.change.failed", actorUserId: userId },
      }),
    ).toBe(STEP_UP_SESSION_FAILURE_LIMIT);
    expect(
      await prisma.auditLog.count({
        where: { action: "password.change.throttled", actorUserId: userId },
      }),
    ).toBe(12 - STEP_UP_SESSION_FAILURE_LIMIT);

    // The real password is refused from the spent session, even though the
    // account itself is fine.
    expect(
      await changePassword({
        userId,
        currentPassword: OLD_PASSWORD,
        newPassword: NEW_PASSWORD,
        sessionKey,
        ip,
      }),
    ).toEqual({
      status: "THROTTLED",
      scope: "SESSION",
      retryAfterSeconds: LOGIN_FAILURE_WINDOW_MINUTES * 60,
    });

    // Another session of the same owner still changes the password: the burst did
    // not leave an account-wide window closed.
    expect(
      await change({ userId, currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD }),
    ).toMatchObject({ status: "UPDATED", sessionVersion: 1 });
  });

  it("a stolen session cannot lock the owner out of the password change", async () => {
    const userId = await makeUser();
    const email = await emailOf(userId);
    const stolen = stepUpArgs();

    // Guessing past the session limit answers THROTTLED from then on, so five
    // wrong passwords here cost the account three failures, not five.
    for (let attempt = 0; attempt < LOGIN_FAILURE_LIMIT; attempt += 1) {
      const result = await changePassword({
        userId,
        currentPassword: "guessing",
        newPassword: NEW_PASSWORD,
        ...stolen,
      });
      expect(["WRONG_PASSWORD", "THROTTLED"]).toContain(result.status);
    }
    expect(await prisma.loginAttempt.count({ where: { email, ok: false } })).toBe(
      STEP_UP_SESSION_FAILURE_LIMIT,
    );

    // The stolen session keeps being refused before the password is checked…
    expect(
      await changePassword({
        userId,
        currentPassword: OLD_PASSWORD,
        newPassword: RESET_PASSWORD,
        ...stolen,
      }),
    ).toEqual({
      status: "THROTTLED",
      scope: "SESSION",
      retryAfterSeconds: LOGIN_FAILURE_WINDOW_MINUTES * 60,
    });

    // …and the owner, in another session, changes the password normally.
    expect(
      await change({ userId, currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD }),
    ).toMatchObject({ status: "UPDATED", sessionVersion: 1 });
  });

  it("throttles a guessing address even when every attempt uses a new session", async () => {
    const userId = await makeUser();
    const secondUserId = await makeUser();
    const bystanderId = await makeUser();
    const ip = "192.0.2.240";

    // Two accounts' worth of sessions on one address: the session throttle cannot
    // see this, and neither account alone reaches the account lock.
    const guess = async (target: string, attempt: number) =>
      (
        await changePassword({
          userId: target,
          currentPassword: "guessing",
          newPassword: NEW_PASSWORD,
          sessionKey: `pw-address-${stamp}-${attempt}`,
          ip,
        })
      ).status;

    let attempt = 0;
    for (let n = 0; n < LOGIN_FAILURE_LIMIT; n += 1) {
      attempt += 1;
      expect(await guess(userId, attempt)).toBe("WRONG_PASSWORD");
    }
    for (let n = 0; n < STEP_UP_IP_FAILURE_LIMIT - LOGIN_FAILURE_LIMIT; n += 1) {
      attempt += 1;
      expect(await guess(secondUserId, attempt)).toBe("WRONG_PASSWORD");
    }

    // The address is spent: a third account on it is refused before its password
    // is checked, and its own budget is untouched.
    expect(await guess(bystanderId, (attempt += 1))).toBe("THROTTLED");
    expect(
      await prisma.loginAttempt.count({
        where: { email: await emailOf(bystanderId), ok: false },
      }),
    ).toBe(0);
  });

  it("step-up reauthentication uses the same lockout as password change", async () => {
    const userId = await makeUser();
    const email = await emailOf(userId);

    // One failure from each of five sessions on five addresses: no single session
    // or address throttle explains this, so the account lock is what stops it
    // (gate 39 moved the narrow throttles in front of it).
    for (let attempt = 0; attempt < LOGIN_FAILURE_LIMIT; attempt += 1) {
      expect(
        await reauthenticate({
          userId,
          password: "wrong",
          sessionKey: `spread-${attempt}`,
          ip: `198.51.100.${attempt + 1}`,
        }),
      ).toEqual({ status: "WRONG_PASSWORD" });
    }
    // A valid password is refused once the account is locked.
    expect(
      await reauthenticate({
        userId,
        password: OLD_PASSWORD,
        sessionKey: "spread-ok",
        ip: "198.51.100.99",
      }),
    ).toEqual({ status: "LOCKED" });

    await prisma.loginAttempt.updateMany({
      where: { email, ok: false },
      data: { at: new Date(Date.now() - (LOGIN_FAILURE_WINDOW_MINUTES + 1) * 60_000) },
    });
    expect(
      await reauthenticate({
        userId,
        password: OLD_PASSWORD,
        sessionKey: "spread-ok",
        ip: "198.51.100.99",
      }),
    ).toEqual({ status: "OK" });
  });

  it("rehashes with argon2, revokes sessions and writes one audit row", async () => {
    const userId = await makeUser();
    const before = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { passwordHash: true, sessionVersion: true },
    });

    // Two devices were signed in when the password changed (gate 51).
    const first = await createSession({ userId, userAgent: "first-device" });
    const second = await createSession({ userId, userAgent: "second-device" });
    expect((await listSessions({ userId })).every((device) => device.state === "ACTIVE")).toBe(
      true,
    );

    const result = await change({
      userId,
      currentPassword: OLD_PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(result).toEqual({ status: "UPDATED", sessionVersion: before.sessionVersion + 1 });

    // The rows the device list reads say REVOKED: the version bump refuses the
    // tokens either way, but leaving the rows ACTIVE made the list lie.
    const devices = await listSessions({ userId, currentSessionId: first.id });
    expect(devices).toHaveLength(2);
    expect(devices.map((device) => device.state)).toEqual(["REVOKED", "REVOKED"]);
    const sessionRows = await prisma.session.findMany({
      where: { id: { in: [first.id, second.id] } },
      select: { revokedAt: true, revokedReason: true },
    });
    expect(sessionRows.every((row) => row.revokedAt !== null)).toBe(true);
    expect(sessionRows.map((row) => row.revokedReason)).toEqual([
      "password-change",
      "password-change",
    ]);

    const after = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { passwordHash: true, sessionVersion: true },
    });
    // A fresh argon2 hash, not the old value and not a reversible copy.
    expect(after.passwordHash).not.toBe(before.passwordHash);
    expect(after.passwordHash.startsWith("$argon2")).toBe(true);
    expect(after.sessionVersion).toBe(before.sessionVersion + 1);
    expect(await verifyPassword(after.passwordHash, NEW_PASSWORD)).toBe(true);
    expect(await verifyPassword(after.passwordHash, OLD_PASSWORD)).toBe(false);

    const audits = await prisma.auditLog.findMany({
      where: { action: "password.change", actorUserId: userId },
      select: { actor: true, entityType: true, entityId: true, payload: true },
    });
    expect(audits.length).toBe(1);
    expect(audits[0]).toMatchObject({ actor: "USER", entityType: "User", entityId: userId });
    const serialized = JSON.stringify(audits[0]?.payload);
    expect(serialized).toContain('"sessionsRevoked":true');
    expect(serialized).not.toContain(NEW_PASSWORD);
    expect(serialized).not.toContain(after.passwordHash);

    // The old password is no longer a valid re-authentication.
    expect(
      await change({ userId, currentPassword: OLD_PASSWORD, newPassword: RESET_PASSWORD }),
    ).toEqual({ status: "WRONG_PASSWORD" });
  });
});

describe("a refused change revokes nothing, because it is the same transaction", () => {
  it("leaves an active session active when the current password is wrong", async () => {
    const userId = await makeUser();
    const session = await createSession({ userId, userAgent: "still-here" });

    expect(
      await change({
        userId,
        currentPassword: "not-the-current-password",
        newPassword: NEW_PASSWORD,
      }),
    ).toEqual({ status: "WRONG_PASSWORD" });

    const [row] = await prisma.session.findMany({
      where: { id: session.id },
      select: { revokedAt: true, revokedReason: true },
    });
    expect(row).toEqual({ revokedAt: null, revokedReason: null });
    expect((await listSessions({ userId }))[0]?.state).toBe("ACTIVE");
  });
});

describe("a reset link is single use, expiring and stored only as a hash", () => {
  it("issues a link whose raw token is never stored", async () => {
    const userId = await makeUser();
    const email = await emailOf(userId);

    const issued = await createPasswordResetToken({ email: email.toUpperCase() });
    expect(issued).not.toBeNull();
    if (!issued) throw new Error("expected a reset token");

    const rows = await prisma.passwordResetToken.findMany({
      where: { userId },
      select: { tokenHash: true, usedAt: true, expiresAt: true },
    });
    expect(rows.length).toBe(1);
    expect(rows[0]?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]?.tokenHash).not.toBe(issued.token);
    expect(rows[0]?.usedAt).toBeNull();
    expect(rows[0]?.expiresAt.getTime()).toBeGreaterThan(Date.now());

    const rawTokenLookup = await prisma.passwordResetToken.findFirst({
      where: { tokenHash: issued.token },
    });
    expect(rawTokenLookup).toBeNull();

    const audits = await prisma.auditLog.findMany({
      where: { action: "password.reset.requested", actorUserId: userId },
      select: { payload: true },
    });
    expect(audits.length).toBe(1);
    expect(JSON.stringify(audits[0]?.payload)).not.toContain(issued.token);
  });

  it("rotates the password once, bumps the session version and audits the reset", async () => {
    const userId = await makeUser();
    const issued = await createPasswordResetToken({ email: await emailOf(userId) });
    if (!issued) throw new Error("expected a reset token");
    // A device was signed in when the reset happened (gate 51).
    const session = await createSession({ userId, userAgent: "signed-in-device" });

    const result = await consumePasswordResetToken({
      token: issued.token,
      newPassword: RESET_PASSWORD,
    });
    expect(result).toMatchObject({ status: "UPDATED", sessionVersion: 1 });

    // The reset bumps the version, which kills the session; the row has to say so
    // or the device list keeps offering a revoke for a device nobody can use.
    const [resetRow] = await prisma.session.findMany({
      where: { id: session.id },
      select: { revokedAt: true, revokedReason: true },
    });
    expect(resetRow?.revokedAt).toBeInstanceOf(Date);
    expect(resetRow?.revokedReason).toBe("password-reset");
    expect((await listSessions({ userId }))[0]?.state).toBe("REVOKED");

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { passwordHash: true, sessionVersion: true },
    });
    expect(stored.passwordHash.startsWith("$argon2")).toBe(true);
    expect(stored.sessionVersion).toBe(1);
    expect(await verifyPassword(stored.passwordHash, RESET_PASSWORD)).toBe(true);
    expect(await verifyPassword(stored.passwordHash, OLD_PASSWORD)).toBe(false);

    const tokenRow = await prisma.passwordResetToken.findUniqueOrThrow({
      where: { tokenHash: (await prisma.passwordResetToken.findFirstOrThrow({ where: { userId } })).tokenHash },
      select: { usedAt: true },
    });
    expect(tokenRow.usedAt).not.toBeNull();

    const audits = await prisma.auditLog.findMany({
      where: { action: "password.reset", actorUserId: userId },
      select: { actor: true, payload: true },
    });
    expect(audits.length).toBe(1);
    expect(audits[0]?.actor).toBe("SYSTEM");
    expect(JSON.stringify(audits[0]?.payload)).toContain('"sessionsRevoked":true');

    // A second submission of the same link changes nothing.
    const replay = await consumePasswordResetToken({
      token: issued.token,
      newPassword: "another-password-3456",
    });
    expect(replay).toEqual({ status: "INVALID_TOKEN" });
    expect(await verifyPassword(stored.passwordHash, RESET_PASSWORD)).toBe(true);
  });


  it("refuses an expired, unknown or superseded link", async () => {
    const userId = await makeUser();
    const email = await emailOf(userId);

    expect(await consumePasswordResetToken({ token: "x".repeat(43), newPassword: NEW_PASSWORD }))
      .toEqual({ status: "INVALID_TOKEN" });

    const expired = await createPasswordResetToken({ email });
    if (!expired) throw new Error("expected a reset token");
    await prisma.passwordResetToken.updateMany({
      where: { userId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    expect(
      await consumePasswordResetToken({ token: expired.token, newPassword: NEW_PASSWORD }),
    ).toEqual({ status: "INVALID_TOKEN" });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).sessionVersion).toBe(0);

    const superseded = await createPasswordResetToken({ email });
    if (!superseded) throw new Error("expected a reset token");
    const latest = await createPasswordResetToken({ email });
    if (!latest) throw new Error("expected a reset token");

    // Issuing a new link invalidates the previous unused one.
    expect(
      await consumePasswordResetToken({ token: superseded.token, newPassword: NEW_PASSWORD }),
    ).toEqual({ status: "INVALID_TOKEN" });
    expect(
      await consumePasswordResetToken({ token: latest.token, newPassword: NEW_PASSWORD }),
    ).toMatchObject({ status: "UPDATED", sessionVersion: 1 });
  });

  it("returns null for an address with no account", async () => {
    expect(
      await createPasswordResetToken({ email: `${stamp}-nobody@jobpilot.test` }),
    ).toBeNull();
  });
});

describe("gate 37: sign-in counts, verifies and records atomically", () => {
  it("signs in with the right password and records one successful attempt", async () => {
    const userId = await makeUser();
    const email = await emailOf(userId);

    // Casing is normalized before the lookup, exactly as the route does it.
    const result = await signInWithPassword({
      email: email.toUpperCase(),
      password: OLD_PASSWORD,
      ip: "198.51.100.10",
    });
    expect(result).toEqual({
      status: "OK",
      user: { id: userId, email, sessionVersion: 0 },
    });
    expect(await prisma.loginAttempt.count({ where: { email, ok: true } })).toBe(1);
    expect(await prisma.loginAttempt.count({ where: { email, ok: false } })).toBe(0);
  });

  it("records exactly the failure limit when one account is tried in parallel", async () => {
    const userId = await makeUser();
    const email = await emailOf(userId);

    // Every attempt is in flight before any of them has recorded a failure.
    // Counting, verifying and inserting share one transaction behind an advisory
    // lock, so only the first five may record a failure.
    //
    // Each attempt comes from a different address on purpose (gate 41): from one
    // address the per-address throttle would refuse the fourth, and the account
    // cap this test is about would never be reached. Twelve distinct addresses is
    // the spread-out attack the account lock exists for.
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        signInWithPassword({
          email,
          password: "not-the-right-password",
          ip: `198.51.100.${index + 1}`,
        }),
      ),
    );

    expect(results.filter((result) => result.status === "WRONG_PASSWORD")).toHaveLength(
      LOGIN_FAILURE_LIMIT,
    );
    expect(results.filter((result) => result.status === "LOCKED")).toHaveLength(
      12 - LOGIN_FAILURE_LIMIT,
    );
    expect(await prisma.loginAttempt.count({ where: { email, ok: false } })).toBe(
      LOGIN_FAILURE_LIMIT,
    );

    // The burst locked the account: the real password is refused, not accepted.
    expect(
      await signInWithPassword({
        email,
        password: OLD_PASSWORD,
        ip: "203.0.113.50",
      }),
    ).toEqual({ status: "LOCKED" });
    expect(await prisma.loginAttempt.count({ where: { email, ok: true } })).toBe(0);
  });

  it("throttles an address with no account under the same cap", async () => {
    // No User row exists, so there is no row to lock; the advisory locks key on
    // the address itself and still serialize the attempts. Twelve distinct source
    // addresses again, so the account cap is what is being exercised.
    const email = `${stamp}-ghost@jobpilot.test`;

    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        signInWithPassword({
          email,
          password: "not-the-right-password",
          ip: `198.51.100.${index + 1}`,
        }),
      ),
    );

    expect(results.filter((result) => result.status === "WRONG_PASSWORD")).toHaveLength(
      LOGIN_FAILURE_LIMIT,
    );
    expect(results.filter((result) => result.status === "LOCKED")).toHaveLength(
      12 - LOGIN_FAILURE_LIMIT,
    );
    expect(await prisma.loginAttempt.count({ where: { email, ok: false } })).toBe(
      LOGIN_FAILURE_LIMIT,
    );
  });
});
