// The primitives a route handler is built from — and nothing that decides the
// order they run in.
//
// This module holds one job each: the cross-site guard (`rejectCrossSite`), the
// documented §3 refusals (`badSession`, `forbidden`, the two 413s, the 415), the
// body caps and body readers, and `errorBody`'s mapping of an `OrdoError` to the
// envelope the browser is promised.
//
// The *order* those run in is `lib/route-pipeline.ts`, not here. It used to be
// here too, in `proxyJson`, and every hand-written handler that imitated it got
// the order subtly wrong. If you are about to write `rejectCrossSite(req)` in a
// `route.ts`, you want `withRoute` instead — the lint rule in
// `eslint.config.mjs` will say no.
//

import { NextResponse, type NextRequest } from "next/server";
import { OrdoError, type ApiErrorCode, type GateChannel } from "@/lib/types";
import { SESSION_COOKIE } from "@/lib/session";
import { MAX_UPLOAD_NAME_BYTES, normalizeSafeName } from "@/lib/filename";

/**
 * No response from a user-scoped proxy route may be cached: every one of them
 * is either session-specific or a conversation that changes from turn to turn,
 * and both a browser and a webview keep a shared cache.
 */
export const NO_STORE = { "Cache-Control": "no-store" } as const;

// ---------------------------------------------------------------------------
// S-2 — in-process concurrency limits in front of every key-holding proxy.
//
// Per-request caps bound one body; they say nothing about how many run at once.
// One cookie could open many SSE turns, and each upload buffers its multipart
// body before Ordo ever answers. This deployment is one replica, so an
// in-process semaphore is the whole store: no Redis, no new dependency.
//
// Two dimensions:
//   - per session, at most one in-flight turn and one in-flight upload (a turn
//     and an upload together are fine — Ordo stores a file while a turn runs);
//   - globally, a configured cap on every proxied request, including the JSON
//     proxies and `/api/session`.
//
// A slot is held across the whole upstream call. A turn is held until its SSE
// body closes or the client aborts; releasing when the handler returns would
// count a live stream as done. Every route removes its slot on success, client
// abort, upstream error and timeout (the pipeline does this for the routes that
// return after the call; the messages route wraps its stream).

/** Default global cap; override with `ORDO_MAX_CONCURRENT_REQUESTS`. */
export const MAX_CONCURRENT_REQUESTS_FALLBACK = 64;

/** The configured global cap, read at call time so tests/deploys can change it. */
export function maxConcurrentRequests(): number {
  const raw = process.env.ORDO_MAX_CONCURRENT_REQUESTS;
  if (raw === undefined) return MAX_CONCURRENT_REQUESTS_FALLBACK;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : MAX_CONCURRENT_REQUESTS_FALLBACK;
}

/** A release function; idempotent, so every exit path may call it. */
export type ReleaseSlot = () => void;

type SlotKind = "turn" | "upload" | null;

type SlotState = {
  generation: number;
  global: number;
  turns: Map<string, number>;
  uploads: Map<string, number>;
};

let slotState: SlotState = {
  generation: 0,
  global: 0,
  turns: new Map(),
  uploads: new Map(),
};

function perKind(kind: SlotKind): Map<string, number> | null {
  if (kind === "turn") return slotState.turns;
  if (kind === "upload") return slotState.uploads;
  return null;
}

/**
 * Takes a proxy slot, or returns `null` when the request must answer busy.
 *
 * `kind` is the per-session class; `null` is a global-only admission (the JSON
 * proxies and the session exchange). The global cap is checked for every class.
 */
export function acquireProxySlot(
  session: string,
  kind: SlotKind = null,
): ReleaseSlot | null {
  if (slotState.global >= maxConcurrentRequests()) return null;

  const map = perKind(kind);
  if (map !== null) {
    const held = map.get(session) ?? 0;
    if (held >= 1) return null;
  }

  const generation = slotState.generation;
  slotState.global += 1;
  if (map !== null) map.set(session, (map.get(session) ?? 0) + 1);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    // A test reset starts a new generation; a late release from the previous
    // test must not decrement the new counters.
    if (generation !== slotState.generation) return;
    slotState.global = Math.max(0, slotState.global - 1);
    if (map !== null) {
      const held = (map.get(session) ?? 1) - 1;
      if (held <= 0) map.delete(session);
      else map.set(session, held);
    }
  };
}

/** The documented `429 { code: "busy" }` refusal (docs/miniapp-api.md §3). */
export function busy(): NextResponse {
  return NextResponse.json(
    { code: "busy" },
    { status: 429, headers: NO_STORE },
  );
}

