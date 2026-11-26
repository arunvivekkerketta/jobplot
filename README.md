# JobPilot

JobPilot is a job-application copilot you run for yourself. It imports your
résumé once, remembers every fact in it, finds and scores postings, tailors a
résumé and cover letter **from those facts only**, and can fill in and submit
applications on job boards behind explicit consent, caps and a kill switch.

The design has one constraint: automate the tedious part of applying without ever
inventing a skill, misstating a date, or submitting something you did not approve.

## Why it exists

Applying well takes hours per week: reading postings, rewriting the résumé for each
one, retyping the same answers into a dozen portals.

JobPilot splits the work so the boring parts run unattended and the judgement
stays with you:

- **Nothing is invented.** Résumé text is assembled from the Fact Index, a list of
  facts extracted from your own profile, and every generated claim is checked
  against it before it can leave the app (`packages/core/guardrails/claimValidator.ts`).
- **Nothing is submitted silently.** Co-Pilot prepares an application and waits
  for you. Auto-Pilot submits only for portals you unlocked, only while
  `Settings.allowSubmit` is on, and only until the daily or per-portal cap or the
  kill switch stops it.
- **Every action is on the record.** Each LLM call, validation and browser action
  writes an `AuditLog` row in a hash chain, so the log cannot be quietly edited.
- **Automation stops at anything that needs a human.** A CAPTCHA, 2FA, login wall
  or unknown page pauses the run and tells you; sensitive questions (salary, work
  authorization, disability, criminal history) are answered only from your Answer
  Bank, otherwise they are marked `NEEDS_HUMAN`.

## What it does, end to end

1. **Import a profile** — paste JSON Resume, import a file, or edit it in the app.
   The profile is hashed into facts (`factIndex`) and sensitive answers are
   encrypted at rest.
2. **Find postings** — Greenhouse, Lever, Ashby and Adzuna adapters run in the
   worker, deduplicated on the canonical URL; postings can also be pasted in by
   hand.
3. **Score them** — a deterministic match score per posting against your facts,
   with an LLM explanation that is redacted before it is stored. A threshold in
   Settings decides what counts as eligible.
4. **Tailor** — the résumé is rebuilt for one posting from your facts alone, with a
   keyword-coverage report and an ATS lint. You review and approve it by hand;
   only an approved version can be attached to an application.
5. **Apply** — Co-Pilot or Auto-Pilot fills the canonical field set, resolves
   answers from the Answer Bank, checks the stop gate, drives a real browser, and
   records screenshots, events and an outcome.
6. **Track** — every application, its events, its documents and its outcome are in
   one place, with an audit page and a device list for the account itself.

## Authentication and account security

The app is a normal password login (Auth.js credentials + argon2id) with more
care than usual around sessions:

- **Per-device sessions** — each sign-in is a row with its own id; `/settings`
  lists your devices and can revoke one stolen cookie without signing you out
  everywhere. Sessions end after 30 minutes idle or 8 hours absolute.
- **Step-up re-authentication** — enabling submissions, switching to Auto-Pilot or
  unlocking a portal requires your current password, throttled per session and per
  address before the account-wide lockout can trigger.
- **Sign-in lockout** — inside a fifteen minute window an account locks after five
  failed passwords, but one address is refused after three failures against the
  same account and after ten across accounts, so a single address cannot spend an
  account's whole budget. Each counter is enforced atomically.
- **Password reset** — single-use, expiring, hashed tokens. Changing or resetting a
  password bumps `sessionVersion` and marks every live session row revoked, so
  cookies issued before the change stop working.

## Requirements

- Node.js >= 20 and pnpm 10 (pinned in `package.json`)
- PostgreSQL 16+ with the `vector` extension (the compose file uses
  `pgvector/pgvector:pg16`)
- Chromium for the Auto-Pilot executor — Playwright installs it with
  `pnpm exec playwright install chromium` in `apps/web`

## Quick start

```bash
pnpm install
cp .env.example .env          # then fill the values marked below
docker compose up -d db       # Postgres + pgvector on localhost:5432
pnpm db:migrate               # apply the committed Prisma migrations
pnpm db:seed                  # admin user + default Settings
pnpm dev                      # web :3000, mock ATS :4600, worker in watch mode
```

