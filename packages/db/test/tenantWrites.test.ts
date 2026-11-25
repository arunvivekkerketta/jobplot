import { afterAll, describe, expect, it, vi } from "vitest";
import {
  approveResumeVersion,
  createApplication,
  deleteAnswer,
  prisma,
  recordApplicationResult,
  saveResumeVersion,
  TenantScopeError,
  upsertAnswer,
  withSystemWrites,
} from "../src/index.js";

// These cases hit a local Postgres, which regularly takes longer than the 5s
// default on this machine.
vi.setConfig({ testTimeout: 30_000 });

const stamp = `tenant-${Date.now()}`;
let counter = 0;
const userIds: string[] = [];
const jobIds: string[] = [];

async function makeUser(label: string): Promise<string> {
  counter += 1;
  const user = await prisma.user.create({
    data: {
      email: `${stamp}-${label}-${counter}@jobpilot.test`,
      passwordHash: "not-a-real-hash",
    },
    select: { id: true },
  });
  userIds.push(user.id);
  return user.id;
}

async function makeApplication(userId: string): Promise<string> {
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

async function makeProfile(userId: string): Promise<string> {
  const profile = await prisma.profile.create({
    data: { userId, jsonResume: { basics: { name: "Tenant Test" } } },
    select: { id: true },
  });
  return profile.id;
}

afterAll(async () => {
  // The fixture spans accounts, so the teardown is the one place a watcher may
  // write without an owner predicate.
  await withSystemWrites("tenant write test cleanup", async () => {
    await prisma.applicationEvent.deleteMany({ where: { application: { userId: { in: userIds } } } });
    await prisma.application.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.resumeVersion.deleteMany({ where: { profile: { is: { userId: { in: userIds } } } } });
    await prisma.fact.deleteMany({ where: { profile: { is: { userId: { in: userIds } } } } });
    await prisma.matchScore.deleteMany({ where: { profile: { is: { userId: { in: userIds } } } } });
    await prisma.answerBankEntry.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.profile.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.job.deleteMany({ where: { id: { in: jobIds } } });
    // Audit rows are append-only: cleanup leaves them in place.
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });
  await prisma.$disconnect();
});

describe("gate 38: tenant-owned writes are owner-scoped in the query itself", () => {
  it("refuses an update whose where clause names only the row id", async () => {
    const owner = await makeUser("owner");
    const applicationId = await makeApplication(owner);

    await expect(
      prisma.application.update({
        where: { id: applicationId },
        data: { status: "SUBMITTED" },
      }),
    ).rejects.toBeInstanceOf(TenantScopeError);

    // The refusal happened before the write, not after it.
    const row = await prisma.application.findUniqueOrThrow({
      where: { id: applicationId },
      select: { status: true },
    });
    expect(row.status).toBe("QUEUED");
  });

  it("refuses delete, updateMany and deleteMany the same way", async () => {
    const owner = await makeUser("owner");
    const applicationId = await makeApplication(owner);

    await expect(
      prisma.application.delete({ where: { id: applicationId } }),
    ).rejects.toBeInstanceOf(TenantScopeError);
    await expect(
      prisma.application.updateMany({
        where: { status: "QUEUED" },
        data: { notes: "rewritten" },
      }),
    ).rejects.toBeInstanceOf(TenantScopeError);
    await expect(
      prisma.application.deleteMany({ where: { jobId: { in: jobIds } } }),
    ).rejects.toBeInstanceOf(TenantScopeError);

    expect(
      await prisma.application.count({ where: { id: applicationId } }),
    ).toBe(1);
  });

  it("refuses the same write inside an interactive transaction", async () => {
    const owner = await makeUser("owner");
    const applicationId = await makeApplication(owner);

    await expect(
      prisma.$transaction(async (tx) => {
        await tx.application.updateMany({
          where: { id: applicationId },
          data: { status: "BLOCKED" },
        });
      }),
    ).rejects.toBeInstanceOf(TenantScopeError);

    const row = await prisma.application.findUniqueOrThrow({
      where: { id: applicationId },
      select: { status: true },
    });
    expect(row.status).toBe("QUEUED");
  });

  it("lets account B write nothing through the product helper", async () => {
    const owner = await makeUser("owner");
    const other = await makeUser("other");
    const applicationId = await makeApplication(owner);

    // `other` knows the row id, so this is the real IDOR shape.
    const result = await recordApplicationResult({
      userId: other,
      applicationId,
      status: "SUBMITTED",
      actions: [],
    });
    expect(result).toBeNull();

    const row = await prisma.application.findUniqueOrThrow({
      where: { id: applicationId },
      select: { status: true, notes: true, submittedAt: true },
    });
    expect(row).toEqual({ status: "QUEUED", notes: null, submittedAt: null });

    // Positive control: the owner's identical call does write.
    expect(
      await recordApplicationResult({
        userId: owner,
        applicationId,
        status: "SUBMITTED",
        actions: [],
      }),
    ).toMatchObject({ id: applicationId, status: "SUBMITTED" });
  });

  it("keeps another account's answer row alive", async () => {
    const owner = await makeUser("owner");
    const other = await makeUser("other");
    const entry = await upsertAnswer({
      userId: owner,
      key: `salary-${stamp}`,
      answer: "120000",
      sensitive: true,
    });

    // The compound unique `{ userId_key: { userId, key } }` satisfies the guard.
    expect(entry.id).toBeTruthy();

    expect(await deleteAnswer({ userId: other, id: entry.id })).toBe(false);
    expect(
      await prisma.answerBankEntry.count({ where: { id: entry.id } }),
    ).toBe(1);

    expect(await deleteAnswer({ userId: owner, id: entry.id })).toBe(true);
    expect(
      await prisma.answerBankEntry.count({ where: { id: entry.id } }),
    ).toBe(0);
  });

  it("refuses a resume version addressed through another account's profile", async () => {
    const owner = await makeUser("owner");
    const other = await makeUser("other");
    const profileId = await makeProfile(owner);
    const version = await saveResumeVersion({
      profileId,
      jobId: null,
      tailoredJson: { roles: [] },
      validationReport: { ok: true },
      keywordReport: { finalCoverage: 88 },
    });

    // A bare id is refused at the client, before any row is considered.
    await expect(
      prisma.resumeVersion.update({
        where: { id: version.id },
        data: { approvedAt: new Date() },
      }),
    ).rejects.toBeInstanceOf(TenantScopeError);

    // And the helper answers "not yours" exactly like "does not exist".
    expect(await approveResumeVersion({ id: version.id, userId: other })).toBeNull();
    const stored = await prisma.resumeVersion.findUniqueOrThrow({
      where: { id: version.id },
      select: { approvedAt: true },
    });
    expect(stored.approvedAt).toBeNull();

    expect(
      await approveResumeVersion({ id: version.id, userId: owner }),
    ).toMatchObject({ id: version.id });
  });

  it("opens the guard only inside a named system scope", async () => {
    const owner = await makeUser("owner");
    const applicationId = await makeApplication(owner);

    await expect(
      prisma.application.updateMany({
        where: { id: applicationId },
        data: { notes: "outside" },
      }),
    ).rejects.toBeInstanceOf(TenantScopeError);

    const { count } = await withSystemWrites("test sweep", () =>
      prisma.application.updateMany({
        where: { id: applicationId },
        data: { notes: "inside" },
      }),
    );
    expect(count).toBe(1);

    // The scope ends with the callback: the next write is refused again.
    await expect(
      prisma.application.updateMany({
        where: { id: applicationId },
        data: { notes: "after" },
      }),
    ).rejects.toBeInstanceOf(TenantScopeError);

    const row = await prisma.application.findUniqueOrThrow({
      where: { id: applicationId },
      select: { notes: true },
    });
    expect(row.notes).toBe("inside");
  });
});