/** Clears the limiter between tests; a new generation invalidates old slots. */
export function resetProxySlots(): void {
  slotState = {
    generation: slotState.generation + 1,
    global: 0,
    turns: new Map(),
    uploads: new Map(),
  };
}

/**
 * The one documented "no session" answer (docs/miniapp-api.md §3): `401
 * { code: "bad_session" }`, uncacheable.
 *
 * Routes that take a `{cid}` call this **before** validating the id, so an
 * unauthenticated caller always gets the 401 the contract promises. The client
 * keys its single recovery attempt (re-exchange, then retry) on that code, so
 * answering 404 for a malformed id first would strand it on a dead end.
 */
export function badSession(): NextResponse {
  return NextResponse.json(
    { code: "bad_session" },
    { status: 401, headers: NO_STORE },
  );
}

/**
 * `401 { code: "invalid_session" }` — the cookie exists but is not even the
 * shape of an Ordo token (empty, junk, too long, or carrying a byte `fetch`
 * would refuse in a header). It is a session problem, and the client recovers
 * the same way it recovers from `bad_session`: re-exchange, then retry once.
 *
 * Answered locally, before any body is read and before any upstream header is
 * built (findings 5 and 6). `bad_session` remains the answer when the cookie is
 * absent altogether, which is the code the client already keys on.
 */
export function invalidSession(): NextResponse {
  return NextResponse.json(
    { code: "invalid_session" },
    { status: 401, headers: NO_STORE },
  );
}

/**
 * `429 { code: "too_many_uploads" }` — this identity already has the maximum
 * concurrent uploads in flight. `Retry-After` is one second: an upload slot is
 * released as soon as the previous body has been forwarded or refused, not on a
 * fixed window.
 */
export function tooManyUploads(): NextResponse {
  return NextResponse.json(
    { code: "too_many_uploads" },
    { status: 429, headers: { ...NO_STORE, "Retry-After": "1" } },
  );
}

/** `429 { code: "rate_limited" }` — the per-identity token bucket is empty. */
export function rateLimited(retryAfterSeconds: number): NextResponse {
  return NextResponse.json(
    { code: "rate_limited" },
    {
      status: 429,
      headers: {
        ...NO_STORE,
        "Retry-After": String(Math.max(1, Math.ceil(retryAfterSeconds))),
      },
    },
  );
}

// ---------------------------------------------------------------------------
// S-3 — cross-site request guard for every mutating route.
//
// The session cookie is `SameSite=None` (lib/session.ts) because Telegram
// renders the Mini App in a cross-site iframe, so a browser WILL attach the
// cookie to a request started by any third-party page. Several mutating routes
// take no body at all (`POST /api/conversations`, `.../stop`, `/api/gate/check`
// — docs/miniapp-api.md §4), so `fetch(..., {mode:"no-cors"})` or a plain
// `<form method="post">` from evil.example is enough to act as the logged-in
// user; `POST /api/session` even clears the cookie on a bad body, so the same
// primitive is a forced logout.
//
// The defence is the browser's own statement about who initiated the request:
//   - `Sec-Fetch-Site`, when present, must be `same-origin` or `none`. Anything
//     else (`cross-site`, `same-site`, an unknown token) is refused: a sibling
//     subdomain is not us.
//   - `Origin`, when present, must be our own origin, and `Origin: null` never
//     is. With `APP_ORIGIN` set the comparison is the *whole* origin
//     (scheme + host + port) — behind the Cloudflare tunnel the process may
//     believe `http` while the browser says `https`, which is why the pin is a
//     deploy-time setting rather than a guess. When the variable is unset the
//     guard fails **closed**: `Sec-Fetch-Site` must be `same-origin`/`none`, and
//     `Origin` is compared only against the host Next.js resolved — never the
//     client-supplied `Host`/`X-Forwarded-Host` (finding 3). A deployment in
//     that state logs one warning; it is a misconfiguration, not a mode.
//   - Neither header present: refuse when the request carries the session
//     cookie. A cookie-less request has no ambient credential to forge with,
//     and refusing those would refuse curl and server-to-server callers too.
//     A browser-originated cross-site POST always carries `Origin`, so that
//     carve-out does not open the guard.
//
// `GET`/`HEAD` are allowed on purpose: they are not state-changing, and a
// cross-origin reader cannot read the body anyway (no CORS headers here).

