import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { listAutopilotRunHistory, listNotifyStops, prisma, writeAudit } from "../src/index.js";

/**
 * Phase 32 — the account is a column, not a convention.
 *
 * Every per-account audit query used to read `entityId` and trust that the writer
 * had put a user id there. These cases write rows whose `entityId` deliberately
 * disagrees with `actorUserId`, so a query that falls back to the old convention
 * returns the wrong account's rows, and exercise the shipped backfill SQL against
 * rows created before the column existed.
 */

vi.setConfig({ testTimeout: 30_000 });

const stamp = `auditactor-${Date.now()}`;
const userIds: string[] = [];
const jobIds: string[] = [];
let counter = 0;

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

afterAll(async () => {
  await prisma.application.deleteMany({
    where: { jobId: { in: jobIds }, userId: { in: userIds } },
  });
  // Audit rows are append-only now: cleanup leaves them in place.
  await prisma.answerBankEntry.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.profile.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.job.deleteMany({ where: { id: { in: jobIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe("writeAudit stores the account, not just an entity id", () => {
  it("round-trips actorUserId and leaves it null when there is no owner", async () => {
    const owner = await makeUser("owner");

    await writeAudit({
      actor: "USER",
      action: "settings.update",
      entityType: "Settings",
      entityId: owner,
      actorUserId: owner,
      payload: { changed: true },
    });
    await writeAudit({
      actor: "SYSTEM",
      action: "job.import",
      entityType: "Job",
      payload: { created: 1 },
    });

    const owned = await prisma.auditLog.findFirst({
      where: { action: "settings.update", actorUserId: owner },
      select: { actorUserId: true, entityId: true },
    });
    expect(owned).toEqual({ actorUserId: owner, entityId: owner });

    const global = await prisma.auditLog.findFirst({
      where: { action: "job.import", at: { gte: new Date(Date.now() - 60_000) } },
      orderBy: { at: "desc" },
      select: { actorUserId: true },
    });
    expect(global?.actorUserId).toBeNull();
  });
});

describe("the per-account audit queries read actorUserId", () => {
  it("run history follows the column, whichever id the entity holds", async () => {
    const owner = await makeUser("owner");
    const other = await makeUser("other");

    // Entity says "other", column says "owner": this is the owner's run.
    await writeAudit({
      actor: "SYSTEM",
      action: "autopilot.run",
      entityType: "Settings",
      entityId: other,
      actorUserId: owner,
      payload: { queued: 4, submitted: 3, paused: 1, stopReason: null, portals: ["manual"] },
    });
    // Entity says "owner", column says "other": this is another account's run.
    await writeAudit({
      actor: "SYSTEM",
      action: "autopilot.run",
      entityType: "Settings",
      entityId: owner,
      actorUserId: other,
      payload: { queued: 9, submitted: 9, paused: 0, stopReason: "DAILY_CAP" },
    });

    const history = await listAutopilotRunHistory({ userId: owner });

    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ queued: 4, submitted: 3, paused: 1, portals: ["manual"] });
  });

  it("stop notifications follow the column, whichever id the entity holds", async () => {
    const owner = await makeUser("owner");
    const other = await makeUser("other");
    const since = new Date(Date.now() - 60 * 60_000);

    await writeAudit({
      actor: "SYSTEM",
      action: "autopilot.notify",
      entityType: "Settings",
      entityId: other,
      actorUserId: owner,
      payload: { delivered: true, code: "NO_APPROVED_RESUME" },
    });
    await writeAudit({
      actor: "SYSTEM",
      action: "autopilot.notify",
      entityType: "Settings",
      entityId: owner,
      actorUserId: other,
      payload: { delivered: true, code: "DAILY_CAP" },
    });

    const stops = await listNotifyStops({ userId: owner, since });

    expect(stops.map((stop) => stop.code)).toEqual(["NO_APPROVED_RESUME"]);
  });
});

describe("the shipped backfill attributes existing rows to their owner", () => {
  it("fills Settings, Application, Profile and AnswerBankEntry rows, and leaves global rows alone", async () => {
    const owner = await makeUser("backfill-owner");
    const other = await makeUser("backfill-other");

    const profile = await prisma.profile.create({
      data: { userId: owner, jsonResume: {} },
      select: { id: true },
    });
    const job = await prisma.job.create({
      data: {
        source: "manual",
        url: `https://example.test/${stamp}`,
        canonicalUrl: `https://example.test/${stamp}`,
        company: "Audit Co",
        title: "Engineer",
        descriptionText: "",
        contentHash: stamp,
      },
      select: { id: true },
    });
    jobIds.push(job.id);
    const application = await prisma.application.create({
      data: { userId: owner, jobId: job.id, portal: "manual" },
      select: { id: true },
    });
    const answer = await prisma.answerBankEntry.create({
      data: { userId: owner, key: "notice_period", answer: "four weeks" },
      select: { id: true },
    });

    // Rows exactly as the pre-migration writers left them: owner only in the entity.
    const seeded = await Promise.all([
      prisma.auditLog.create({
        data: {
          actor: "USER",
          action: "settings.update",
          entityType: "Settings",
          entityId: owner,
          payload: {},
        },
        select: { id: true },
      }),
      prisma.auditLog.create({
        data: {
          actor: "BROWSER",
          action: "application.result",
          entityType: "Application",
          entityId: application.id,
          payload: {},
        },
        select: { id: true },
      }),
      prisma.auditLog.create({
        data: {
          actor: "USER",
          action: "profile.save",
          entityType: "Profile",
          entityId: profile.id,
          payload: {},
        },
        select: { id: true },
      }),
      prisma.auditLog.create({
        data: {
          actor: "USER",
          action: "answer.save",
          entityType: "AnswerBankEntry",
          entityId: answer.id,
          payload: {},
        },
        select: { id: true },
      }),
      prisma.auditLog.create({
        data: {
          actor: "SYSTEM",
          action: "job.import",
          entityType: "Job",
          payload: {},
        },
        select: { id: true },
      }),
    ]);

    const statements = backfillStatements();
    // Eight statements: one per entity type the migration knows how to attribute.
    expect(statements).toHaveLength(8);

    // The backfill is a migration-time UPDATE, and the chain trigger now makes the
    // table append-only. Run it with the immutability trigger suspended inside a
    // transaction, read the result, then roll back: the shipped migration's effect
    // is proven without leaving rewritten audit rows (or stale hashes) behind.
    class RollbackBackfill extends Error {}
    let rows: Array<{ action: string; actorUserId: string | null }> = [];
    await prisma
      .$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(
            'ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_immutable"',
          );
          for (const statement of statements) await tx.$executeRawUnsafe(statement);
          rows = await tx.auditLog.findMany({
            where: { id: { in: seeded.map((row) => row.id) } },
            select: { action: true, actorUserId: true },
            orderBy: { action: "asc" },
          });
          throw new RollbackBackfill();
        },
        { timeout: 15_000 },
      )
      .catch((error: unknown) => {
        if (!(error instanceof RollbackBackfill)) throw error;
      });
    const byAction = new Map(rows.map((row) => [row.action, row.actorUserId]));

    expect(byAction.get("settings.update")).toBe(owner);
    expect(byAction.get("application.result")).toBe(owner);
    expect(byAction.get("profile.save")).toBe(owner);
    expect(byAction.get("answer.save")).toBe(owner);
    // A global job row has no single owner, so it stays NULL rather than invented.
    expect(byAction.get("job.import")).toBeNull();
    expect(byAction.get("job.import")).not.toBe(other);
  });
});

/**
 * The statements between the migration's markers, read from the file that ships,
 * so this test fails if the backfill is edited out of the migration.
 */
function backfillStatements(): string[] {
  const migrationPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../prisma/migrations/20261119120000_audit_actor_user/migration.sql",
  );
  const sql = readFileSync(migrationPath, "utf8");
  const start = sql.indexOf("-- backfill:start");
  const end = sql.indexOf("-- backfill:end");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return sql
    .slice(start + "-- backfill:start".length, end)
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}
