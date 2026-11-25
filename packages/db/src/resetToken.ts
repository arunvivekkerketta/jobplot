import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPasswordResetToken, PASSWORD_RESET_TTL_MS, prisma } from "./index.js";

// The workspace keeps one .env at the repo root; tsx runs this file from packages/db.
try {
  process.loadEnvFile(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.env"),
  );
} catch {
  // No root .env: DATABASE_URL and APP_URL must come from the environment.
}

/**
 * Issues a reset link for one account. There is no mail transport in this stack,
 * so the operator delivers the printed link out-of-band; the database keeps only
 * its hash, and the link works once.
 */
async function main(): Promise<void> {
  // pnpm forwards its `--` separator on some platforms; it is not the email.
  const email = process.argv
    .slice(2)
    .find((arg) => arg !== "--")
    ?.trim()
    .toLowerCase();
  if (!email) {
    console.error("usage: pnpm --filter @jobpilot/db auth:reset -- <email>");
    process.exitCode = 1;
    return;
  }

  const issued = await createPasswordResetToken({ email });
  if (!issued) {
    console.error(`No account exists for ${email}.`);
    process.exitCode = 1;
    return;
  }

  const base = (
    process.env.APP_URL ??
    process.env.NEXTAUTH_URL ??
    "http://localhost:3000"
  ).replace(/\/+$/, "");

  console.log(`Password reset link for ${email} (valid ${PASSWORD_RESET_TTL_MS / 60_000} minutes, single use):`);
  console.log(`${base}/reset?token=${issued.token}`);
  console.log("Deliver it over a trusted channel and treat it like a password.");
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
