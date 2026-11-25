export default function Loading() {
  return (
    <div className="space-y-4" role="status" aria-live="polite">
      <span className="sr-only">Loading…</span>
      <div className="h-7 w-48 animate-pulse rounded-md bg-slate-200/70" />
      <div className="h-4 w-80 max-w-full animate-pulse rounded bg-slate-200/60" />
      <div className="card space-y-3">
        <div className="h-4 w-32 animate-pulse rounded bg-slate-200/70" />
        <div className="h-3 w-full animate-pulse rounded bg-slate-100" />
        <div className="h-3 w-5/6 animate-pulse rounded bg-slate-100" />
        <div className="h-3 w-2/3 animate-pulse rounded bg-slate-100" />
      </div>
    </div>
  );
}
