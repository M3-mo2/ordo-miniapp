// Shared helper for the thin authenticated proxy routes.
//
// Task 5 exposes six user-scoped routes that all do the same three things:
// read the session cookie, forward to the same Ordo path with the service key
// and bearer (via `ordoFetch`), and hand Ordo's status + JSON back to the
// browser verbatim (docs/miniapp-api.md §4).
//
// `proxyJson` is that one path, so the cookie check and the error mapping live
// in a single place instead of six. It is deliberately framework-thin — only
// `next/server` + the existing `ordoFetch`/`readSession` — so it can be unit
// tested by calling the route handlers directly.

import { NextResponse, type NextRequest } from "next/server";
import { OrdoError } from "@/lib/types";
import { ordoFetch } from "@/lib/ordo";
import { readSession } from "@/lib/session";

/**
 * No response from a user-scoped proxy route may be cached: every one of them
 * is either session-specific or a conversation that changes from turn to turn,
 * and both a browser and a webview keep a shared cache.
 */
const NO_STORE = { "Cache-Control": "no-store" } as const;

export type ProxyJsonOptions = {
  /** Ordo method; defaults to "GET". */
  method?: string;
  /**
   * JSON body to forward. All six Task 5 routes are bodyless per
   * docs/miniapp-api.md §4 (`gate/check`, `conversations` create and `stop` all
   * say "Request body: none"), so none pass one today; the option exists so a
   * future proxy route that does take a body reuses this same helper.
   */
  body?: unknown;
  /**
   * HTTP status for a successful Ordo response. Ordo answers 200 everywhere
   * here except `POST /api/conversations`, which is 201 (docs/miniapp-api.md
   * §4), so the route that creates a conversation passes 201.
   */
  successStatus?: number;
};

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
 * Proxies a JSON Ordo route for the current session.
 *
 * Missing cookie → `401 { code: "bad_session" }` **without calling Ordo**
 * (docs/miniapp-api.md §2: the Mini App re-exchanges and retries once). On an
 * `OrdoError`, Ordo's status and parsed body are returned unchanged, so the
 * client sees `no_balance`, `not_subscribed` (+`channels`), `not_found`, etc.
 * exactly as the contract describes. A non-Ordo failure (network, missing env)
 * is a backend problem and becomes `502 { code: "error" }` so nothing internal
 * leaks.
 */
export async function proxyJson(
  path: string,
  req: NextRequest,
  options: ProxyJsonOptions = {},
): Promise<NextResponse> {
  const session = readSession(req);
  if (session === null) {
    return badSession();
  }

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
      // Ordo's body already is the `{ code, ... }` envelope (§3); keep any
      // extra fields (e.g. `channels` on `not_subscribed`) as-is.
      return NextResponse.json(error.payload ?? { code: error.code }, {
        status: error.status,
        headers: NO_STORE,
      });
    }
    console.error(`${options.method ?? "GET"} ${path}: Ordo proxy call failed`, error);
    return NextResponse.json({ code: "error" }, { status: 502, headers: NO_STORE });
  }
}