Generate the secrets rather than inventing them — the app refuses to boot in
production with a known placeholder:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"   # APP_ENCRYPTION_KEY, NEXTAUTH_SECRET
```

`APP_ENCRYPTION_KEY` must decode to exactly 32 bytes. `ADMIN_PASSWORD` must be at
least 16 characters in production. `ANTHROPIC_API_KEY` is optional: without it the
matching explanation and letter drafting fall back to deterministic text.

Sign in at <http://localhost:3000/login> with `ADMIN_EMAIL` / `ADMIN_PASSWORD`.

### Without Docker

Any local PostgreSQL 16 with pgvector works; point `DATABASE_URL` at it and run
`pnpm db:migrate && pnpm db:seed`. On this Windows machine there is a cluster in
`.pgdata` (gitignored, port 55432):

```bash
./.pg-install/bin/pg_ctl.exe -D .pgdata -o "-p 55432 -c listen_addresses=127.0.0.1" -l .pgdata/startup.log start
```

### Mock ATS

`apps/mock-ats` is a fake applicant-tracking system that the executor is tested
against; it is not a real portal and never leaves your machine. `pnpm dev` starts
it on :4600 (`MOCK_ATS_PORT` overrides); its index lists a form per portal style
plus the edge cases — CAPTCHA, multi-step, file upload, salary question. Paste one
of those URLs (`http://localhost:4600/greenhouse/sample`) as a posting to watch a
submission run end to end.

## Using it

The sidebar walks the pipeline; you can open any page directly.

| Page | What you do there |
|---|---|
| **Profile** | Paste JSON Resume or import a file; review the facts extracted from it |
| **Jobs** | Fetch from the configured sources, or paste a posting; queue an application |
| **Matches** | Recompute scores, read explanations, see what crosses your threshold |
| **Tailor** | Build a résumé for one posting, read the keyword/ATS report, approve it |
| **Documents** | Preview/download the HTML, PDF and DOCX renders, inspect the validation report |
| **Answers** | Maintain the Answer Bank — salary, authorization, and the rest, encrypted |
| **Applications** | Watch status and events; queue a run; Co-Pilot results wait for you |
| **Auto-Pilot** | Unlock a portal (step-up), run the queue, watch caps and the kill switch |
| **Letters** | Cover letters and cold emails, generated from the same facts |
| **Skills** | The gap report: what postings you picked ask for that your profile lacks |
| **Audit** | Every LLM call, validation and browser action, hash-chained |
| **Settings** | Mode, caps, threshold, kill switch, password, devices |

### The two modes

- **Co-Pilot** (default): everything is prepared and staged. You review and
  confirm each submission.
- **Auto-Pilot**: you unlock a portal with your password, and qualifying
  applications are submitted unattended until the daily cap, the per-portal cap,
  the kill switch or a stop sign — CAPTCHA, 2FA, login wall, unexpected page —
  ends the batch. An `autopilot-tick` job in the worker runs the same service on a
  schedule (`AUTOPILOT_CRON`, default every 15 minutes).

### The stop gate

Before each browser action batch the executor re-reads `Settings`: kill switch,
daily cap, per-domain rate limit, consent. A CAPTCHA, 2FA prompt, login wall or
page that does not match the expected form pauses the run and records why. Nothing
bypasses these checks, and a paused run is something you resolve by hand.

## Safety invariants

These are enforced in code, not just documented:

| | Invariant | Where |
|---|---|---|
| I1 | No generated fact absent from the Fact Index | `packages/core/guardrails/claimValidator.ts` |
| I2 | Scraped text is data, never instructions | prompts and adapters |
| I3 | Nothing submitted without consent | stop gate, `Settings.allowSubmit` |
| I4 | Kill switch, caps, rate limits checked before every batch; never bypass a stop sign | `packages/apply` |
| I5 | Sensitive answers only from the Answer Bank, else `NEEDS_HUMAN` | resolver |
| I6 | Mock offers carry a non-removable SAMPLE watermark | `packages/render` |
| I7 | Sensitive fields encrypted, redacted before LLM calls, never logged | `packages/core/crypto.ts`, `packages/llm` |
| I8 | Every LLM call, validation and browser action is audited | `writeAudit`, hash chain |

## Configuration

Everything is read from the single root `.env` (the Prisma CLI, Next and the
worker all load it from there).

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `APP_ENCRYPTION_KEY` | 32-byte base64 key for sensitive fields — required |
| `NEXTAUTH_SECRET`, `NEXTAUTH_URL` | Auth.js session signing and origin |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | The account `pnpm db:seed` creates |
| `ANTHROPIC_API_KEY`, `LLM_MODEL` | Optional LLM features; deterministic fallbacks without it |
| `APP_TIMEZONE` | Which calendar day the daily cap counts (e.g. `Asia/Kolkata`) |
| `ADZUNA_APP_ID`, `ADZUNA_APP_KEY` | The Adzuna source adapter |
| `JOBPILOT_IN_PROCESS_WORKER` | Set `0` to leave run consumption to the worker container |
| `NOTIFY_WEBHOOK_URL` | Where a "needs a human" notice is posted (optional) |
| `AUTOPILOT_CRON` | Worker schedule for the Auto-Pilot tick |
| `AUTOPILOT_CRON_SECRET` | Lets a scheduler call the cross-account sweep endpoint |

