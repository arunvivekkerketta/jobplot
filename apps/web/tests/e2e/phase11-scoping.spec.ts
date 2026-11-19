import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

/**
 * Phase 29 — ownership proved at the HTTP boundary.
 *
 * Phase 20 scoped `Application` by `userId` and proved it inside the db helper.
 * That is not where the risk lives: what a second account can reach is whatever the
 * route lets through, so these cases sign in as a real second tenant (seeded into
 * the e2e database by `scripts/e2e-db.mjs`) and post to the first tenant's
 * application over HTTP. The id is real, the session is real, and the answer must
 * be `404` — the same answer a nonexistent id gets, so the endpoint cannot be used
 * to probe which ids exist.
 *
 * The owner then posts the same payload to the same id: `result` answers `200`,
 * which is what makes the 404 about ownership rather than a bad request.
 *
 * Nothing here touches Settings: queuing an application and reporting a result do
 * not read them, so the spec leaves the shared account's switches alone.
 */

const MOCK = process.env.MOCK_ATS_URL ?? "http://localhost:4600";
const stamp = Date.now();
const fixturePath = path.resolve(__dirname, "../../../../fixtures/sample-resume.json");

const SECOND_EMAIL = "second@jobpilot.local";
const SECOND_PASSWORD = "jobpilot-second";

/** Must match AUTOPILOT_CRON_SECRET in playwright.config.ts. */
const E2E_CRON_SECRET = "e2e-cron-secret-not-for-production";

test.setTimeout(180_000);

async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/profile");
}

/** One call, not the import form: a rendered resume needs a profile, nothing else. */
async function importProfile(page: Page): Promise<void> {
  const imported = await page.request.post("/api/profile/import", {
    data: { profile: JSON.parse(fs.readFileSync(fixturePath, "utf8")) },
  });
  expect(imported.status(), await imported.text()).toBe(200);
}

/**
 * A queued Co-Pilot application the owner really created, in the three calls the
 * route actually requires: a PDF of their own, a posting, and consent.
 */
async function queueApplication(page: Page, label: string): Promise<string> {
  const render = await page.request.post("/api/documents", { data: { format: "pdf" } });
  expect(render.status(), await render.text()).toBe(200);
  const resumeDocumentId = ((await render.json()) as { id: string }).id;

  const job = await page.request.post("/api/jobs", {
    data: {
      title: `Scoping ${label}`,
      company: "NimbusPay",
      // A unique URL keeps the canonical-URL dedupe from merging these postings.
      url: `${MOCK}/greenhouse/sample?job=${label}`,
      location: "London, UK",
      text: "Backend Engineer. Python, PostgreSQL, Kubernetes. 5+ years experience.",
    },
  });
  expect(job.status(), await job.text()).toBe(201);
  const jobId = ((await job.json()) as { job: { id: string } }).job.id;

  const queued = await page.request.post("/api/applications", {
    data: { jobId, resumeDocumentId, consent: true },
  });
  expect(queued.status(), await queued.text()).toBe(201);
  const application = (await queued.json()) as { id: string; status: string };
  expect(application.status).toBe("QUEUED");
  return application.id;
}

async function signInAsSecondTenant(page: Page): Promise<void> {
  await signIn(page, SECOND_EMAIL, SECOND_PASSWORD);
}

test("gate 20a/20b: another account's application is 404 over HTTP for result and approve", async ({
  browser,
  page,
}) => {
  await signIn(page, "admin@jobpilot.local", "jobpilot-admin");
  await importProfile(page);
  const applicationId = await queueApplication(page, `owner-${stamp}`);

  // A separate browser context is a separate cookie jar, so this is a genuine
  // second session rather than the owner's session with a spoofed header.
  const second = await browser.newContext();
  try {
    const secondPage = await second.newPage();
    await signInAsSecondTenant(secondPage);

    // Who is signed in: the session the route reads, and the listing it scopes.
    const listed = await secondPage.request.get("/api/applications");
    expect(listed.status()).toBe(200);
    expect(
      ((await listed.json()) as { applications: Array<{ id: string }> }).applications.map(
        (row) => row.id,
      ),
    ).not.toContain(applicationId);

    const result = await secondPage.request.post(`/api/applications/${applicationId}/result`, {
      data: { status: "SUBMITTED", actions: [{ kind: "SUBMIT", detail: "stolen" }] },
    });
    expect(result.status(), await result.text()).toBe(404);
    expect(await result.json()).toMatchObject({ error: "Unknown application" });

    const approve = await secondPage.request.post(`/api/applications/${applicationId}/approve`, {
      data: { consent: true },
    });
    expect(approve.status(), await approve.text()).toBe(404);

    // An id that never existed gets the identical answer, so the 404 cannot be
    // read as "this id exists but is not yours".
    const missing = await secondPage.request.post("/api/applications/nonexistent-id/result", {
      data: { status: "SUBMITTED", actions: [{ kind: "SUBMIT", detail: "nothing" }] },
    });
    expect(missing.status()).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "Unknown application" });

    // Nothing the second account sent changed the owner's row.
    const ownerRows = (await (await page.request.get("/api/applications")).json()) as {
      applications: Array<{ id: string; status: string }>;
    };
    expect(ownerRows.applications.find((row) => row.id === applicationId)?.status).toBe("QUEUED");
  } finally {
    await second.close();
  }

  // The owner can do what the second account could not: the same payload, accepted.
  const owned = await page.request.post(`/api/applications/${applicationId}/result`, {
    data: { status: "SUBMITTED", actions: [{ kind: "SUBMIT", detail: "by the owner" }] },
  });
  expect(owned.status(), await owned.text()).toBe(200);
  expect(await owned.json()).toMatchObject({ status: "SUBMITTED" });
});

