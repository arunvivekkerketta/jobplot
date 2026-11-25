import { prisma } from "@jobpilot/db";
import { requireUser } from "@/lib/session";
import { exactTime, relativeTime } from "@/lib/time";
import JobsPanel from "./JobsPanel";

export const metadata = { title: "Jobs" };

export const dynamic = "force-dynamic";

function salaryRange(min: number | null, max: number | null): string {
  if (min == null && max == null) return "–";
  const format = (value: number) => value.toLocaleString("en-US");
  if (min != null && max != null && min !== max) {
    return `${format(min)} – ${format(max)}`;
  }
  return format((min ?? max) as number);
}

export default async function JobsPage() {
  await requireUser();

  const jobs = await prisma.job.findMany({
    orderBy: { fetchedAt: "desc" },
    take: 50,
    select: {
      id: true,
      source: true,
      title: true,
      company: true,
      location: true,
      remote: true,
      url: true,
      salaryMin: true,
      salaryMax: true,
      postedAt: true,
      fetchedAt: true,
    },
  });

  return (
    <div className="space-y-6" data-testid="jobs-page">
      <div className="page-header">
        <div>
          <p className="eyebrow">Workspace</p>
          <h1 className="page-title mt-1">Jobs</h1>
          <p className="page-lede">
            Postings land here from a board fetch or a manual paste. Duplicates are
            merged on their canonical URL, so re-importing a board updates rather
            than repeats.
          </p>
        </div>
        <span className="badge-gray">{jobs.length} tracked</span>
      </div>

      <JobsPanel />

      <div className="card">
        <div className="flex items-center justify-between gap-3">
          <h2 className="card-title">Tracked postings</h2>
          <span className="text-xs text-ink-muted">Newest first</span>
        </div>
        {jobs.length === 0 ? (
          <p className="empty-state mt-4" data-testid="jobs-empty">
            No postings yet. Fetch a board or paste one above.
          </p>
        ) : (
          <div className="table-scroll mt-3">
            <table className="data-table" data-testid="jobs-table">
              <thead>
                <tr>
                  <th scope="col" className="pr-4">Role</th>
                  <th scope="col" className="pr-4">Company</th>
                  <th scope="col" className="pr-4">Source</th>
                  <th scope="col" className="pr-4">Location</th>
                  <th scope="col" className="pr-4">Salary</th>
                  <th scope="col" className="pr-4">Posted</th>
                  <th scope="col" className="text-right">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((job) => (
                  <tr key={job.id}>
                    <td className="py-3 pr-4 font-medium">{job.title}</td>
                    <td className="py-3 pr-4">{job.company}</td>
                    <td className="py-3 pr-4 text-ink-soft">{job.source}</td>
                    <td className="py-3 pr-4 text-ink-soft">
                      <span className="inline-flex flex-wrap items-center gap-2">
                        {job.location ?? "–"}
                        {job.remote && <span className="badge-green">remote</span>}
                      </span>
                    </td>
                    <td className="py-3 pr-4 tabular-nums text-ink-soft">
                      {salaryRange(job.salaryMin, job.salaryMax)}
                    </td>
                    <td className="py-3 pr-4 whitespace-nowrap text-ink-soft">
                      <span
                        title={exactTime(job.postedAt ?? job.fetchedAt)}
                        data-testid="job-posted"
                      >
                        {relativeTime(job.postedAt ?? job.fetchedAt)}
                      </span>
                    </td>
                    <td className="py-3 text-right">
                      <a
                        className="font-medium text-blue-700 hover:underline"
                        href={job.url}
                        target="_blank"
                        rel="noreferrer noopener"
                      >
                        Open
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
