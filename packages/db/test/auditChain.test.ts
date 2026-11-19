import { afterAll, describe, expect, it } from "vitest";
import { prisma, verifyAuditChain, writeAudit } from "../src/index.js";

/**
 * Gate 34 — the audit log is append-only and tamper-evident.
 *
 * The database trigger chains every insert; a second trigger rejects UPDATE and
 * DELETE. The verifier recomputes the chain from the stored columns, so even a
 * path that manages to alter a row is detectable. The tamper case disables the
 * immutability trigger inside a transaction, edits one row, verifies, and rolls
 * the whole transaction back, leaving the real log untouched.
 */

const stamp = `auditchain-${Date.now()}`;

afterAll(async () => {
  // Audit rows are append-only: nothing to clean up here.
  await prisma.$disconnect();
});

class RollbackTamper extends Error {}

describe("the audit log chain", () => {
  it("links each insert to the previous hash and verifies intact", async () => {
    for (const index of [1, 2, 3]) {
      await writeAudit({
        actor: "SYSTEM",
        action: `${stamp}.append`,
        entityType: "AuditChainTest",
        payload: { index },
      });
    }

    const ours = await prisma.auditLog.findMany({
      where: { action: `${stamp}.append` },
      orderBy: { seq: "asc" },
      select: { seq: true, prevHash: true, hash: true },
    });
    expect(ours).toHaveLength(3);
    expect(ours[0]?.hash).toMatch(/^[0-9a-f]{64}$/);

    // Other test files insert concurrently, so the three rows need not be adjacent:
    // continuity is checked over every row from our first insert to the tip.
    const window = await prisma.auditLog.findMany({
      where: { seq: { gte: ours[0]!.seq } },
      orderBy: { seq: "asc" },
      select: { prevHash: true, hash: true },
    });
    expect(window.length).toBeGreaterThanOrEqual(3);
    for (let index = 1; index < window.length; index += 1) {
      expect(window[index]?.prevHash).toBe(window[index - 1]?.hash);
    }

    const verified = await verifyAuditChain();
    expect(verified.checked).toBeGreaterThanOrEqual(3);
    expect(verified.brokenSeq).toBeNull();
  });

  it("refuses UPDATE and DELETE at the database", async () => {
    const tip = await prisma.auditLog.findFirstOrThrow({
      orderBy: { seq: "desc" },
      select: { id: true },
    });

    await expect(
      prisma.auditLog.update({
        where: { id: tip.id },
        data: { payload: { tampered: true } },
      }),
    ).rejects.toThrow(/append-only/i);

    await expect(prisma.auditLog.delete({ where: { id: tip.id } })).rejects.toThrow(
      /append-only/i,
    );
  });

  it("detects a hash mismatch when a row is altered", async () => {
    let detectedBrokenSeq: string | null | undefined;

    await prisma
      .$transaction(async (tx) => {
        // Test-only: the app role owns the table here, so the trigger can be
        // suspended inside this transaction. The rollback restores both it and
        // the row before anything is committed.
        await tx.$executeRawUnsafe('ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_immutable"');
        const target = await tx.auditLog.findFirstOrThrow({
          orderBy: { seq: "desc" },
          select: { id: true },
        });
        await tx.auditLog.update({
          where: { id: target.id },
          data: { payload: { tampered: stamp } },
        });
        const [row] = await tx.$queryRaw<Array<{ checked: bigint; broken_seq: bigint | null }>>`
          SELECT checked, broken_seq FROM audit_chain_verify()
        `;
        detectedBrokenSeq = row?.broken_seq == null ? null : String(row.broken_seq);
        throw new RollbackTamper("rollback");
      })
      .catch((error: unknown) => {
        if (!(error instanceof RollbackTamper)) throw error;
      });

    expect(detectedBrokenSeq).toBeTypeOf("string");
  });
});
