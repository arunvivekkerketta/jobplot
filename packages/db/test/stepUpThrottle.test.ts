import { afterAll, describe, expect, it, vi } from "vitest";
import {
  LOGIN_FAILURE_WINDOW_MINUTES,
  STEP_UP_IP_FAILURE_LIMIT,
  STEP_UP_SESSION_FAILURE_LIMIT,
} from "@jobpilot/core";
import { hashPassword, prisma, reauthenticate } from "../src/index.js";

// These cases hit a local Postgres, which regularly takes longer than the 5s
// default on this machine.
vi.setConfig({ testTimeout: 30_000 });

const OLD_PASSWORD = "jobpilot-old-password-1";
const stamp = `stepup-${Date.now()}`;
let counter = 0;
const userIds: string[] = [];
const emails: string[] = [];

async function makeUser(): Promise<{ userId: string; email: string }> {
  counter += 1;
  const email = `${stamp}-${counter}@jobpilot.test`;
  const user = await prisma.user.create({
    data: { email, passwordHash: await hashPassword(OLD_PASSWORD) },
    select: { id: true },
  });
  userIds.push(user.id);
  emails.push(email);
  return { userId: user.id, email };
}

function attempt(
  userId: string,
  sessionKey: string,
  ip: string | null,
  password = "wrong",
) {
  return reauthenticate({ userId, password, sessionKey, ip });
}

