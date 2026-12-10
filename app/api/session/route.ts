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

import { NextResponse } from "next/server";
import { OrdoError, type ApiErrorCode } from "@/lib/types";
import { ordoFetch } from "@/lib/ordo";
import { MAX_INIT_DATA_CHARS, NO_STORE, payloadTooLarge } from "@/lib/route-helpers";
import { clearSessionCookie, setSessionCookie } from "@/lib/session";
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
  return res;
}

export const POST = withPublicRoute(
  // The two locks on the exchange are the pipeline's: the cross-site guard (a
  // cross-site exchange would swap this user's session for one the attacker
  // controlled, and a cross-site bad body currently logs the user OUT, since
  // the error path clears the cookie) and the media type (a cross-site form
  // cannot send `application/json`, so the login-CSRF shape is refused at the
  // header). S-4's byte cap is its too: `req.json()` would buffer a chunked
  // body of any size before the `initData` length check could run.
  { body: { kind: "json" } },
  async ({ body }) => {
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

    const res = NextResponse.json({ user: session.user }, { headers: NO_STORE });
    setSessionCookie(res, session.token);
    return res;
  },
);
