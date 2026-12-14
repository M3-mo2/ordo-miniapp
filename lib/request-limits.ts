// Client identity, the per-identity token bucket, and the upload admission caps.
//
// Why this module exists (security findings 2, 4 and 8):
//   - the global 64-slot semaphore was the *only* limiter, so 64 anonymous
//     `POST /api/session` calls made every other route answer `429 busy`;
//   - every distinct junk cookie bought a fresh upload slot and a buffered
//     20 MB body before Ordo rejected it;
//   - `/api/csp-report` budgeted on the caller's own `X-Forwarded-For`, so
//     rotating it multiplied the allowance.
//
// The store is in-process. This deployment is one Next.js replica (no Redis),
// so an in-process map is the whole truth; a multi-replica deploy would need a
// shared store, and the caps below would then be per replica.
//
// ## Which identity is trusted
//
// A client-supplied header is only an identity if the edge overwrites it.
// This app is published through a Cloudflare tunnel (docs/miniapp-api.md §1),
// and Cloudflare **sets** `CF-Connecting-IP` on every request it forwards, so
// that is the default and the one this deployment trusts. `TRUSTED_CLIENT_IP_HEADER`
// overrides it for a different edge (e.g. `x-real-ip` behind nginx).
//
// Anything else fails closed: a missing, malformed or non-IP value becomes the
// single shared bucket `"unknown"`, so callers it cannot tell apart share one
// budget instead of each getting a fresh one. `X-Forwarded-For` is **never**
// trusted by default — its leftmost hop is whatever the client typed, and its
// rightmost is only as good as the proxy that appended it.
//
// ## The numbers
//
// Token bucket, per identity and per route class:
//   - `/api/session`: capacity 6, refill 0.2/s (12/min sustained). A launch is
//     one exchange; a client that needs more than six in a burst is looping.
//   - turn POSTs: capacity 6, refill 0.5/s (30/min sustained). A human sends
//     a handful a minute, and the client already serialises one turn per
//     session; the burst is sized so a rapid sequence of short turns does not
//     hit the budget.
//
// Upload admission:
//   - at most 2 concurrent uploads per identity (a browser uploads one file at
//     a time; 2 tolerates a picker that races itself),
//   - at most 4 concurrent uploads process-wide (`ORDO_MAX_CONCURRENT_UPLOADS`),
//     well under the 64-slot global cap and the 1 GiB container: measured peak
//     is ~150 MB for a 19 MB upload, so 4 × 150 MB + the ~90 MB baseline stays
//     under ~700 MB, not the ~4.7 GB the per-session-only cap allowed.
//
// A refused request never consumes a token or a slot.

import type { NextRequest } from "next/server";
import { isIP } from "node:net";

/** The header this deployment trusts; Cloudflare overwrites it at the edge. */
export const DEFAULT_CLIENT_IP_HEADER = "cf-connecting-ip";

/** Bucket used when the trusted header is absent or not an IP address. */
export const UNKNOWN_IDENTITY = "unknown";

/**
 * The client identity for rate keys: an IP from the trusted edge header, or the
 * shared `"unknown"` bucket. Read at call time so a deploy can change it.
 */
export function clientIdentity(req: NextRequest): string {
  const configured = process.env.TRUSTED_CLIENT_IP_HEADER?.trim();
  const header = configured === undefined || configured === ""
    ? DEFAULT_CLIENT_IP_HEADER
    : configured.toLowerCase();
  if (header === "") return UNKNOWN_IDENTITY;

  const value = req.headers.get(header)?.trim() ?? "";
  return isIP(value) !== 0 ? value.toLowerCase() : UNKNOWN_IDENTITY;
}

/** The route classes with a per-identity budget, and their bucket sizes. */
export type ThrottleScope = "session" | "turn";

type ThrottleConfig = { capacity: number; refillPerSecond: number };

const THROTTLE: Record<ThrottleScope, ThrottleConfig> = {
  session: { capacity: 6, refillPerSecond: 0.2 },
  turn: { capacity: 6, refillPerSecond: 0.5 },
};

