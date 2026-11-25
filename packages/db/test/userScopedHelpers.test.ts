import { afterAll, describe, expect, it, vi } from "vitest";
import * as db from "../src/index.js";
import { createApplication, prisma } from "../src/index.js";

// These cases hit a local Postgres, which regularly takes longer than the 5s
// default on this machine.
vi.setConfig({ testTimeout: 30_000 });

const stamp = `foruser-${Date.now()}`;
let counter = 0;
const userIds: string[] = [];
const jobIds: string[] = [];

async function makeUser(label: string): Promise<string> {
  counter += 1;
  const user = await prisma.user.create({
    data: { email: `${stamp}-${label}-${counter}@jobpilot.test`, passwordHash: "not-a-real-hash" },
    select: { id: true },
  });
  userIds.push(user.id);
  return user.id;
}

/** Creates one application owned by `userId` and returns its id. */
async function seedApplication(userId: string): Promise<string> {
  counter += 1;
  const job = await prisma.job.create({
    data: {
      source: "manual",
      url: `https://jobs.example/${stamp}/${counter}`,
      canonicalUrl: `https://jobs.example/${stamp}/${counter}`,
      company: "Acme",
      title: `Backend Engineer ${counter}`,
      descriptionText: "Backend role",
      contentHash: `${stamp}-${counter}`,
    },
    select: { id: true },
  });
  jobIds.push(job.id);
  const application = await createApplication({ userId, jobId: job.id, portal: "manual" });
  return application.id;
}

/**
 * Every exported helper whose name ends in `ForUser` promises the same contract:
 * its input carries both an id and a userId, and another account's id must answer
 * exactly like an id that does not exist. Adding a helper means adding one row
 * here; the registry test below fails until you do.
 */
type ForUserHelper = (input: { id: string; userId: string }) => Promise<unknown>;

interface ForUserContract {
  name: string;
  /** Creates one row owned by `userId` and returns its id. */
  seed: (userId: string) => Promise<string>;
  /** Overrides the default `{ id, userId }` call for helpers with another shape. */
  invoke?: (helper: ForUserHelper, input: { id: string; userId: string }) => Promise<unknown>;
}

const CONTRACTS: ForUserContract[] = [
  { name: "findApplicationForUser", seed: seedApplication },
];

function helperNamed(name: string): ForUserHelper {
  const helper = (db as unknown as Record<string, ForUserHelper | undefined>)[name];
  expect(helper, `${name} is exported from packages/db/src/index.ts`).toBeTypeOf("function");
  if (!helper) throw new Error(`${name} is not exported from packages/db/src/index.ts`);
  return helper;
}

function callContract(contract: ForUserContract, input: { id: string; userId: string }) {
  const helper = helperNamed(contract.name);
  return (contract.invoke ?? ((fn, args) => fn(args)))(helper, input);
}

afterAll(async () => {
  await prisma.applicationEvent.deleteMany({
    where: { application: { jobId: { in: jobIds }, userId: { in: userIds } } },
  });
  await prisma.application.deleteMany({
    where: { jobId: { in: jobIds }, userId: { in: userIds } },
  });
  await prisma.job.deleteMany({ where: { id: { in: jobIds } } });
  // Audit rows are append-only now: cleanup leaves them in place.
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe("every exported *ForUser helper is owner-scoped", () => {
  it("has a registered contract for each one", () => {
    const exported = Object.keys(db)
      .filter((name) => name.endsWith("ForUser"))
      .sort();
    const registered = CONTRACTS.map((contract) => contract.name).sort();

    expect(exported.length).toBeGreaterThan(0);
    // A new scoping helper must add a fixture here; otherwise it is untested.
    expect(registered).toEqual(exported);
  });

  describe.each(CONTRACTS)("$name", (contract) => {
    it("returns null for another account's id and for an id that does not exist", async () => {
      const owner = await makeUser("owner");
      const other = await makeUser("other");
      const ownedId = await contract.seed(owner);

      // Positive control: the owner still gets the row, so a helper that always
      // returned null could not satisfy this test.
      expect(await callContract(contract, { id: ownedId, userId: owner })).not.toBeNull();

      // Another account's row is indistinguishable from a missing one.
      expect(await callContract(contract, { id: ownedId, userId: other })).toBeNull();
      expect(await callContract(contract, { id: `${stamp}-missing`, userId: owner })).toBeNull();
    });
  });
});