/** Methods that can change state, and are therefore guarded. */
const MUTATING_METHODS: ReadonlySet<string> = new Set([
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

/** True for methods that can change state (and are therefore guarded/capped). */
export function isMutating(req: NextRequest): boolean {
  return MUTATING_METHODS.has(req.method.toUpperCase());
}

/** The documented shape of a refused cross-site request. */
export function forbidden(): NextResponse {
  return NextResponse.json({ code: "forbidden" }, { status: 403, headers: NO_STORE });
}

/** `value`'s lowercased `host[:port]`, or `null` when it is not a URL. */
function hostOf(value: string): string | null {
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * True when the request carries the ambient credential — the session cookie.
 * Presence is the whole question: a forged or expired cookie is exactly what an
 * attacker would send, and parsing it here would be work done on their path.
 */
function carriesSession(req: NextRequest): boolean {
  return (req.cookies.get(SESSION_COOKIE)?.value ?? "") !== "";
}

/**
 * True when `origin` names the host Next.js itself resolved for this request
 * (`req.nextUrl.host`), which is the only host here that is not client-supplied.
 *
 * This is the *unpinned* comparison, and it is deliberately narrow: it ignores
 * `Host` and `X-Forwarded-Host`, because both are attacker-controlled on a
 * direct request (finding 3). A deployment behind a tunnel usually sees its
 * internal host in `nextUrl` while the browser says the public one, so an
 * unpinned app will refuse real same-origin POSTs — which is the intended
 * fail-closed outcome: set `APP_ORIGIN`.
 */
function isResolvedOrigin(req: NextRequest, origin: string): boolean {
  const originHost = hostOf(origin);
  if (originHost === null) return false;
  return originHost === req.nextUrl.host.toLowerCase();
}

/** One startup warning, not one per request, for an unpinned deployment. */
let warnedUnpinnedOrigin = false;

function warnUnpinnedOrigin(): void {
  if (warnedUnpinnedOrigin) return;
  warnedUnpinnedOrigin = true;
  console.warn(
    "APP_ORIGIN is not set: cross-site POSTs are refused unless Sec-Fetch-Site proves same-origin. Set APP_ORIGIN to the public Mini App origin.",
  );
}

/** Test hook: lets a test observe the one-time warning again. */
export function resetOriginWarningForTests(): void {
  warnedUnpinnedOrigin = false;
}

/**
 * Is `origin` this app's own origin? `APP_ORIGIN`, when set, is the single
 * answer, compared as a full *origin* (scheme + host + port) so a deployment
 * behind a tunnel pins its public scheme deliberately instead of guessing it.
 *
 * Unset, the answer is **not** "anything whose host we saw on the way in": the
 * only host trusted then is the one Next.js resolved, and the caller has
 * already required `Sec-Fetch-Site: same-origin|none` before asking.
 */
function isOwnOrigin(req: NextRequest, origin: string): boolean {
  const pinned = pinnedOrigin();
  if (pinned !== null) {
    try {
      return new URL(origin).origin === new URL(pinned).origin;
    } catch {
      // A malformed pin must not silently widen to any fallback.
      return false;
    }
  }
  warnUnpinnedOrigin();
  return isResolvedOrigin(req, origin);
}

/** `APP_ORIGIN` when it is set to a non-empty value, else `null`. */
function pinnedOrigin(): string | null {
  const value = process.env.APP_ORIGIN?.trim();
  return value === undefined || value === "" ? null : value;
}

/** The deployment's own public origin, for routes that must name it (CORS). */
export function appOrigin(): string | null {
  return pinnedOrigin();
}

/**
 * Returns a `403 { code: "forbidden" }` when a mutating request is not provably
 * same-origin, or `null` when it may proceed. Fail-closed, in this order:
 *
 *  1. `Sec-Fetch-Site`, when the browser sends it, must be `same-origin` (our
 *     own document) or `none` (the user navigated here themselves). `cross-site`
 *     and `same-site` are refused — an attacker page does not get to pick, and
 *     a sibling subdomain is not us.
 *  2. `Origin`, when present, must be our own origin. `Origin: null` (a
 *     sandboxed iframe, a `data:` document) is never ours. With `APP_ORIGIN`
 *     unset this comparison uses only the host Next.js resolved — never `Host`
 *     or `X-Forwarded-Host`, which a direct caller chooses (finding 3) — and a
 *     request that sends `Origin` without `Sec-Fetch-Site` is refused, because
 *     without the pin the browser's own statement is all there is to verify.
 *  3. Neither header present: the request cannot be attributed, so it is
 *     refused **only when it carries the session cookie**. That condition is a
 *     no-op for real clients — an engine that sends neither header here sends
 *     neither on its next, cookie-bearing POST either, so it is refused then —
 *     and it is kept because it cannot hurt: a cookie-less request has no
 *     ambient credential to forge with, and refusing those would refuse curl
 *     too. The attack on `/api/session` is step 2's, not this one's: a
 *     browser-originated cross-site POST always carries `Origin`.
 *
 * Call it **first** in a mutating handler, before the session is read: it is a
 * pure header decision, so a refused request never reaches Ordo.
 *
 * `forbidden` is not an Ordo code (docs/miniapp-api.md §3 lists fifteen, and
 * this is a Mini-App-local refusal like the `502 error`); the status is what
 * matters and the client's generic branch already covers an unknown code.
 */
export function rejectCrossSite(req: NextRequest): NextResponse | null {
  if (!isMutating(req)) return null;

  const site = req.headers.get("sec-fetch-site")?.trim().toLowerCase() ?? null;
  if (site !== null && site !== "same-origin" && site !== "none") return forbidden();

  const origin = req.headers.get("origin");
  if (origin !== null) {
    if (origin.trim().toLowerCase() === "null") return forbidden();
    // Unpinned: without a pin, only the browser's own `same-origin`/`none`
    // statement can tie this request to our document. A caller that supplies
    // `Origin` but not that statement is exactly the spoofed-host shape the
    // finding used, and it is refused rather than compared against headers it
    // chose itself.
    if (pinnedOrigin() === null && site === null) {
      warnUnpinnedOrigin();
      return forbidden();
    }
    if (!isOwnOrigin(req, origin)) return forbidden();
  }

  if (site === null && origin === null && carriesSession(req)) return forbidden();

  return null;
}

// ---------------------------------------------------------------------------
// S-3(b) — media-type enforcement for the routes that parse a body.
//
// A cross-site `<form method="post">` can send exactly three media types:
// `application/x-www-form-urlencoded`, `multipart/form-data` and `text/plain`.
// It cannot send `application/json`, and it cannot suppress `Origin`. Requiring
// the JSON media type therefore refuses the form shape at the header, before
// anything parses it — on `POST /api/session` (login CSRF: a form that swaps the
// victim's session for the attacker's account) and on `POST .../messages`.
//
// The check looks at the media type only; parameters such as `; charset=utf-8`
// are ignored. A missing `Content-Type` is refused: the client we ship always
// sets one, and a request that does not name its own type is not one we can
// vouch for. `405`/`415` here never clears the session cookie — only
// `bad_request` from the exchange itself does (§3), and a refusal must not be a
// forced logout.

/** The request's media type: lower-cased, parameters dropped, `null` if absent. */
export function mediaType(req: NextRequest): string | null {
  const raw = req.headers.get("content-type");
  if (raw === null) return null;
  const type = (raw.split(";")[0] ?? "").trim().toLowerCase();
  return type.length === 0 ? null : type;
}

/** `415 { code: "unsupported_media_type" }` — no handler here parses this body. */
export function unsupportedMediaType(): NextResponse {
  return NextResponse.json(
    { code: "unsupported_media_type" },
    { status: 415, headers: NO_STORE },
  );
}

/** Refuses anything but `application/json` (`; charset=…` allowed). */
export function rejectNonJsonBody(req: NextRequest): NextResponse | null {
  return mediaType(req) === "application/json" ? null : unsupportedMediaType();
}

/** Refuses anything but `multipart/form-data`; the boundary rides in a param. */
export function rejectNonMultipartBody(req: NextRequest): NextResponse | null {
  return mediaType(req) === "multipart/form-data" ? null : unsupportedMediaType();
}

// ---------------------------------------------------------------------------
// S-4 — request body caps.
//
// Next.js Route Handlers have **no** default body limit (unlike the Pages
// Router's `bodyParser.sizeLimit`), and `req.formData()` / `req.json()` buffer
// the entire body in memory before the handler sees it. docs/miniapp-api.md §6
// caps uploads at 20 MB and §4 caps a turn at text length, but Ordo enforces
// both *after* our process has already materialised the bytes — so one oversize
// POST is enough to take the container down.
//
// The fix is a two-step check, because the declared length is a hint and not a
// fact: refuse on `Content-Length` before touching the body, then re-check the
// parsed value (a chunked request declares nothing, and a client may lie).
//
// `Content-Length` is the *encoded* length, so a multipart body is always a
// little larger than the file it wraps; the pre-check allows a small slack and
// the post-parse check applies the exact 20 MB limit to the parts.

/** docs/miniapp-api.md §6: the upload size limit Ordo enforces. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** Boundary lines, part headers and the field name around the file. */
export const MAX_MULTIPART_SLACK_BYTES = 64 * 1024;

/** A turn's `{ text, upload }` or a session's `{ initData }` is far smaller. */
export const MAX_JSON_BYTES = 64 * 1024;

/** Telegram `initData` is a few KB; anything near this is not a real sign-in. */
export const MAX_INIT_DATA_CHARS = 8 * 1024;

/** The declared length, when the client sent a usable one. */
function declaredLength(req: NextRequest): number | null {
  const raw = req.headers.get("content-length");
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** `413 { code: "file_too_large" }` — Ordo's own code for an oversize upload. */
export function fileTooLarge(): NextResponse {
  return NextResponse.json(
    { code: "file_too_large" },
    { status: 413, headers: NO_STORE },
  );
}

/**
 * `413` for an oversize JSON body. The code stays `bad_request`, documented in
 * docs/miniapp-api.md §3 as "400, or 413 when the body is over the cap", so
 * there is no sixteenth code that could fall through to a generic branch — the
 * **status** is what separates "malformed" (400) from "too big" (413). The
 * client reads `res.status` for exactly this reason and never infers it from
 * the body (`exchangeSession` in hooks/use-session.ts), so a 413 with a
 * non-JSON envelope still selects the 413 line.
 *
 * The recovery is a relaunch, not a retry. For a sign-in the payload is
 * `initData`, which the Telegram SDK supplies and this app only reads
 * (`waitForInitData`), so a second exchange sends the same string past the same
 * cap and fails identically. An earlier version of this comment claimed the
 * Mini App "maps `bad_request` to re-read `initData` and retry" — no such path
 * was ever implemented, and for an oversize body it could not work. It is now
 * stated as what it is: the error screen says "close and reopen the Mini App"
 * for a 413 (`lib/refusal.ts`).
 *
 * A 413 deliberately does not clear the session cookie; the 400 path does.
 */
export function payloadTooLarge(): NextResponse {
  return NextResponse.json(
    { code: "bad_request" },
    { status: 413, headers: NO_STORE },
  );
}

/**
 * Refuses, before the body is read, when the client declares more than `limit`.
 * Returns `null` when the request may go on to parse its body.
 */
export function rejectOversizedBody(
  req: NextRequest,
  limit: number,
  cap: "upload" | "json",
): NextResponse | null {
  const length = declaredLength(req);
  if (length === null || length <= limit) return null;
  return cap === "upload" ? fileTooLarge() : payloadTooLarge();
}

/** A parsed JSON body, or the 413 that refuses it. */
export type CappedJson =
  | { ok: true; value: unknown }
  | { ok: false; response: NextResponse };

/** The body's bytes, bounded by `limit`, or the 413 that refuses it. */
type CappedBytes =
  | { ok: true; bytes: Uint8Array | null }
  | { ok: false; response: NextResponse };

/**
 * Pulls `req.body` through `limit` bytes, refusing the moment it crosses.
 *
 * `rejectOversizedBody` only reads `Content-Length`, which a chunked request
 * does not send — and `req.json()`/`req.formData()` would then buffer the whole
 * body before the handler could look at it. This reads the stream itself,
 * counts, and cancels at the cap, so the memory one request can claim is
 * bounded by `limit` however it declared itself.
 *
 * It also cancels at a **deadline** (`BODY_READ_TIMEOUT_MS`, 30 s). A cap bounds
 * bytes but not time, and admission is taken before the body: four chunked
 * requests that send one byte and then nothing held every upload slot for as
 * long as the attacker kept the sockets open (review F2). The deadline is
 * absolute, not per chunk, so a one-byte-per-second trickle is cut like a
 * stall. The slot and the buffer are released on every exit — refusal, abort,
 * broken stream, deadline — because the reader is cancelled in `finally` and
 * the pipeline releases the slot on the refusal path.
 *
 * Bytes are charged as they arrive: the running total is compared before the
 * chunk is kept, so an oversize body is refused without ever materialising it.
 *
 * `bytes: null` means there was no body at all, or the stream broke off; both
 * are forwarded as an empty body so Ordo answers with its documented refusal
 * rather than this side inventing one.
 */

/** A body that has not finished arriving within this window is refused. */
export const DEFAULT_BODY_READ_TIMEOUT_MS = 30_000;

/** The configured read deadline, read at call time so a deploy can change it. */
export function bodyReadTimeoutMs(): number {
  const raw = process.env.ORDO_BODY_READ_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_BODY_READ_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_BODY_READ_TIMEOUT_MS;
}

/**
 * `408 { code: "bad_request" }` — the body did not arrive in time.
 *
 * The status is the fact (nothing was sent slowly enough to be a size problem);
 * the code stays one the client already knows, so no browser branch is added.
 * A refused body is never forwarded, so this is safe to show as a failed
 * request the user can retry.
 */
function bodyTimedOut(): NextResponse {
  return NextResponse.json(
    { code: "bad_request" },
    { status: 408, headers: NO_STORE },
  );
}

const TIMED_OUT = Symbol("body-read-timeout");

/**
 * One `reader.read()` bounded by `ms`. Resolves `TIMED_OUT` instead of waiting.
 *
 * A late resolution is discarded rather than raised: the caller cancels the
 * reader, and the rejection that follows is handled here.
 */
function readWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number,
): Promise<ReadableStreamReadResult<Uint8Array> | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMED_OUT), ms);
    reader.read().then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function readBodyCapped(
  req: NextRequest,
  limit: number,
  cap: "upload" | "json",
): Promise<CappedBytes> {
  const declared = rejectOversizedBody(req, limit, cap);
  if (declared !== null) return { ok: false, response: declared };

  const stream = req.body;
  if (stream === null) return { ok: true, bytes: null };

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  const deadline = Date.now() + bodyReadTimeoutMs();
  let total = 0;
  let finished = false;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { ok: false, response: bodyTimedOut() };

      const step = await readWithin(reader, remaining);
      if (step === TIMED_OUT) return { ok: false, response: bodyTimedOut() };
      if (step.done) break;

      const chunk = step.value;
      if (chunk !== undefined) {
        // Charged as it arrives, before it is kept.
        total += chunk.byteLength;
        if (total > limit) {
          return {
            ok: false,
            response: cap === "upload" ? fileTooLarge() : payloadTooLarge(),
          };
        }
        chunks.push(chunk);
      }
    }
    finished = true;
  } catch {
    return { ok: true, bytes: null };
  } finally {
    // Every refusing path (deadline, cap, a throw) can leave unread bytes on the
    // wire. Cancelling here is what stops the transfer and lets the socket go —
    // but it is **not** awaited: on a real request `cancel()` waits for the
    // pending socket read to settle, which is exactly the stall being refused.
    // (An awaited cancel here held the slot for as long as the client dripped.)
    if (!finished) void reader.cancel().catch(() => undefined);
  }

  if (total === 0) return { ok: true, bytes: null };

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

