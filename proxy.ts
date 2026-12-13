import { NextResponse, type NextRequest } from "next/server";

/**
 * `?skin=` is a preview-only override. The root layout is a server component
 * and cannot read the query string directly (layouts only receive `params`), so
 * this proxy forwards it as a request header. Outside an enabled preview build
 * the query is deliberately not forwarded, so production stays unswitchable by
 * URL.
 *
 * The header is a transport detail, never trusted as a skin name: the resolver
 * still validates it against `SKIN_NAMES`.
 */
export function proxy(request: NextRequest): NextResponse {
  if (process.env.NEXT_PUBLIC_SKIN_PREVIEW !== "1") {
    return NextResponse.next();
  }

  const skin = request.nextUrl.searchParams.get("skin");
  if (skin === null || skin.length === 0) {
    return NextResponse.next();
  }

  const headers = new Headers(request.headers);
  headers.set("x-ordo-skin-query", skin);
  return NextResponse.next({ request: { headers } });
}

export const config = { matcher: "/" };
