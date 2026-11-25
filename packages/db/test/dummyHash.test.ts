import { afterAll, describe, expect, it, vi } from "vitest";

// The hash is replaced before the data layer is imported, so any argon2 work at
// module scope would be visible here. `verify` answers "wrong password", which is
// all the unknown-address path needs.
const argon = vi.hoisted(() => ({
  hash: vi.fn(async () => "$argon2id$v=19$m=1,t=1,p=1$c3R1Yg$c3R1Yg"),
  verify: vi.fn(async () => false),
}));

vi.mock("@node-rs/argon2", () => argon);

import { prisma, signInWithPassword } from "../src/index.js";

vi.setConfig({ testTimeout: 30_000 });

const stamp = `no-account-${Date.now()}`;
const email = (suffix: string) => `${stamp}-${suffix}@jobpilot.test`;

afterAll(async () => {
  await prisma.loginAttempt.deleteMany({ where: { email: { contains: stamp } } });
  await prisma.$disconnect();
});

describe("the dummy password hash is built on demand", () => {
  it("imports the data layer without hashing anything", () => {
    // The worker, the seed script and every test runner import this package and
    // never authenticate; hashing at module load made all of them pay argon2.
    expect(argon.hash).not.toHaveBeenCalled();
  });

  it("hashes once for an address with no account, then reuses that promise", async () => {
    expect(
      await signInWithPassword({
        email: email("one"),
        password: "guess",
        ip: "198.51.100.20",
      }),
    ).toEqual({ status: "WRONG_PASSWORD" });
    expect(argon.hash).toHaveBeenCalledTimes(1);
    expect(argon.hash).toHaveBeenCalledWith("dummy-password-that-is-never-valid");

    // The second unknown address must not hash again: the promise is kept.
    expect(
      await signInWithPassword({
        email: email("two"),
        password: "guess",
        ip: "198.51.100.21",
      }),
    ).toEqual({ status: "WRONG_PASSWORD" });
    expect(argon.hash).toHaveBeenCalledTimes(1);
  });
});
