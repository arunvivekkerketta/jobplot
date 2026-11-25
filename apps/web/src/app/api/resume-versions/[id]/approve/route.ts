import { NextResponse } from "next/server";
import { approveResumeVersion, findResumeVersion, prisma } from "@jobpilot/db";
import { requireUserRequest } from "@/lib/guard";

export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const guarded = await requireUserRequest(req);
  if (guarded instanceof Response) return guarded;
  const { userId } = guarded;

  const { id } = await context.params;

  // Scope in the query itself: a version id alone must never load, or grant
  // access to, another account's version.
  const profile = await prisma.profile.findUnique({
    where: { userId },
    select: { id: true },
  });
  const version = profile
    ? await findResumeVersion({ id, profileId: profile.id })
    : null;
  if (!version) {
    return NextResponse.json({ error: "Unknown resume version" }, { status: 404 });
  }

  const approved = await approveResumeVersion({ id: version.id, userId });
  if (!approved) {
    return NextResponse.json({ error: "Unknown resume version" }, { status: 404 });
  }
  return NextResponse.json({
    id: approved.id,
    approvedAt: approved.approvedAt?.toISOString() ?? null,
  });
}