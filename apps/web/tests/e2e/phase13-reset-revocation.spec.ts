import { execFileSync } from "node:child_process";
import path from "node:path";
import { test, expect, type Browser, type Page } from "@playwright/test";

/**
 * Phase 13 — redeeming a reset link revokes sessions that already exist.
 *
 * `consumePasswordResetToken` bumps `sessionVersion` in the same transaction as
 * the new hash, so this is the reset half of gate 20i. The token is real: it is
 * issued by the operator CLI against the e2e database, then redeemed through the
 * public route with no session. A cookie jar signed in before the reset must be
 * refused afterwards.
 *
 * The second seeded tenant is used so the admin fixture other specs rely on is
 * untouched, and the fixture password is restored in `finally`.
 */

const SECOND_EMAIL = "second@jobpilot.local";
const SECOND_PASSWORD = "jobpilot-second";
const RESET_PASSWORD = "jobpilot-second-reset";

test.setTimeout(180_000);

async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/profile");
}

/** Runs the shipped issuance path against the same database as the web server. */
function issueResetToken(email: string, databaseUrl: string): string {
  const repoRoot = path.resolve(__dirname, "../../../..");
  const output = execFileSync("pnpm", ["--filter", "@jobpilot/db", "auth:reset", "--", email], {
    cwd: repoRoot,
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      APP_URL: "http://localhost:3100",
      NEXTAUTH_URL: "http://localhost:3100",
    },
    encoding: "utf8",
    shell: process.platform === "win32",
  });

  const token = /\/reset\?token=([A-Za-z0-9_-]+)/.exec(output)?.[1];
  if (!token) throw new Error(`The reset CLI printed no token:\n${output}`);
  return token;
}

/** Best-effort restoration so later specs find the seeded password. */
async function rotateBack(browser: Browser): Promise<void> {
  const recovery = await browser.newContext();
  try {
    const page = await recovery.newPage();
    await signIn(page, SECOND_EMAIL, RESET_PASSWORD);
    const restored = await page.request.post("/api/password/change", {
      data: { currentPassword: RESET_PASSWORD, newPassword: SECOND_PASSWORD },
    });
    expect(restored.status(), await restored.text()).toBe(200);
  } finally {
    await recovery.close();
  }
}

test("a redeemed reset link kills the session that was already signed in", async ({ browser }) => {
  const metadata = test.info().config.metadata as { e2eDatabaseUrl?: string };
  if (!metadata.e2eDatabaseUrl) throw new Error("e2eDatabaseUrl metadata is missing");
  const databaseUrl = metadata.e2eDatabaseUrl;

  let rotated = false;
  let restored = false;

  const oldSession = await browser.newContext();
  try {
    // Signed in before any reset exists, with its own cookie jar.
    const oldPage = await oldSession.newPage();
    await signIn(oldPage, SECOND_EMAIL, SECOND_PASSWORD);
    expect((await oldPage.request.get("/api/applications")).status()).toBe(200);

    const token = issueResetToken(SECOND_EMAIL, databaseUrl);

    // Redemption is public: no cookie is presented here.
    const redemption = await browser.newContext();
    try {
      const page = await redemption.newPage();
      const redeemed = await page.request.post("/api/password/reset", {
        data: { token, newPassword: RESET_PASSWORD },
      });
      expect(redeemed.status(), await redeemed.text()).toBe(200);
      rotated = true;

      // The link is single use, so a replay cannot rotate the password again.
      const replay = await page.request.post("/api/password/reset", {
        data: { token, newPassword: "jobpilot-second-replay" },
      });
      expect(replay.status(), await replay.text()).toBe(400);
    } finally {
      await redemption.close();
    }

    // The pre-reset cookie is now worthless, and the browser is redirected.
    const oldRead = await oldPage.request.get("/api/applications");
    expect(oldRead.status(), await oldRead.text()).toBe(401);
    expect(await oldRead.json()).toMatchObject({ error: "Unauthorized" });

    await oldPage.goto("/applications");
    await expect(oldPage).toHaveURL(/\/login$/);

    // The password set through the reset works, then the fixture is restored.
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

    // Revocation is monotonic: the later restore bumps the version again, and
    // the reset-era cookie is still refused.
    expect((await oldPage.request.get("/api/applications")).status()).toBe(401);
  } finally {
    if (rotated && !restored) await rotateBack(browser);
    await oldSession.close();
  }
});
