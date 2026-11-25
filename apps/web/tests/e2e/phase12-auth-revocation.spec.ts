import { test, expect, type Browser, type Page } from "@playwright/test";

/**
 * Phase 12 — a password change revokes sessions that already exist.
 *
 * The unit test proves the `jwt` callback rejects a bumped version. This spec
 * proves the whole boundary: a real cookie jar signed in *before* the change is
 * refused by the API (401) and by a page navigation (redirect to /login), while
 * the password that was just set signs in cleanly.
 *
 * The second seeded tenant is used so the admin account other specs sign in with
 * is never disturbed. Its original password is restored in `finally`, so the
 * shared fixture is left as the seed created it even when an assertion fails.
 */

const SECOND_EMAIL = "second@jobpilot.local";
const SECOND_PASSWORD = "jobpilot-second";
const ROTATED_PASSWORD = "jobpilot-second-rotated";

test.setTimeout(180_000);

async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/profile");
}

/** Best-effort restoration so a later spec still finds the seeded password. */
async function rotateBack(browser: Browser): Promise<void> {
  const recovery = await browser.newContext();
  try {
    const page = await recovery.newPage();
    await signIn(page, SECOND_EMAIL, ROTATED_PASSWORD);
    const restored = await page.request.post("/api/password/change", {
      data: { currentPassword: ROTATED_PASSWORD, newPassword: SECOND_PASSWORD },
    });
    expect(restored.status(), await restored.text()).toBe(200);
  } finally {
    await recovery.close();
  }
}

test("a password change kills the session that was already signed in", async ({ browser }) => {
  let rotated = false;
  let restored = false;

  const oldSession = await browser.newContext();
  const actor = await browser.newContext();
  try {
    // Two independent cookie jars, both authenticated before the rotation. The
    // first is the "old session" the gate is about; the second performs the change
    // and must itself be revoked too.
    const oldPage = await oldSession.newPage();
    await signIn(oldPage, SECOND_EMAIL, SECOND_PASSWORD);

    const actorPage = await actor.newPage();
    await signIn(actorPage, SECOND_EMAIL, SECOND_PASSWORD);

    expect((await oldPage.request.get("/api/applications")).status()).toBe(200);

    const changed = await actorPage.request.post("/api/password/change", {
      data: { currentPassword: SECOND_PASSWORD, newPassword: ROTATED_PASSWORD },
    });
    expect(changed.status(), await changed.text()).toBe(200);
    rotated = true;

    // The old cookie still exists in the browser, but the version in the token no
    // longer matches the account: the guard must answer 401, not serve a read.
    const oldRead = await oldPage.request.get("/api/applications");
    expect(oldRead.status(), await oldRead.text()).toBe(401);
    expect(await oldRead.json()).toMatchObject({ error: "Unauthorized" });

    // The session that performed the change was revoked as well, which is what
    // makes a compromised session unable to outlive its own rotation.
    expect((await actorPage.request.get("/api/applications")).status()).toBe(401);

    // A page navigation with the stale cookie is redirected rather than rendered.
    await oldPage.goto("/applications");
    await expect(oldPage).toHaveURL(/\/login$/);

    // The new password works immediately, and restoring the fixture password
    // leaves the seeded account usable by later specs.
    await rotateBack(browser);
    restored = true;

    const fresh = await browser.newContext();
    try {
      const freshPage = await fresh.newPage();
      await signIn(freshPage, SECOND_EMAIL, SECOND_PASSWORD);
      expect((await freshPage.request.get("/api/applications")).status()).toBe(200);
    } finally {
      await fresh.close();
    }

    // Even after the restore bumps the version again, the pre-change cookie is
    // still refused: revocation is monotonic, not a temporary window.
    expect((await oldPage.request.get("/api/applications")).status()).toBe(401);
  } finally {
    if (rotated && !restored) await rotateBack(browser);
    await oldSession.close();
    await actor.close();
  }
});
