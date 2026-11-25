import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  SESSION_ABSOLUTE_TIMEOUT_HOURS,
  SESSION_IDLE_TIMEOUT_MINUTES,
  SESSION_RETENTION_DAYS,
  SESSION_TOUCH_INTERVAL_SECONDS,
} from "@jobpilot/core";
import {
  createSession,
  listSessions,
  prisma,
  pruneSessions,
  readSession,
  revokeSession,
  sessionStatus,
  sweepExpiredSessions,
  touchSession,
} from "../src/index.js";

// These cases hit a local Postgres, which regularly takes longer than the 5s
// default on this machine.
vi.setConfig({ testTimeout: 30_000 });

const stamp = `sessions-${Date.now()}`;
let counter = 0;
const userIds: string[] = [];

async function makeUser(label = "owner"): Promise<string> {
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

const T0 = new Date("2026-11-25T09:00:00.000Z");
const minutes = (n: number) => new Date(T0.getTime() + n * 60_000);

afterAll(async () => {
  // Sessions cascade with their owner.
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe("gate 40: a session is a row that can be killed on its own", () => {
  it("opens a session with its own id and an absolute deadline", async () => {
    const userId = await makeUser();
    const session = await createSession({
      userId,
      ip: "203.0.113.5",
      userAgent: "Mozilla/5.0 Chrome/140 Windows",
      now: T0,
    });

    expect(session.id).toBeTruthy();
    expect(session.expiresAt.getTime()).toBe(
      T0.getTime() + SESSION_ABSOLUTE_TIMEOUT_HOURS * 60 * 60_000,
    );
    expect(
      await sessionStatus({ sessionId: session.id, userId, now: minutes(1) }),
    ).toBe("ACTIVE");

    // Another account cannot claim it, and learns nothing from trying.
    expect(
      await sessionStatus({ sessionId: session.id, userId: await makeUser("other"), now: minutes(1) }),
    ).toBeNull();
  });

  it("ends a session that idled past the window, and a touch inside it keeps it alive", async () => {
    const userId = await makeUser();
    const session = await createSession({ userId, now: T0 });

    expect(
      await sessionStatus({
        sessionId: session.id,
        userId,
        now: minutes(SESSION_IDLE_TIMEOUT_MINUTES + 1),
      }),
    ).toBe("IDLE_EXPIRED");

    // A read one second in does not rewrite lastSeenAt...
    expect(await touchSession({ sessionId: session.id, userId, now: minutes(0.02) })).toBe(false);
    // ...but one after the touch interval does.
    const touchedAt = new Date(T0.getTime() + (SESSION_TOUCH_INTERVAL_SECONDS + 1) * 1000);
    expect(await touchSession({ sessionId: session.id, userId, now: touchedAt })).toBe(true);
    expect(
      await sessionStatus({
        sessionId: session.id,
        userId,
        now: new Date(touchedAt.getTime() + (SESSION_IDLE_TIMEOUT_MINUTES - 1) * 60_000),
      }),
    ).toBe("ACTIVE");
  });

  it("ends a session at its absolute deadline however recently it was used", async () => {
    const userId = await makeUser();
    // The session is used right before its deadline, so idleness cannot be the
    // reason it is refused: only the absolute deadline is left.
    const deadline = new Date(
      T0.getTime() + SESSION_ABSOLUTE_TIMEOUT_HOURS * 60 * 60_000,
    );
    const session = await createSession({ userId, now: T0 });
    // Actively used one minute before the deadline...
    expect(
      await touchSession({ sessionId: session.id, userId, now: new Date(deadline.getTime() - 60_000) }),
    ).toBe(true);

    expect(
      await sessionStatus({ sessionId: session.id, userId, now: new Date(deadline.getTime() - 1_000) }),
    ).toBe("ACTIVE");
    expect(
      await sessionStatus({ sessionId: session.id, userId, now: deadline }),
    ).toBe("ABSOLUTE_EXPIRED");
  });

  it("revokes one device and leaves the other working", async () => {
    const owner = await makeUser();
    const other = await makeUser("other");
    const laptop = await createSession({ userId: owner, ip: "203.0.113.10", now: T0 });
    const phone = await createSession({ userId: owner, ip: "203.0.113.11", now: T0 });

    // The id alone is not enough: another account's revoke changes nothing.
    expect(await revokeSession({ sessionId: phone.id, userId: other, now: minutes(1) })).toBeNull();
    expect(
      await sessionStatus({ sessionId: phone.id, userId: owner, now: minutes(1) }),
    ).toBe("ACTIVE");

    const revoked = await revokeSession({ sessionId: phone.id, userId: owner, now: minutes(2) });
    expect(revoked?.id).toBe(phone.id);

    expect(
      await sessionStatus({ sessionId: phone.id, userId: owner, now: minutes(3) }),
    ).toBe("REVOKED");
    // The owner is still signed in on the laptop.
    expect(
      await sessionStatus({ sessionId: laptop.id, userId: owner, now: minutes(3) }),
    ).toBe("ACTIVE");

    // Revoking twice answers the same timestamp instead of failing.
    expect(await revokeSession({ sessionId: phone.id, userId: owner, now: minutes(4) })).toEqual(
      revoked,
    );
  });

  it("lists only this account's sessions and marks the current one", async () => {
    const owner = await makeUser();
    const other = await makeUser("other");
    const laptop = await createSession({
      userId: owner,
      ip: "203.0.113.10",
      userAgent: "Mozilla/5.0 Firefox/141 Linux",
      now: T0,
    });
    const phone = await createSession({
      userId: owner,
      ip: "203.0.113.11",
      userAgent: "Mozilla/5.0 Safari/605 iPhone",
      now: minutes(5),
    });
    await revokeSession({ sessionId: phone.id, userId: owner, now: minutes(6) });

    const rows = await listSessions({ userId: owner, currentSessionId: laptop.id, now: minutes(7) });
    // Newest first, and the other account's sessions are not visible at all.
    expect(rows.map((row) => row.id)).toEqual([phone.id, laptop.id]);
    expect(rows[0]).toMatchObject({
      id: phone.id,
      ip: "203.0.113.11",
      userAgent: "Mozilla/5.0 Safari/605 iPhone",
      state: "REVOKED",
      current: false,
    });
    expect(rows[1]).toMatchObject({ id: laptop.id, current: true, state: "ACTIVE" });

    expect(await listSessions({ userId: other, currentSessionId: laptop.id })).toEqual([]);
  });

  it("prunes only sessions whose absolute deadline is long past", async () => {
    const userId = await makeUser();
    const stale = await createSession({
      userId,
      now: new Date(Date.now() - 40 * 24 * 60 * 60_000),
    });
    const live = await createSession({ userId });

    const removed = await pruneSessions(new Date(Date.now() - 30 * 24 * 60 * 60_000));

    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await prisma.session.count({ where: { id: stale.id } })).toBe(0);
    expect(await prisma.session.count({ where: { id: live.id } })).toBe(1);
  });
});

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** `SESSION_RETENTION_DAYS` expressed in milliseconds. */
const RETENTION_MS = SESSION_RETENTION_DAYS * 24 * 60 * 60_000;

/**
 * A creation time whose absolute deadline is exactly `ms` before `now` — the
 * deadline is the creation time plus the absolute timeout. Taking `now` as an
 * argument keeps the boundary case exact instead of a few milliseconds adrift.
 */
const createdAgo = (now: Date, ms: number) =>
  new Date(now.getTime() - ms - SESSION_ABSOLUTE_TIMEOUT_HOURS * 60 * 60_000);

describe("gate 43: the retention sweep runs, and collects only what cannot authenticate", () => {
  it("removes long-expired sessions and keeps live ones", async () => {
    const userId = await makeUser();
    const now = new Date();

    // Deadline more than a month past: only history, never a credential again.
    const longExpired = await createSession({
      userId,
      now: createdAgo(now, RETENTION_MS + 7 * 24 * 60 * 60_000),
    });
    // Expired two days ago, but inside the retention window: still kept.
    const recentlyExpired = await createSession({ userId, now: createdAgo(now, 2 * 24 * 60 * 60_000) });
    // A session in use right now.
    const live = await createSession({ userId, now });

    const removed = await sweepExpiredSessions({ now });

    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await prisma.session.count({ where: { id: longExpired.id } })).toBe(0);
    expect(await prisma.session.count({ where: { id: recentlyExpired.id } })).toBe(1);
    expect(await prisma.session.count({ where: { id: live.id } })).toBe(1);
  });

  it("keeps a session sitting exactly on the retention boundary", async () => {
    const userId = await makeUser();
    const now = new Date();
    // `now - RETENTION_MS` was this session's creation time, so its absolute
    // deadline is the cutoff itself. The sweep deletes strictly before it.
    const onBoundary = await createSession({ userId, now: createdAgo(now, RETENTION_MS) });

    await sweepExpiredSessions({ now });

    expect(await prisma.session.count({ where: { id: onBoundary.id } })).toBe(1);
  });

  it("is wired into the worker's recurring tick, not merely available", async () => {
    // The bug this closes was a tested function nobody called, which no unit test
    // of the function can catch. The worker entrypoint runs `main()` on import, so
    // the call site is checked in the source: the tick must prune, and must do it
    // before it spends the tick's submission slots.
    const worker = readFileSync(path.join(repoRoot, "apps/worker/src/index.ts"), "utf8");
    const sweepAt = worker.indexOf("await sweepExpiredSessions(");
    expect(sweepAt, "the worker tick must call sweepExpiredSessions").toBeGreaterThan(-1);

    const tickAt = worker.indexOf("await boss.work(AUTOPILOT_QUEUE");
    const runAt = worker.indexOf("await runScheduledTick(");
    expect(tickAt).toBeGreaterThan(-1);
    expect(runAt).toBeGreaterThan(-1);
    // Inside the tick handler, and ahead of the autopilot run it hosts.
    expect(sweepAt).toBeGreaterThan(tickAt);
    expect(sweepAt).toBeLessThan(runAt);
  });
});

describe("gate 44: one read answers both questions a request asks", () => {
  it("returns the session state and the account's current version together", async () => {
    const userId = await makeUser();
    const session = await createSession({ userId, now: T0 });

    expect(await readSession({ sessionId: session.id, userId, now: minutes(1) })).toEqual({
      state: "ACTIVE",
      sessionVersion: 0,
    });

    // The version is read from the account, not copied onto the session: bumping
    // it — which is what a password change does — shows on the very next read.
    await prisma.user.update({
      where: { id: userId },
      data: { sessionVersion: { increment: 1 } },
    });
    expect(await readSession({ sessionId: session.id, userId, now: minutes(1) })).toEqual({
      state: "ACTIVE",
      sessionVersion: 1,
    });
  });

  it("reports the same states as sessionStatus, from that one read", async () => {
    const userId = await makeUser();
    const session = await createSession({ userId, now: T0 });
    const deadline = session.expiresAt;

    // Nothing seen since creation: idle past the window.
    expect((await readSession({ sessionId: session.id, userId, now: minutes(31) }))?.state).toBe(
      "IDLE_EXPIRED",
    );

    // Used two minutes before the deadline: still active, because the idle clock
    // is what expired, not the absolute one.
    expect(
      await touchSession({
        sessionId: session.id,
        userId,
        now: new Date(deadline.getTime() - 2 * 60_000),
      }),
    ).toBe(true);
    expect(
      (await readSession({ sessionId: session.id, userId, now: new Date(deadline.getTime() - 1_000) }))
        ?.state,
    ).toBe("ACTIVE");

    // The absolute deadline wins however recent the use was.
    expect((await readSession({ sessionId: session.id, userId, now: deadline }))?.state).toBe(
      "ABSOLUTE_EXPIRED",
    );

    await revokeSession({ sessionId: session.id, userId, now: minutes(32) });
    expect((await readSession({ sessionId: session.id, userId, now: minutes(33) }))?.state).toBe(
      "REVOKED",
    );
  });

  it("answers null for an unknown id and for another account's session", async () => {
    const userId = await makeUser();
    const other = await makeUser("other");
    const session = await createSession({ userId, now: T0 });

    expect(await readSession({ sessionId: session.id, userId: other, now: minutes(1) })).toBeNull();
    expect(
      await readSession({ sessionId: "no-such-session", userId, now: minutes(1) }),
    ).toBeNull();
  });

  it("touches with one conditional update that only moves a stale clock", async () => {
    const userId = await makeUser();
    const session = await createSession({ userId, now: T0 });
    const lastSeenAt = async (): Promise<Date> => {
      const row = await prisma.session.findUnique({
        where: { id: session.id },
        select: { lastSeenAt: true },
      });
      if (!row) throw new Error("session disappeared");
      return row.lastSeenAt;
    };

    // Inside the once-a-minute window: the predicate matches nothing, so the write
    // is skipped and the stored clock is untouched.
    expect(await touchSession({ sessionId: session.id, userId, now: minutes(0.5) })).toBe(false);
    expect((await lastSeenAt()).getTime()).toBe(T0.getTime());

    expect(await touchSession({ sessionId: session.id, userId, now: minutes(2) })).toBe(true);
    expect((await lastSeenAt()).getTime()).toBe(minutes(2).getTime());

    // And again immediately: the row was just seen, so nothing is written.
    expect(await touchSession({ sessionId: session.id, userId, now: minutes(2.5) })).toBe(false);
    expect((await lastSeenAt()).getTime()).toBe(minutes(2).getTime());
  });

  it("never touches a revoked session or another account's", async () => {
    const userId = await makeUser();
    const other = await makeUser("other");
    const session = await createSession({ userId, now: T0 });

    expect(await touchSession({ sessionId: session.id, userId: other, now: minutes(5) })).toBe(false);

    await revokeSession({ sessionId: session.id, userId, now: minutes(5) });
    expect(await touchSession({ sessionId: session.id, userId, now: minutes(6) })).toBe(false);
  });
});