`SMTP_URL` is passed through compose but no mail sender reads it yet.

## Scripts

| Command | What it does |
|---|---|
| `pnpm dev` | Web, mock ATS and worker in watch mode through turbo |
| `pnpm build` | Build all packages and apps |
| `pnpm lint` | ESLint across the workspace |
| `pnpm typecheck` | `tsc --noEmit` in every package |
| `pnpm test` | vitest unit tests (core, llm, db, render, sources, apply, autopilot, web) |
| `pnpm test:integration` | Gate 2.4 against `<your database>_e2e` |
| `pnpm e2e` | Playwright against its own database on :3100 |
| `pnpm db:migrate` | Apply committed Prisma migrations |
| `pnpm db:seed` | Upsert the admin user and default Settings |
| `pnpm db:generate` | Regenerate the Prisma client |
| `pnpm --filter @jobpilot/db db:studio` | Prisma Studio |

`pnpm e2e` never touches your development database: it starts `next dev` on :3100
against `<your database>_e2e`, drops, migrates and re-seeds that database before
every run, and starts the mock ATS on :4600. The gate 2.4 integration test
(`packages/autopilot/test/tempdir.integration.test.ts`) keeps a real database and
mocks only `playwright`; it skips itself unless `DATABASE_URL` names an `_e2e`
database, and `pnpm test:integration` fails if it skipped rather than ran — so a
skipped proof cannot pass for a green one.

CI runs on every push and pull request against a `pgvector` service container:
`pnpm db:generate`, migrations and seed, the gate 2.4 real-database test
(`pnpm test:integration`), the compose secret audit, the workflow-YAML check, then
lint, typecheck and unit tests. A second job runs the Playwright suite on its own
container. No LLM key is configured there, so CI exercises the deterministic
fallbacks.

## Layout

```
apps/web          Next.js 15 App Router UI, Auth.js login, API routes
apps/worker       pg-boss worker: cron, source fetches, the run queue
apps/mock-ats     Local fake applicant-tracking system for apply tests
packages/core     Domain logic: crypto, profile schema, Fact Index, matching, policy
packages/db       Prisma schema, migrations, audited writes, session and auth records
packages/llm      Anthropic client: retry, timeout, redaction
packages/render   HTML, PDF and DOCX rendering plus ATS lint
packages/sources  Job-board adapters and canonical URLs
packages/apply    Field mapping, Answer Bank resolution, stop gate, browser runner
packages/autopilot Queue, caps, portal unlocks
fixtures/         Sample JSON Resume used by tests
docs/GATES.md     The gate ledger: every phase, its proof and the real command output
```

## Deployment

One `Dockerfile`, two targets (`web`, `worker`) that share the same runtime,
because both import the same packages and both need Chromium. Compose brings up
the database, runs migrations once and starts both services only after that job
succeeds. Migrations are never run on boot:

```bash
docker compose up -d --build
docker compose --profile seed run --rm seed   # admin + default Settings, once
docker compose ps                             # db/migrate exited 0, web + worker running
```

`.github/workflows/deploy.yml` publishes the images to GHCR after CI passes on
`main`. For anything reachable, set `APP_ENCRYPTION_KEY`, `NEXTAUTH_SECRET` and
`POSTGRES_PASSWORD` — the values in the compose file are throwaway development
defaults, and production refuses to start with them.

## Status and limits

The build is tracked as numbered gates in [`docs/GATES.md`](docs/GATES.md), each
with the commands and real output that proved it; the engineering rules are in
[`CLAUDE.md`](CLAUDE.md). Today that covers profile import and the Fact Index,
rendering, job sources, the executor and its stop gate, matching, tailoring,
Auto-Pilot and its schedule, password reset and step-up re-authentication,
tenant-scoped writes, and per-session revocation with idle and absolute timeouts.

Known limits, stated plainly:

- **One account per deployment.** `pnpm db:seed` creates the admin from
  `ADMIN_EMAIL`; there is no sign-up or user switcher. Rows are owner-scoped, but
  treat this as a personal tool rather than a shared service.
- **Live portals are best-effort.** Portals change their forms. A layout the field
  mapper does not know becomes `NEEDS_HUMAN`, which is a stop, not a failure.
- **No MFA yet.** Password plus step-up re-authentication is the current model.
- **A killed session is checked on the next request**, not mid-request; a browser
  tab that was already open may show a page until it navigates.
