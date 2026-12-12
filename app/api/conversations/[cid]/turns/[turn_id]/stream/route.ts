// GET /api/conversations/[cid]/turns/[turn_id]/stream — re-attach to a running
// turn after the original SSE connection dropped (docs/miniapp-api.md §5).
//
// The browser cannot call Ordo directly, so this route reads the session cookie,
// calls Ordo server-to-server and pipes the upstream `text/event-stream` body
// through unchanged. Unlike the send route this is a GET and carries no message
// body: a reconnect only ever attaches, so it can never post the user's message
// a second time.

import { NextResponse } from "next/server";
import { OrdoError } from "@/lib/types";
import { ordoStream } from "@/lib/ordo";
import { NO_STORE, errorBody, releaseOnClose, streamGuard } from "@/lib/route-helpers";
import { withRoute } from "@/lib/route-pipeline";

export const GET = withRoute(
  { cid: true, turnId: true, limit: "turn" },
  async ({ req, session, cid, turnId, release: releaseSlot }) => {
    const guard = streamGuard(req.signal);

    let released = false;
    const onClientAbort = () => release();
    const release = () => {
      if (released) return;
      released = true;
      req.signal.removeEventListener("abort", onClientAbort);
      guard.dispose();
      releaseSlot();
    };
    if (req.signal.aborted) release();
    else req.signal.addEventListener("abort", onClientAbort, { once: true });

    let upstream: ReadableStream<Uint8Array>;
    try {
      upstream = await ordoStream(`/api/conversations/${cid}/turns/${turnId}/stream`, {
        method: "GET",
        session,
        signal: guard.signal,
      });
    } catch (error) {
      release();
      if (guard.timedOut()) {
        return NextResponse.json(
          { code: "error" },
          { status: 504, headers: NO_STORE },
        );
      }
      if (guard.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      if (error instanceof OrdoError) {
        return NextResponse.json(errorBody(error), {
          status: error.status,
          headers: NO_STORE,
        });
      }
      console.error(
        `GET /api/conversations/${cid}/turns/${turnId}/stream: Ordo stream call failed`,
        error,
      );
      return NextResponse.json(
        { code: "error" },
        { status: 502, headers: NO_STORE },
      );
    }

    if (released) return new Response(null, { status: 499 });

    return new Response(releaseOnClose(upstream, release), {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  },
);
