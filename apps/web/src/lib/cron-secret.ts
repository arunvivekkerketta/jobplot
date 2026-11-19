import { createHash, timingSafeEqual } from "node:crypto";

/** Header a scheduler presents when it asks for the cross-account sweep. */
export const CRON_SECRET_HEADER = "x-cron-secret";
/** The secret itself; absent means no caller may ask for a sweep over HTTP. */
export const CRON_SECRET_ENV = "AUTOPILOT_CRON_SECRET";

export function readCronSecret(req: Request): string | null {
  return req.headers.get(CRON_SECRET_HEADER);
}

/**
 * Compares the presented header with the configured secret in constant time.
 * Both sides are hashed first so equal-length inputs are compared: the digest
 * hides the secret's length as well as its value.
 */
export function isCronRequest(
  req: Request,
  secret: string | undefined = process.env[CRON_SECRET_ENV],
): boolean {
  const presented = readCronSecret(req);
  if (presented === null || !secret) return false;
  return timingSafeEqual(
    createHash("sha256").update(presented, "utf8").digest(),
    createHash("sha256").update(secret, "utf8").digest(),
  );
}