afterAll(async () => {
  // Step-up attempts cascade with their owner.
  await prisma.loginAttempt.deleteMany({ where: { email: { in: emails } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe("gate 39: step-up attempts are throttled per session and per address", () => {
  it("throttles one session without spending the account's failure budget", async () => {
    const { userId, email } = await makeUser();

    for (let attemptCount = 0; attemptCount < STEP_UP_SESSION_FAILURE_LIMIT; attemptCount += 1) {
      expect(await attempt(userId, "session-a", "203.0.113.1")).toEqual({
        status: "WRONG_PASSWORD",
      });
    }

    // The fourth attempt is refused before the password is checked, so even the
    // right password is not an oracle here.
    const throttled = await attempt(userId, "session-a", "203.0.113.1", OLD_PASSWORD);
    expect(throttled).toEqual({
      status: "THROTTLED",
      scope: "SESSION",
      retryAfterSeconds: LOGIN_FAILURE_WINDOW_MINUTES * 60,
    });

    // Nothing was verified or recorded by the refused attempt...
    expect(await prisma.stepUpAttempt.count({ where: { userId, ok: true } })).toBe(0);
    expect(await prisma.loginAttempt.count({ where: { email, ok: false } })).toBe(
      STEP_UP_SESSION_FAILURE_LIMIT,
    );

    // ...and the account is not locked, because the thief's session is the only
    // thing that was throttled. The owner's other session still works.
    expect(await attempt(userId, "session-b", "203.0.113.1", OLD_PASSWORD)).toEqual({
      status: "OK",
    });
  });

  it("cannot exceed the session limit under parallel attempts", async () => {
    const { userId, email } = await makeUser();

    // Twelve attempts start before any of them has recorded a failure. The
    // advisory lock serializes count + verify + insert, so exactly the first
    // three are checked and the rest are refused at the throttle.
    const results = await Promise.all(
      Array.from({ length: 12 }, () => attempt(userId, "session-parallel", "203.0.113.2")),
    );

    expect(
      results.filter((result) => result.status === "WRONG_PASSWORD"),
    ).toHaveLength(STEP_UP_SESSION_FAILURE_LIMIT);
    expect(results.filter((result) => result.status === "THROTTLED")).toHaveLength(
      12 - STEP_UP_SESSION_FAILURE_LIMIT,
    );
    expect(await prisma.loginAttempt.count({ where: { email, ok: false } })).toBe(
      STEP_UP_SESSION_FAILURE_LIMIT,
    );
  });

  it("throttles an address shared by several accounts", async () => {
    const ip = "203.0.113.7";
    const accounts = await Promise.all([makeUser(), makeUser(), makeUser()]);

    // One failure per fresh session, so the session throttle never fires: the
    // address is the only dimension that can explain this.
    const perAccount = [4, 4, STEP_UP_IP_FAILURE_LIMIT - 8] as const;
    for (const [index, account] of accounts.entries()) {
      for (let n = 0; n < (perAccount[index] ?? 0); n += 1) {
        expect(await attempt(account.userId, `ip-${index}-${n}`, ip)).toEqual({
          status: "WRONG_PASSWORD",
        });
      }
    }

    const throttled = await attempt(accounts[0]!.userId, "ip-fresh", ip, OLD_PASSWORD);
    expect(throttled).toEqual({
      status: "THROTTLED",
      scope: "IP",
      retryAfterSeconds: LOGIN_FAILURE_WINDOW_MINUTES * 60,
    });

    // No single account reached its own cap: 4, 4 and 2 failures respectively.
    expect(await prisma.loginAttempt.count({ where: { email: accounts[0]!.email } })).toBe(4);
  });

  it("keeps the account lock as the last resort", async () => {
    const { userId, email } = await makeUser();

    // Five failures, each from a different session on a different address: no
    // session or address throttle explains this, so the account lock stops it.
    for (let index = 0; index < 5; index += 1) {
      expect(await attempt(userId, `spread-${index}`, `198.51.100.${index + 1}`)).toEqual({
        status: "WRONG_PASSWORD",
      });
    }

    expect(await attempt(userId, "spread-fresh", "198.51.100.200", OLD_PASSWORD)).toEqual({
      status: "LOCKED",
    });
    expect(await prisma.loginAttempt.count({ where: { email, ok: false } })).toBe(5);
  });

  it("audits a throttled attempt without recording a password check", async () => {
    const { userId } = await makeUser();

    for (let attemptCount = 0; attemptCount < STEP_UP_SESSION_FAILURE_LIMIT; attemptCount += 1) {
      await attempt(userId, "session-audit", "203.0.113.9");
    }
    const rowsBefore = await prisma.stepUpAttempt.count({ where: { userId } });

    expect((await attempt(userId, "session-audit", "203.0.113.9")).status).toBe("THROTTLED");

    expect(await prisma.stepUpAttempt.count({ where: { userId } })).toBe(rowsBefore);
    const audits = await prisma.auditLog.findMany({
      where: { action: "auth.reauthenticate.throttled", actorUserId: userId },
      select: { payload: true },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.payload).toMatchObject({ scope: "SESSION" });
  });
});

describe("gate 47: no address means no shared address bucket", () => {
  it("cannot throttle another account's step-up", async () => {
    // Four accounts, three failures each, every one of them from a caller that
    // carries no address at all (twelve failures, past the address allowance).
    // Before this gate every one of those counted into one "unknown" bucket, so a
    // stranger's failures refused step-up for people who had nothing to do with
    // them.
    const accounts = await Promise.all([makeUser(), makeUser(), makeUser(), makeUser()]);
    const results: string[] = [];

    for (const [index, account] of accounts.entries()) {
      for (let n = 0; n < 3; n += 1) {
        const result = await attempt(account.userId, `anon-${index}-${n}`, null);
        expect(result).toEqual({ status: "WRONG_PASSWORD" });
        results.push(result.status);
      }
    }

    // No address scope ever fired: with no address there is nothing to key it to.
    expect(results).not.toContain("THROTTLED");

    // An account that took no part in any of it still gets its password checked.
    const bystander = await makeUser();
    expect(await attempt(bystander.userId, "bystander-session", null, OLD_PASSWORD)).toEqual({
      status: "OK",
    });

    // The absence is what was recorded, not a shared label.
    expect(
      await prisma.stepUpAttempt.count({ where: { userId: accounts[0]!.userId, ip: null } }),
    ).toBe(3);
    expect(await prisma.stepUpAttempt.count({ where: { ip: "unknown" } })).toBe(0);
  });

  it("still enforces the per-session limit without an address", async () => {
    const { userId } = await makeUser();

    for (let n = 0; n < STEP_UP_SESSION_FAILURE_LIMIT; n += 1) {
      expect(await attempt(userId, "anon-session", null)).toEqual({ status: "WRONG_PASSWORD" });
    }

    // The session dimension does not need an address; it is keyed to the stolen
    // cookie's own session, which cannot belong to anybody else.
    expect(await attempt(userId, "anon-session", null, OLD_PASSWORD)).toEqual({
      status: "THROTTLED",
      scope: "SESSION",
      retryAfterSeconds: LOGIN_FAILURE_WINDOW_MINUTES * 60,
    });
  });

  it("keeps the account lock as the last resort without an address", async () => {
    const { userId } = await makeUser();

    // Five failures from five fresh sessions with no address anywhere: no session
    // or address throttle explains it, so the account cap stops it.
    for (let index = 0; index < 5; index += 1) {
      expect(await attempt(userId, `anon-spread-${index}`, null)).toEqual({
        status: "WRONG_PASSWORD",
      });
    }

    expect(await attempt(userId, "anon-spread-fresh", null, OLD_PASSWORD)).toEqual({
      status: "LOCKED",
    });
  });
});