/**
 * Reads a JSON body through `limit` bytes, refusing it the moment it crosses.
 *
 * `rejectOversizedBody` only reads `Content-Length`, which a chunked request
 * does not send — and `req.json()` would then buffer the whole body before the
 * handler could look at it. This pulls the stream itself, counts bytes, and
 * cancels the moment the cap is crossed, so the memory one request can claim is
 * bounded by `limit` however it declared itself.
 *
 * An unreadable or non-JSON body comes back as `{}`: the caller forwards it and
 * Ordo answers `empty_text`, which is the behaviour this replaced.
 */
export async function readJsonCapped(
  req: NextRequest,
  limit: number,
): Promise<CappedJson> {
  const body = await readBodyCapped(req, limit, "json");
  if (!body.ok) return { ok: false, response: body.response };
  if (body.bytes === null) return { ok: true, value: {} };

  try {
    return {
      ok: true,
      value: JSON.parse(new TextDecoder().decode(body.bytes)) as unknown,
    };
  } catch {
    return { ok: true, value: {} };
  }
}

/** The total size of every part of a parsed form, in bytes. */
export function uploadedBytes(form: FormData): number {
  let total = 0;
  for (const value of form.values()) {
    total += typeof value === "string" ? value.length : value.size;
  }
  return total;
}

