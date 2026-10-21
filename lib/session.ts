// Session cookie helpers.
//
// docs/miniapp-api.md §1: after a successful `POST /api/session` the Next.js
// backend stores the Ordo session token in an **httpOnly cookie** and never
// exposes it to JavaScript. This module is the single place that knows the
// cookie name and its flags; route handlers (Task 4 onward) call it instead of
// touching `Set-Cookie` directly.
//
// The token itself is signed and expiry-encoded by Ordo (§2 "Lifetimes and
// expiry": 7-day TTL), so there is no second signing secret here — the cookie
// is only a transport for Ordo's token.

import type { NextRequest, NextResponse } from "next/server";

/** Name of the httpOnly cookie holding the Ordo session token. */
export const SESSION_COOKIE = "ordo_session";

/**
 * Cookie lifetime. Matches the token's own 7-day TTL (docs/miniapp-api.md §2);
 * the token's embedded `exp` is what actually decides validity.
 */
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 3600;

/**
 * The cookie flags. `secure` is on only in production so local `http://`
 * development still works; `httpOnly` always hides the token from JS and
 * `sameSite: "lax"` keeps it off cross-site requests while surviving the
 * top-level navigation that opens the Mini App.
 */
function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_MAX_AGE_SECONDS,
  };
}

/** Sets the session cookie on an outgoing response. */
export function setSessionCookie(res: NextResponse, token: string): void {
  res.cookies.set(SESSION_COOKIE, token, sessionCookieOptions());
}

/**
 * Reads the session token from an incoming request, or `null` when the cookie
 * is absent. Callers treat `null` as "no session" (Task 5 answers
 * `401 { code: "bad_session" }` without calling Ordo).
 */
export function readSession(req: NextRequest): string | null {
  return req.cookies.get(SESSION_COOKIE)?.value ?? null;
}

/** Expires the session cookie (used when Ordo rejects a session exchange). */
export function clearSessionCookie(res: NextResponse): void {
  res.cookies.delete(SESSION_COOKIE);
}
