// GET /api/gate — required chats the user has not joined (docs/miniapp-api.md
// §4 "GET /api/gate"). A live membership check on Ordo's side.

import { type NextRequest } from "next/server";
import { proxyJson } from "@/lib/route-helpers";

export function GET(req: NextRequest) {
  return proxyJson("/api/gate", req);
}
