import { NextResponse } from "next/server";
import { z } from "zod";
import { LOGIN_FAILURE_WINDOW_MINUTES } from "@jobpilot/core";
import { changePassword } from "@jobpilot/db";
import { clientIp } from "@/lib/client-ip";
import { requireUserRequest } from "@/lib/guard";
import { sessionKeyFor } from "@/lib/session-key";
import { stepUpThrottledResponse } from "@/lib/step-up";

export const dynamic = "force-dynamic";

const changeSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  // Argon2 makes the stored form irrelevant to the policy; this is the floor for
  // what a person can actually remember and type.
  newPassword: z.string().min(12, "must be at least 12 characters").max(200),
});

export async function POST(req: Request) {
  const guarded = await requireUserRequest(req);
  if (guarded instanceof Response) return guarded;
  const { userId } = guarded;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body must be JSON" }, { status: 400 });
  }

  const parsed = changeSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", issues: parsed.error.issues },
      { status: 422 },
    );
  }

  // The change is a step-up: it is throttled on this session and this address
  // before the password is checked (gate 48), so a stolen cookie cannot spend the
  // owner's account allowance guessing the current password.
  const result = await changePassword({
    userId,
    currentPassword: parsed.data.currentPassword,
    newPassword: parsed.data.newPassword,
    sessionKey: sessionKeyFor(req),
    ip: clientIp(req),
  });

  if (result.status === "THROTTLED") {
    return stepUpThrottledResponse(userId, result);
  }

  if (result.status === "WRONG_PASSWORD") {
    return NextResponse.json(
      { error: "Current password is incorrect" },
      { status: 403, headers: { "Cache-Control": "no-store" } },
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
    // The session named an account that no longer exists: treat it as signed out.
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return NextResponse.json(
    { status: result.status, sessionVersion: result.sessionVersion, signedOut: true },
    { headers: { "Cache-Control": "no-store" } },
  );
}
