import { redirect } from "next/navigation";
import { auth } from "@/auth";
import LoginForm from "./LoginForm";

export const metadata = { title: "Sign in" };

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ passwordChanged?: string; passwordReset?: string }>;
}) {
  const session = await auth();
  if (session?.user) redirect("/profile");

  const params = await searchParams;
  const notice = params.passwordReset
    ? "Your password was reset. Sign in with the new one."
    : params.passwordChanged
      ? "Your password was changed and every session was signed out."
      : null;

  return (
    <div className="flex min-h-[70vh] items-center justify-center">
      <div className="grid w-full max-w-4xl items-center justify-items-center gap-10 lg:grid-cols-[1fr_minmax(0,24rem)] lg:justify-items-stretch">
        <section className="hidden lg:block">
          <p className="eyebrow">JobPilot</p>
          <h2 className="mt-2 text-3xl font-semibold leading-tight tracking-tight text-ink">
            A job search you can actually check.
          </h2>
          <p className="mt-3 max-w-md text-sm leading-relaxed text-ink-soft">
            Every resume line, letter and form answer is traced back to facts you
            supplied. Auto-Pilot only submits to portals you unlock, and every
            action lands in an append-only audit trail.
          </p>
          <ul className="mt-6 space-y-3 text-sm text-ink-soft">
            {[
              "Tailored resumes checked claim by claim",
              "Sensitive questions answered only from your Answer Bank",
              "Submissions pause the moment anything is uncertain",
            ].map((line) => (
              <li key={line} className="flex items-start gap-2.5">
                <svg
                  className="mt-0.5 h-4 w-4 shrink-0 text-brand-600"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path d="m5 12 4.5 4.5L19 7" />
                </svg>
                {line}
              </li>
            ))}
          </ul>
        </section>

        <LoginForm notice={notice} />
      </div>
    </div>
  );
}
