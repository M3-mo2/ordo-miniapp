// GET /api/skin?name=beui&next=/ — the QA preview switch.
//
// It calls no upstream, reads no session and no body, so it composes the
// pipeline through `withPublicRoute` (the same wrapper as `/api/session`) rather
// than hand-rolling the steps. It is 404 unless the build had
// `NEXT_PUBLIC_SKIN_PREVIEW=1`, sets the httpOnly `ordo_skin` cookie for 30
// days, and redirects to `next` only when that is a same-origin relative path
// (`//evil`, `https://evil` and `\evil` fall back to `/`).

import { connection, NextResponse } from "next/server";
import { withPublicRoute } from "@/lib/route-pipeline";
import { SKIN_NAMES, type SkinName } from "@/lib/skins";

const COOKIE = "ordo_skin";
const MAX_AGE_SECONDS = 60 * 60 * 24 * 30;
const NO_STORE = { "Cache-Control": "no-store" } as const;

function previewEnabled(): boolean {
  return process.env.NEXT_PUBLIC_SKIN_PREVIEW === "1";
}

function isSkinName(value: string | null): value is SkinName {
  return (
    value !== null && (SKIN_NAMES as readonly string[]).includes(value)
  );
}

/**
 * `next` must stay on this origin: a single leading slash, no protocol, no
 * backslash, no control characters. Anything else is treated as `/`.
 */
function safeNextPath(raw: string | null): string {
  if (raw === null || raw.length === 0) return "/";
  if (!raw.startsWith("/")) return "/";
  if (raw.startsWith("//")) return "/";
  if (raw.includes("://") || raw.includes("\\")) return "/";
  if (/[\r\n]/.test(raw)) return "/";
  return raw;
}

export const GET = withPublicRoute({}, async ({ req }) => {
  // The answer depends on the request query and on whether the *deployed*
  // process has preview enabled. `connection()` opts out of static prerender
  // (the supported way under `cacheComponents`; `dynamic = "force-dynamic"` is
  // rejected by Next 16).
  await connection();

  if (!previewEnabled()) {
    return new NextResponse(null, { status: 404, headers: NO_STORE });
  }

  const nextPath = safeNextPath(req.nextUrl.searchParams.get("next"));
  const redirectTo = new URL(nextPath, req.nextUrl.origin);
  const name = req.nextUrl.searchParams.get("name");

  const res = NextResponse.redirect(redirectTo);
  res.headers.set("Cache-Control", NO_STORE["Cache-Control"]);

  if (isSkinName(name)) {
    res.cookies.set(COOKIE, name, {
      httpOnly: true,
      sameSite: "lax",
      maxAge: MAX_AGE_SECONDS,
      path: "/",
    });
  }

  return res;
});
