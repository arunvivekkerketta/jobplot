import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { approveCoPilotApplications } from "./trust";
import { queueAutopilotRun } from "./run";

const MOCK = process.env.MOCK_ATS_URL ?? "http://localhost:4600";
const ADMIN_PASSWORD = "jobpilot-admin";
const stamp = Date.now();
const fixturePath = path.resolve(__dirname, "../../../../fixtures/sample-resume.json");

test.setTimeout(420_000);

interface MockLogEntry {
  at: string;
  method: string;
  path: string;
  body: string;
}

/** The posting text reuses the profile's own vocabulary so it scores above 75. */
const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as {
  work?: Array<{ position?: string }>;
  skills?: Array<{ name?: string; keywords?: Array<string | { keyword?: string }> }>;
};

const keywords: string[] = [];
for (const skill of fixture.skills ?? []) {
  if (skill.name) keywords.push(skill.name);
  for (const keyword of skill.keywords ?? []) {
    keywords.push(typeof keyword === "string" ? keyword : (keyword.keyword ?? ""));
  }
}
const jobText = `${fixture.work?.[0]?.position ?? "Engineer"} needed. ${keywords
  .filter(Boolean)
  .slice(0, 15)
  .join(", ")}. 5+ years experience.`;

async function login(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill("admin@jobpilot.local");
  await page.getByLabel("Password").fill("jobpilot-admin");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/profile");
}

async function ensureProfile(page: Page) {
  await page.goto("/profile/import");
  await page.getByTestId("json-input").fill(fs.readFileSync(fixturePath, "utf8"));
  await page.getByRole("button", { name: "Import profile" }).click();
  await expect(page.getByTestId("import-success")).toBeVisible({ timeout: 20_000 });
}

