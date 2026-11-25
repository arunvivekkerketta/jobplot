import Link from "next/link";

export default function NotFound() {
  return (
    <div className="mx-auto max-w-lg" data-testid="not-found-page">
      <div className="card space-y-4 p-8 text-center">
        <p className="eyebrow">404</p>
        <h1 className="text-2xl font-semibold tracking-tight">Page not found</h1>
        <p className="text-sm leading-relaxed text-ink-soft">
          There is nothing at this address. It may have been renamed, or the link
          may be out of date.
        </p>
        <Link href="/profile" className="btn-primary">
          Back to profile
        </Link>
      </div>
    </div>
  );
}
