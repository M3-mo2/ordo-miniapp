// POST /api/conversations/[cid]/files/[filename]/link — mint a native-download URL.
//
// Telegram's `WebApp.downloadFile` fetches the URL itself without cookies, so a
// cookie-gated route cannot serve it. This authenticated route mints a
// short-lived, file-scoped signed URL the client hands to `downloadFile`; the
// GET route accepts the sealed session when the cookie is absent (see
// `lib/download-token.ts`).
//
// Auth mirrors the GET route: the caller must already have a session cookie.
// Ownership is still enforced downstream by Ordo (the token only identifies the
// file, never the bytes). The filename is validated before it is sealed, so a
// crafted name can never be minted into a token in the first place.

import { NextResponse, type NextRequest } from "next/server";
import {
  isSafeDownloadFilename,
  mintDownloadToken,
} from "@/lib/download-token";
import { NO_STORE } from "@/lib/route-helpers";
import { withRoute, type RouteArgs } from "@/lib/route-pipeline";

const FILE_NAMES = new WeakMap<NextRequest, string>();

function notFound(): NextResponse {
  return NextResponse.json({ code: "not_found" }, { status: 404, headers: NO_STORE });
}

function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function fileNameFromLinkPath(pathname: string): string | undefined {
  const marker = "/files/";
  const index = pathname.lastIndexOf(marker);
  if (index === -1) return undefined;
  const segment = pathname.slice(index + marker.length);
  const suffix = "/link";
  if (!segment.endsWith(suffix)) return undefined;
  const name = segment.slice(0, -suffix.length);
  if (name.length === 0 || name.includes("/")) return undefined;
  return decodeOnce(name);
}

const handle = withRoute({ cid: true }, async ({ req, session, cid }) => {
  const name =
    FILE_NAMES.get(req) ?? fileNameFromLinkPath(req.nextUrl.pathname);
  if (!isSafeDownloadFilename(name)) return notFound();

  if (!process.env.ORDO_API_KEY) {
    console.error(
      `POST /api/conversations/${cid}/files/${name}/link: Ordo environment is not configured`,
    );
    return NextResponse.json(
      { code: "error" },
      { status: 502, headers: NO_STORE },
    );
  }

  const token = mintDownloadToken(cid, name, session);

  // Return a **relative** URL: the client resolves it against its own
  // `window.location` (the public HTTPS origin), which is correct behind a
  // tunnel where the server cannot reliably infer the external scheme/host.
  const path = `/api/conversations/${encodeURIComponent(cid)}/files/${encodeURIComponent(name)}`;
  return NextResponse.json(
    { url: `${path}?t=${encodeURIComponent(token)}` },
    { headers: NO_STORE },
  );
});

export function POST(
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
