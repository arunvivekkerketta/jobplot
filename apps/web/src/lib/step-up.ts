import { NextResponse } from "next/server";
import { LOGIN_FAILURE_WINDOW_MINUTES } from "@jobpilot/core";
import { notifyStepUpThrottled } from "@jobpilot/autopilot";
import { reauthenticate, writeAudit } from "@jobpilot/db";
import { clientIp } from "@/lib/client-ip";
import { sessionKeyFor } from "@/lib/session-key";

/**
 * The answer for a throttled step-up, shared by the step-up gate below and the
 * password change route (gate 48), so both paths refuse and notify the same way.
 *
 * Gate 45: a throttled step-up is the one signal that somebody is holding a
 * session and guessing the password — the data layer already refuses them, so
 * without this the owner is silently protected and never told. The owner is told
 * with codes only (no address, no cookie, no email, I7), and the delivery attempt
 * is audited like every other notification.
 *
 * The refusal stands even if the alert cannot be recorded or delivered: the
 * throttle is the security decision, and a webhook problem must not turn a 429
 * into a 500 or, worse, into a pass.
 */
export async function stepUpThrottledResponse(
  userId: string,
  result: { scope: "SESSION" | "IP"; retryAfterSeconds: number },
): Promise<Response> {
  try {
    await notifyStepUpThrottled(
      {
        scope: result.scope,
        retryAfterMinutes: Math.max(1, Math.round(result.retryAfterSeconds / 60)),
      },
      {
        audit: async (payload) =>
          writeAudit({
            actor: "SYSTEM",
            action: "auth.reauthenticate.notified",
            entityType: "User",
            entityId: userId,
            actorUserId: userId,
            payload,
          }),
      },
    );
  } catch (error) {
    console.error(
      "[step-up] could not notify the owner:",
      error instanceof Error ? error.message : "unknown error",
    );
  }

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
    return stepUpThrottledResponse(userId, result);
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