test("gate 20c: approving another account's application never reaches the browser", async ({
  browser,
  page,
}) => {
  await signIn(page, "admin@jobpilot.local", "jobpilot-admin");
  await importProfile(page);
  const applicationId = await queueApplication(page, `owner-approve-${stamp}`);

  const submitCount = async (): Promise<number> => {
    const log = await page.request.get(`${MOCK}/__log`);
    expect(log.ok()).toBeTruthy();
    return ((await log.json()) as Array<{ method: string; path: string }>).filter(
      (entry) => entry.method === "POST" && entry.path.startsWith("/submit/"),
    ).length;
  };
  const postsBefore = await submitCount();

  const second = await browser.newContext();
  try {
    const secondPage = await second.newPage();
    await signInAsSecondTenant(secondPage);
    const approve = await secondPage.request.post(`/api/applications/${applicationId}/approve`, {
      data: { consent: true },
    });
    expect(approve.status(), await approve.text()).toBe(404);
  } finally {
    await second.close();
  }

  // I3/I4 hold across accounts: a refused approve sent nothing to the mock ATS.
  expect(await submitCount()).toBe(postsBefore);
});

test("gate 20g: a signed-in account ticks its own schedule, never another tenant's", async ({
  browser,
  page,
}) => {
  await signIn(page, "admin@jobpilot.local", "jobpilot-admin");
  // Reading the status creates the owner's settings row, so a sweep would have a
  // second, opted-in-or-not account to consider. That is what makes the scoped
  // count below able to fail.
  expect((await page.request.get("/api/autopilot")).status()).toBe(200);

  const second = await browser.newContext();
  try {
    const secondPage = await second.newPage();
    await signInAsSecondTenant(secondPage);
    expect((await secondPage.request.get("/api/autopilot")).status()).toBe(200);

    const tick = await secondPage.request.post("/api/autopilot", { data: { action: "tick" } });
    expect(tick.status(), await tick.text()).toBe(200);
    const report = (await tick.json()) as {
      scope: string;
      considered: number;
      due: number;
      users: Array<{ userId: string }>;
    };

    // This tenant is COPILOT with no unlocked portal, so its own tick has nothing
    // to run — and it can only see one account's settings to begin with.
    expect(report.scope).toBe("user");
    expect(report.considered).toBe(1);
    expect(report.due).toBe(0);
    expect(report.users).toEqual([]);

    // Asking for the sweep without the secret is refused, not silently scoped: an
    // attacker cannot tell a wrong secret from a missing one and never gets a
    // cross-account report back.
    const forged = await secondPage.request.post("/api/autopilot", {
      data: { action: "tick" },
      headers: { "x-cron-secret": "not-the-configured-secret" },
    });
    expect(forged.status(), await forged.text()).toBe(403);
  } finally {
    await second.close();
  }

  // The owner is still there and its own schedule is unaffected by the other tick.
  const ownerStatus = await page.request.get("/api/autopilot");
  expect(ownerStatus.status()).toBe(200);
});

