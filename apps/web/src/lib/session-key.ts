import { createHash } from "node:crypto";

/**
 * The cookies Auth.js uses for a JWT session, secure variant first.
 * https://authjs.dev/reference/core#cookies
 */
const SESSION_COOKIES = ["__Secure-authjs.session-token", "authjs.session-token"];

/**
 * A stable identifier for *this* browser session, for throttling step-up attempts
 * per session (gate 39). It is the SHA-256 of the session cookie: the cookie is
 * unique per sign-in, stays the same while the session lives, and the hash is all
 * that ever reaches the database, so a leaked attempt row cannot be replayed as a
 * cookie (I7).
 *
 * A request that reached the route without a session cookie has no session; the
 * fixed "unattributed" bucket keeps the signature total. Such a request cannot
 * pass `requireUserRequest` anyway, so the bucket is unreachable in production.
 */
export function sessionKeyFor(req: Request): string {
  const header = req.headers.get("cookie");
  if (!header) return "unattributed";

  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    if (!SESSION_COOKIES.includes(name)) continue;
    const value = part.slice(separator + 1).trim();
    if (!value) continue;
    return createHash("sha256").update(value, "utf8").digest("hex");
  }

  return "unattributed";
}
