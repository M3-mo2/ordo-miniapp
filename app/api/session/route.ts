// POST /api/session — exchange Telegram initData for a session cookie.
//
// docs/miniapp-api.md §4 `POST /api/session`: the browser sends
// `{ "initData": "<raw string>" }` here; this handler forwards it to Ordo
// server-to-server with the service key (`X-Api-Key`, via `ordoFetch`) and
// receives `{ "token": "<payload>.<signature>", "user": {...} }`. The token is
// stored in an httpOnly cookie and **never** returned to the browser; the
// response body carries only `{ user }` (§1: "the Next.js backend stores the
// Ordo session token in an httpOnly cookie and never exposes it to
// JavaScript").
//
// Errors are mapped from Ordo's `{ code }` envelope (§3). Client-fixable
// codes (bad_request/bad_initdata/banned) are passed through with Ordo's
// status; anything else (bad_api_key, a 5xx, a network failure) is a backend
// problem and becomes `502 { code: "error" }` so no Ordo internals leak.
//
// Account-switch guard (security review finding 5): an exchange used to replace
// whatever session the browser already had. A crafted link carrying an
// attacker's `#tgWebAppData=` could therefore switch the victim onto the
// attacker's account. Now, when the request still carries a session Ordo
// accepts, the current user is learned first and a *different* incoming user
// needs an explicit `confirmSwitch: true` from the client. The client shows a
// dialog; this route never asks.

import { NextResponse } from "next/server";
import { OrdoError, type ApiErrorCode } from "@/lib/types";
import { ordoFetch } from "@/lib/ordo";
import { MAX_INIT_DATA_CHARS, NO_STORE, payloadTooLarge } from "@/lib/route-helpers";
import {
  SESSION_COOKIE,
  clearSessionCookie,
  clearSessionUserCookie,
  isWellFormedSessionToken,
  readSessionUser,
  setSessionCookie,
  setSessionUserCookie,
} from "@/lib/session";
import { withPublicRoute } from "@/lib/route-pipeline";

/** Ordo's `POST /api/session` success body (docs/miniapp-api.md §4). */
type OrdoSessionResponse = {
  token: string;
  user: unknown;
};

/**
 * Codes passed through to the browser instead of collapsing into the generic
 * `error`, because each drives a different screen: a malformed body
 * (`bad_request`, which clears the cookie so the next call needs a fresh
 * exchange), `initData` that Telegram signed but that failed verification
 * (`bad_initdata`), or a ban (`banned`). The oversize case never reaches here —
 * it leaves through `payloadTooLarge()` as a 413 that deliberately keeps the
 * cookie. The body-size half of that 413 is the pipeline's; the `initData`
 * string length is checked below, because only this route knows that cap.
 *
 * None of these is retryable in place: `initData` is supplied by the SDK and
 * this app only reads it (`waitForInitData`), so "re-read and retry" would send
 * the same string. The screen asks the user to reopen the Mini App, which is
 * what actually gets a fresh one (`lib/refusal.ts`).
 */
const PASSTHROUGH_CODES: ReadonlySet<ApiErrorCode> = new Set([
  "bad_request",
  "bad_initdata",
  "banned",
]);

// This route is `withPublicRoute`, so it builds its own responses instead of
// going through `forwardJson` — and that is how its two policies drifted apart:
// the 413 from `payloadTooLarge()` carried `no-store` while the 400, the
// passthrough 401/403 and the 502 did not. Same file, same per-session answer,
// two policies: the defect 4e9b649 fixed one route over, in the one per-session
// route no proxy covers. Every response here is `no-store` now.
function errorResponse(code: ApiErrorCode, status: number): NextResponse {
  const res = NextResponse.json({ code }, { status, headers: NO_STORE });
  // A rejected exchange must not leave a stale token in the browser.
  clearSessionCookie(res);
  clearSessionUserCookie(res);
  return res;
}

/** A user id as a comparable string, or `null` when it is not one. */
function normalizeUserId(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.length > 0) return value;
  return null;
}

/**
 * Best-effort identity from Ordo's `/api/me` body. The contract currently
 * returns only the balance, but the route is defensive about a profile being
 * added: the id may be nested (`user.id`) or flat (`user_id`/`id`).
 */
function userIdFromMe(me: unknown): string | null {
  if (me === null || typeof me !== "object") return null;
  const record = me as Record<string, unknown>;
  const user = record.user;
  if (user !== null && typeof user === "object") {
    const nested = normalizeUserId((user as Record<string, unknown>).id);
    if (nested !== null) return nested;
  }
  return normalizeUserId(record.user_id) ?? normalizeUserId(record.id);
}

/**
 * The incoming `initData`'s `user.id`, read only to compare identities.
 *
 * It is **not** trusted for authorization: Ordo still verifies the HMAC and
 * freshness of the whole string before minting a token. A malformed value is
 * left for Ordo to reject rather than becoming a decision this route makes.
 */
function incomingUserId(initData: string): string | null {
  try {
    const rawUser = new URLSearchParams(initData).get("user");
    if (rawUser === null) return null;
    const parsed = JSON.parse(rawUser) as { id?: unknown };
    return normalizeUserId(parsed?.id);
  } catch {
    return null;
  }
}

