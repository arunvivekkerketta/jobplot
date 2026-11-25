import { NextResponse } from "next/server";
import { z } from "zod";
import { consumePasswordResetToken } from "@jobpilot/db";

export const dynamic = "force-dynamic";

const resetSchema = z.object({
  token: z.string().min(20).max(200),
  newPassword: z.string().min(12, "must be at least 12 characters").max(200),
});

/**
 * Redeems an operator-issued reset link. Public by design: the token is the
 * credential. A missing, used or expired token gets the same answer, so the
 * response cannot be used to probe the token table.
 */
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body must be JSON" }, { status: 400 });
  }

  const parsed = resetSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", issues: parsed.error.issues },
      { status: 422 },
    );
  }

  const result = await consumePasswordResetToken({
    token: parsed.data.token,
    newPassword: parsed.data.newPassword,
  });

  if (result.status === "INVALID_TOKEN") {
    return NextResponse.json(
      { error: "This reset link is invalid, used or expired." },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  return NextResponse.json(
    { status: result.status, sessionVersion: result.sessionVersion },
    { headers: { "Cache-Control": "no-store" } },
  );
}
