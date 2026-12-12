// GET /api/conversations/[cid]/files/[filename] — the file-download pipe-through.
//
// docs/miniapp-api.md §4: the browser cannot call Ordo's files route directly
// (no CORS, and the service key is server-only). This route reads the session
// cookie, calls Ordo server-to-server via `ordoFetchRaw`, and streams the raw
// file bytes back — including `Content-Disposition` and the content type — so a
// plain `<a download>` / `fetch` on the client can save the file.
//
// Ownership is the only pre-check on Ordo's side: there is **no** subscription
// gate and **no** balance check, so this route must not impose one either
// (reading back a file the user already produced is never blocked by a spent
// wallet).
//
// Errors are the §3 `{ code }` envelope:
//   - no cookie **and** no valid `?t=` token → 401 `{ code: "bad_session" }`
//     **without** calling Ordo,
//   - an `OrdoError` (bad_api_key, banned, `404 not_found` for a bad/foreign
//     name, …) → Ordo's status + body verbatim,
//   - any non-Ordo failure (network, missing env) → 502 `{ code: "error" }`.
//
// The session comes from the cookie for a normal browser fetch, or from the
// signed `?t=` token for Telegram's **cookie-less** native download (minted by
// the sibling `link` route; see `lib/download-token.ts`).
//
// Next 16 dynamic params: the second handler arg is `{ params: Promise<...> }`
// and must be awaited (matches the other [cid] routes).

import { NextResponse, type NextRequest } from "next/server";
import { OrdoError } from "@/lib/types";
import { ordoFetchRaw } from "@/lib/ordo";
import { readDownloadSession } from "@/lib/download-token";
import { readSession } from "@/lib/session";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ cid: string; filename: string }> },
): Promise<Response> {
  const { cid, filename } = await params;

  const session = readDownloadSession(req, cid, filename, readSession(req));
  if (session === null) {
    return NextResponse.json({ code: "bad_session" }, { status: 401 });
  }

  let upstream: Response;
  try {
    upstream = await ordoFetchRaw(
      `/api/conversations/${cid}/files/${encodeURIComponent(filename)}`,
      { session },
    );
  } catch (error) {
    if (error instanceof OrdoError) {
      // Ordo's body already is the `{ code, ... }` envelope (§3).
      return NextResponse.json(error.payload ?? { code: error.code }, {
        status: error.status,
      });
    }
    console.error(
      `GET /api/conversations/${cid}/files/${filename}: Ordo proxy call failed`,
      error,
    );
    return NextResponse.json({ code: "error" }, { status: 502 });
  }

  // Pipe the file bytes through verbatim. `Content-Disposition` names the
  // download; the content type is Ordo's (application/zip for the bundle, else
  // guessed). A missing body is a backend defect, not a client error.
  if (!upstream.body) {
    return NextResponse.json({ code: "error" }, { status: 502 });
  }

  const headers = new Headers();
  const disposition = upstream.headers.get("content-disposition");
  const contentType = upstream.headers.get("content-type");
  if (disposition) headers.set("Content-Disposition", disposition);
  headers.set("Content-Type", contentType ?? "application/octet-stream");

  // Preserve the upstream framing/caching headers verbatim. This matters most
  // for `Content-Length`: without it Next re-frames the body as
  // `Transfer-Encoding: chunked`, and Telegram's native `downloadFile` (which
  // fetches this URL itself) then can't tell where the file ends — the saved
  // archive comes out **truncated/corrupted**. `ETag`/`Last-Modified` let the
  // native downloader resume/revalidate instead of refetching.
  for (const name of [
    "content-length",
    "content-encoding",
    "etag",
    "last-modified",
    "accept-ranges",
  ]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }

  // Telegram's `WebApp.downloadFile` (Bot API 8.0+) fetches this URL from the
  // web client origin, so the response must be readable cross-origin — without
  // this header the native download silently fails on web.
  headers.set("Access-Control-Allow-Origin", "https://web.telegram.org");

  return new Response(upstream.body, { status: 200, headers });
}
