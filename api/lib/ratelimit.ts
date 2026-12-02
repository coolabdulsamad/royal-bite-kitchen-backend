/**
 * Tiny in-memory sliding-window rate limiter for the PUBLIC endpoints
 * (webshop / WhatsApp). One process, so a Map is enough — the limiter's job
 * is to blunt casual abuse and broken clients, not to stop a real DDoS
 * (that belongs to the edge/proxy layer at go-live).
 *
 * Entries expire lazily: on each hit we drop buckets whose window has fully
 * passed, so the map can't grow without bound under normal traffic.
 */

type Bucket = { hits: number[] };
const buckets = new Map<string, Bucket>();

export function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return req.headers.get("x-real-ip") ?? "unknown";
}

/**
 * Throws-ish helper: returns true when the caller is OVER the limit.
 * `name` namespaces the counter (catalog vs order placement), `limit` is the
 * max hits inside `windowMs`.
 */
export function overLimit(name: string, req: Request, limit: number, windowMs: number): boolean {
  return overLimitKey(name, clientIp(req), limit, windowMs);
}

/**
 * Same sliding-window limiter keyed by an arbitrary string instead of the
 * client IP — used for per-phone caps on the WhatsApp webhook (Meta's
 * servers all share a handful of IPs, so IP-keying would punish everyone
 * for one runaway chatter).
 */
export function overLimitKey(name: string, key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const bucketKey = `${name}:${key}`;
  let bucket = buckets.get(bucketKey);
  if (!bucket) {
    bucket = { hits: [] };
    buckets.set(bucketKey, bucket);
  }
  bucket.hits = bucket.hits.filter((t) => now - t < windowMs);
  if (bucket.hits.length >= limit) return true;
  bucket.hits.push(now);
  // opportunistic cleanup so a flood of unique keys can't grow the map forever
  if (buckets.size > 10_000) {
    for (const [k, b] of buckets) {
      if (b.hits.length === 0 || now - b.hits[b.hits.length - 1] > windowMs) buckets.delete(k);
    }
  }
  return false;
}
