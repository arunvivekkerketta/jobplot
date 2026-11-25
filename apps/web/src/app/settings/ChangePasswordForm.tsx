"use client";

import { useState } from "react";
import { signOut } from "next-auth/react";
import { useRouter } from "next/navigation";

interface Issue {
  path: Array<string | number>;
  message: string;
}

/**
 * Rotating a password requires the current one (re-authentication) and revokes
 * every existing JWT server-side. This session is revoked too, so the form signs
 * out and sends the user to the login page with the new password.
 */
export default function ChangePasswordForm() {
  const router = useRouter();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (newPassword !== confirmPassword) {
      setError("The new passwords do not match.");
      return;
    }

    setBusy(true);
    try {
      const res = await fetch("/api/password/change", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword }),
      });

      if (res.ok) {
        // The stored session version moved, so this cookie is already invalid.
        // Clear it explicitly rather than leaving a dead cookie in the browser.
        await signOut({ redirect: false });
        router.push("/login?passwordChanged=1");
        router.refresh();
        return;
      }

      const body = (await res.json()) as { error?: string; issues?: Issue[] };
      const issue = body.issues?.[0];
      setError(issue ? `New password ${issue.message}.` : (body.error ?? "Password change failed"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Password change failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="card max-w-xl space-y-4" data-testid="change-password-form">
      <div>
        <h2 className="card-title">Password</h2>
        <p className="mt-1 text-xs text-ink-soft">
          Changing it requires your current password and signs out every session,
          including this one.
        </p>
      </div>

      <div>
        <label htmlFor="currentPassword" className="mb-1 block text-sm font-medium">
          Current password
        </label>
        <input
          id="currentPassword"
          name="currentPassword"
          type="password"
          autoComplete="current-password"
          required
          className="input"
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
        />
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
          aria-describedby="newPassword-help"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
        />
        <p id="newPassword-help" className="mt-1 text-xs text-ink-soft">
          At least 12 characters. Stored only as an argon2 hash.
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
        <p className="text-sm text-red-700" role="alert" data-testid="change-password-error">
          {error}
        </p>
      )}

      <button type="submit" className="btn-primary" disabled={busy} aria-busy={busy}>
        {busy ? "Changing…" : "Change password"}
      </button>
    </form>
  );
}
