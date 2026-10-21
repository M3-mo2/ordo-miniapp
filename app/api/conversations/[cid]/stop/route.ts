// POST /api/conversations/[cid]/stop — interrupt the in-flight turn
// (docs/miniapp-api.md §4 "POST /api/conversations/{cid}/stop").
// Request body: none. Ownership is enforced by Ordo (404 for a foreign id).

import { type NextRequest } from "next/server";
import { proxyJson } from "@/lib/route-helpers";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ cid: string }> },
) {
  const { cid } = await params;
  return proxyJson(`/api/conversations/${cid}/stop`, req, { method: "POST" });
}
