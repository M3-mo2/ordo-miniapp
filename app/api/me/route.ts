// GET /api/me — the wallet balance pill (docs/miniapp-api.md §4 "GET /api/me").
//
// Thin authenticated proxy: only the balance is returned; the cookie check and
// Ordo error mapping live in `proxyJson`.

import { type NextRequest } from "next/server";
import { proxyJson } from "@/lib/route-helpers";

export function GET(req: NextRequest) {
  return proxyJson("/api/me", req);
}
