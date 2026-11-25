import { prisma } from "@jobpilot/db";
import { exactTime, relativeTime } from "@/lib/time";
import { requireUser } from "@/lib/session";

export const metadata = { title: "Audit" };

export const dynamic = "force-dynamic";

export default async function AuditPage({
  searchParams,
}: {
  searchParams: Promise<{ actor?: string; action?: string }>;
}) {
  const { userId } = await requireUser();
  const params = await searchParams;
  const actor = params.actor?.toUpperCase();
  const action = params.action?.toLowerCase();

  const rows = await prisma.auditLog.findMany({
    where: {
      // The account that acted owns the row; filtering on it keeps one tenant's
      // trail out of another tenant's page (gate 20j).
      actorUserId: userId,
      actor: actor || undefined,
      action: action ? { contains: action } : undefined,
    },
    orderBy: { at: "desc" },
    take: 200,
  });

  const actors = ["SYSTEM", "USER", "LLM", "BROWSER"];

  return (
    <div className="space-y-6">
      <div>
        <p className="eyebrow">Account</p>
        <h1 className="page-title mt-1">Audit log</h1>
        <p className="page-lede">
          Append-only and hash-chained: every automated and manual action on your
          account, newest first.
        </p>
      </div>

      <form className="card flex flex-wrap items-end gap-3" method="get">
        <div>
          <label htmlFor="actor" className="mb-1 block text-xs font-medium text-ink-muted">
            Actor
          </label>
          <select id="actor" name="actor" defaultValue={actor ?? ""} className="input w-40">
            <option value="">All</option>
            {actors.map((a) => (
              <option key={a} value={a}>{a}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="action" className="mb-1 block text-xs font-medium text-ink-muted">
            Action contains
          </label>
          <input id="action" name="action" defaultValue={action ?? ""} className="input w-56" />
        </div>
        <button type="submit" className="btn-secondary">Filter</button>
      </form>

      <div className="card" data-testid="audit-table">
        <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col" className="py-2 pr-4">At</th>
              <th scope="col" className="py-2 pr-4">Actor</th>
              <th scope="col" className="py-2 pr-4">Action</th>
              <th scope="col" className="py-2 pr-4">Entity</th>
              <th scope="col" className="py-2 pr-4">Payload</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td className="py-2 pr-4 whitespace-nowrap text-xs text-ink-muted">
                  <span title={exactTime(row.at)}>{relativeTime(row.at)}</span>
                </td>
                <td className="py-2 pr-4">
                  <span className={row.actor === "LLM" ? "badge-red" : "badge-gray"}>
                    {row.actor}
                  </span>
                </td>
                <td className="py-2 pr-4 font-mono text-xs">{row.action}</td>
                <td className="py-2 pr-4 text-xs">
                  {row.entityType}
                  {row.entityId ? `#${row.entityId.slice(0, 8)}` : ""}
                </td>
                <td className="py-2 font-mono text-xs text-ink-soft">
                  {/* One truncated line keeps the table inside the card; the full
                      payload is still available on hover. */}
                  <span
                    className="block max-w-[18rem] truncate"
                    title={JSON.stringify(row.payload)}
                  >
                    {JSON.stringify(row.payload).slice(0, 120)}
                  </span>
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={5} className="py-6 text-center text-ink-muted">
                  No audit rows match the filters.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        </div>
      </div>
    </div>
  );
}
