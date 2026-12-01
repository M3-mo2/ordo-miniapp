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
import {
  badSession,
  badUpload,
  errorBody,
  isSafeUploadName,
  MAX_JSON_BYTES,
  readJsonCapped,
  releaseOnClose,
  rejectCrossSite,
  rejectNonJsonBody,
  streamGuard,
} from "@/lib/route-helpers";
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
  const denied = rejectCrossSite(req);
  if (denied !== null) return denied;

  const session = readSession(req);
  if (session === null) {
    return badSession();
  }

  const { cid } = await params;
  const safeCid = encodeCid(cid);
  if (safeCid === null) {
    return NextResponse.json({ code: "not_found" }, { status: 404 });
  }

  // S-3(b): the body is JSON (§4). A form-shaped body — the only shape a
  // cross-site page can send — is refused at the header, before it is parsed.
  const wrongType = rejectNonJsonBody(req);
  if (wrongType !== null) return wrongType;

  // S-4: a turn body is `{ text, upload }` — a few KB at most. A declared
  // `Content-Length` is only a hint (a chunked request sends none), so the body
  // is read *through* the cap instead of being buffered by `req.json()`.
  const parsed = await readJsonCapped(req, MAX_JSON_BYTES);
  if (!parsed.ok) return parsed.response;

  // Forward only the two documented fields (`text`, `upload`); anything else in
  // the body is not part of the contract. An absent, unparsable or non-object
  // body forwards as `{}`; Ordo answers `empty_text`.
  const incoming = (
    typeof parsed.value === "object" && parsed.value !== null ? parsed.value : {}
  ) as MessagesBody;
  const body: MessagesBody = {};
  if (typeof incoming.text === "string") body.text = incoming.text;
  if (typeof incoming.upload === "string") {
    // S-7: the name comes from the user's file picker and we carry it to Ordo
    // with the service key. Refuse anything that is not a single plain name.
    if (!isSafeUploadName(incoming.upload)) return badUpload();
    body.upload = incoming.upload;
  }

  // S-5: forward the client's abort (and a hard deadline) to the upstream call,
  // so a closed screen stops the turn instead of leaving Ordo generating it.
  const guard = streamGuard(req.signal);

  let upstream: ReadableStream<Uint8Array>;
  try {
    upstream = await ordoStream(`/api/conversations/${safeCid}/messages`, {
      body,
      session,
      signal: guard.signal,
    });
  } catch (error) {
    guard.dispose();
    if (guard.timedOut()) {
      // Our own deadline ended the turn before the first frame. 499 would say
      // the client left, which it did not: name the cut, and let the client
      // offer a retry instead of treating the turn as abandoned.
      console.warn(
        `POST /api/conversations/${safeCid}/messages: turn exceeded ORDO_STREAM_MAX_MS before the first frame`,
      );
      return NextResponse.json({ code: "error" }, { status: 504 });
    }
    if (guard.signal.aborted) {
      // The reader is gone (or the deadline passed) before the first frame:
      // nobody is left to read an error envelope, and logging this as a failure
      // would make every closed tab look like an outage.
      return new Response(null, { status: 499 });
    }
    if (error instanceof OrdoError) {
      // S-10: re-emit the §3 envelope, not Ordo's body verbatim.
      return NextResponse.json(errorBody(error), {
        status: error.status,
      });
    }
    console.error(
      `POST /api/conversations/${safeCid}/messages: Ordo stream call failed`,
      error,
    );
    return NextResponse.json({ code: "error" }, { status: 502 });
  }

  return new Response(releaseOnClose(upstream, guard.dispose), {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      // SSE must not be buffered or transformed by an intermediary.
      "Cache-Control": "no-cache, no-transform",
    },
  });
}
