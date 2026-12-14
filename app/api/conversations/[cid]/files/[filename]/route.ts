// GET /api/conversations/[cid]/files/[filename] — the file-download pipe-through.
//
// docs/miniapp-api.md §4: the browser cannot call Ordo's files route directly
// (no CORS, and the service key is server-only). This route authenticates the
// caller, calls Ordo server-to-server, and streams the raw file bytes back —
// including `Content-Disposition` and the content type — so a plain
// `<a download>` / `fetch` on the client can save the file.
//
// The session comes from the cookie for a normal browser fetch, or from the
// signed `?t=` token for Telegram's **cookie-less** native download (minted by
// the sibling `link` route; see `lib/download-token.ts`). The token is only a
// second way to carry the session: it never replaces the cookie path.
//
// Ownership is the only pre-check on Ordo's side: there is **no** subscription
// gate and **no** balance check, so this route must not impose one either
// (reading back a file the user already produced is never blocked by a spent
// wallet).
//
// Errors are the §3 `{ code }` envelope:
//   - no cookie **and** no valid `?t=` token → 401 `{ code: "bad_session" }`
//     **without** calling Ordo (an expired/garbage token is this case, never a
//     500),
//   - a bad/foreign filename → 404 `{ code: "not_found" }` before Ordo,
//   - an `OrdoError` (bad_api_key, banned, `404 not_found`, …) → the mapped
//     §3 envelope,
//   - any non-Ordo failure (network, missing env) → 502 `{ code: "error" }`.

import { NextResponse, type NextRequest } from "next/server";
import {
  API_ERROR_CODES,
  OrdoError,
  type ApiErrorCode,
} from "@/lib/types";
import { appOrigin, errorBody, invalidSession, NO_STORE } from "@/lib/route-helpers";
import { TELEGRAM_WEB_ORIGINS } from "@/lib/security-headers";
import { withPublicRoute, type RouteArgs } from "@/lib/route-pipeline";
import {
  isSafeDownloadFilename,
  readDownloadSession,
} from "@/lib/download-token";
import { SESSION_COOKIE, isWellFormedSessionToken } from "@/lib/session";

const FILE_NAMES = new WeakMap<NextRequest, string>();

function notFound(): NextResponse {
  return NextResponse.json({ code: "not_found" }, { status: 404, headers: NO_STORE });
}

function badSession(): NextResponse {
  return NextResponse.json(
    { code: "bad_session" },
    { status: 401, headers: NO_STORE },
  );
}

function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function fileNameFromPath(pathname: string): string | undefined {
  const marker = "/files/";
  const index = pathname.lastIndexOf(marker);
  if (index === -1) return undefined;
  const segment = pathname.slice(index + marker.length);
  if (segment.length === 0 || segment.includes("/")) return undefined;
  return decodeOnce(segment);
}

