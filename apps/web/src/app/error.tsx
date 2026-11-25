"use client";

import Link from "next/link";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="mx-auto max-w-lg" data-testid="error-page">
      <div className="card space-y-4 p-8">
        <p className="eyebrow text-red-700">Something broke</p>
        <h1 className="text-2xl font-semibold tracking-tight">
          Something went wrong
        </h1>
        <p className="text-sm leading-relaxed text-ink-soft">
          The page could not be rendered. Nothing was submitted anywhere; you can
          try again or go back to your profile.
        </p>
        {error.digest && (
          <p className="rounded-lg bg-surface-muted px-3 py-2 font-mono text-xs text-ink-muted">
            {error.digest}
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <button type="button" className="btn-primary" onClick={() => reset()}>
            Try again
          </button>
          <Link href="/profile" className="btn-secondary">
            Back to profile
          </Link>
        </div>
      </div>
    </div>
  );
}
