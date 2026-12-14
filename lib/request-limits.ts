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
// A forwarded address is only an identity when the operator names the header
// the edge overwrites: `TRUSTED_CLIENT_IP_HEADER`. There is **no default**.
// This deployment publishes port 3000 directly (`zerops.yaml`, `httpSupport`),
// so nothing overwrites `CF-Connecting-IP` on the way in; trusting it by
// default made one bucket named `"unknown"` the whole app's budget and let any
// caller spend a named victim's. A header a client can set per request must
// never create a bucket, and must never drain one that belongs to someone else.
//
// With the variable unset:
//   - turn and upload budgets key on the **hash of the session token**, which
//     the client cannot choose per request (Ordo mints it, and the cookie is
//     httpOnly); two sessions therefore never share a budget, and a spoofed
//     `CF-Connecting-IP` / `X-Forwarded-For` is simply not read;
//   - `POST /api/session` runs before a session exists, so it is bounded by one
//     app-wide ceiling instead (see "The numbers": 600/min, not the 12/min the
//     shared bucket allowed).
//
// With the variable set (behind the Cloudflare Worker, `x-real-ip` behind
// nginx): only that header is read, and only a value that is a bare IP is used.
// An absent or malformed value is the anonymous identity — one shared bucket —
// never a fresh one. Even then every scope has an app-wide ceiling, so a run of
// distinct addresses cannot take the process past a documented rate.
//
// `X-Forwarded-For` is never trusted unless the operator names it, and then
// only as a single address: the header's leftmost hop is whatever the client
// typed, and a comma-separated list is not an IP, so it collapses to anonymous.
//
// Upload admission (the other half of what bounds a made-up cookie):
//   - at most 2 concurrent uploads per identity — the identity is the session,
//     so this is one session's own concurrency and cannot be spent by anyone
//     else (the per-session proxy slot caps it at 1 in practice),
//   - at most 4 concurrent uploads process-wide (`ORDO_MAX_CONCURRENT_UPLOADS`),
//     well under the 64-slot global cap and the 1 GiB container: measured peak
//     is ~150 MB for a 19 MB upload, so 4 × 150 MB + the ~90 MB baseline stays
//     under ~700 MB, not the ~4.7 GB the per-session-only cap allowed.
//
// A refused request never consumes a token or a slot.

import type { NextRequest } from "next/server";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { MAX_UPLOADS_PER_IDENTITY } from "@/lib/limits";

/**
 * The bucket for a caller this deployment cannot tell apart (no trusted edge
 * header and no session). It deliberately skips the per-identity budget: the
 * whole app-wide ceiling is its budget, so anonymous traffic cannot be reduced
 * to a handful of requests again.
 */
export const ANONYMOUS_IDENTITY = "anonymous";

/** The configured trusted edge header, lowercased, or `null` when unset. */
export function trustedClientIpHeader(): string | null {
  const configured = process.env.TRUSTED_CLIENT_IP_HEADER?.trim().toLowerCase() ?? "";
  return configured === "" ? null : configured;
}

/**
 * The address from the trusted edge header, or `null` when the header is not
 * configured, absent, or not a bare IP. Read at call time so a deploy can
 * change it without a code change.
 */
export function trustedClientIp(req: NextRequest): string | null {
  const header = trustedClientIpHeader();
  if (header === null) return null;
  const value = req.headers.get(header)?.trim() ?? "";
  return isIP(value) !== 0 ? value.toLowerCase() : null;
}

/**
 * The identity of the network hop: `ip:<addr>` behind a trusted edge header,
 * otherwise the anonymous bucket. Used where no session exists yet
 * (`POST /api/session`, the CSP report sink).
 */
export function networkIdentity(req: NextRequest): string {
  const ip = trustedClientIp(req);
  return ip === null ? ANONYMOUS_IDENTITY : `ip:${ip}`;
}

/**
 * The identity of a session: a truncated SHA-256 of the token. The token never
 * appears in a key or a log line, and the client cannot pick one per request,
 * so a caller can neither mint buckets nor name another caller's.
 */
export function sessionIdentity(session: string): string {
  if (session.length === 0) return ANONYMOUS_IDENTITY;
  const digest = createHash("sha256").update(session).digest("hex");
  return `session:${digest.slice(0, 32)}`;
}

/** The route classes with a budget, and which identity each one uses. */
export type ThrottleScope = "session" | "turn";

/**
 * The identity a throttle scope keys on.
 *
 * A turn is always authenticated, so it keys on the session: a trusted IP
 * header never lets one caller spend another session's budget (and two sessions
 * behind one NAT keep separate budgets). The anonymous exchange has no session
 * to key on, so it uses the network hop.
 */
export function throttleIdentity(
  scope: ThrottleScope,
  req: NextRequest,
  session: string,
): string {
  return scope === "turn" ? sessionIdentity(session) : networkIdentity(req);
}

type ThrottleConfig = { capacity: number; refillPerSecond: number };

/**
 * Per-identity buckets.
 *
 *   - `/api/session`: 6 burst, 12/min sustained. A launch is one exchange; a
 *     client that needs more than six in a burst is looping.
 *   - turn POSTs: 12 burst, 30/min sustained. The client serialises one turn
 *     per session, and eight turns in a row is a normal "ask, correct, ask
 *     again" exchange — it must not be refused (the reviewed build refused the
 *     seventh because every caller shared one bucket).
 */
const THROTTLE: Record<ThrottleScope, ThrottleConfig> = {
  session: { capacity: 6, refillPerSecond: 0.2 },
  turn: { capacity: 12, refillPerSecond: 0.5 },
};

