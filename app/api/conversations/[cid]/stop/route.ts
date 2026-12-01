// POST /api/conversations/[cid]/stop — interrupt the in-flight turn
// (docs/miniapp-api.md §4 "POST /api/conversations/{cid}/stop").
// Request body: none. Ownership is enforced by Ordo (404 for a foreign id).
//
// The `cid` is validated before it reaches the outbound path (lib/cid.ts).
// Order is guard → session → id, matching the other mutating routes: a
// cross-site POST is refused before the session is read, so a refused request
// never learns 401-vs-403 (which would say whether a session exists).

import { NextResponse, type NextRequest } from "next/server";
import { badSession, proxyJson, rejectCrossSite } from "@/lib/route-helpers";
import { readSession } from "@/lib/session";
import { encodeCid } from "@/lib/cid";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ cid: string }> },
) {
  // S-3: the guard is first, as on every mutating route. This handler used to
  // read the session first, so a cross-site POST got 401 (no session) or 404
  // (foreign cid) while the same request to /messages got 403 — one rule, two
  // answers.
  const denied = rejectCrossSite(req);
  if (denied !== null) return denied;

  if (readSession(req) === null) return badSession();

  const { cid } = await params;
  const safeCid = encodeCid(cid);
  if (safeCid === null) {
    return NextResponse.json({ code: "not_found" }, { status: 404 });
  }
  return proxyJson(`/api/conversations/${safeCid}/stop`, req, { method: "POST" });
}
