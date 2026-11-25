import Link from "next/link";
import { prisma } from "@jobpilot/db";
import { requireUser } from "@/lib/session";
import { summarizeProfile } from "@/lib/factsSummary";

export const metadata = { title: "Profile" };

export const dynamic = "force-dynamic";

export default async function ProfilePage() {
  const { userId } = await requireUser();
  const profile = await prisma.profile.findUnique({ where: { userId } });
  // One profile per account, so this count is the caller's own Fact Index; a
  // global `fact.count()` leaked every tenant's total on the profile page.
  const factCount = profile
    ? await prisma.fact.count({ where: { profileId: profile.id } })
    : 0;

  if (!profile) {
    return (
      <div className="mx-auto max-w-lg" data-testid="profile-empty">
        <div className="card space-y-4 p-8 text-center">
          <p className="eyebrow">Getting started</p>
          <h1 className="text-2xl font-semibold tracking-tight">Master profile</h1>
          <p className="text-sm leading-relaxed text-ink-soft">
            No profile yet. Import your JSON Resume to build the Fact Index.
          </p>
          <Link href="/profile/import" className="btn-primary">
            Import JSON Resume
          </Link>
        </div>
      </div>
    );
  }

  const summary = summarizeProfile(profile.jsonResume);

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-2">
        <div className="card" data-testid="profile-card">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="eyebrow">Profile</p>
              <h1 className="mt-1 text-2xl font-semibold tracking-tight">
                Master profile
              </h1>
            </div>
            <Link href="/profile/import" className="btn-secondary">
              Re-import / edit JSON
            </Link>
          </div>

          <dl className="mt-5 grid grid-cols-2 gap-3 text-sm">
            <div className="rounded-xl border border-line bg-surface-muted px-4 py-3">
              <dt className="stat-label">Name</dt>
              <dd className="mt-1 font-medium" data-testid="profile-name">
                {String(
                  (profile.jsonResume as { basics?: { name?: string } }).basics
                    ?.name ?? "",
                )}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-surface-muted px-4 py-3">
              <dt className="stat-label">Version</dt>
              <dd className="mt-1 font-medium" data-testid="profile-version">
                {profile.version}
              </dd>
            </div>
          </dl>
        </div>

        <div className="card">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <h2 className="card-title">Fact Index</h2>
              <p className="mt-1 max-w-md text-sm leading-relaxed text-ink-soft">
                Every generated claim must trace back to these facts.
              </p>
            </div>
            <div className="text-right">
              <span className="stat-value">{summary.totalFacts}</span>
              <span className="stat-label">facts indexed</span>
            </div>
          </div>
          {factCount !== summary.totalFacts && (
            <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 ring-1 ring-inset ring-amber-200">
              The fact table holds {factCount} rows for this profile. Re-import to
              bring the index back in step.
            </p>
          )}
        </div>
      </div>

      <aside className="space-y-6">
        <div className="card" data-testid="fact-summary">
          <h2 className="card-title">Facts by kind</h2>
          <ul className="mt-3 space-y-1.5 text-sm">
            {Object.entries(summary.countsByKind).map(([kind, count]) => (
              <li key={kind} className="flex justify-between gap-3">
                <span className="text-ink-soft">{kind}</span>
                <span className="font-medium tabular-nums">{count}</span>
              </li>
            ))}
          </ul>
        </div>
        <div className="card" data-testid="skill-years">
          <h2 className="card-title">Years of experience — top skills</h2>
          <ul className="mt-3 space-y-1.5 text-sm">
            {summary.topSkills.map((s) => (
              <li key={s.skill} className="flex justify-between gap-3">
                <span className="text-ink-soft">{s.skill}</span>
                <span className="font-medium tabular-nums">
                  {s.years.toFixed(1)} yr
                </span>
              </li>
            ))}
          </ul>
        </div>
      </aside>
    </div>
  );
}