function contentDisposition(name: string): string {
  const cleaned = name.replace(/["\\\r\n]/g, "_");
  if (/^[\x20-\x7e]*$/.test(cleaned)) {
    return `attachment; filename="${cleaned}"`;
  }
  const ascii = cleaned.replace(/[^\x20-\x7e]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return (
    typeof value === "string" &&
    (API_ERROR_CODES as readonly string[]).includes(value)
  );
}

async function upstreamError(upstream: Response): Promise<NextResponse> {
  if (upstream.status === 401) {
    return NextResponse.json(
      { code: "bad_session" },
      { status: 401, headers: NO_STORE },
    );
  }
  if (upstream.status === 404) return notFound();

  let payload: unknown;
  try {
    payload = await upstream.json();
  } catch {
    payload = undefined;
  }
  const rawCode = (payload as { code?: unknown } | undefined)?.code;
  const code: ApiErrorCode = isApiErrorCode(rawCode) ? rawCode : "error";
  return NextResponse.json(errorBody(new OrdoError(code, upstream.status, payload)), {
    status: upstream.status,
    headers: NO_STORE,
  });
}

const handle = withPublicRoute({ cid: true }, async ({ req, cid }) => {
  // A valid filename is required before we even look at the token: the token
  // seals a name, but a sealed `../../etc/passwd` must not become a download.
  const name =
    FILE_NAMES.get(req) ?? fileNameFromPath(req.nextUrl.pathname);
  if (!isSafeDownloadFilename(name)) return notFound();

  // The cookie is the normal path and is preferred. Only when it is absent do
  // we accept the signed token — and `readDownloadSession` compares the sealed
  // cid/filename against this request's own path, so a token minted for another
  // conversation or file cannot be replayed here.
  //
  // A cookie that is not even a token's shape is not a session: it used to be
  // forwarded to Ordo as `Bearer garbage` (finding 5), so it is dropped here.
  // If no valid `?t=` token takes over, the answer is `invalid_session`.
  const rawCookie = req.cookies.get(SESSION_COOKIE)?.value ?? null;
  const cookieSession =
    rawCookie !== null && isWellFormedSessionToken(rawCookie) ? rawCookie : null;
  let session: string | null;
  try {
    session = readDownloadSession(req, cid, name, cookieSession);
  } catch {
    // The signing key is missing or unusable; that is a refusal, not a 500.
    session = null;
  }
  if (session === null) {
    return rawCookie === null ? badSession() : invalidSession();
  }

  const baseUrl = process.env.ORDO_API_URL;
  const apiKey = process.env.ORDO_API_KEY;
  if (!baseUrl || !apiKey) {
    console.error(
      `GET /api/conversations/${cid}/files/${name}: Ordo environment is not configured`,
    );
    return NextResponse.json(
      { code: "error" },
      { status: 502, headers: NO_STORE },
    );
  }

  let upstream: Response;
  try {
    upstream = await fetch(
      `${baseUrl.replace(/\/+$/, "")}/api/conversations/${cid}/files/${encodeURIComponent(name)}`,
      {
        method: "GET",
        headers: {
          "X-Api-Key": apiKey,
          Authorization: `Bearer ${session}`,
        },
        cache: "no-store",
        signal: req.signal,
      },
    );
  } catch (error) {
    console.error(
      `GET /api/conversations/${cid}/files/${name}: Ordo proxy call failed`,
      error,
    );
    return NextResponse.json(
      { code: "error" },
      { status: 502, headers: NO_STORE },
    );
  }

  if (!upstream.ok) return upstreamError(upstream);

  const headers = new Headers();
  const contentType = upstream.headers.get("content-type");
  if (contentType !== null) headers.set("content-type", contentType);
  // Preserve the upstream framing/caching headers. `Content-Length` matters
  // most: without it Next re-frames the body as chunked, and Telegram's native
  // `downloadFile` then cannot tell where the file ends (the saved archive is
  // truncated). `ETag`/`Last-Modified` let the native downloader revalidate.
  for (const header of [
    "content-length",
    "content-encoding",
    "etag",
    "last-modified",
    "accept-ranges",
  ]) {
    const value = upstream.headers.get(header);
    if (value !== null) headers.set(header, value);
  }
  headers.set("content-disposition", contentDisposition(name));
  headers.set("cache-control", "no-store");
  // Telegram's `WebApp.downloadFile` fetches this URL from the web client
  // origin, so the token-bearing response must be readable there. Telegram Web
  // ships several hosts (web/k/a), and echoing the exact requesting origin is
  // the only correct form of a single-valued `ACAO`: set it when the caller is
  // one of ours, stay silent otherwise.
  const caller = req.headers.get("origin");
  const allowed: readonly string[] = [...TELEGRAM_WEB_ORIGINS, appOrigin() ?? ""];
  if (caller !== null && allowed.includes(caller)) {
    headers.set("Access-Control-Allow-Origin", caller);
    headers.set("Vary", "Origin");
  }

  return new Response(upstream.body, { status: 200, headers });
});

export function GET(
  req: NextRequest,
  args?: RouteArgs,
): Promise<Response> {
  if (args !== undefined) {
    return (async () => {
      const params = await args.params;
      if (typeof params.filename === "string") FILE_NAMES.set(req, params.filename);
      return handle(req, args);
    })();
  }
  return handle(req, args);
}
