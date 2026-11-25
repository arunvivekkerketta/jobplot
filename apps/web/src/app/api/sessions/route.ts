import { NextResponse } from "next/server";
import { listSessions } from "@jobpilot/db";
import { requireUserRequest } from "@/lib/guard";

export const dynamic = "force-dynamic";

/**
 * Gate 40: the device list. Every session of this account, with the address and
 * user agent it was opened from, when it was last used, and which one is the
 * caller — enough to recognise a device that is not the owner's before revoking
 * it with `DELETE /api/sessions/:id`.
 *
 * Scoped to the session's account, never a query parameter, and `no-store`: the
 * list is personal data.
 */
export async function GET(req: Request) {
  const guarded = await requireUserRequest(req);
  if (guarded instanceof Response) return guarded;

  const sessions = await listSessions({
    userId: guarded.userId,
    currentSessionId: guarded.sessionId,
  });

  return NextResponse.json(
    { sessions, currentSessionId: guarded.sessionId },
    { headers: { "Cache-Control": "no-store" } },
  );
}