/**
 * App-wide ceilings, in tokens per minute over **all** identities.
 *
 * They are the second dimension the per-identity bucket cannot provide: a
 * caller that rotates real addresses (behind a trusted edge) would otherwise
 * multiply the allowance. Both are far above what the app does normally, so
 * they bound a flood without touching working traffic.
 *
 * `session` is also the entire budget for anonymous session exchanges when no
 * trusted header is configured — 600/min app-wide instead of the 12/min the
 * single `"unknown"` bucket used to allow.
 */
export const DEFAULT_GLOBAL_PER_MINUTE: Record<ThrottleScope, number> = {
  session: 600,
  turn: 1200,
};

const GLOBAL_ENV: Record<ThrottleScope, string> = {
  session: "ORDO_SESSION_GLOBAL_PER_MINUTE",
  turn: "ORDO_TURN_GLOBAL_PER_MINUTE",
};

function globalPerMinute(scope: ThrottleScope): number {
  const raw = process.env[GLOBAL_ENV[scope]];
  if (raw === undefined) return DEFAULT_GLOBAL_PER_MINUTE[scope];
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : DEFAULT_GLOBAL_PER_MINUTE[scope];
}

/** Burst allowance for an app-wide ceiling: a tenth of a minute's tokens. */
function globalBurst(perMinute: number): number {
  return Math.max(1, Math.ceil(perMinute / 10));
}

type Bucket = {
  tokens: number;
  updatedAt: number;
  capacity: number;
  refillPerSecond: number;
};

const buckets = new Map<string, Bucket>();

/** Drop buckets that have refilled to full and have not been seen recently. */
function pruneBuckets(now: number): void {
  if (buckets.size < 4096) return;
  for (const [key, bucket] of buckets) {
    const refilled = Math.min(
      bucket.capacity,
      bucket.tokens + ((now - bucket.updatedAt) / 1000) * bucket.refillPerSecond,
    );
    if (refilled >= bucket.capacity) buckets.delete(key);
  }
}

/** The bucket's balance at `now`, without writing anything. */
function balance(key: string, config: ThrottleConfig, now: number): number {
  const bucket = buckets.get(key);
  if (
    bucket === undefined ||
    bucket.capacity !== config.capacity ||
    bucket.refillPerSecond !== config.refillPerSecond
  ) {
    // A new bucket, or one whose configured rate changed: start full.
    return config.capacity;
  }
  return Math.min(
    config.capacity,
    bucket.tokens + ((now - bucket.updatedAt) / 1000) * config.refillPerSecond,
  );
}

function commit(key: string, tokens: number, config: ThrottleConfig, now: number): void {
  buckets.set(key, {
    tokens,
    updatedAt: now,
    capacity: config.capacity,
    refillPerSecond: config.refillPerSecond,
  });
}

/** Seconds until `config` has one token, given `tokens` now. */
function waitFor(config: ThrottleConfig, tokens: number): number {
  return Math.max(1, Math.ceil((1 - tokens) / config.refillPerSecond));
}

/**
 * Takes one token for `identity` in `scope`, or reports how long until one is
 * available. A refusal does not consume anything.
 *
 * The anonymous identity has no per-identity bucket (it would be the same
 * bucket as the app-wide one), so only the app-wide ceiling applies to it.
 * Every other identity must satisfy both dimensions before either is charged.
 */
export function takeThrottleToken(
  scope: ThrottleScope,
  identity: string,
  now: number = Date.now(),
): { ok: true } | { ok: false; retryAfterSeconds: number } {
  pruneBuckets(now);
  const config = THROTTLE[scope];
  const perMinute = globalPerMinute(scope);
  const globalConfig: ThrottleConfig = {
    capacity: globalBurst(perMinute),
    refillPerSecond: perMinute / 60,
  };
  const globalKey = `${scope}:*`;
  const globalTokens = balance(globalKey, globalConfig, now);

  if (identity === ANONYMOUS_IDENTITY) {
    if (globalTokens < 1) {
      // Keep the refilled balance so a caller that keeps retrying still waits
      // the full interval instead of resetting the bucket's clock each time.
      commit(globalKey, globalTokens, globalConfig, now);
      return { ok: false, retryAfterSeconds: waitFor(globalConfig, globalTokens) };
    }
    commit(globalKey, globalTokens - 1, globalConfig, now);
    return { ok: true };
  }

  const key = `${scope}:${identity}`;
  const tokens = balance(key, config, now);
  if (tokens < 1) {
    commit(key, tokens, config, now);
    return {
      ok: false,
      retryAfterSeconds: Math.max(waitFor(config, tokens), waitFor(globalConfig, globalTokens)),
    };
  }
  if (globalTokens < 1) {
    commit(globalKey, globalTokens, globalConfig, now);
    return { ok: false, retryAfterSeconds: waitFor(globalConfig, globalTokens) };
  }

  commit(key, tokens - 1, config, now);
  commit(globalKey, globalTokens - 1, globalConfig, now);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Upload admission. Two dimensions, same store style as the proxy slots in
// `lib/route-helpers.ts`: a per-identity cap and a process-wide cap. The slot
// is released in the pipeline's `finally`, so a failed upload cannot strand it.

/** Concurrent uploads one identity may have in flight. */
export { MAX_UPLOADS_PER_IDENTITY };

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

/** Uploads holding a slot process-wide; a diagnostic, never a limit. */
export function inFlightUploads(): number {
  return uploadState.total;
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
