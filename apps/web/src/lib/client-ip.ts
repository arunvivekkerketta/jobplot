/**
 * The address the request came from, for throttling step-up attempts per address
 * (gate 39).
 *
 * `x-forwarded-for` is a hop list, so the left-most entry is the client; anything
 * to its right was added by a proxy. This is only trustworthy when the deployment
 * sits behind a proxy that overwrites the header — a client can otherwise send
 * its own. When neither header is present every request shares the "unknown"
 * bucket, which is still bounded by the per-session throttle and never weaker
 * than the account lock behind it.
 */
export function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }

  const real = req.headers.get("x-real-ip")?.trim();
  if (real) return real;

  return "unknown";
}
