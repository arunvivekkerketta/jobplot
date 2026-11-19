import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "./index.js";

// The workspace keeps one .env at the repo root; tsx runs this file from packages/db.
try {
  process.loadEnvFile(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.env"),
  );
} catch {
  // No root .env: ADMIN_EMAIL, ADMIN_PASSWORD and DATABASE_URL must be exported.
}

const prisma = new PrismaClient();

/** The switches every seeded account starts with: nothing may submit unattended. */
async function ensureDefaultSettings(userId: string): Promise<void> {
  await prisma.settings.upsert({
    where: { userId },
    update: {},
    create: {
      userId,
      mode: "COPILOT",
      dailyCap: 10,
      matchThreshold: 75,
      killSwitch: false,
      allowSubmit: false,
      perPortalMode: {},
      quietHours: {},
    },
  });
}

/**
 * Creates one account with a known password. Used for the admin and, in the e2e
 * database only, for the second tenant the cross-account gates sign in as.
 */
async function seedAccount(email: string, password: string): Promise<string> {
  const passwordHash = await hashPassword(password);
  const user = await prisma.user.upsert({
    where: { email },
    update: { passwordHash },
    create: { email, passwordHash },
  });
  await ensureDefaultSettings(user.id);
  return user.id;
}

/**
 * A fixture account with a published password must never exist outside a throwaway
 * database. The e2e preparer sets these variables against `<db>_e2e`; if they ever
 * appear against anything else, this refuses instead of quietly creating the user.
 */
function assertTestDatabase(target: string): void {
  const name = new URL(target).pathname.replace(/^\//, "");
  if (!name.endsWith("_e2e")) {
    throw new Error(
      `E2E_SECOND_EMAIL is only honoured for an _e2e database; refusing to seed "${name}".`,
    );
  }
}

async function main(): Promise<void> {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) {
    throw new Error(
      "ADMIN_EMAIL and ADMIN_PASSWORD must be set (see .env.example).",
    );
  }

  await seedAccount(email, password);
  console.log(
    `Seeded admin ${email} with default Settings: mode COPILOT, dailyCap 10, matchThreshold 75, killSwitch false, allowSubmit false`,
  );

  // The e2e suite needs a second tenant to prove that ownership is enforced at the
  // HTTP boundary, not only inside the db helper. The account is seeded only when
  // the environment names it, so a normal `db:seed` still leaves one account.
  const secondEmail = process.env.E2E_SECOND_EMAIL?.trim().toLowerCase();
  const secondPassword = process.env.E2E_SECOND_PASSWORD;
  if (!secondEmail || !secondPassword) return;

  assertTestDatabase(process.env.DATABASE_URL ?? "");
  await seedAccount(secondEmail, secondPassword);
  console.log(`Seeded second account ${secondEmail} for the cross-account gates`);
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (err) => {
    console.error(err);
    await prisma.$disconnect();
    process.exit(1);
  });
