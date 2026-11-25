import { afterAll, describe, expect, it, vi } from "vitest";
import {
  LOGIN_FAILURE_IP_LIMIT,
  LOGIN_FAILURE_IP_TOTAL_LIMIT,
  LOGIN_FAILURE_LIMIT,
  LOGIN_FAILURE_WINDOW_MINUTES,
} from "@jobpilot/core";
import { hashPassword, prisma, signInWithPassword } from "../src/index.js";

// These cases hit a local Postgres, which regularly takes longer than the 5s
// default on this machine.
vi.setConfig({ testTimeout: 30_000 });

const PASSWORD = "jobpilot-signin-password-1";
const stamp = `login-ip-${Date.now()}`;
let counter = 0;
const userIds: string[] = [];

/** Creates an account and returns its address. */
async function makeUser(label = "owner"): Promise<string> {
  counter += 1;
  const email = `${stamp}-${label}-${counter}@jobpilot.test`;
  const user = await prisma.user.create({
    data: { email, passwordHash: await hashPassword(PASSWORD) },
    select: { id: true },
  });
  userIds.push(user.id);
  return email;
}

const attempt = (email: string, ip: string | null, password = "not-the-right-password") =>
  signInWithPassword({ email, password, ip });

afterAll(async () => {
  // Covers the addresses with no account used by the spraying case too.
  await prisma.loginAttempt.deleteMany({ where: { email: { contains: stamp } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe("gate 47: no address means no address dimension", () => {
  it("does not let one anonymous caller throttle another account", async () => {
    // Three wrong guesses against one account from callers with no address at all:
    // the per-pair allowance is reached for *that* email and nothing else. Before
    // this gate the third one filled a shared "unknown" bucket that every
    // header-less caller counted into, so an unrelated account was throttled too.
    const victim = await makeUser("victim");
    for (let count = 0; count < LOGIN_FAILURE_IP_LIMIT; count += 1) {
      expect(await attempt(victim, null)).toEqual({ status: "WRONG_PASSWORD" });
    }

    const bystander = await makeUser("bystander");
    expect(await attempt(bystander, null, PASSWORD)).toMatchObject({ status: "OK" });
  });

  it("still locks an account after five guesses without an address", async () => {
    const email = await makeUser();

    for (let count = 0; count < LOGIN_FAILURE_LIMIT; count += 1) {
      expect(await attempt(email, null)).toEqual({ status: "WRONG_PASSWORD" });
    }

    // With no address to narrow it, the account cap is what bounds the guesses.
    expect(await attempt(email, null, PASSWORD)).toEqual({ status: "LOCKED" });
  });

  it("records the absence rather than a shared label", async () => {
    const email = await makeUser();
    await attempt(email, null);

    const row = await prisma.loginAttempt.findFirst({
      where: { email },
      select: { ip: true },
    });
    expect(row).toEqual({ ip: null });
  });
});

describe("gate 41: one address cannot spend an account's failure budget", () => {
  it("throttles the address, leaves the account unlocked, and lets the owner in", async () => {
    const email = await makeUser();

    for (let count = 0; count < LOGIN_FAILURE_IP_LIMIT; count += 1) {
      expect(await attempt(email, "203.0.113.10")).toEqual({ status: "WRONG_PASSWORD" });
    }

    // The next guess is refused before the password is checked, so this is not an
    // oracle for the attacker either.
    expect(await attempt(email, "203.0.113.10", PASSWORD)).toEqual({
      status: "THROTTLED",
      scope: "IP",
      retryAfterSeconds: LOGIN_FAILURE_WINDOW_MINUTES * 60,
    });

    // Only the checked failures were recorded: the refused attempt cost nothing...
    expect(await prisma.loginAttempt.count({ where: { email, ok: false } })).toBe(
      LOGIN_FAILURE_IP_LIMIT,
    );
    // ...and three failures are below the cap, so the account is not locked.
    expect(await attempt(email, "203.0.113.99", PASSWORD)).toMatchObject({ status: "OK" });
  });

  it("still locks the account when failures come from many addresses", async () => {
    const email = await makeUser();

    // One failure per address: no address throttle can explain this, so the
    // account cap is the last resort that stops it.
    for (let count = 0; count < LOGIN_FAILURE_LIMIT; count += 1) {
      expect(await attempt(email, `198.51.100.${count + 1}`)).toEqual({
        status: "WRONG_PASSWORD",
      });
    }

    expect(await attempt(email, "198.51.100.50", PASSWORD)).toEqual({ status: "LOCKED" });
    expect(await prisma.loginAttempt.count({ where: { email, ok: false } })).toBe(
      LOGIN_FAILURE_LIMIT,
    );
  });

  it("stops one address spraying many accounts", async () => {
    const ip = "203.0.113.66";

    // A different account each time, so the per-pair limit never fires: only the
    // wider per-address allowance can catch this.
    for (let index = 0; index < LOGIN_FAILURE_IP_TOTAL_LIMIT; index += 1) {
      expect(await attempt(`${stamp}-ghost-${index}@jobpilot.test`, ip)).toEqual({
        status: "WRONG_PASSWORD",
      });
    }

    expect(await attempt(`${stamp}-ghost-next@jobpilot.test`, ip)).toMatchObject({
      status: "THROTTLED",
      scope: "IP_TOTAL",
    });
    expect(await prisma.loginAttempt.count({ where: { ip, ok: false } })).toBe(
      LOGIN_FAILURE_IP_TOTAL_LIMIT,
    );
  });

  it("cannot exceed the per-address limit under parallel attempts", async () => {
    const email = await makeUser();

    // Twelve attempts start before any of them has recorded a failure. The
    // address lock serializes count + verify + insert, so only the first three
    // are checked and the rest are refused at the throttle.
    const results = await Promise.all(
      Array.from({ length: 12 }, () => attempt(email, "203.0.113.77")),
    );

    expect(results.filter((result) => result.status === "WRONG_PASSWORD")).toHaveLength(
      LOGIN_FAILURE_IP_LIMIT,
    );
    expect(results.filter((result) => result.status === "THROTTLED")).toHaveLength(
      12 - LOGIN_FAILURE_IP_LIMIT,
    );
    expect(await prisma.loginAttempt.count({ where: { email, ok: false } })).toBe(
      LOGIN_FAILURE_IP_LIMIT,
    );

    // The burst did not lock the owner out.
    expect(await attempt(email, "203.0.113.78", PASSWORD)).toMatchObject({ status: "OK" });
  });

  it("records which address each attempt came from", async () => {
    const email = await makeUser();
    await attempt(email, "203.0.113.123");

    const row = await prisma.loginAttempt.findFirst({
      where: { email, ok: false },
      select: { ip: true },
    });
    expect(row?.ip).toBe("203.0.113.123");
  });
});
