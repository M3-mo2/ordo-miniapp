// GET /api/conversations/[cid] — meta + stored message history for one
// conversation (docs/miniapp-api.md §4 "GET /api/conversations/{cid}").
//
// Next 16 dynamic route context: the second handler arg is
// `{ params: Promise<{ cid: string }> }`, so `params` must be awaited
// (node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/route.md).

import { type NextRequest } from "next/server";
import { proxyJson } from "@/lib/route-helpers";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ cid: string }> },
) {
  const { cid } = await params;
  return proxyJson(`/api/conversations/${cid}`, req);
}
