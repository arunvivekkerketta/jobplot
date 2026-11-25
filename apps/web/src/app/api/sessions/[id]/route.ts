import { NextResponse } from "next/server";
import { revokeSession, writeAudit } from "@jobpilot/db";
import { requireUserRequest } from "@/lib/guard";
import { requireStepUp } from "@/lib/step-up";

export const dynamic = "force-dynamic";

/**
 * The password a step-up request carried, if any. A DELETE from the page that
 * signs out this device has no body at all, so absence is normal and is reported
 * as `undefined`; the step-up gate turns that into a 403 with instructions.
 */
async function readPassword(req: Request): Promise<string | undefined> {
  const raw = await req.text().catch(() => "");
  if (!raw.trim()) return undefined;
  try {
    const body = JSON.parse(raw) as { password?: unknown };
    return typeof body?.password === "string" ? body.password : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Gate 40: kill exactly one device. The id is matched against the caller's own
 * sessions, so another account's session answers 404 exactly like an id that does
 * not exist; every other session of the caller keeps working.
 *
 * Revoking the caller's own session is allowed without a password (that is "sign
 * out this device") and is reported back as `self: true` so the page can sign out
 * locally.
 *
 * Gate 50: revoking *another* device is a destructive action on a session the
 * caller may not be the person behind — a stolen cookie could otherwise sign the
 * real owner out everywhere. It now requires step-up re-authentication, the same
 * gate the settings page uses for sensitive changes: the session and address
 * throttles apply, and a wrong password means nothing is revoked.
 */
export async function DELETE(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const guarded = await requireUserRequest(req);
  if (guarded instanceof Response) return guarded;
  const { id } = await context.params;

  // A token from before per-device sessions names no device, so it can never be
  // the "self" case: it must re-authenticate like any other foreign revoke.
  const targetsSelf = guarded.sessionId !== null && id === guarded.sessionId;
  if (!targetsSelf) {
    const refused = await requireStepUp(req, guarded.userId, await readPassword(req));
    if (refused) return refused;
  }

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
    // The id, whether it was the caller's own device, and whether the revoke was
    // re-authenticated. No address, user agent or token material is copied into
    // the append-only chain (I7).
    payload: { self, stepUp: !self },
  });

  return NextResponse.json(
    { id: revoked.id, revokedAt: revoked.revokedAt.toISOString(), self },
    { headers: { "Cache-Control": "no-store" } },
  );
}
