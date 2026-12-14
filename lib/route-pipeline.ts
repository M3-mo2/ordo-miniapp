// The one order every route handler runs in.
//
// Before this module the order was prose. Five handlers spelled the same
// sequence out by hand — cross-site guard, session, `cid`, media type, capped
// body — and they agreed only because someone had read all five. The two High
// findings QA raised were both in the one route (the SSE pipe-through) whose
// pipeline was written by hand rather than copied from `proxyJson`.
//
// So the order lives here, once, and `eslint.config.mjs` refuses the pieces
// (`rejectCrossSite`, `readSession`, `encodeCid`, the body readers) to any
// `app/api/**/route.ts`. A new handler cannot quietly write a sixth copy: it
// either composes `withRoute` or the build fails. That is the difference
// between a rule we wrote down and a rule that is enforced.
//
// The order, and why it is this one:
//
//   1. guard — a cross-site request is refused before anything is read, so a
//      refused request never learns whether a session exists.
//   2. session — `401 bad_session` is the only code the client can recover
//      from (docs/miniapp-api.md §2), so it comes before the path is judged.
//      The value must also *look like* a token: a junk cookie is
//      `401 invalid_session` here, before a body byte or an upstream header.
//   3. cid — a malformed id answers `404 not_found` before the body is read:
//      a `415` for a route that was never reached would send the client off to
//      fix a Content-Type that was not the problem.
//   3b. throttle — the per-identity token bucket for the anonymous exchange and
//      turn POSTs. It runs before any semaphore slot is taken, so a flood of
//      `/api/session` cannot make every other route answer `429 busy`.
//   4. upload admission — 2 in flight per identity, 4 process-wide, before the
//      body. These, with the byte cap below, are what bound the memory a
//      made-up cookie can claim.
//   5. media type — refuses the shapes only a cross-site form can send, at the
//      header, before anything is parsed.
//   6. capped body — read through the cap, never buffered and then checked.
//
// Every step returns its own documented refusal, so a handler only ever runs on
// a request that is provably same-origin, authenticated, addressable and small.
//
// One behaviour change follows from choosing this order, and it is deliberate:
//
//   * an anonymous POST that *declares* an oversized body answers `401`, not
//     `413`: `proxyJson` checked the declared length before the session, so a
//     caller with no session could learn the cap. The cap is now judged as soon
//     as the request is authenticated and before any byte is read.
//
// The uniform `403 forbidden` on a cross-site POST is NOT a change made here:
// `/stop` started answering 403 at 69810e5, and at the parent of this branch
// every mutating route already agreed. This change removes the copies of that
// order; it does not change any answer at that boundary. Said out loud because
// a review of this file claimed otherwise and was believed for a day.

import { NextResponse, type NextRequest } from "next/server";
import {
  MAX_JSON_BYTES,
  NO_STORE,
  acquireProxySlot,
  badSession,
  busy,
  errorBody,
  invalidSession,
  isMutating,
  rateLimited,
  readFormDataCapped,
  readJsonCapped,
  rejectCrossSite,
  rejectNonJsonBody,
  rejectNonMultipartBody,
  rejectOversizedBody,
  tooManyUploads,
  type ReleaseSlot,
} from "@/lib/route-helpers";
import { OrdoError } from "@/lib/types";
import { ordoFetch } from "@/lib/ordo";
import { isWellFormedSessionToken, readSession } from "@/lib/session";
import { encodeCid } from "@/lib/cid";
import {
  acquireUploadSlot,
  sessionIdentity,
  takeThrottleToken,
  throttleIdentity,
  type ThrottleScope,
} from "@/lib/request-limits";

/** The second handler argument Next passes to a route handler. */
export type RouteArgs = { params: Promise<Record<string, string>> };

/** A route that reads no body at all (the bodyless proxies). */
export type NoBody = { readonly kind: "none" };

/** A route that parses a JSON body through `limit` (default `MAX_JSON_BYTES`). */
export type JsonBody = { readonly kind: "json"; readonly limit?: number };

/** A route that parses `multipart/form-data` through `limit`. */
export type MultipartBody = { readonly kind: "multipart"; readonly limit: number };

