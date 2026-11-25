import Link from "next/link";
import { exactTime, relativeTime } from "@/lib/time";
import { prisma } from "@jobpilot/db";
import { requireUser } from "@/lib/session";
import RenderPanel from "./RenderPanel";

export const metadata = { title: "Documents" };

export const dynamic = "force-dynamic";

interface DocumentMetadata {
  filename?: string;
  ats?: { score?: number; ok?: boolean };
}

export default async function DocumentsPage() {
  const { userId } = await requireUser();
  const [profile, documents] = await Promise.all([
    prisma.profile.findUnique({ where: { userId }, select: { id: true } }),
    prisma.document.findMany({
      where: { userId, type: "RESUME" },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
  ]);

  return (
    <div className="space-y-6" data-testid="documents-page">
      <div className="page-header">
        <div>
          <p className="eyebrow">Workspace</p>
          <h1 className="page-title mt-1">Documents</h1>
          <p className="page-lede">
            Resumes rendered from your master profile, with the ATS score each one
            earned.
          </p>
        </div>
        <Link href="/profile" className="btn-secondary">
          View profile
        </Link>
      </div>

      <RenderPanel hasProfile={Boolean(profile)} />

      <div className="card">
        <div className="flex items-center justify-between gap-3">
          <h2 className="card-title">Recent documents</h2>
          {documents.length > 0 && (
            <span className="text-xs text-ink-muted">
              {documents.length} most recent
            </span>
          )}
        </div>
        {documents.length === 0 ? (
          <p className="empty-state mt-4" data-testid="documents-empty">
            No documents yet. Generate a resume above and it will appear here.
          </p>
        ) : (
          <div className="table-scroll mt-3">
            <table className="data-table" data-testid="documents-table">
              <thead>
                <tr>
                  <th scope="col" className="pr-4">
                    File
                  </th>
                  <th scope="col" className="pr-4">
                    Format
                  </th>
                  <th scope="col" className="pr-4">
                    ATS
                  </th>
                  <th scope="col" className="pr-4">
                    Created
                  </th>
                  <th scope="col" className="text-right">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {documents.map((doc) => {
                  const metadata = (doc.metadata ?? {}) as DocumentMetadata;
                  return (
                    <tr key={doc.id}>
                      <td className="py-3 pr-4 font-medium">
                        {metadata.filename ?? `resume.${doc.format}`}
                      </td>
                      <td className="py-3 pr-4 uppercase text-ink-soft">
                        {doc.format}
                      </td>
                      <td className="py-3 pr-4">
                        <span
                          className={metadata.ats?.ok ? "badge-green" : "badge-red"}
                        >
                          {metadata.ats?.score ?? "–"}/100
                        </span>
                      </td>
                      <td className="py-3 pr-4 text-ink-soft">
                        <span title={exactTime(doc.createdAt)}>
                          {relativeTime(doc.createdAt)}
                        </span>
                      </td>
                      <td className="py-3 text-right">
                        <a
                          className="font-medium text-blue-700 hover:underline"
                          href={`/api/documents/${doc.id}`}
                        >
                          Download
                        </a>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
