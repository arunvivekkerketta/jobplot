import { NextResponse } from "next/server";
import { LOGIN_FAILURE_WINDOW_MINUTES } from "@jobpilot/core";
import { reauthenticate } from "@jobpilot/db";

/**
 * The one gate for sensitive changes made from an existing session. Returns a
 * response when the action must be refused, or null when the password verified.
 * The same per-address lockout used for sign-in and password change applies, so
 * a stolen cookie cannot brute-force the password through these endpoints.
 */
export async function requireStepUp(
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

  const result = await reauthenticate({ userId, password });
  if (result.status === "OK") return null;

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