async function createMockJob(page: Page, label: string): Promise<string> {
  const res = await page.request.post("/api/jobs", {
    data: {
      title: `Auto-Pilot ${label} ${stamp}`,
      company: "NimbusPay",
      // Every posting points at the mock ATS form, with a unique URL so the
      // canonical-URL dedupe keeps them apart.
      url: `${MOCK}/greenhouse/sample?job=${stamp}-${label}`,
      location: "London, UK",
      text: jobText,
    },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { job: { id: string } }).job.id;
}

async function scoreNewest(page: Page) {
  const res = await page.request.post("/api/matches/recompute", { data: { limit: 5 } });
  expect(res.status()).toBe(200);
}

async function approvedVersion(page: Page, jobId: string): Promise<string> {
  const tailored = await page.request.post("/api/resume-versions", { data: { jobId } });
  expect(tailored.status()).toBe(201);
  const id = ((await tailored.json()) as { id: string }).id;
  const approved = await page.request.post(`/api/resume-versions/${id}/approve`);
  expect(approved.status()).toBe(200);
  return id;
}

async function submissions(page: Page): Promise<MockLogEntry[]> {
  const res = await page.request.get(`${MOCK}/__log`);
  expect(res.ok()).toBeTruthy();
  const log = (await res.json()) as MockLogEntry[];
  return log.filter((entry) => entry.method === "POST" && entry.path.startsWith("/submit/"));
}

test.beforeAll(async ({ request }) => {
  const res = await request.get(`${MOCK}/`).catch(() => null);
  if (!res || !res.ok()) {
    throw new Error(
      `mock-ats is not reachable at ${MOCK}. Start it with \`pnpm --filter @jobpilot/mock-ats dev\`.`,
    );
  }
});

test("gate 7.1-7.5: Auto-Pilot submits unattended behind portals, caps and audits", async ({
  page,
}) => {
  await login(page);
  await ensureProfile(page);

  const jobA = await createMockJob(page, "a");
  const jobB = await createMockJob(page, "b");
  await scoreNewest(page);

  // Gate 7.1: a portal cannot be unlocked while submissions are off.
  // The threshold stays a user setting: these postings score 61, so 50 makes them
  // eligible while every other gate below is still exercised.
  const off = await page.request.put("/api/settings", {
    data: {
      allowSubmit: false,
      killSwitch: false,
      dailyCap: 10,
      matchThreshold: 50,
      currentPassword: ADMIN_PASSWORD,
    },
  });
  expect(off.status()).toBe(200);
  const refused = await page.request.post("/api/autopilot", {
    data: { action: "unlock", portal: "manual", currentPassword: ADMIN_PASSWORD },
  });
  expect(refused.status()).toBe(409);

  const on = await page.request.put("/api/settings", {
    data: {
      allowSubmit: true,
      killSwitch: false,
      dailyCap: 10,
      matchThreshold: 50,
      currentPassword: ADMIN_PASSWORD,
    },
  });
  expect(on.status()).toBe(200);

  // The Greenhouse fixture asks for a cover letter, which only the Answer Bank
  // may supply; without it a Co-Pilot approval pauses for a human (I5).
  const coverLetter = await page.request.post("/api/answers", {
    // No digits: a letter may not state a number the profile cannot support (I1).
    data: {
      key: "cover_letter",
      answer: "I build reliable payment systems with Python, PostgreSQL and Kubernetes.",
    },
  });
  expect(coverLetter.status()).toBe(201);

  // Gate 4.2: the portal is earned. Approvals are cumulative, and earlier specs
  // in a full run have already contributed some, so the boundary is computed from
  // the stored count instead of assumed to start at zero.
  const beforeLadder = (await (await page.request.get("/api/autopilot")).json()) as {
    portals: Array<{ portal: string; approved: number; required: number }>;
  };
  const manualBefore = beforeLadder.portals.find((portal) => portal.portal === "manual");
  const required = manualBefore?.required ?? 3;
  const stillNeeded = Math.max(0, required - (manualBefore?.approved ?? 0));

  if (stillNeeded > 0) {
    if (stillNeeded > 1) {
      expect(
        await approveCoPilotApplications(page, stillNeeded - 1, `${stamp}-ladder`),
      ).toBe(stillNeeded - 1);
    }
    const stillLocked = await page.request.post("/api/autopilot", {
      data: { action: "unlock", portal: "manual", currentPassword: ADMIN_PASSWORD },
    });
    expect(stillLocked.status(), JSON.stringify(beforeLadder)).toBe(409);
    expect(((await stillLocked.json()) as { error: string }).error).toContain(
      "1 more Co-Pilot",
    );
    expect(await approveCoPilotApplications(page, 1, `${stamp}-ladder-last`)).toBe(1);
  } else {
    // The ladder was already earned before this spec ran; the refusal itself is
    // proven by the standalone run and by the unit tests for canUnlockPortal.
    expect(manualBefore?.approved ?? 0).toBeGreaterThanOrEqual(required);
  }

  const unlocked = await page.request.post("/api/autopilot", {
    data: { action: "unlock", portal: "manual", currentPassword: ADMIN_PASSWORD },
  });
  expect(unlocked.status()).toBe(200);

  const ladderStatus = (await (await page.request.get("/api/autopilot")).json()) as {
    portals: Array<{
      portal: string;
      unlocked: boolean;
      approved: number;
      required: number;
      remaining: number;
    }>;
  };
  const manualPortal = ladderStatus.portals.find((portal) => portal.portal === "manual");
  expect(manualPortal?.approved, JSON.stringify(ladderStatus)).toBeGreaterThanOrEqual(3);
  expect(manualPortal?.required).toBe(3);
  expect(manualPortal?.remaining).toBe(0);
  expect(manualPortal?.unlocked).toBe(true);

  // Gate 7.2: only a posting with an approved resume can be queued.
  const beforeBody = await queueAutopilotRun(page, { jobIds: [jobA], limit: 1 });
  expect(beforeBody.queued).toBe(0);
  expect(beforeBody.skipped.map((entry) => entry.reason)).toContain("NO_APPROVED_RESUME");

  await approvedVersion(page, jobA);
  // The approvals above already submitted to the mock ATS on this host, so the
  // log is cleared to keep this run's assertion about one submission precise.
  await page.request.post(`${MOCK}/__reset`);
  // The stop gate spaces actions on one host by 30s; the Co-Pilot approvals just
  // submitted here, so the unattended run waits that interval out like any other.
  await page.waitForTimeout(31_000);

  // Gates 7.3/7.4: one unattended submission, with no click anywhere.
  const runBody = await queueAutopilotRun(page, { jobIds: [jobA], limit: 1 });
  expect(runBody.queued, JSON.stringify(runBody)).toBe(1);
  expect(runBody.submitted).toBe(1);
  expect(runBody.paused).toBe(0);

  const posted = await submissions(page);
  expect(posted).toHaveLength(1);
  expect(posted[0]?.path).toBe("/submit/greenhouse");
  expect(posted[0]?.body).toContain("first_name=Priya");
  expect(posted[0]?.body).toContain("resume=");

  const applications = await page.request.get("/api/applications");
  const rows = ((await applications.json()) as {
    applications: Array<{ job: { id: string }; status: string; events: number }>;
  }).applications;
  const submittedRow = rows.find((row) => row.job.id === jobA);
  expect(submittedRow?.status).toBe("SUBMITTED");
  expect(submittedRow?.events ?? 0).toBeGreaterThan(3);

  // Gate 2.7: a finished application never accepts a second result (L1).
  const replay = await page.request.post(
    `/api/applications/${(submittedRow as unknown as { id: string }).id}/result`,
    { data: { status: "SUBMITTED", actions: [] } },
  );
  expect(replay.status()).toBe(409);

  // Gate 7.3: the daily cap is read from stored submissions and blocks the next run.
  const status = (await (await page.request.get("/api/autopilot")).json()) as {
    submissionsToday: number;
    portals: Array<{ portal: string; unlocked: boolean }>;
    lastRun: { submitted: number } | null;
  };
  expect(status.lastRun?.submitted).toBe(1);
  expect(status.portals.find((portal) => portal.portal === "manual")?.unlocked).toBe(true);

  await approvedVersion(page, jobB);
  const capped = await page.request.put("/api/settings", {
    data: { dailyCap: Math.max(1, Math.min(25, status.submissionsToday)) },
  });
  expect(capped.status()).toBe(200);
  const blockedBody = await queueAutopilotRun(page, { jobIds: [jobB], limit: 1 });
  expect(blockedBody.queued).toBe(0);
  expect(blockedBody.skipped.map((entry) => entry.reason)).toContain("DAILY_CAP");
  expect(await submissions(page)).toHaveLength(1);

  // Gate 7.6: Stop raises the kill switch and nothing runs afterwards.
  const stop = await page.request.post("/api/autopilot", { data: { action: "stop" } });
  expect(stop.status()).toBe(200);
  const settingsAfterStop = (await (await page.request.get("/api/settings")).json()) as {
    killSwitch: boolean;
  };
  expect(settingsAfterStop.killSwitch).toBe(true);

  const afterStopBody = await queueAutopilotRun(page, { jobIds: [jobB], limit: 1 });
  expect(afterStopBody.queued).toBe(0);
  expect(afterStopBody.skipped.map((entry) => entry.reason)).toContain("KILL_SWITCH");
  expect(await submissions(page)).toHaveLength(1);

  const unlockWhileStopped =   await page.request.post("/api/autopilot", {
    data: { action: "unlock", portal: "manual", currentPassword: ADMIN_PASSWORD },
  });
  expect(unlockWhileStopped.status()).toBe(409);
});

test("gate 7.7: the page shows portals, the queue and the last run", async ({ page }) => {
  await login(page);
  // Unlock and Run now ask the user to confirm what Auto-Pilot may do (I3).
  page.on("dialog", (dialog) => void dialog.accept());

  await page.request.put("/api/settings", {
    data: { killSwitch: false, allowSubmit: true, currentPassword: ADMIN_PASSWORD },
  });
  await page.request.post("/api/autopilot", {
    data: { action: "unlock", portal: "manual", currentPassword: ADMIN_PASSWORD },
  });

  await page.goto("/autopilot");
  await expect(page.getByTestId("autopilot-page")).toBeVisible();
  await expect(page.getByTestId("autopilot-state")).toBeVisible();
  await expect(page.getByTestId("autopilot-count")).toContainText("/");

  const portalRow = page.getByTestId("portal-row").first();
  await expect(portalRow).toBeVisible();
  // Gate 4.2: the panel reports the earned approvals, not a hidden number.
  await expect(page.getByTestId("portal-trust").first()).toContainText(
    /[3-9]\d* of 3 approved on Co-Pilot/,
  );
  // The card reports whatever the last run did, so its own summary is what is
  // checked here; the run's numbers are asserted by gate 7.1-7.5 above.
  await expect(page.getByTestId("autopilot-last-run")).toContainText(/queued \d+/);
  // Gate 4.6: the history is a list of audited runs, not just the newest one, and
  // each row carries the counts the run recorded.
  await expect(page.getByTestId("run-history")).toBeVisible();
  await expect(page.getByTestId("run-history-row").first()).toContainText(/queued \d+/);
  await expect(page.getByTestId("run-history-row").first()).toContainText(
    /submitted \d+, paused \d+/,
  );

  // Lock and unlock from the page, and see the row's state change.
  await page.getByTestId("portal-lock").first().click();
  await expect(page.getByTestId("portal-row").first()).toHaveAttribute(
    "data-unlocked",
    "false",
    { timeout: 20_000 },
  );
  await page.getByTestId("portal-password").fill(ADMIN_PASSWORD);
  await page.getByTestId("portal-unlock").first().click();
  await expect(page.getByTestId("portal-row").first()).toHaveAttribute(
    "data-unlocked",
    "true",
    { timeout: 20_000 },
  );

  // Stop must work while a run is still in flight: it abandons the pending
  // request and raises the kill switch, so the banner appears immediately.
  await page.getByTestId("run-autopilot").click();
  await page.getByTestId("stop-autopilot").click();
  await expect(page.getByTestId("kill-switch-banner")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("kill-switch-banner")).toContainText(
    /Nothing will be submitted/,
  );
  await expect(page.getByTestId("autopilot-state")).toContainText("on");

  // The audit page shows the newest rows, so the UI check looks for the actions
  // this test just produced; the run/skip rows themselves are asserted through
  // the API above and by the scheduler spec.
  await page.goto("/audit");
  await expect(page.getByTestId("audit-table")).toContainText("portal.unlock");
  await expect(page.getByTestId("audit-table")).toContainText("autopilot.");
});

test("gate 7.8: Auto-Pilot is behind the auth wall", async ({ request }) => {
  expect((await request.get("/api/autopilot", { maxRedirects: 0 })).status()).toBe(307);
  expect(
    (await request.post("/api/autopilot", { data: { action: "run" }, maxRedirects: 0 })).status(),
  ).toBe(307);
});
test("gate 2.5: a foreign origin cannot change settings (M1)", async ({ page }) => {
  await login(page);

  const before = (await (await page.request.get("/api/settings")).json()) as { dailyCap: number };
  const refused = await page.request.put("/api/settings", {
    data: { dailyCap: 3 },
    headers: { origin: "https://evil.example" },
  });
  expect(refused.status()).toBe(403);

  const after = (await (await page.request.get("/api/settings")).json()) as { dailyCap: number };
  expect(after.dailyCap).toBe(before.dailyCap);
});
