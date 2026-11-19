import path from "node:path";
import { fileURLToPath } from "node:url";
import { prisma, verifyAuditChain } from "./index.js";

// tsx runs this file from packages/db; the workspace keeps one .env at the root.
try {
  process.loadEnvFile(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.env"),
  );
} catch {
  // No root .env: DATABASE_URL must come from the environment.
}

async function main(): Promise<void> {
  const result = await verifyAuditChain();
  if (result.brokenSeq) {
    console.error(
      `audit chain BROKEN at seq ${result.brokenSeq} after ${result.checked} rows`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(`audit chain intact: ${result.checked} rows verified`);
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
