import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma, writeAudit } from "@jobpilot/db";
import { requireUserRequest } from "@/lib/guard";
import { requireStepUp } from "@/lib/step-up";

export async function GET(req: Request) {
  const guarded = await requireUserRequest(req);
  if (guarded instanceof Response) return guarded;
  const { userId } = guarded;
  const settings = await prisma.settings.upsert({
    where: { userId },
    update: {},
    create: { userId },
  });
  return NextResponse.json(settings);
}

const putSchema = z.object({
  // AUTOPILOT is what makes the scheduled worker tick pick this user up (8.2).
  mode: z.enum(["COPILOT", "AUTOPILOT"]).optional(),
  dailyCap: z.number().int().min(1, "must be 1 to 25").max(25, "must be 1 to 25").optional(),
  matchThreshold: z.number().int().min(0, "must be 0 to 100").max(100, "must be 0 to 100").optional(),
  killSwitch: z.boolean().optional(),
  // Auto-Pilot cannot unlock a portal while this is off (I3).
  allowSubmit: z.boolean().optional(),
  /** Required when the change enables unattended submission. */
  currentPassword: z.string().min(1).max(200).optional(),
});

export async function PUT(req: Request) {
  const guarded = await requireUserRequest(req);
  if (guarded instanceof Response) return guarded;
  const { userId } = guarded;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body must be JSON" }, { status: 400 });
  }

  const parsed = putSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", issues: parsed.error.issues },
      { status: 422 },
    );
  }

  const before = await prisma.settings.upsert({
    where: { userId },
    update: {},
    create: { userId },
  });

  const { currentPassword, ...updates } = parsed.data;
  // Step-up only when the change makes unattended submission possible: turning
  // allowSubmit on, or moving into AUTOPILOT. Safety-off changes stay one click
  // so a stolen session cannot be used to make the account *less* safe either.
  const enablingSubmit = updates.allowSubmit === true && !before.allowSubmit;
  const enablingAutopilot = updates.mode === "AUTOPILOT" && before.mode !== "AUTOPILOT";
  if (enablingSubmit || enablingAutopilot) {
    const denied = await requireStepUp(req, userId, currentPassword);
    if (denied) return denied;
  }

  const after = await prisma.settings.update({
    where: { userId },
    data: updates,
  });

  await writeAudit({
    actor: "USER",
    action: "settings.update",
    entityType: "Settings",
    entityId: userId,
    actorUserId: userId,
    payload: { before, after },
  });

  return NextResponse.json(after);
}
