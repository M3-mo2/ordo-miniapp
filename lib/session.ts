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
 * Name of the httpOnly cookie that records which Telegram user owns the session
 * token. It is **not** an authorization input: Ordo verifies the token itself.
 * It exists so `POST /api/session` can tell a same-user refresh from a switch
 * before replacing the cookie (`GET /api/me` returns only the balance, not the
 * profile — docs/miniapp-api.md §4).
 */
export const SESSION_USER_COOKIE = "ordo_uid";

/**
 * Cookie lifetime. Matches the token's own 7-day TTL (docs/miniapp-api.md §2);
 * the token's embedded `exp` is what actually decides validity.
 */
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 3600;

/**
 * The cookie flags.
 *
 * `sameSite: "none"` is required because Telegram renders the Mini App inside a
 * **cross-site iframe** (the top-level document is `web.telegram.org`, the
 * iframe is our tunnel origin). Browsers refuse to store a `Lax`/`Strict`
 * cookie set from a cross-site context, so the session cookie was silently
 * dropped and every follow-up call answered `bad_session`. `SameSite=None`
 * REQUIRES `Secure`, which in turn requires HTTPS — the app is served over an
 * HTTPS Cloudflare tunnel in production.
 *
 * Caveat: with `secure: true` the cookie is not stored over plain
 * `http://localhost`; for local work use `next dev --experimental-https` (or
 * test through the tunnel).
 */
function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "none" as const,
    secure: true,
    path: "/",
    maxAge: SESSION_MAX_AGE_SECONDS,
  };
}

/** Sets the session cookie on an outgoing response. */
export function setSessionCookie(res: NextResponse, token: string): void {
  res.cookies.set(SESSION_COOKIE, token, sessionCookieOptions());
}

/** Records the Telegram user id the freshly minted session belongs to. */
export function setSessionUserCookie(
  res: NextResponse,
  userId: string | number,
): void {
  res.cookies.set(
    SESSION_USER_COOKIE,
    String(userId),
    sessionCookieOptions(),
  );
}

/** Reads the recorded session owner id, or `null` when no such cookie exists. */
export function readSessionUser(req: NextRequest): string | null {
  return req.cookies.get(SESSION_USER_COOKIE)?.value ?? null;
}

/**
 * Reads the session token from an incoming request, or `null` when the cookie
 * is absent. Callers treat `null` as "no session" (Task 5 answers
 * `401 { code: "bad_session" }` without calling Ordo).
 *
 * Presence is not validity: an empty or garbage value is returned as-is, and
 * `isWellFormedSessionToken` is the local shape check the pipeline applies
 * before it reads a body or builds an upstream header (findings 5 and 6).
 */
export function readSession(req: NextRequest): string | null {
  return req.cookies.get(SESSION_COOKIE)?.value ?? null;
}

/** Longest token this app will consider: real ones are well under 1 KB. */
export {
  MAX_SESSION_TOKEN_CHARS,
  isHeaderSafeSessionToken,
  isWellFormedSessionToken,
} from "@/lib/session-token";

/**
 * Expires the session cookie (used when Ordo rejects a session exchange).
 *
 * The deletion must carry the same `SameSite`/`Secure`/`Path` attributes as the
 * cookie it targets: a bare `delete(name)` emits `Path=/` with the browser
 * default `SameSite=Lax`, which a cross-site iframe (Telegram) may reject — the
 * stale cookie would then survive. Passing the full option set keeps the
 * clear path consistent with the set path.
 */
export function clearSessionCookie(res: NextResponse): void {
  // `maxAge` is deliberately omitted: `ResponseCookies.delete` expires the
  // cookie via `Expires=Date(0)`, and a leftover `Max-Age` would win over
  // `Expires` (RFC 6265 §4.1.2.2), defeating the delete.
  const { httpOnly, sameSite, secure, path } = sessionCookieOptions();
  res.cookies.delete({ name: SESSION_COOKIE, httpOnly, sameSite, secure, path });
}

/** Expires the recorded session owner alongside the session itself. */
export function clearSessionUserCookie(res: NextResponse): void {
  const { httpOnly, sameSite, secure, path } = sessionCookieOptions();
  res.cookies.delete({
    name: SESSION_USER_COOKIE,
    httpOnly,
    sameSite,
    secure,
    path,
  });
}
