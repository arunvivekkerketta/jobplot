import type { Metadata } from "next";
import AppShell from "./AppShell";
import "./globals.css";

export const metadata: Metadata = {
  // Every page supplies its own short title; the template keeps the product name
  // and tells tabs apart (A2).
  title: {
    default: "JobPilot",
    template: "%s · JobPilot",
  },
  description: "AI job-search co-pilot",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>
        {/* First focusable element on every page, so keyboard users can skip the
            navigation (A6). */}
        <a href="#main" className="skip-link">
          Skip to content
        </a>
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
