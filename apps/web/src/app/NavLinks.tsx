"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";

/**
 * The main navigation, grouped by what the user is doing so twelve destinations
 * stay scannable. Under 1024px the list collapses behind a Menu button so it can
 * never overflow the viewport (A6).
 */

type IconName =
  | "profile"
  | "documents"
  | "jobs"
  | "matches"
  | "skills"
  | "tailor"
  | "answers"
  | "letters"
  | "applications"
  | "autopilot"
  | "audit"
  | "settings";

const ICONS: Record<IconName, ReactNode> = {
  profile: (
    <>
      <circle cx="12" cy="8" r="3.6" />
      <path d="M4.5 20a7.5 7.5 0 0 1 15 0" />
    </>
  ),
  documents: (
    <>
      <path d="M14 3v5h5" />
      <path d="M19 8v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5Z" />
    </>
  ),
  jobs: (
    <>
      <rect x="3" y="7.5" width="18" height="12" rx="2" />
      <path d="M9 7.5V6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v1.5" />
      <path d="M3 12.5h18" />
    </>
  ),
  matches: (
    <>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="3.2" />
    </>
  ),
  skills: (
    <>
      <path d="M5 20v-9" />
      <path d="M12 20V4" />
      <path d="M19 20v-6" />
    </>
  ),
  tailor: (
    <>
      <path d="M4 7h10" />
      <path d="M18 7h2" />
      <circle cx="16" cy="7" r="2" />
      <path d="M4 17h6" />
      <path d="M14 17h6" />
      <circle cx="12" cy="17" r="2" />
    </>
  ),
  answers: <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.4A8 8 0 1 1 21 12Z" />,
  letters: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m3.5 7 8.5 6 8.5-6" />
    </>
  ),
  applications: (
    <>
      <path d="M21 3 10.5 13.5" />
      <path d="M21 3l-6.5 18-4-7.5L3 9.5 21 3Z" />
    </>
  ),
  autopilot: <path d="M13 3 5 14h5l-1 7 8-11h-5l1-7Z" />,
  audit: (
    <>
      <path d="M12 3 5 6v6c0 4 3 7 7 9 4-2 7-5 7-9V6l-7-3Z" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2 2 2 0 1 1-4 0 1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 15a2 2 0 1 1 0-4 1.7 1.7 0 0 0 1.4-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10 4.6a2 2 0 1 1 4 0 1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.7 1.7 0 0 0 21 11a2 2 0 1 1 0 4Z" />
    </>
  ),
};

function Icon({ name }: { name: IconName }) {
  return (
    <svg
      className="nav-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {ICONS[name]}
    </svg>
  );
}

const GROUPS: Array<{
  label: string;
  links: Array<{ href: string; label: string; icon: IconName }>;
}> = [
  {
    label: "Workspace",
    links: [
      { href: "/profile", label: "Profile", icon: "profile" },
      { href: "/documents", label: "Documents", icon: "documents" },
      { href: "/jobs", label: "Jobs", icon: "jobs" },
      { href: "/matches", label: "Matches", icon: "matches" },
      { href: "/skills", label: "Skills", icon: "skills" },
    ],
  },
  {
    label: "Prepare",
    links: [
      { href: "/tailor", label: "Tailor", icon: "tailor" },
      { href: "/answers", label: "Answers", icon: "answers" },
      { href: "/letters", label: "Letters", icon: "letters" },
    ],
  },
  {
    label: "Ship",
    links: [
      { href: "/applications", label: "Applications", icon: "applications" },
      { href: "/autopilot", label: "Auto-Pilot", icon: "autopilot" },
    ],
  },
  {
    label: "Account",
    links: [
      { href: "/audit", label: "Audit", icon: "audit" },
      { href: "/settings", label: "Settings", icon: "settings" },
    ],
  },
];

export default function NavLinks() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  return (
    <div className="lg:flex lg:flex-col">
      <div className="flex items-center justify-between gap-3 px-4 py-4 lg:px-5">
        <Link
          href="/"
          className="flex items-center gap-2.5 rounded-lg text-base font-semibold tracking-tight text-ink"
        >
          <span className="grid h-9 w-9 place-items-center rounded-xl bg-brand-600 text-white shadow-sm ring-1 ring-inset ring-brand-700/30">
            <svg
              className="h-[18px] w-[18px]"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.8}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M21 3 10.5 13.5" />
              <path d="M21 3l-6.5 18-4-7.5L3 9.5 21 3Z" />
            </svg>
          </span>
          JobPilot
        </Link>

        <button
          type="button"
          className="btn-secondary lg:hidden"
          aria-expanded={open}
          aria-controls="main-menu"
          onClick={() => setOpen((current) => !current)}
        >
          Menu
        </button>
      </div>

      <nav
        id="main-menu"
        aria-label="Main"
        className={`${open ? "block" : "hidden"} border-t border-line px-3 pb-4 lg:block lg:border-0 lg:overflow-y-auto`}
      >
        {GROUPS.map((group) => (
          <div key={group.label}>
            <p className="nav-group-label">{group.label}</p>
            <ul className="space-y-0.5">
              {group.links.map((link) => {
                const active =
                  pathname === link.href || pathname.startsWith(`${link.href}/`);
                return (
                  <li key={link.href}>
                    <Link
                      href={link.href}
                      className="nav-link"
                      onClick={() => setOpen(false)}
                      {...(active ? { "aria-current": "page" as const } : {})}
                    >
                      <Icon name={link.icon} />
                      {link.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>
    </div>
  );
}
