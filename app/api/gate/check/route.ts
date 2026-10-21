// POST /api/gate/check — re-run the live membership check ("I've joined —
// continue"), docs/miniapp-api.md §4 "POST /api/gate/check". Request body: none.

import { type NextRequest } from "next/server";
import { proxyJson } from "@/lib/route-helpers";

export function POST(req: NextRequest) {
  return proxyJson("/api/gate/check", req, { method: "POST" });
}
