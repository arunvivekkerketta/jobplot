import Link from "next/link";
import { requireUser } from "@/lib/session";
import { loadGap } from "@/lib/gap";

export const dynamic = "force-dynamic";
export const metadata = { title: "Skills" };

export default async function SkillsPage() {
  const { userId } = await requireUser();

  const { profile, matches, gap, have, missing, projects } = await loadGap(userId);

  if (!profile) {
    return (
      <div className="space-y-5" data-testid="skills-page">
        <div>
          <p className="eyebrow">Workspace</p>
          <h1 className="page-title mt-1">Skills</h1>
        </div>
        <div className="empty-state" data-testid="skills-needs-profile">
          <p>
            Import your profile first, then this page compares what postings ask
            for with what you can prove.
          </p>
          <Link href="/profile/import" className="btn-primary mt-4">
            Import profile
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6" data-testid="skills-page">
      <div className="page-header">
        <div>
          <p className="eyebrow">Workspace</p>
          <h1 className="page-title mt-1">Skills</h1>
          <p className="page-lede">
            What the {matches.length} postings closest to your profile ask for,
            checked against the facts you have supplied.
          </p>
        </div>
      </div>

      {gap.length === 0 ? (
        <p className="empty-state" data-testid="skills-empty">
          No scored postings yet. Recompute matches on the Matches page first.
        </p>
      ) : (
        <div className="grid gap-6 lg:grid-cols-2">
          <section className="card" data-testid="skills-have">
            <h2 className="card-title">Skills you already have that jobs ask for</h2>
            {have.length === 0 ? (
              <p className="mt-2 text-sm text-ink-soft">None of the requested skills are in your profile yet.</p>
            ) : (
              <ul className="mt-3 space-y-1 text-sm">
                {have.map((entry) => (
                  <li key={entry.keyword} className="flex justify-between gap-3">
                    <span>{entry.keyword}</span>
                    <span className="text-ink-soft">{entry.jobsMentioning} posting(s)</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="card" data-testid="skills-missing">
            <h2 className="card-title">Skills to learn (most requested first)</h2>
            {missing.length === 0 ? (
              <p className="mt-2 text-sm text-ink-soft">Nothing missing from the postings scored so far.</p>
            ) : (
              <ul className="mt-3 space-y-1 text-sm">
                {missing.map((entry) => (
                  <li key={entry.keyword} className="flex justify-between gap-3">
                    <span>{entry.keyword}</span>
                    <span className="text-ink-soft">{entry.jobsMentioning} posting(s)</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      {projects.length > 0 && (
        <section className="card space-y-3" data-testid="project-ideas">
          <div>
            <h2 className="card-title">Practice project ideas</h2>
            {/* These are suggestions only: nothing here edits the profile (I1). */}
            <p className="text-sm text-ink-soft">
              Suggestions, not claims. A project counts only once you have done it and
              added it to your profile yourself.
            </p>
          </div>
          <ul className="space-y-4">
            {projects.map((idea) => (
              <li key={idea.title} className="border-t border-line pt-3 text-sm">
                <p className="font-medium">{idea.title}</p>
                <ol className="mt-1 list-decimal space-y-1 pl-5 text-ink-soft">
                  {idea.steps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
                <p className="mt-1 text-xs text-ink-soft">Done when: {idea.doneWhen}</p>
              </li>
            ))}
          </ul>
          <Link href="/profile/import" className="text-sm text-blue-700 underline">
            I completed one — update my profile myself
          </Link>
        </section>
      )}
    </div>
  );
}
