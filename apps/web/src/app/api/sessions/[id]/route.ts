import { NextResponse } from "next/server";
import { revokeSession, writeAudit } from "@jobpilot/db";
import { requireUserRequest } from "@/lib/guard";

export const dynamic = "force-dynamic";

/**
 * Gate 40: kill exactly one device. The id is matched against the caller's own
 * sessions, so another account's session answers 404 exactly like an id that does
 * not exist; every other session of the caller keeps working.
 *
 * Revoking the caller's own session is allowed (that is "sign out this device")
 * and is reported back as `self: true` so the page can sign out locally.
 */
export async function DELETE(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const guarded = await requireUserRequest(req);
  if (guarded instanceof Response) return guarded;
  const { id } = await context.params;

  const revoked = await revokeSession({
    sessionId: id,
    userId: guarded.userId,
    reason: "user",
  });
  if (!revoked) {
    return NextResponse.json(
      { error: "Unknown session" },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }

  const self = revoked.id === guarded.sessionId;
  await writeAudit({
    actor: "USER",
    action: "auth.session.revoked",
    entityType: "Session",
    entityId: revoked.id,
    actorUserId: guarded.userId,
    // The id and whether it was the caller's own device. No address, user agent or
    // token material is copied into the append-only chain (I7).
    payload: { self },
  });

  return NextResponse.json(
    { id: revoked.id, revokedAt: revoked.revokedAt.toISOString(), self },
    { headers: { "Cache-Control": "no-store" } },
  );
}
