// POST /api/conversations/[cid]/uploads — the multipart pipe-through (Ruling F7).
//
// docs/miniapp-api.md §6: the browser cannot call Ordo's uploads route directly
// (no CORS, and the service key is server-only). This route reads the session
// cookie, parses the incoming `multipart/form-data` (field `file`), and forwards
// it to Ordo `POST /api/conversations/{cid}/uploads` server-to-server via
// `ordoFetch`'s `init` passthrough.
//
// The `Content-Type` header is deliberately **not** set: `fetch` derives the
// multipart boundary from the `FormData` body, and pinning the header would
// corrupt the request (Ruling F7).
//
// Errors are the §3 `{ code }` envelope:
//   - a missing cookie → 401 `{ code: "bad_session" }` **without** calling Ordo,
//   - a malformed id → 404 `{ code: "not_found" }` **without** calling Ordo,
//   - an `OrdoError` (unsupported_file_type 400, file_too_large 413,
//     no_file 400, not_subscribed/no_balance 403, not_found 404, …) → Ordo's
//     status + body verbatim,
//   - any non-Ordo failure (network, missing env) → 502 `{ code: "error" }`.
//
// Order is session → id, matching the other `{cid}` routes.
//
// Next 16 dynamic params: the second handler arg is `{ params: Promise<...> }`
// and must be awaited (matches the other [cid] routes).

import { NextResponse, type NextRequest } from "next/server";
import { OrdoError } from "@/lib/types";
import { ordoFetch } from "@/lib/ordo";
import { readSession } from "@/lib/session";
import { badSession } from "@/lib/route-helpers";
import { encodeCid } from "@/lib/cid";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ cid: string }> },
): Promise<Response> {
  const session = readSession(req);
  if (session === null) {
    return badSession();
  }

  const { cid } = await params;
  const safeCid = encodeCid(cid);
  if (safeCid === null) {
    return NextResponse.json({ code: "not_found" }, { status: 404 });
  }

  // Parse the incoming multipart body and forward it unchanged. A body that is
  // not valid multipart cannot be forwarded; an empty form is sent instead so
  // Ordo answers its documented `400 no_file` rather than this route inventing
  // a different failure.
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    form = new FormData();
  }

  let data: unknown;
  try {
    data = await ordoFetch(`/api/conversations/${safeCid}/uploads`, {
      method: "POST",
      session,
      init: { body: form },
    });
  } catch (error) {
    if (error instanceof OrdoError) {
      // Ordo's body already is the `{ code, ... }` envelope (§3); keep any
      // extra fields (`channels` on `not_subscribed`) as-is.
      return NextResponse.json(error.payload ?? { code: error.code }, {
        status: error.status,
      });
    }
    console.error(
      `POST /api/conversations/${safeCid}/uploads: Ordo proxy call failed`,
      error,
    );
    return NextResponse.json({ code: "error" }, { status: 502 });
  }

  return NextResponse.json(data ?? null, { status: 200 });
}