/**
 * A parsed multipart form, or the 413 that refuses it.
 *
 * `raw` is the same capped bytes as a `Blob`, carrying the original
 * `Content-Type` (including the boundary). The upload route forwards this Blob
 * instead of the `FormData`, so the body is not serialised into a second full
 * copy just to be thrown at Ordo. `raw` is `null` when there was no usable body
 * or the bytes did not parse; the route then falls back to the (empty) form so
 * Ordo still answers its documented `no_file`.
 */
export type CappedForm =
  | {
      ok: true;
      form: FormData;
      /** The exact capped bytes behind `form`, for header-level inspection. */
      bytes: Uint8Array | null;
      contentType: string | null;
    }
  | { ok: false; response: NextResponse };

/**
 * Reads a multipart body through `limit` bytes, refusing it the moment it
 * crosses.
 *
 * `req.formData()` buffers the whole body before the handler can look at it,
 * and a chunked upload declares no `Content-Length`, so the declared-length
 * check cannot see it: one oversize POST would materialise unbounded bytes.
 * The bytes come from `readBodyCapped`; only then is the form parsed from them.
 *
 * A body that does not parse comes back as an empty form: the caller forwards
 * it so Ordo answers its documented `no_file`, which is the behaviour this
 * replaced.
 */
export async function readFormDataCapped(
  req: NextRequest,
  limit: number,
): Promise<CappedForm> {
  // Read the type before the body: parsing needs its boundary.
  const contentType = req.headers.get("content-type");
  const body = await readBodyCapped(req, limit, "upload");
  if (!body.ok) return { ok: false, response: body.response };

  if (body.bytes === null || contentType === null) {
    return { ok: true, form: new FormData(), bytes: null, contentType };
  }
  // The form is parsed from the already-capped bytes; the upload route inspects
  // the same bytes' part headers before it re-serialises the form, so Ordo
  // never sees a name this app did not read (finding 1).
  //
  // No `Blob` wrapper: `new Blob([bytes])` copies the body, and the form parse
  // copies it again. `Response` takes the `Uint8Array` directly, which keeps
  // the peak at one copy of the raw bytes plus one of the parsed parts (the
  // buffer still in memory is what makes the header inspection possible).
  try {
    const form = await new Response(body.bytes.buffer as ArrayBuffer, {
      headers: { "content-type": contentType },
    }).formData();
    return { ok: true, form, bytes: body.bytes, contentType };
  } catch {
    return { ok: true, form: new FormData(), bytes: null, contentType };
  }
}