test("gate 20h: the cron secret sweeps both accounts, not one", async ({ browser, page }) => {
  await signIn(page, "admin@jobpilot.local", "jobpilot-admin");
  // Reading the status materialises this account's Settings row, so the sweep
  // has a real row to count rather than a user without a schedule.
  expect((await page.request.get("/api/autopilot")).status()).toBe(200);

  const second = await browser.newContext();
  try {
    const secondPage = await second.newPage();
    await signInAsSecondTenant(secondPage);
    // The second tenant's row too: that is the account a scoped tick must never
    // reach, and the one the sweep must still consider.
    expect((await secondPage.request.get("/api/autopilot")).status()).toBe(200);
  } finally {
    await second.close();
  }

  // The endpoint is still reached by a signed-in account; the verified secret is
  // what widens the scope from "user" to the whole schedule.
  const tick = await page.request.post("/api/autopilot", {
    data: { action: "tick" },
    headers: { "x-cron-secret": E2E_CRON_SECRET },
  });
  expect(tick.status(), await tick.text()).toBe(200);

  const report = (await tick.json()) as {
    scope: string;
    considered: number;
    due: number;
    users: Array<{ userId: string }>;
  };

  // Both seeded accounts are in the sweep; neither is AUTOPILOT with an unlocked
  // portal, so the sweep considers them and runs nothing. Counting exactly two is
  // what proves the sweep did not silently collapse back to the caller.
  expect(report.scope).toBe("all");
  expect(report.considered).toBe(2);
  expect(report.due).toBe(0);
  expect(report.users).toEqual([]);
});

test("gate 20j: /audit lists the caller's rows and never another tenant's", async ({ browser, page }) => {
  await signIn(page, "admin@jobpilot.local", "jobpilot-admin");
  await importProfile(page);
  const applicationId = await queueApplication(page, `audit-${stamp}`);
  const ownerMarker = applicationId.slice(0, 8);

  const second = await browser.newContext();
  try {
    const secondPage = await second.newPage();
    await signInAsSecondTenant(secondPage);

    // Give the second tenant an audit row of its own, so a page that renders no
    // rows at all cannot be mistaken for a correctly scoped one.
    const saved = await secondPage.request.put("/api/settings", { data: { dailyCap: 7 } });
    expect(saved.status(), await saved.text()).toBe(200);

    await secondPage.goto("/audit");
    const secondTable = secondPage.getByTestId("audit-table");
    await expect(secondTable).toContainText("settings.update");
    // The owner queued an application, which wrote `application.create` with the
    // application id as its entity. That id must not appear anywhere on this page.
    await expect(secondTable).not.toContainText(ownerMarker);
  } finally {
    await second.close();
  }

  // Positive control: the owner's own audit page still shows the row, so the
  // absence above is about ownership, not a page that never had the data.
  await page.goto("/audit");
  await expect(page.getByTestId("audit-table")).toContainText(ownerMarker);
});

test("gate 20d/20e/20f: another account's document, resume version and run are 404 over HTTP", async ({
  browser,
  page,
}) => {
  await signIn(page, "admin@jobpilot.local", "jobpilot-admin");
  await importProfile(page);

  const render = await page.request.post("/api/documents", { data: { format: "pdf" } });
  expect(render.status(), await render.text()).toBe(200);
  const documentId = ((await render.json()) as { id: string }).id;

  const job = await page.request.post("/api/jobs", {
    data: {
      title: `Scoping artifacts ${stamp}`,
      company: "NimbusPay",
      url: `${MOCK}/greenhouse/sample?job=owner-artifacts-${stamp}`,
      location: "London, UK",
      text: "Backend Engineer. Python, PostgreSQL, Kubernetes. 5+ years experience.",
    },
  });
  expect(job.status(), await job.text()).toBe(201);
  const jobId = ((await job.json()) as { job: { id: string } }).job.id;

  const tailored = await page.request.post("/api/resume-versions", { data: { jobId } });
  expect(tailored.status(), await tailored.text()).toBe(201);
  const versionId = ((await tailored.json()) as { id: string }).id;

  // A run that has nothing to do: the gate only needs a real run id to poll.
  const queuedRun = await page.request.post("/api/autopilot", {
    data: { action: "run", jobIds: ["missing-job"] },
  });
  expect(queuedRun.status(), await queuedRun.text()).toBe(202);
  const runId = ((await queuedRun.json()) as { runId: string }).runId;
  expect(runId).toBeTruthy();

  const second = await browser.newContext();
  try {
    const secondPage = await second.newPage();
    await signInAsSecondTenant(secondPage);

    const document = await secondPage.request.get(`/api/documents/${documentId}`);
    expect(document.status(), await document.text()).toBe(404);
    expect(await document.json()).toMatchObject({ error: "Not found" });

    // This route has no DELETE handler for anyone (Next answers 405), so a delete
    // can never reach another account's document. The owner's copy is asserted
    // intact below, which is what makes that 405 harmless rather than academic.
    const deleted = await secondPage.request.delete(`/api/documents/${documentId}`);
    expect(deleted.status()).toBe(405);

    const approve = await secondPage.request.post(`/api/resume-versions/${versionId}/approve`, {
      data: {},
    });
    expect(approve.status(), await approve.text()).toBe(404);
    expect(await approve.json()).toMatchObject({ error: "Unknown resume version" });

    const run = await secondPage.request.get(`/api/autopilot/runs/${runId}`);
    expect(run.status(), await run.text()).toBe(404);
    expect(await run.json()).toMatchObject({ error: "Unknown run" });
  } finally {
    await second.close();
  }

  // The owner reaches all three, so the refusals were ownership, not bad ids.
  const ownDocument = await page.request.get(`/api/documents/${documentId}`);
  expect(ownDocument.status()).toBe(200);
  expect(ownDocument.headers()["content-type"]).toContain("application/pdf");

  const ownApprove = await page.request.post(`/api/resume-versions/${versionId}/approve`, {
    data: {},
  });
  expect(ownApprove.status(), await ownApprove.text()).toBe(200);
  expect(((await ownApprove.json()) as { approvedAt: string | null }).approvedAt).toBeTruthy();

  const ownRun = await page.request.get(`/api/autopilot/runs/${runId}`);
  expect(ownRun.status(), await ownRun.text()).toBe(200);
  expect(await ownRun.json()).toMatchObject({ id: runId });
});