type Bucket = { tokens: number; updatedAt: number };

const buckets = new Map<string, Bucket>();

/** Drop buckets that have refilled to full and have not been seen recently. */
function pruneBuckets(now: number): void {
  if (buckets.size < 4096) return;
  for (const [key, bucket] of buckets) {
    const config = THROTTLE[key.startsWith("turn:") ? "turn" : "session"];
    const refilled = Math.min(
      config.capacity,
      bucket.tokens + ((now - bucket.updatedAt) / 1000) * config.refillPerSecond,
    );
    if (refilled >= config.capacity) buckets.delete(key);
  }
}

/**
 * Takes one token for `identity` in `scope`, or reports how long until one is
 * available. A refusal does not consume anything.
 */
export function takeThrottleToken(
  scope: ThrottleScope,
  identity: string,
  now: number = Date.now(),
): { ok: true } | { ok: false; retryAfterSeconds: number } {
  pruneBuckets(now);
  const config = THROTTLE[scope];
  const key = `${scope}:${identity}`;
  const bucket = buckets.get(key) ?? { tokens: config.capacity, updatedAt: now };
  const refilled = Math.min(
    config.capacity,
    bucket.tokens + ((now - bucket.updatedAt) / 1000) * config.refillPerSecond,
  );

  if (refilled < 1) {
    // Keep the refilled balance so a caller that keeps retrying still waits the
    // full interval instead of resetting the bucket's clock each time.
    buckets.set(key, { tokens: refilled, updatedAt: now });
    const seconds = Math.ceil((1 - refilled) / config.refillPerSecond);
    return { ok: false, retryAfterSeconds: Math.max(1, seconds) };
  }

  buckets.set(key, { tokens: refilled - 1, updatedAt: now });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Upload admission. Two dimensions, same store style as the proxy slots in
// `lib/route-helpers.ts`: a per-identity cap and a process-wide cap. The slot
// is released in the pipeline's `finally`, so a failed upload cannot strand it.

/** Concurrent uploads one identity may have in flight. */
export const MAX_UPLOADS_PER_IDENTITY = 2;

/** Default process-wide concurrent-upload cap. */
export const MAX_CONCURRENT_UPLOADS_FALLBACK = 4;

/** The configured process-wide upload cap, read at call time. */
export function maxConcurrentUploads(): number {
  const raw = process.env.ORDO_MAX_CONCURRENT_UPLOADS;
  if (raw === undefined) return MAX_CONCURRENT_UPLOADS_FALLBACK;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : MAX_CONCURRENT_UPLOADS_FALLBACK;
}

type UploadState = { generation: number; total: number; byIdentity: Map<string, number> };

let uploadState: UploadState = {
  generation: 0,
  total: 0,
  byIdentity: new Map(),
};

/**
 * Takes an upload admission slot for `identity`, or `null` when the request
 * must answer `429 too_many_uploads`. Release is idempotent.
 */
export function acquireUploadSlot(identity: string): (() => void) | null {
  if (uploadState.total >= maxConcurrentUploads()) return null;
  const held = uploadState.byIdentity.get(identity) ?? 0;
  if (held >= MAX_UPLOADS_PER_IDENTITY) return null;

  const generation = uploadState.generation;
  uploadState.total += 1;
  uploadState.byIdentity.set(identity, held + 1);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (generation !== uploadState.generation) return;
    uploadState.total = Math.max(0, uploadState.total - 1);
    const current = (uploadState.byIdentity.get(identity) ?? 1) - 1;
    if (current <= 0) uploadState.byIdentity.delete(identity);
    else uploadState.byIdentity.set(identity, current);
  };
}

/** Clears every bucket and upload slot between tests. */
export function resetRequestLimits(): void {
  buckets.clear();
  uploadState = {
    generation: uploadState.generation + 1,
    total: 0,
    byIdentity: new Map(),
  };
}