// ---------------------------------------------------------------------------
// S-5 — the SSE pipe-through must be cancelled, not abandoned.
//
// docs/miniapp-api.md §5 streams a turn as server-sent events. The browser
// aborts its fetch when the user leaves the screen or starts another turn
// (hooks/use-chat-stream.ts aborts on unmount), but `NextRequest.signal` was
// never forwarded to `ordoStream`, so our upstream fetch to Ordo kept running
// to the end: Ordo kept generating (and billing) a turn that nobody was
// reading, and the container held the connection open.
//
// Two things are forwarded now:
//   - the client's abort, verbatim, so a closed tab stops the upstream call at
//     once, and
//   - an explicit maximum duration, so a *silent* client (mobile network that
//     never delivers the FIN) cannot keep a turn alive forever.
//
// Whether Ordo actually stops generating when we drop the connection is Ordo's
// side of the contract; what this patch guarantees is that we stop consuming
// and stop holding the socket.

/** Upper bound for one SSE turn when `ORDO_STREAM_MAX_MS` is unset (10 min). */
export const STREAM_MAX_MS_FALLBACK = 10 * 60 * 1000;

/** The configured turn deadline in milliseconds. */
export function streamMaxMs(): number {
  const raw = process.env.ORDO_STREAM_MAX_MS;
  if (raw === undefined) return STREAM_MAX_MS_FALLBACK;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : STREAM_MAX_MS_FALLBACK;
}

