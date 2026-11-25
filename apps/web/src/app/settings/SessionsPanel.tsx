"use client";

import { useCallback, useEffect, useState } from "react";
import { signOut } from "next-auth/react";
import { useRouter } from "next/navigation";

interface DeviceSession {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  ip: string | null;
  userAgent: string | null;
  state: "ACTIVE" | "IDLE_EXPIRED" | "ABSOLUTE_EXPIRED" | "REVOKED";
  current: boolean;
}

const STATE_LABEL: Record<DeviceSession["state"], string> = {
  ACTIVE: "Active",
  IDLE_EXPIRED: "Idle timeout",
  ABSOLUTE_EXPIRED: "Expired",
  REVOKED: "Revoked",
};

function deviceName(userAgent: string | null): string {
  if (!userAgent) return "Unknown device";
  // The pieces a person recognises, without pretending to parse every UA.
  const browser =
    /Edg\//.test(userAgent) ? "Edge"
    : /Chrome\//.test(userAgent) ? "Chrome"
    : /Firefox\//.test(userAgent) ? "Firefox"
    : /Safari\//.test(userAgent) ? "Safari"
    : "Browser";
  const platform =
    /Windows/.test(userAgent) ? "Windows"
    : /Mac OS X/.test(userAgent) ? "macOS"
    : /Android/.test(userAgent) ? "Android"
    : /iPhone|iPad/.test(userAgent) ? "iOS"
    : /Linux/.test(userAgent) ? "Linux"
    : null;
  return platform ? `${browser} on ${platform}` : browser;
}

function when(iso: string): string {
  return new Date(iso).toLocaleString();
}

/**
 * The device list (gate 40). Revoking one session kills only that browser, so a
 * stolen cookie can be dropped without signing the owner out everywhere; revoking
 * the current one behaves like "sign out this device".
 */
export default function SessionsPanel() {
  const router = useRouter();
  const [sessions, setSessions] = useState<DeviceSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Revoking another device asks for the current password first (gate 50): a
  // stolen session must not be able to sign the owner out everywhere.
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [password, setPassword] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/sessions", { cache: "no-store" });
      if (!res.ok) {
        setError("Could not load your sessions.");
        return;
      }
      const body = (await res.json()) as { sessions: DeviceSession[] };
      setSessions(body.sessions);
      setError(null);
    } catch {
      setError("Could not load your sessions.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function revoke(session: DeviceSession) {
    setBusyId(session.id);
    setError(null);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, {
        method: "DELETE",
        ...(session.current
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ password }),
            }),
      });
      if (!res.ok) {
        // The step-up gate explains itself (wrong password, throttled, locked), so
        // its message is what the person needs to see.
        const body = (await res.json().catch(() => ({}))) as { error?: unknown };
        setError(
          typeof body.error === "string" ? body.error : "That session could not be revoked.",
        );
        return;
      }
      const body = (await res.json()) as { self: boolean };
      setConfirmingId(null);
      setPassword("");
      if (body.self) {
        await signOut({ redirect: false });
        router.push("/login");
        router.refresh();
        return;
      }
      await load();
    } catch {
      setError("That session could not be revoked.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="card max-w-3xl space-y-4" data-testid="sessions-panel">
      <div>
        <h2 className="card-title">Devices</h2>
        <p className="mt-1 text-xs text-ink-soft">
          Every browser signed in to this account. A session ends after 30 minutes
          idle or eight hours after sign-in. Revoke one you do not recognise; the
          others keep working.
        </p>
      </div>

      {error && (
        <p className="text-sm text-red-700" role="alert">
          {error}
        </p>
      )}

      {sessions === null ? (
        <p className="text-sm text-ink-soft">Loading sessions…</p>
      ) : sessions.length === 0 ? (
        <p className="text-sm text-ink-soft">No sessions recorded yet.</p>
      ) : (
        <ul className="divide-y divide-line text-sm">
          {sessions.map((session) => (
            <li key={session.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="font-medium">
                  {deviceName(session.userAgent)}
                  {session.current && (
                    <span className="ml-2 rounded bg-surface-2 px-2 py-0.5 text-xs text-ink-soft">
                      This device
                    </span>
                  )}
                </p>
                <p className="text-xs text-ink-soft">
                  {session.ip ?? "unknown address"} · last used {when(session.lastSeenAt)} ·{" "}
                  {STATE_LABEL[session.state]}
                </p>
              </div>
              {confirmingId === session.id && !session.current ? (
                <form
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void revoke(session);
                  }}
                >
                  <label className="sr-only" htmlFor={`step-up-${session.id}`}>
                    Current password
                  </label>
                  <input
                    id={`step-up-${session.id}`}
                    className="input"
                    type="password"
                    autoComplete="current-password"
                    placeholder="Current password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn-primary"
                    disabled={busyId === session.id || password.length === 0}
                  >
                    Confirm revoke
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      setConfirmingId(null);
                      setPassword("");
                    }}
                  >
                    Cancel
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  className="btn-primary"
                  disabled={busyId === session.id || session.state === "REVOKED"}
                  onClick={() => {
                    if (session.current) {
                      void revoke(session);
                      return;
                    }
                    setError(null);
                    setPassword("");
                    setConfirmingId(session.id);
                  }}
                >
                  {session.current ? "Sign out" : "Revoke"}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