export type BodySpec = NoBody | JsonBody | MultipartBody;

/**
 * A parsed multipart body: the form for validation, plus the exact capped bytes
 * that produced it. Forwarding the `Blob` (with its original boundary) avoids
 * serialising the `FormData` into a second full copy of the upload.
 */
export type MultipartPayload = {
  readonly form: FormData;
  /** The capped bytes, for multipart header inspection (finding 1). */
  readonly bytes: Uint8Array | null;
  /** The original `multipart/form-data; boundary=…` header. */
  readonly contentType: string | null;
};

/** What a handler receives in `ctx.body`, decided by its own body spec. */
export type BodyOf<S extends BodySpec> = S extends JsonBody
  ? unknown
  : S extends MultipartBody
    ? MultipartPayload
    : null;

/**
 * What a handler receives once the pipeline has admitted the request.
 *
 * `cid` is `string` only when the spec asked for it (`cid: true`). A route that
 * forgot to request it gets `null` from the *type checker*, not from a missing
 * runtime check it was supposed to write — which is how `stop` and `[cid]` used
 * to duplicate a validation the pipeline already performs.
 */
export type RouteContext<
  S extends BodySpec,
  C extends boolean = false,
  T extends boolean = false,
> = {
  readonly req: NextRequest;
  /** The Ordo session token; present whenever `auth` was not turned off. */
  readonly session: string;
  /** The validated, path-safe id when `cid: true`; otherwise `null`. */
  readonly cid: C extends true ? string : null;
  /** The validated, path-safe turn id when `turnId: true`; otherwise `null`. */
  readonly turnId: T extends true ? string : null;
  readonly body: BodyOf<S>;
  /**
   * Releases this request's concurrency slot. The pipeline calls it itself for
   * every route that finishes when its handler returns; a streaming route
   * (`limit: "turn"`) owns it and must call it when its body closes.
   */
  readonly release: ReleaseSlot;
};

/** What a route asks the pipeline to do, before its handler runs. */
export type RouteSpec<
  S extends BodySpec = NoBody,
  C extends boolean = false,
  T extends boolean = false,
> = {
  /** Validate and decode the `[cid]` path segment (answers 404 when invalid). */
  cid?: C;
  /** Validate and decode the `[turn_id]` path segment (answers 404 when invalid). */
  turnId?: T;
  /** What to do with the request body. Defaults to reading nothing. */
  body?: S;
  /**
   * Per-session concurrency class. `turn` holds the slot until the handler's
   * stream closes (the handler calls `ctx.release`); `upload` is released when
   * the handler returns, like every non-streaming proxy.
   */
  limit?: "turn" | "upload";
  /**
   * Per-identity token bucket applied before any slot is taken or body is read.
   * The anonymous exchange (`session`) and turn POSTs (`turn`) have one; a
   * refused request consumes neither a token nor the global semaphore.
   */
  throttle?: ThrottleScope;
};

/** A handler that runs only on an admitted request. */
export type RouteHandler<
  S extends BodySpec = NoBody,
  C extends boolean = false,
  T extends boolean = false,
> = (ctx: RouteContext<S, C, T>) => Promise<Response>;

/** The pipeline, for the route that runs before a session exists. */
export type PublicRouteHandler<
  S extends BodySpec = NoBody,
  C extends boolean = false,
  T extends boolean = false,
> = (ctx: Omit<RouteContext<S, C, T>, "session">) => Promise<Response>;

type Parsed<S extends BodySpec> =
  | { readonly ok: true; readonly value: BodyOf<S> }
  | { readonly ok: false; readonly response: NextResponse };

/**
 * Steps 4 and 5 for whichever body the route asked for.
 *
 * A bodyless route still pays the declared-length check: the bytes are never
 * read, but a request that announces 64 MB is refused before Ordo is called
 * (`proxyJson` did exactly this, and dropping it would have been a silent
 * regression dressed up as a refactor).
 */