/** Counts derived from the caller's own (scoped) API list. */
async function ownStatusCounts(page: Page): Promise<Record<string, number>> {
  const response = await page.request.get("/api/applications");
  expect(response.status(), await response.text()).toBe(200);
  const body = (await response.json()) as { applications: Array<{ status: string }> };
  const counts: Record<string, number> = {};
  for (const application of body.applications) {
    counts[application.status] = (counts[application.status] ?? 0) + 1;
  }
  return counts;
}

/** The five status counters the page actually renders. */
async function displayedCounts(page: Page): Promise<Record<string, number>> {
  const read = async (testId: string): Promise<number> => {
    const text = (await page.getByTestId(testId).textContent())?.trim() ?? "";
    const value = Number(text);
    expect(Number.isInteger(value), `count ${testId} was "${text}"`).toBe(true);
    return value;
  };
  return {
    QUEUED: await read("count-queued"),
    RUNNING: await read("count-running"),
    PAUSED_NEEDS_HUMAN: await read("count-paused"),
    SUBMITTED: await read("count-submitted"),
    ERROR: await read("count-error"),
  };
}

/**
 * Gate 20n — the Applications page, not just its API.
 *
 * Phase 20 scoped `/api/applications`; the server component kept rendering every
 * tenant's rows and aggregating every tenant's statuses. This signs in as both
 * accounts: the second tenant must never see the owner's application, and each
 * displayed counter must equal that tenant's own API-derived counts. Because the
 * owner has at least one QUEUED row, a global groupBy would make the second
 * tenant's counters too high, so the equality is a real check rather than zero
 * matching zero.
 */
test("gate 20n: /applications lists and counts only the caller's rows", async ({ browser, page }) => {
  await signIn(page, "admin@jobpilot.local", "jobpilot-admin");
  await importProfile(page);
  const adminMarker = `page-admin-${stamp}`;
  await queueApplication(page, adminMarker);

  await page.goto("/applications");
  await expect(page.getByTestId("applications-page")).toContainText(adminMarker);
  const adminOwn = await ownStatusCounts(page);
  expect(adminOwn.QUEUED ?? 0).toBeGreaterThan(0);

  const second = await browser.newContext();
  try {
    const secondPage = await second.newPage();
    await signInAsSecondTenant(secondPage);
    await secondPage.goto("/applications");

    // All five counters match the second tenant's own rows, never the union with
    // the owner's (who has at least one QUEUED application).
    const before = await ownStatusCounts(secondPage);
    const beforeDisplayed = await displayedCounts(secondPage);
    for (const [status, count] of Object.entries(beforeDisplayed)) {
      expect(count, `second tenant ${status}`).toBe(before[status] ?? 0);
    }
    await expect(secondPage.getByTestId("applications-page")).not.toContainText(adminMarker);

    // A row of its own must render and move only its own counter.
    await importProfile(secondPage);
    const secondMarker = `page-second-${stamp}`;
    await queueApplication(secondPage, secondMarker);
    await secondPage.reload();
    await expect(secondPage.getByTestId("applications-page")).toContainText(secondMarker);
    const afterDisplayed = await displayedCounts(secondPage);
    expect(afterDisplayed.QUEUED).toBe((beforeDisplayed.QUEUED ?? 0) + 1);

    // The owner's page stays owner-only and its counter equals its own rows, not
    // the owner plus the second tenant that just queued one.
    await page.reload();
    await expect(page.getByTestId("applications-page")).not.toContainText(secondMarker);
    const adminDisplayed = await displayedCounts(page);
    const adminNow = await ownStatusCounts(page);
    for (const [status, count] of Object.entries(adminDisplayed)) {
      expect(count, `owner ${status}`).toBe(adminNow[status] ?? 0);
    }
  } finally {
    await second.close();
  }
});
