/**
 * The address the request came from, or null when the deployment gave none.
 *
 * `x-forwarded-for` is a hop list, so the left-most entry is the client; anything
 * to its right was added by a proxy. This is only trustworthy when the deployment
 * sits behind a proxy that overwrites the header — a client can otherwise send
 * its own.
 *
 * Gate 47: with neither header there is no address, and null says so. Before this,
 * every such request was labelled `"unknown"` and counted in one shared bucket, so
 * ten failures anywhere throttled step-up for unrelated accounts whose traffic
 * simply had no header — a global denial of service that any anonymous caller
 * could trigger. No address means the address dimension does not apply: the
 * per-session, per-account and account-lock dimensions still do, and each is keyed
 * to the thing being attacked, so none of them can make one caller's failures
 * refuse another account's request.
 */
export function clientIp(req: Request): string | null {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }

  const real = req.headers.get("x-real-ip")?.trim();
  if (real) return real;

  return null;
}
