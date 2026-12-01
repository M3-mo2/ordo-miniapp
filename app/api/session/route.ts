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
  rejectCrossSite,
  rejectOversizedBody,
} from "@/lib/route-helpers";
import { clearSessionCookie, setSessionCookie } from "@/lib/session";

/** Ordo's `POST /api/session` success body (docs/miniapp-api.md §4). */
type OrdoSessionResponse = {
  token: string;
  user: unknown;
};

/**
 * Codes the browser can act on: re-read `initData` (`bad_request`,
 * `bad_initdata`) or show the "you are blocked" screen (`banned`). Everything
 * else is mapped to the generic `error`.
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

/** Validates the body shape; returns the raw `initData` or `null`. */
async function readInitData(req: NextRequest): Promise<string | null> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return null;
  }
  const initData = (body as { initData?: unknown } | null)?.initData;
  if (typeof initData !== "string" || initData.length === 0) return null;
  // S-4: real `initData` is a few KB. An unbounded string would be forwarded to
  // Ordo to be signed and compared, at our cost.
  return initData.length <= MAX_INIT_DATA_CHARS ? initData : null;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  // A cross-site exchange would swap this user's session for one the attacker
  // controlled, and a cross-site bad body currently logs the user OUT (the
  // error path clears the cookie). Refuse before touching either.
  const denied = rejectCrossSite(req);
  if (denied !== null) return denied;

  // S-4: refuse an oversize body before `req.json()` buffers it.
  const oversized = rejectOversizedBody(req, MAX_JSON_BYTES, "json");
  if (oversized !== null) return oversized;

  const initData = await readInitData(req);
  if (initData === null) {
    return errorResponse("bad_request", 400);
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
    // Network failure, Ordo 5xx, or a bad service key: a backend problem.
    // Log the cause server-side, tell the client nothing but the generic code.
    console.error("POST /api/session: Ordo session exchange failed", error);
    return errorResponse("error", 502);
  }

  const res = NextResponse.json({ user: session.user });
  setSessionCookie(res, session.token);
  return res;
}
