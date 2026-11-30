// POST /api/conversations/[cid]/messages — the SSE pipe-through (Ruling F6).
//
// docs/miniapp-api.md §5: the browser cannot call Ordo's streaming route
// directly (no CORS, and the service key is server-only). This route reads the
// session cookie, calls Ordo server-to-server via `ordoStream`, and returns the
// upstream `text/event-stream` body unchanged so the client can consume it with
// a reader (EventSource cannot `POST`, §5).
//
// Errors are the §3 `{ code }` envelope:
//   - a missing cookie → 401 `{ code: "bad_session" }` **without** calling Ordo,
//   - a malformed id → 404 `{ code: "not_found" }` **without** calling Ordo,
//   - an `OrdoError` before the stream (busy/no_balance/not_subscribed/…) →
//     Ordo's status + body verbatim,
//   - any non-Ordo failure (network, missing env) → 502 `{ code: "error" }`.
//
// Order is session → id, matching the other `{cid}` routes.
//
// Next 16 dynamic params: the second handler arg is `{ params: Promise<...> }`
// and must be awaited (matches the other [cid] routes, Task 5).

import { NextResponse, type NextRequest } from "next/server";
import { OrdoError } from "@/lib/types";
import { ordoStream } from "@/lib/ordo";
import { readSession } from "@/lib/session";
import { badSession } from "@/lib/route-helpers";
import { encodeCid } from "@/lib/cid";

/** The request body forwarded to Ordo (docs/miniapp-api.md §4). */
type MessagesBody = {
  text?: string;
  upload?: string;
};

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

  // Forward only the two documented fields (`text`, `upload`); anything else in
  // the body is not part of the contract.
  let incoming: MessagesBody = {};
  try {
    incoming = (await req.json()) as MessagesBody;
  } catch {
    // An absent/unparsable body forwards as `{}`; Ordo answers `empty_text`.
  }
  const body: MessagesBody = {};
  if (typeof incoming.text === "string") body.text = incoming.text;
  if (typeof incoming.upload === "string") body.upload = incoming.upload;

  let upstream: ReadableStream<Uint8Array>;
  try {
    upstream = await ordoStream(`/api/conversations/${safeCid}/messages`, {
      body,
      session,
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
      `POST /api/conversations/${safeCid}/messages: Ordo stream call failed`,
      error,
    );
    return NextResponse.json({ code: "error" }, { status: 502 });
  }

  return new Response(upstream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      // SSE must not be buffered or transformed by an intermediary.
      "Cache-Control": "no-cache, no-transform",
    },
  });
}
