// GET /api/conversations/[cid] — meta + stored message history for one
// conversation (docs/miniapp-api.md §4 "GET /api/conversations/{cid}").
//
// Next 16 dynamic route context: the second handler arg is
// `{ params: Promise<{ cid: string }> }`, so `params` must be awaited
// (node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/route.md).
//
// The `cid` is validated by `encodeCid` before it reaches the outbound path: an
// unvalidated id can rewrite the Ordo URL (path traversal / query injection —
// see lib/cid.ts). A rejected id answers the documented `404 not_found`, which
// is also what a foreign conversation returns, so a probe cannot tell the two
// apart (docs/miniapp-api.md §7).
//
// Order is session → id. The session is resolved first so an unauthenticated
// caller always sees §3's `401 bad_session`; a malformed id must not answer 404
// to someone who never had a session (see `badSession`).

import { NextResponse, type NextRequest } from "next/server";
import { badSession, proxyJson } from "@/lib/route-helpers";
import { readSession } from "@/lib/session";
import { encodeCid } from "@/lib/cid";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ cid: string }> },
) {
  if (readSession(req) === null) return badSession();

  const { cid } = await params;
  const safeCid = encodeCid(cid);
  if (safeCid === null) {
    return NextResponse.json({ code: "not_found" }, { status: 404 });
  }
  return proxyJson(`/api/conversations/${safeCid}`, req);
}
