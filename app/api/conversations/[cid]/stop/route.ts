// POST /api/conversations/[cid]/stop — interrupt the in-flight turn
// (docs/miniapp-api.md §4 "POST /api/conversations/{cid}/stop").
// Request body: none. Ownership is enforced by Ordo (404 for a foreign id).
//
// The `cid` is validated before it reaches the outbound path (lib/cid.ts).
// Order is session → id, matching the other `{cid}` routes: §3's 401 first.

import { NextResponse, type NextRequest } from "next/server";
import { badSession, proxyJson } from "@/lib/route-helpers";
import { readSession } from "@/lib/session";
import { encodeCid } from "@/lib/cid";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ cid: string }> },
) {
  if (readSession(req) === null) return badSession();

  const { cid } = await params;
  const safeCid = encodeCid(cid);
  if (safeCid === null) {
    return NextResponse.json({ code: "not_found" }, { status: 404 });
  }
  return proxyJson(`/api/conversations/${safeCid}/stop`, req, { method: "POST" });
}
