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

describe("gate 49: two tenants at sign-in, one address and one account", () => {
  it("five wrong passwords from one address cannot lock the owner out", async () => {
    const email = await makeUser("tenant-a");
    const ip = "192.0.2.11";

    // The attack the pair throttle exists for: a stranger who knows the address
    // sends the whole five-attempt budget at it. Only the first three reach the
    // password check; the pair is then refused before verifying, so the account
    // counter stops at three and the lock is never reached.
    const results = [];
    for (let count = 0; count < LOGIN_FAILURE_LIMIT; count += 1) {
      results.push(await attempt(email, ip));
    }
    expect(results.slice(0, LOGIN_FAILURE_IP_LIMIT).map((result) => result.status)).toEqual(
      Array.from({ length: LOGIN_FAILURE_IP_LIMIT }, () => "WRONG_PASSWORD"),
    );
    expect(results.slice(LOGIN_FAILURE_IP_LIMIT).map((result) => result.status)).toEqual(
      Array.from({ length: LOGIN_FAILURE_LIMIT - LOGIN_FAILURE_IP_LIMIT }, () => "THROTTLED"),
    );

    // Checked failures only, so the account is below its cap…
    expect(await prisma.loginAttempt.count({ where: { email, ok: false } })).toBe(
      LOGIN_FAILURE_IP_LIMIT,
    );
    await expect(attempt(email, ip, PASSWORD)).resolves.toEqual({
      status: "THROTTLED",
      scope: "IP",
      retryAfterSeconds: LOGIN_FAILURE_WINDOW_MINUTES * 60,
    });

    // …and the owner signs in from anywhere else without waiting fifteen minutes.
    expect(await attempt(email, "192.0.2.12", PASSWORD)).toMatchObject({ status: "OK" });
  });

  it("keeps the second tenant signing in from the address the first one burned", async () => {
    const tenantA = await makeUser("tenant-a");
    const tenantB = await makeUser("tenant-b");
    const ip = "192.0.2.21";

    for (let count = 0; count < LOGIN_FAILURE_IP_LIMIT; count += 1) {
      expect(await attempt(tenantA, ip)).toEqual({ status: "WRONG_PASSWORD" });
    }
    expect(await attempt(tenantA, ip)).toEqual({
      status: "THROTTLED",
      scope: "IP",
      retryAfterSeconds: LOGIN_FAILURE_WINDOW_MINUTES * 60,
    });

    // The pair dimension is keyed on (account, address), so tenant B's account and
    // pair counters are untouched by tenant A's failures on the same address.
    expect(await attempt(tenantB, ip, PASSWORD)).toMatchObject({ status: "OK" });
    expect(await prisma.loginAttempt.count({ where: { email: tenantB, ok: false } })).toBe(0);
    expect(await prisma.loginAttempt.count({ where: { email: tenantA, ok: false } })).toBe(
      LOGIN_FAILURE_IP_LIMIT,
    );

    // A wrong password for tenant B from that address is still checked, once.
    expect(await attempt(tenantB, ip)).toEqual({ status: "WRONG_PASSWORD" });
  });

  it("documents the shared-address trade: spraying throttles the whole address", async () => {
    const tenantB = await makeUser("tenant-b");
    const ip = "192.0.2.31";

    // One address trying many accounts. Tenant B is on that address and did
    // nothing, yet the address limit refuses it too: the price of a shared NAT
    // allowance, and the reason the account cap stays the last resort rather than
    // the first line.
    for (let index = 0; index < LOGIN_FAILURE_IP_TOTAL_LIMIT; index += 1) {
      expect(await attempt(`${stamp}-stranger-${index}@jobpilot.test`, ip)).toEqual({
        status: "WRONG_PASSWORD",
      });
    }
    expect(await attempt(tenantB, ip, PASSWORD)).toEqual({
      status: "THROTTLED",
      scope: "IP_TOTAL",
      retryAfterSeconds: LOGIN_FAILURE_WINDOW_MINUTES * 60,
    });
    // Its account counter is clean, so another address lets it straight in.
    expect(await prisma.loginAttempt.count({ where: { email: tenantB, ok: false } })).toBe(0);
    expect(await attempt(tenantB, "192.0.2.32", PASSWORD)).toMatchObject({ status: "OK" });
  });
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
