import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { isSameOriginRequest } from "@/lib/origin";

/**
 * The one entry point for every route that needs a session: a same-origin request
 * and a JSON body are required for a mutation, while a read only needs the
 * session. Centralising it means a new route cannot silently ship without the
 * cross-site check that only the Auto-Pilot route used to have (M1).
 */
/** The verified caller: the account, and the device session the token names. */
export interface GuardedRequest {
  userId: string;
  /** Null only for a token issued before per-session revocation (gate 40). */
  sessionId: string | null;
}

export async function requireUserRequest(
  req: Request,
): Promise<GuardedRequest | Response> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const sessionId = session?.sessionId ?? null;

  if (req.method !== "GET") {
    if (!isSameOriginRequest(req)) {
      return NextResponse.json({ error: "Cross-origin request refused" }, { status: 403 });
    }
    // A body-less request (a DELETE that carries its target in the query string)
    // has nothing to parse, so it needs no content type.
    const hasBody = Number(req.headers.get("content-length") ?? "0") > 0;
    const contentType = req.headers.get("content-type") ?? "";
    if (hasBody && !contentType.includes("application/json")) {
      return NextResponse.json(
        { error: "Content-Type must be application/json" },
        { status: 415 },
      );
    }
  }

  return { userId, sessionId };
}
