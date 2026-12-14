// POST /api/conversations/[cid]/messages — the SSE pipe-through (Ruling F6).
//
// docs/miniapp-api.md §5: the browser cannot call Ordo's streaming route
// directly (no CORS, and the service key is server-only). This route reads the
// session cookie, calls Ordo server-to-server via `ordoStream`, and returns the
// upstream `text/event-stream` body unchanged so the client sees frames as they
// arrive rather than after the turn ends.
//
// The guard → session → id → media type → capped body order is the pipeline's
// (`withRoute`), not this file's. It was hand-written here once, and it drifted
// twice in that copy: the cross-site guard arrived in b0975c5 and the capped
// read in bd73673, both ancestors of the parent of this branch, so the parent
// was already correct — what this change removes is the copy, not a defect in
// this file. A route that cannot write the order cannot answer a fourth way.

import { NextResponse } from "next/server";
import { OrdoError } from "@/lib/types";
import { ordoStream } from "@/lib/ordo";
import {
  NO_STORE,
  badUpload,
  errorBody,
  isSafeUploadName,
  releaseOnClose,
  streamGuard,
} from "@/lib/route-helpers";
import { withRoute } from "@/lib/route-pipeline";

/** The request body forwarded to Ordo (docs/miniapp-api.md §4). */
type MessagesBody = {
  text?: string;
  upload?: string;
  retry?: boolean;
};

export const POST = withRoute(
  { cid: true, body: { kind: "json" }, limit: "turn", throttle: "turn" },
  async ({ req, session, cid, body: parsedValue, release: releaseSlot }) => {
    // Forward only the documented fields (`text`, `upload`, `retry`); anything
    // else in the body is not part of the contract. An absent, unparsable or
    // non-object body forwards as `{}`; Ordo answers `empty_text`.
    const incoming = (
      typeof parsedValue === "object" && parsedValue !== null ? parsedValue : {}
    ) as MessagesBody;
    const body: MessagesBody = {};
    if (typeof incoming.text === "string") body.text = incoming.text;
    // A retry tells Ordo to reuse the last user row instead of appending a
    // duplicate (ordo #231). Only the literal `true` is forwarded.
    if (incoming.retry === true) body.retry = true;
    if (typeof incoming.upload === "string") {
      // S-7: the name comes from the user's file picker and we carry it to Ordo
      // with the service key. Refuse anything that is not a single plain name.
      if (!isSafeUploadName(incoming.upload)) {
        // No stream will be opened, so release the turn slot here.
        releaseSlot();
        return badUpload();
      }
      body.upload = incoming.upload;
    }

    // S-5: forward the client's abort (and a hard deadline) to the upstream
    // call, so a closed screen stops the turn instead of leaving Ordo
    // generating it.
    const guard = streamGuard(req.signal);

    // S-2: this turn holds the session's single in-flight turn slot until its
    // stream actually ends. Releasing when the handler returns would count a
    // live SSE stream as finished and let the same cookie open another one.
    let released = false;
    const onClientAbort = () => release();
    const release = () => {
      if (released) return;
      released = true;
      req.signal.removeEventListener("abort", onClientAbort);
      guard.dispose();
      releaseSlot();
    };
    // A client abort frees the slot even if nobody cancels the response body.
    if (req.signal.aborted) release();
    else req.signal.addEventListener("abort", onClientAbort, { once: true });

    let upstream: ReadableStream<Uint8Array>;
    try {
      upstream = await ordoStream(`/api/conversations/${cid}/messages`, {
        body,
        session,
        signal: guard.signal,
      });
    } catch (error) {
      release();
      if (guard.timedOut()) {
        // Our own deadline ended the turn before the first frame. 499 would say
        // the client left, which it did not: name the cut, and let the client
        // offer a retry instead of treating the turn as abandoned.
        console.warn(
          `POST /api/conversations/${cid}/messages: turn exceeded ORDO_STREAM_MAX_MS before the first frame`,
        );
        return NextResponse.json(
          { code: "error" },
          { status: 504, headers: NO_STORE },
        );
      }
      if (guard.signal.aborted) {
        // The reader is gone (or the deadline passed) before the first frame:
        // nobody is left to read an error envelope, and logging this as a
        // failure would make every closed tab look like an outage.
        return new Response(null, { status: 499 });
      }
      if (error instanceof OrdoError) {
        // S-10: re-emit the §3 envelope, not Ordo's body verbatim.
        return NextResponse.json(errorBody(error), {
          status: error.status,
          headers: NO_STORE,
        });
      }
      console.error(
        `POST /api/conversations/${cid}/messages: Ordo stream call failed`,
        error,
      );
      return NextResponse.json(
        { code: "error" },
        { status: 502, headers: NO_STORE },
      );
    }

    if (released) {
      // The client left while the upstream call was being made; there is no
      // reader for a body, so do not hand one back.
      return new Response(null, { status: 499 });
    }

    return new Response(releaseOnClose(upstream, release), {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        // SSE must not be buffered or transformed by an intermediary. The
        // Worker in deploy/cloudflare-worker/ forwards both of these: its
        // strip-list is hop-by-hop plus content-encoding/content-length only.
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  },
);