export const POST = withPublicRoute(
  // The two locks on the exchange are the pipeline's: the cross-site guard (a
  // cross-site exchange would swap this user's session for one the attacker
  // controlled, and a cross-site bad body currently logs the user OUT, since
  // the error path clears the cookie) and the media type (a cross-site form
  // cannot send `application/json`, so the login-CSRF shape is refused at the
  // header). S-4's byte cap is its too: `req.json()` would buffer a chunked
  // body of any size before the `initData` length check could run.
  { body: { kind: "json" }, throttle: "session" },
  async ({ req, body }) => {
    const initData = (body as { initData?: unknown } | null)?.initData;
    if (typeof initData !== "string" || initData.length === 0) {
      return errorResponse("bad_request", 400);
    }
    // S-4: real `initData` is a few KB. An unbounded string would be forwarded
    // to Ordo to be signed and compared, at our cost. A chunked body declares no
    // length, so this is the second line behind the pipeline's byte cap, and it
    // answers 413 like that one — 400 would read as "malformed", which it is
    // not. A 413 must NOT clear the cookie: signing the user out for sending an
    // oversize body is the forced-logout this guard exists to stop.
    if (initData.length > MAX_INIT_DATA_CHARS) return payloadTooLarge();

    // Read the ambient session directly (`readSession` is a pipeline step and
    // this public route intentionally does not use it). It is only a *hint*
    // that an account may already be signed in; Ordo remains the authority.
    // A cookie that is not even a token's shape is no hint at all — it used to
    // be forwarded to `GET /api/me` and answered by Ordo (finding 5), so it is
    // ignored here and the exchange proceeds from a clean slate.
    const ambient = req.cookies.get(SESSION_COOKIE)?.value ?? null;
    const existingToken =
      ambient !== null && isWellFormedSessionToken(ambient) ? ambient : null;
    const confirmSwitch =
      (body as { confirmSwitch?: unknown } | null)?.confirmSwitch === true;

    let mustConfirm = false;
    if (existingToken !== null) {
      let currentUserId: string | null = null;
      let sessionAlive = false;
      try {
        // Reuse the existing proxy rather than hand-rolling a fetch: it adds
        // `X-Api-Key` and `Authorization: Bearer <cookie>` exactly like
        // `GET /api/me`.
        const me = await ordoFetch<unknown>("/api/me", {
          session: existingToken,
        });
        sessionAlive = true;
        currentUserId = userIdFromMe(me) ?? readSessionUser(req);
      } catch (error) {
        // 401 is the documented "missing/malformed/expired" answer: behave as
        // today (there is no session to protect). Any other failure means we
        // could not prove who the old session belongs to, so a *known* incoming
        // user still needs confirmation rather than being swapped in silently.
        if (error instanceof OrdoError && error.status === 401) {
          sessionAlive = false;
        } else {
          sessionAlive = true;
        }
      }

      if (sessionAlive) {
        const incoming = incomingUserId(initData);
        // A missing incoming id is left to Ordo (it rejects `bad_initdata`), so
        // only compare when both sides have one. A valid Telegram string always
        // has an integer `user.id`.
        if (incoming !== null) {
          mustConfirm = currentUserId === null || currentUserId !== incoming;
        }
      }
    }

    if (mustConfirm && !confirmSwitch) {
      // Do **not** use `errorResponse`: that clears the cookie. A pending
      // switch leaves the existing session exactly as it was, and Ordo's
      // session endpoint is not called.
      return NextResponse.json(
        { code: "switch_required" },
        { status: 409, headers: NO_STORE },
      );
    }

    let session: OrdoSessionResponse;
    try {
      session = await ordoFetch<OrdoSessionResponse>("/api/session", {
        method: "POST",
        body: { initData },
      });
    } catch (error) {
      if (error instanceof OrdoError && PASSTHROUGH_CODES.has(error.code)) {
        return errorResponse(error.code, error.status);
      }
      // The non-streaming deadline cut the exchange: answer the documented
      // generic envelope with 504, and do not sign the user out for a slow
      // upstream. Nothing about the abort is leaked.
      if (error instanceof OrdoError && error.status === 504) {
        return NextResponse.json(
          { code: "error" },
          { status: 504, headers: NO_STORE },
        );
      }
      // Network failure, Ordo 5xx, or a bad service key: a backend problem.
      // Log the cause server-side, tell the client nothing but the generic code.
      console.error("POST /api/session: Ordo session exchange failed", error);
      return errorResponse("error", 502);
    }

    // F3: the token is about to become the cookie every other route reads, so
    // it must pass the same shape check they apply. Upstream is the authority
    // on the signature, not on what this app can transport: a token whose shape
    // the rest of the app rejects would be stored here and answer
    // `401 invalid_session` forever, while a re-exchange mints the identical
    // value — a loop with no exit. Refuse to store it and say the exchange
    // failed. The value itself is never logged.
    if (typeof session.token !== "string" || !isWellFormedSessionToken(session.token)) {
      console.error(
        "POST /api/session: Ordo minted a token this app cannot store (shape rejected)",
      );
      return NextResponse.json({ code: "error" }, { status: 502, headers: NO_STORE });
    }

    const res = NextResponse.json({ user: session.user }, { headers: NO_STORE });
    setSessionCookie(res, session.token);
    const newUserId = normalizeUserId(
      (session.user as { id?: unknown } | null)?.id,
    );
    if (newUserId !== null) setSessionUserCookie(res, newUserId);
    else clearSessionUserCookie(res);
    return res;
  },
);
