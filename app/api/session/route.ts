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

import { NextResponse, type NextRequest } from "next/server";
import { OrdoError, type ApiErrorCode } from "@/lib/types";
import { ordoFetch } from "@/lib/ordo";
import {
  MAX_INIT_DATA_CHARS,
  MAX_JSON_BYTES,
  payloadTooLarge,
  readJsonCapped,
  rejectCrossSite,
  rejectNonJsonBody,
} from "@/lib/route-helpers";
import { clearSessionCookie, setSessionCookie } from "@/lib/session";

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
 * cookie.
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

function errorResponse(code: ApiErrorCode, status: number): NextResponse {
  const res = NextResponse.json({ code }, { status });
  // A rejected exchange must not leave a stale token in the browser.
  clearSessionCookie(res);
  return res;
}

type InitDataResult =
  | { readonly ok: true; readonly initData: string }
  | { readonly ok: false; readonly oversized: boolean };

/** Validates the body shape, and the size of the `initData` string. */
async function readInitData(req: NextRequest): Promise<InitDataResult> {
  // S-4: `req.json()` would buffer a chunked body of any size before the
  // `initData` length check could run, so the body is read through the cap.
  const capped = await readJsonCapped(req, MAX_JSON_BYTES);
  if (!capped.ok) return { ok: false, oversized: true };
  const body = capped.value;
  const initData = (body as { initData?: unknown } | null)?.initData;
  if (typeof initData !== "string" || initData.length === 0) {
    return { ok: false, oversized: false };
  }
  // S-4: real `initData` is a few KB. An unbounded string would be forwarded to
  // Ordo to be signed and compared, at our cost. A chunked body declares no
  // length, so this is the second line behind `rejectOversizedBody`, and it
  // answers 413 like that one — 400 would read as "malformed", which it is not.
  if (initData.length > MAX_INIT_DATA_CHARS) return { ok: false, oversized: true };
  return { ok: true, initData };
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  // A cross-site exchange would swap this user's session for one the attacker
  // controlled, and a cross-site bad body currently logs the user OUT (the
  // error path clears the cookie). Refuse before touching either.
  const denied = rejectCrossSite(req);
  if (denied !== null) return denied;

  // S-3(b): a cross-site form cannot send `application/json`, so this refuses
  // the login-CSRF shape before `req.json()` parses it — and before the
  // `bad_request` path below clears the cookie. The guard above already refuses
  // a browser-marked cross-site call; this is the second lock on the same door.
  const wrongType = rejectNonJsonBody(req);
  if (wrongType !== null) return wrongType;

  // S-4: the body is read through the cap inside `readInitData`.
  const parsed = await readInitData(req);
  if (!parsed.ok) {
    // A 413 must NOT clear the cookie: signing the user out for sending an
    // oversize body is the forced-logout this guard exists to stop.
    return parsed.oversized ? payloadTooLarge() : errorResponse("bad_request", 400);
  }
  const { initData } = parsed;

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
    // Network failure, Ordo 5xx, or a bad service key: a backend problem.
    // Log the cause server-side, tell the client nothing but the generic code.
    console.error("POST /api/session: Ordo session exchange failed", error);
    return errorResponse("error", 502);
  }

  const res = NextResponse.json({ user: session.user });
  setSessionCookie(res, session.token);
  return res;
}
