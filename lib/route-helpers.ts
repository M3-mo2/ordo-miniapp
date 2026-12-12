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
//     deploy-time setting rather than a guess. Only when the variable is unset
//     does the check fall back to comparing the hosts the request arrived on;
//     an unset pin is a known deployment weakness, not a supported mode.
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
 * Every host this request may legitimately have arrived on: the `Host` the
 * browser used, the tunnel's `X-Forwarded-Host`, and the URL Next.js resolved.
 *
 * Fallback only, for when `APP_ORIGIN` is unset. An attacker cannot name our
 * host without controlling our DNS, but a pinned origin is stronger, so a
 * deployment should set `APP_ORIGIN` and stop relying on this.
 */
function allowedHosts(req: NextRequest): Set<string> {
  const hosts = new Set<string>();
  const add = (value: string | null | undefined) => {
    if (!value) return;
    const first = value.split(",")[0].trim();
    if (first.length === 0) return;
    const host = first.includes("://") ? hostOf(first) : first.toLowerCase();
    if (host !== null) hosts.add(host);
  };
  add(req.headers.get("host"));
  add(req.headers.get("x-forwarded-host"));
  add(req.nextUrl.host);
  return hosts;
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
 * Is `origin` this app's own origin? `APP_ORIGIN`, when set, is the single
 * answer, compared as a full *origin* (scheme + host + port) so a deployment
 * behind a tunnel pins its public scheme deliberately instead of guessing it.
 * Unset, we fall back to the hosts this request arrived on.
 */
function isOwnOrigin(req: NextRequest, origin: string): boolean {
  const pinned = process.env.APP_ORIGIN?.trim();
  if (pinned !== undefined && pinned !== "") {
    try {
      return new URL(origin).origin === new URL(pinned).origin;
    } catch {
      // A malformed pin must not silently widen to the host fallback.
      return false;
    }
  }
  const originHost = hostOf(origin);
  return originHost !== null && allowedHosts(req).has(originHost);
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
 *     sandboxed iframe, a `data:` document) is never ours.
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
 * `bytes: null` means there was no body at all, or the stream broke off; both
 * are forwarded as an empty body so Ordo answers with its documented refusal
 * rather than this side inventing one.
 */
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
  let total = 0;
  try {
    let step = await reader.read();
    while (!step.done) {
      const chunk = step.value;
      if (chunk !== undefined) {
        total += chunk.byteLength;
        if (total > limit) {
          void reader.cancel().catch(() => {});
          return {
            ok: false,
            response: cap === "upload" ? fileTooLarge() : payloadTooLarge(),
          };
        }
        chunks.push(chunk);
      }
      step = await reader.read();
    }
  } catch {
    return { ok: true, bytes: null };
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
      raw: Blob | null;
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
    return { ok: true, form: new FormData(), raw: null, contentType };
  }
  // The Blob wraps the already-capped bytes and keeps the original boundary.
  // The form is parsed from that Blob for name/size validation; the route then
  // forwards the Blob itself, so fetch never re-serialises the FormData into a
  // second in-memory copy.
  // `readBodyCapped` allocates this array from scratch, so its buffer is the
  // exact body; the DOM lib only needs the ArrayBuffer-vs-ArrayBufferLike cast.
  // Do not put the media type on the Blob: `Blob.type` is lower-cased, which
  // mangles a case-sensitive multipart boundary. The original header is kept on
  // the parsed Response and on the forwarded request instead.
  const raw = new Blob([body.bytes.buffer as ArrayBuffer]);
  try {
    const form = await new Response(raw, {
      headers: { "content-type": contentType },
    }).formData();
    return { ok: true, form, raw, contentType };
  } catch {
    return { ok: true, form: new FormData(), raw: null, contentType };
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
export const MAX_UPLOAD_NAME_BYTES = 255;

/**
 * True when `name` is safe to hand to Ordo as a single path segment: no
 * separators, no traversal, no NUL or other control characters, bounded length.
 */
export function isSafeUploadName(name: string): boolean {
  if (!isBareSegment(name)) return false;
  // Percent-escapes hide the same hazards one decode away: a fully encoded
  // `%2e%2e%2fetc%2fpasswd` contains no `.` and no `/` for the checks above to
  // see, but it is a traversal the moment anything decodes it. Whether Ordo
  // decodes a stored name is not our decision to depend on, so the decoded form
  // is checked by the same rule. One pass is enough: `%252e` decodes to `%2e`,
  // which is inert here and inert to a decoder that also runs once.
  //
  // The name forwarded to Ordo is always the original — this decides whether to
  // refuse, it never rewrites.
  return isBareSegment(decodePercentEscapesOnce(name));
}

/** The plain-segment rule, applied both to a name and to its decoded form. */
function isBareSegment(name: string): boolean {
  if (name.length === 0 || name.length > MAX_UPLOAD_NAME_BYTES) return false;
  // `.` and `..` are directory references, and any `..` is traversal once Ordo
  // decides to normalise the path.
  if (name === "." || name.includes("..")) return false;
  if (name.includes("/") || name.includes("\\")) return false;
  for (const character of name) {
    const code = character.codePointAt(0) ?? 0;
    // C0 controls (including NUL) and DEL truncate or corrupt a path in every
    // C-based API Ordo might use to open the file.
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/**
 * One pass of percent-decoding; anything that is not a valid `%XX` escape is
 * left exactly as it is, so the `%` in `50%-off.txt` survives untouched.
 */
function decodePercentEscapesOnce(value: string): string {
  return value.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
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