export type StreamGuard = {
  /** The signal to hand to the upstream `fetch`. */
  signal: AbortSignal;
  /**
   * True once the deadline — not the client — aborted the stream. A route uses
   * this to tell "the client left" (499) from "we cut it" (504): both arrive
   * here as `signal.aborted`, and reporting our own deadline as a client abort
   * would blame the caller.
   */
  timedOut: () => boolean;
  /** Releases the deadline timer and the client-signal listener. */
  dispose: () => void;
};

/**
 * Combines the client's abort signal with a maximum duration into one signal
 * for the upstream call. `dispose()` must be called when the response body
 * ends, or the timer stays armed for the rest of the deadline.
 */
export function streamGuard(
  clientSignal: AbortSignal | undefined,
  maxMs: number = streamMaxMs(),
): StreamGuard {
  const controller = new AbortController();
  let disposed = false;
  let timedOut = false;

  const onAbort = () => {
    controller.abort();
    dispose();
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    if (clientSignal !== undefined) {
      clientSignal.removeEventListener("abort", onAbort);
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, maxMs);
  // `unref` exists in Node and does not exist in the browser; calling it keeps
  // a pending deadline from holding the process open on the server.
  const unrefable = timer as unknown as { unref?: () => void };
  if (typeof unrefable.unref === "function") unrefable.unref();

  if (clientSignal !== undefined) {
    if (clientSignal.aborted) {
      onAbort();
    } else {
      clientSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  return { signal: controller.signal, timedOut: () => timedOut, dispose };
}

/**
 * Wraps an upstream body so `dispose` runs exactly once when it ends, errors,
 * or is cancelled by the response consumer.
 *
 * A socket-level abort (`terminated`, `AbortError`, `ERR_STREAM_PREMATURE_CLOSE`)
 * closes the wrapper instead of erroring it. Nobody is left to read an error at
 * that point — the reader left — and erroring it makes the framework log a full
 * `⨯ Error: failed to pipe response` for what is an ordinary closed tab. The
 * client's own "no terminal frame" path already covers the visible behaviour,
 * so closing is a lie to nobody. Every other error still propagates.
 */
export function releaseOnClose(
  source: ReadableStream<Uint8Array>,
  dispose: () => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    dispose();
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        release();
        if (isSocketAbort(error)) {
          // The reader is gone; a closed stream is the honest shape.
          controller.close();
          return;
        }
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });
}

/** True for the errors a client hang-up surfaces as, and nothing else. */
function isSocketAbort(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { name, message, code } = error as {
    name?: unknown;
    message?: unknown;
    code?: unknown;
  };
  if (name === "AbortError") return true;
  if (code === "ERR_STREAM_PREMATURE_CLOSE") return true;
  return typeof message === "string" && /\bterminated\b/i.test(message);
}

// ---------------------------------------------------------------------------
// S-7 — the upload filename is browser-supplied, and we were forwarding it
// verbatim.
//
// `POST /api/conversations/{cid}/messages` takes `{ upload: "<filename>" }`
// (docs/miniapp-api.md §4) naming a file uploaded through §6. The value comes
// from the user's file picker, i.e. from whatever the browser (or an attacker
// with the session) chose to send. If Ordo ever joins it to a storage path,
// `../../etc/passwd` escapes the upload directory — and our route would have
// carried it past the browser with a service key attached.
//
// The check is a shape allow-list, not a sanitiser: a name that fails it is
// refused with Ordo's documented `bad_upload` (§3) instead of "cleaned up".
// Cleaning would silently rename the user's file; refusing tells the client.
//
// `lib/upload.ts` is a `"use client"` module (it drives the browser's file
// input), so the guard belongs here, on the server, next to the route that
// forwards the value — not in that module.

/** ISO-9660 + Windows: 255 bytes is the practical maximum for one path segment. */
export { MAX_UPLOAD_NAME_BYTES };

/**
 * True when `name` is safe to hand to Ordo as a single path segment: no
 * separators, no traversal, no NUL or other control characters, bounded length.
 *
 * The rule itself lives in `lib/filename.ts` (it is shared with the download
 * routes and the signed-URL minter); this is the name the upload paths have
 * always imported.
 */
export function isSafeUploadName(name: string): boolean {
  return normalizeSafeName(name) !== null;
}

/** `400 { code: "bad_upload" }` — docs/miniapp-api.md §3, §4. */
export function badUpload(): NextResponse {
  return NextResponse.json(
    { code: "bad_upload" },
    { status: 400, headers: NO_STORE },
  );
}

// ---------------------------------------------------------------------------
// S-10 — Ordo's error body was forwarded verbatim.
//
// `proxyJson` (and the two pipe-through routes) answered an `OrdoError` with
// `error.payload ?? { code: error.code }`. Ordo's body is ours to trust, but
// "verbatim" means a field Ordo adds tomorrow — or a payload echoed back from a
// request we relayed — reaches the browser without anyone deciding it should.
// docs/miniapp-api.md §3 documents exactly one shape: `{ code }`, plus
// `channels` on `not_subscribed` for the gate screen. That is the allow-list.

/** The only error body a user-scoped route may return (docs/miniapp-api.md §3). */
export type ErrorBody = {
  code: ApiErrorCode;
  channels?: GateChannel[];
};

/** Caps for one gate channel; a channel name/link is never this long. */
const MAX_CHANNEL_FIELD = 512;
const MAX_CHANNELS = 20;

/** One `channels[i]` entry, or `null` if it is not exactly the documented shape. */
function sanitizeChannel(raw: unknown): GateChannel | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { target, title, url } = raw as Record<string, unknown>;
  if (typeof target !== "string" || typeof title !== "string") return null;
  if (typeof url !== "string") return null;
  if (
    target.length === 0 ||
    target.length > MAX_CHANNEL_FIELD ||
    title.length > MAX_CHANNEL_FIELD ||
    url.length === 0 ||
    url.length > MAX_CHANNEL_FIELD
  ) {
    return null;
  }
  // The gate screen renders these as links. Only schemes a Telegram channel
  // invite can use are allowed through, so a `javascript:` URL never reaches a
  // renderer. Relative paths are accepted for a same-origin channel page.
  const scheme = url.toLowerCase();
  const allowed =
    scheme.startsWith("https://") ||
    scheme.startsWith("http://") ||
    scheme.startsWith("tg://") ||
    scheme.startsWith("/");
  if (!allowed) return null;
  return { target, title, url };
}

/**
 * The bounded body for an `OrdoError`: `{ code }` always, plus a re-validated
 * `channels` list when (and only when) the code is `not_subscribed`.
 */
export function errorBody(error: OrdoError): ErrorBody {
  if (error.code !== "not_subscribed") return { code: error.code };

  const payload = error.payload;
  if (typeof payload !== "object" || payload === null) return { code: error.code };
  const rawChannels = (payload as { channels?: unknown }).channels;
  if (!Array.isArray(rawChannels)) return { code: error.code };

  const channels = rawChannels
    .map(sanitizeChannel)
    .filter((channel): channel is GateChannel => channel !== null)
    .slice(0, MAX_CHANNELS);

  return { code: error.code, channels };
}
