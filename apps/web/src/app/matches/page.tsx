import { meetsThreshold } from "@jobpilot/core";
import { listMatches, prisma } from "@jobpilot/db";
import { requireUser } from "@/lib/session";
import MatchPanel from "./MatchPanel";

export const metadata = { title: "Matches" };

export const dynamic = "force-dynamic";

export default async function MatchesPage() {
  const { userId } = await requireUser();
  const profile = await prisma.profile.findUnique({
    where: { userId },
    select: { id: true },
  });
  const settings = await prisma.settings.upsert({
    where: { userId },
    update: {},
    create: { userId },
  });
  const matches = profile ? await listMatches(profile.id, { take: 50 }) : [];

  return (
    <div className="space-y-6" data-testid="matches-page">
      <div className="page-header">
        <div>
          <p className="eyebrow">Workspace</p>
          <h1 className="page-title mt-1">Matches</h1>
          <p className="page-lede">
            Deterministic scores across the recent postings. Anything at or above
            your threshold of {settings.matchThreshold}% is eligible to apply.
          </p>
        </div>
        <MatchPanel />
      </div>

      {!profile && (
        <p className="empty-state" data-testid="matches-no-profile">
          Import a profile before matching.
        </p>
      )}

      {profile && matches.length === 0 && (
        <p className="empty-state" data-testid="matches-empty">
          No scores yet. Recompute to score the postings you have imported.
        </p>
      )}

      {matches.length > 0 && (
        <div className="card">
          <div className="table-scroll">
            <table className="data-table" data-testid="matches-table">
              <thead>
                <tr>
                  <th scope="col" className="pr-4 pb-2">Score</th>
                  <th scope="col" className="pr-4 pb-2">Role</th>
                  <th scope="col" className="pb-2">Why</th>
                </tr>
              </thead>
              <tbody>
                {matches.map((match) => {
                  const eligible = meetsThreshold(match.score, settings.matchThreshold);
                  const breakdown = match.breakdown as {
                    skills?: number;
                    seniority?: number;
                    location?: number;
                    freshness?: number;
                  };
                  // The strength is also a word, so the verdict never depends on
                  // distinguishing green from grey (A5).
                  const strength =
                    match.score >= 85 ? "Strong" : match.score >= 70 ? "Good" : "Weak";
                  return (
                    <tr
                      key={match.id}
                      data-testid="match-row"
                      data-score={match.score}
                      data-strength={strength.toLowerCase()}
                    >
                      <td className="py-3 pr-4 align-top">
                        <div className="flex items-baseline gap-1.5">
                          <span
                            className={
                              eligible
                                ? "text-lg font-semibold tabular-nums text-emerald-700"
                                : "text-lg font-semibold tabular-nums text-ink-muted"
                            }
                          >
                            {match.score}
                          </span>
                          <span
                            className="text-xs font-medium text-ink-soft"
                            data-testid="match-strength"
                          >
                            {strength}
                          </span>
                        </div>
                        <div className="mt-1 text-xs text-ink-muted">
                          {eligible ? "eligible" : "below threshold"}
                        </div>
                        <div className="mt-1 text-xs text-ink-muted">
                          skills {breakdown.skills ?? 0} · seniority{" "}
                          {breakdown.seniority ?? 0} · location{" "}
                          {breakdown.location ?? 0} · fresh {breakdown.freshness ?? 0}
                        </div>
                      </td>
                      <td className="py-3 pr-4 align-top">
                        <div className="font-medium">{match.job.title}</div>
                        <div className="text-xs text-ink-soft">
                          {match.job.company}
                          {match.job.location ? ` · ${match.job.location}` : ""}
                        </div>
                      </td>
                      <td className="py-3 align-top text-ink-soft">
                        {match.explanation}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
