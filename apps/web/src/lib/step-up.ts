import { NextResponse } from "next/server";
import { LOGIN_FAILURE_WINDOW_MINUTES } from "@jobpilot/core";
import { reauthenticate } from "@jobpilot/db";
import { clientIp } from "@/lib/client-ip";
import { sessionKeyFor } from "@/lib/session-key";

/**
 * The one gate for sensitive changes made from an existing session. Returns a
 * response when the action must be refused, or null when the password verified.
 *
 * A stolen cookie used to be able to send five wrong passwords here and lock the
 * owner out for fifteen minutes. The attempt is now throttled on this session and
 * on the caller's address first, and only a failure that was actually checked
 * counts toward the account lock (gate 39); the account lock stays as the last
 * resort for an attempt no single session or address explains.
 */
export async function requireStepUp(
  req: Request,
  userId: string,
  password: string | undefined,
): Promise<Response | null> {
  if (!password) {
    return NextResponse.json(
      {
        error:
          "Re-authenticate with your current password to enable submissions, switch to AUTOPILOT or unlock a portal.",
      },
      { status: 403 },
    );
  }

  const result = await reauthenticate({
    userId,
    password,
    sessionKey: sessionKeyFor(req),
    ip: clientIp(req),
  });
  if (result.status === "OK") return null;

  if (result.status === "THROTTLED") {
    return NextResponse.json(
      {
        error:
          result.scope === "SESSION"
            ? "Too many failed attempts in this session. Sign in again or try later."
            : "Too many failed attempts from this address. Try again later.",
      },
      {
        status: 429,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": String(result.retryAfterSeconds),
        },
      },
    );
  }

  if (result.status === "LOCKED") {
    return NextResponse.json(
      { error: "Too many failed attempts. Try again later." },
      {
        status: 429,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": String(LOGIN_FAILURE_WINDOW_MINUTES * 60),
        },
      },
    );
  }

  if (result.status === "UNKNOWN_USER") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return NextResponse.json({ error: "Current password is incorrect." }, { status: 403 });
}
