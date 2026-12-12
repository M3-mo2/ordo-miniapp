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
// file, never the bytes).

import { NextResponse, type NextRequest } from "next/server";
import { mintDownloadToken } from "@/lib/download-token";
import { readSession } from "@/lib/session";

type Params = { params: Promise<{ cid: string; filename: string }> };

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const session = readSession(req);
  if (session === null) {
    return NextResponse.json({ code: "bad_session" }, { status: 401 });
  }

  const { cid, filename } = await params;
  const token = mintDownloadToken(cid, filename, session);

  // Return a **relative** URL: the client resolves it against its own
  // `window.location` (the public HTTPS origin), which is correct behind a
  // tunnel where the server cannot reliably infer the external scheme/host.
  const path = `/api/conversations/${encodeURIComponent(cid)}/files/${encodeURIComponent(filename)}`;
  return NextResponse.json({ url: `${path}?t=${encodeURIComponent(token)}` });
}