async function readBody<S extends BodySpec>(
  spec: S,
  req: NextRequest,
): Promise<Parsed<S>> {
  if (spec.kind === "json") {
    const wrongType = rejectNonJsonBody(req);
    if (wrongType !== null) return { ok: false, response: wrongType };
    const capped = await readJsonCapped(req, spec.limit ?? MAX_JSON_BYTES);
    if (!capped.ok) return { ok: false, response: capped.response };
    return { ok: true, value: capped.value as BodyOf<S> };
  }

  if (spec.kind === "multipart") {
    const wrongType = rejectNonMultipartBody(req);
    if (wrongType !== null) return { ok: false, response: wrongType };
    const capped = await readFormDataCapped(req, spec.limit);
    if (!capped.ok) return { ok: false, response: capped.response };
    return {
      ok: true,
      value: {
        form: capped.form,
        bytes: capped.bytes,
        contentType: capped.contentType,
      } as BodyOf<S>,
    };
  }

  if (isMutating(req)) {
    const oversized = rejectOversizedBody(req, MAX_JSON_BYTES, "json");
    if (oversized !== null) return { ok: false, response: oversized };
  }
  return { ok: true, value: null as unknown as BodyOf<S> };
}

/** Steps 1–3 plus the body, for both wrappers. */
async function admit<
  S extends BodySpec,
  C extends boolean,
  T extends boolean,
>(
  options: {
    cid?: C;
    turnId?: T;
    body?: S;
    auth: boolean;
    limit?: "turn" | "upload";
    throttle?: ThrottleScope;
  },
  req: NextRequest,
  args: RouteArgs | undefined,
): Promise<
  | {
      readonly ok: true;
      readonly session: string;
      readonly cid: RouteContext<S, C, T>["cid"];
      readonly turnId: RouteContext<S, C, T>["turnId"];
      readonly body: BodyOf<S>;
      readonly release: ReleaseSlot;
    }
  | { readonly ok: false; readonly response: Response }
> {
  // 1 — cross-site first: a refused request never learns whether a session exists.
  const denied = rejectCrossSite(req);
  if (denied !== null) return { ok: false, response: denied };

  // 2 — the client's only recoverable code, so before the path is judged.
  //
  // The cookie is checked for *shape* here, locally, before anything else: an
  // empty or garbage value is not a token, and forwarding it upstream costs a
  // round trip, produces a 502 on bytes `fetch` refuses, and — before this
  // check — let an attacker mint a signed download URL around a junk session
  // (findings 5 and 6). This is a transport check, not authentication: a
  // well-shaped forgery still goes to Ordo, which decides.
  let session = "";
  if (options.auth) {
    const token = readSession(req);
    if (token === null) return { ok: false, response: badSession() };
    if (!isWellFormedSessionToken(token)) {
      return { ok: false, response: invalidSession() };
    }
    session = token;
  }

  // 3 — a malformed id is a path problem, and answers as one.
  const wantsCid: boolean = options.cid ?? false;
  let cid: string | null = null;
  let turnId: string | null = null;
  if (wantsCid) {
    const params = args === undefined ? {} : await args.params;
    cid = encodeCid(params.cid);
    if (cid === null) {
      return {
        ok: false,
        response: NextResponse.json({ code: "not_found" }, { status: 404 }),
      };
    }
    if (options.turnId) {
      turnId = encodeCid(params.turn_id);
      if (turnId === null) {
        return {
          ok: false,
          response: NextResponse.json({ code: "not_found" }, { status: 404 }),
        };
      }
    }
  }

  // 3b — the per-identity budget, before any slot is taken and before a byte is
  // read. `/api/session` used to share the global 64-slot semaphore with every
  // authenticated route, so 64 anonymous requests made the whole app `429 busy`
  // (finding 4). A throttled request is refused here, holding nothing.
  //
  // The identity is the session's hash for a turn and the network hop (only when
  // `TRUSTED_CLIENT_IP_HEADER` names the header the edge overwrites) for the
  // anonymous exchange; see `throttleIdentity`. A header the client can set is
  // never a bucket of its own here.
  if (options.throttle !== undefined) {
    const identity = throttleIdentity(options.throttle, req, session);
    const admission = takeThrottleToken(options.throttle, identity);
    if (!admission.ok) {
      return { ok: false, response: rateLimited(admission.retryAfterSeconds) };
    }
  }

  // 4 — upload admission, still before the body. Two dimensions bound the bytes
  // an unauthenticated caller can make us buffer: 2 in flight per identity and
  // 4 process-wide (finding 2). The slot is released with the proxy slot, on
  // every exit path, and the identity is the session's hash — a made-up cookie
  // buys its own bucket, never another session's.
  const uploadRelease =
    options.limit === "upload" ? acquireUploadSlot(sessionIdentity(session)) : null;
  if (options.limit === "upload" && uploadRelease === null) {
    return { ok: false, response: tooManyUploads() };
  }

  // Admission into the in-process limiter comes before the body is read: a
  // second turn or upload for the same session is refused without paying for
  // its body, and the global cap also bounds concurrent body buffering.
  const proxyRelease = acquireProxySlot(session, options.limit ?? null);
  if (proxyRelease === null) {
    uploadRelease?.();
    // D7: an upload refused by the per-session slot is still an upload-limit
    // refusal, not a turn `busy`. Returning `busy` (no Retry-After) told the
    // composer only "couldn't upload" and left the client no wait to honour;
    // the documented answer for either upload cap is `too_many_uploads`.
    return {
      ok: false,
      response: options.limit === "upload" ? tooManyUploads() : busy(),
    };
  }
  const release: ReleaseSlot = () => {
    uploadRelease?.();
    proxyRelease();
  };

  // 5 and 6 — media type, then the body read through its cap.
  const parsed = await (async () => {
    try {
      return await readBody(options.body ?? { kind: "none" }, req);
    } catch (error) {
      release();
      throw error;
    }
  })();
  if (!parsed.ok) {
    release();
    return { ok: false, response: parsed.response };
  }

  // The last two casts in the file, and the same species as the two in
  // `readBody`: those helpers are generic over the *runtime* spec, so what they
  // hand back is widened to the union of every member. `S` and `C` are the
  // types that say which member this request actually asked for, and the five
  // checks above are what make that claim true at runtime.
  return {
    ok: true,
    session,
    cid: cid as RouteContext<S, C, T>["cid"],
    turnId: turnId as RouteContext<S, C, T>["turnId"],
    body: parsed.value as BodyOf<S>,
    release,
  };
}

