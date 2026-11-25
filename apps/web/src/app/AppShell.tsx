"use client";

import { usePathname } from "next/navigation";
import NavLinks from "./NavLinks";

/**
 * The application shell. Sign-in and password-reset are the only pages a
 * signed-out visitor can reach, so they render bare instead of showing a
 * navigation that would only bounce back to the login form.
 */
export default function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const bare = pathname === "/login" || pathname.startsWith("/reset");

  if (bare) {
    return (
      <main id="main" className="min-h-screen px-4 py-10 sm:px-6">
        {children}
      </main>
    );
  }

  return (
    <div className="lg:grid lg:grid-cols-[17rem_minmax(0,1fr)]">
      <aside className="border-b border-line bg-surface lg:sticky lg:top-0 lg:h-screen lg:overflow-y-auto lg:border-b-0 lg:border-r">
        <NavLinks />
        <div className="hidden px-5 pb-6 lg:block">
          <p className="rounded-xl bg-surface-muted px-4 py-3 text-xs leading-relaxed text-ink-muted">
            Every generated claim is traced to your profile, and nothing is
            submitted without your approval.
          </p>
        </div>
      </aside>

      <div className="flex min-h-screen flex-col">
        <main
          id="main"
          className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 sm:px-6 lg:px-10 lg:py-12"
        >
          {children}
        </main>
        <footer className="mx-auto w-full max-w-5xl px-4 pb-8 text-xs text-ink-muted sm:px-6 lg:px-10">
          JobPilot · human-in-the-loop job search
        </footer>
      </div>
    </div>
  );
}
