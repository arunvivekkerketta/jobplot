"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

interface Issue {
  path: Array<string | number>;
  message: string;
}

/** Redeems a single-use reset token; the API revokes every existing session. */
export function ResetForm({ token }: { token: string }) {
  const router = useRouter();
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (newPassword !== confirmPassword) {
      setError("The passwords do not match.");
      return;
    }

    setBusy(true);
    try {
      const res = await fetch("/api/password/reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, newPassword }),
      });

      if (res.ok) {
        router.push("/login?passwordReset=1");
        router.refresh();
        return;
      }

      const body = (await res.json()) as { error?: string; issues?: Issue[] };
      const issue = body.issues?.[0];
      setError(issue ? `New password ${issue.message}.` : (body.error ?? "Reset failed"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Reset failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={onSubmit}
      className="card w-full max-w-sm space-y-4 p-6"
      data-testid="reset-form"
    >
      <div>
        <p className="eyebrow">Password</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">
          Choose a new password
        </h1>
        <p className="mt-1.5 text-sm leading-relaxed text-ink-soft">
          The link works once and signs out every session.
        </p>
      </div>

      <div>
        <label htmlFor="newPassword" className="mb-1 block text-sm font-medium">
          New password
        </label>
        <input
          id="newPassword"
          name="newPassword"
          type="password"
          autoComplete="new-password"
          minLength={12}
          required
          className="input"
          aria-describedby="reset-newPassword-help"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
        />
        <p id="reset-newPassword-help" className="mt-1 text-xs text-ink-soft">
          At least 12 characters.
        </p>
      </div>

      <div>
        <label htmlFor="confirmPassword" className="mb-1 block text-sm font-medium">
          Confirm new password
        </label>
        <input
          id="confirmPassword"
          name="confirmPassword"
          type="password"
          autoComplete="new-password"
          minLength={12}
          required
          className="input"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
        />
      </div>

      {error && (
        <p className="text-sm text-red-700" role="alert" data-testid="reset-error">
          {error}
        </p>
      )}

      <button type="submit" className="btn-primary w-full" disabled={busy} aria-busy={busy}>
        {busy ? "Saving…" : "Set new password"}
      </button>
    </form>
  );
}