/**
 * Wraps a handler in the pipeline. The returned function is the route export:
 *
 *   export const GET = withRoute({ cid: true }, async ({ cid, session }) => …);
 *
 * `session` is a `string` here — the pipeline already answered `401` for the
 * alternative, so a handler never has to check it again.
 */
export function withRoute<
  S extends BodySpec = NoBody,
  C extends boolean = false,
  T extends boolean = false,
>(
  spec: RouteSpec<S, C, T>,
  handler: RouteHandler<S, C, T>,
): (req: NextRequest, args?: RouteArgs) => Promise<Response> {
  return async (req, args) => {
    const admitted = await admit(
      {
        cid: spec.cid,
        turnId: spec.turnId,
        body: spec.body,
        auth: true,
        limit: spec.limit,
        throttle: spec.throttle,
      },
      req,
      args,
    );
    if (!admitted.ok) return admitted.response;
    const ctx = {
      req,
      session: admitted.session,
      cid: admitted.cid,
      turnId: admitted.turnId,
      body: admitted.body,
      release: admitted.release,
    };
    if (spec.limit === "turn") {
      // The stream owns the slot; only a thrown handler can strand it here.
      try {
        return await handler(ctx);
      } catch (error) {
        admitted.release();
        throw error;
      }
    }
    try {
      return await handler(ctx);
    } finally {
      admitted.release();
    }
  };
}

/**
 * The same pipeline without step 2 — for a route that must run before the
 * session it is about to create (`POST /api/session`). The handler gets no
 * `session` field at all, so "there is no session here" is a type, not a
 * comment.
 */
export function withPublicRoute<
  S extends BodySpec = NoBody,
  C extends boolean = false,
  T extends boolean = false,
>(
  spec: RouteSpec<S, C, T>,
  handler: PublicRouteHandler<S, C, T>,
): (req: NextRequest, args?: RouteArgs) => Promise<Response> {
  return async (req, args) => {
    const admitted = await admit(
      {
        cid: spec.cid,
        turnId: spec.turnId,
        body: spec.body,
        auth: false,
        limit: spec.limit,
        throttle: spec.throttle,
      },
      req,
      args,
    );
    if (!admitted.ok) return admitted.response;
    const ctx = {
      req,
      cid: admitted.cid,
      turnId: admitted.turnId,
      body: admitted.body,
      release: admitted.release,
    };
    if (spec.limit === "turn") {
      try {
        return await handler(ctx);
      } catch (error) {
        admitted.release();
        throw error;
      }
    }
    try {
      return await handler(ctx);
    } finally {
      admitted.release();
    }
  };
}

// ---------------------------------------------------------------------------
// The Ordo proxy, the first client of the pipeline.
//
// This used to live in `lib/route-helpers.ts` with its own guard, its own
// session read and its own oversize check — a second copy of the order, which
// is how the hand-rolled routes drifted from it. It is now a handler: the
// pipeline does the admitting, and this function only forwards and maps.

export type ProxyJsonOptions = {
  /** Ordo method; defaults to `"GET"`. */
  method?: string;
  /** JSON body to forward. The six Task 5 routes are bodyless per §4. */
  body?: unknown;
  /**
   * HTTP status for a successful Ordo response. Ordo answers 200 everywhere
   * here except `POST /api/conversations`, which is 201 (docs/miniapp-api.md
   * §4), so the route that creates a conversation passes 201.
   */
  successStatus?: number;
};

/**
 * Forwards one Ordo call for an admitted session and maps the result.
 *
 * On an `OrdoError` the documented §3 envelope is re-emitted (`{ code }`, plus
 * re-validated `channels` on `not_subscribed`), **not** Ordo's body verbatim, so
 * a field Ordo adds tomorrow cannot reach the browser without someone deciding
 * it should (S-10). A non-Ordo failure is a backend problem and becomes
 * `502 { code: "error" }` so nothing internal leaks.
 */
export async function forwardJson(
  path: string,
  session: string,
  options: ProxyJsonOptions = {},
): Promise<NextResponse> {
  try {
    const data = await ordoFetch(path, {
      method: options.method ?? "GET",
      body: options.body,
      session,
    });
    return NextResponse.json(data ?? null, {
      status: options.successStatus ?? 200,
      headers: NO_STORE,
    });
  } catch (error) {
    if (error instanceof OrdoError) {
      return NextResponse.json(errorBody(error), {
        status: error.status,
        headers: NO_STORE,
      });
    }
    console.error(`Ordo proxy call failed: ${options.method ?? "GET"} ${path}`, error);
    return NextResponse.json({ code: "error" }, { status: 502, headers: NO_STORE });
  }
}

/**
 * One bodyless authenticated proxy, as a route export.
 *
 * `proxyJson(path, req)` used to be a function the route called; the route's
 * own export is now the pipeline's output, so this returns that export. Every
 * `GET`/`POST` that forwards without a body is one of these (now 7 exports
 * across 6 route files), and none of them can get the order wrong.
 */
export function proxyJson(
  path: string,
  options: ProxyJsonOptions = {},
): (req: NextRequest, args?: RouteArgs) => Promise<Response> {
  return withRoute({}, async ({ session }) => forwardJson(path, session, options));
}

/** The bodyless authenticated proxy for one conversation id. */
export function proxyJsonForCid(
  suffix: string,
  options: ProxyJsonOptions = {},
): (req: NextRequest, args?: RouteArgs) => Promise<Response> {
  return withRoute({ cid: true }, async ({ session, cid }) =>
    forwardJson(`/api/conversations/${cid}${suffix}`, session, options),
  );
}

/** The bodyless authenticated proxy for one turn inside a conversation. */
export function proxyJsonForTurn(
  suffix: string,
  options: ProxyJsonOptions = {},
): (req: NextRequest, args?: RouteArgs) => Promise<Response> {
  return withRoute({ cid: true, turnId: true }, async ({ session, cid, turnId }) =>
    forwardJson(
      `/api/conversations/${cid}/turns/${turnId}${suffix}`,
      session,
      options,
    ),
  );
}
