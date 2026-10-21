// /api/conversations — list and create (docs/miniapp-api.md §4).
//
//   GET  → the caller's conversations, newest-first.
//   POST → create a new conversation. Request body: none; Ordo answers 201.

import { type NextRequest } from "next/server";
import { proxyJson } from "@/lib/route-helpers";

export function GET(req: NextRequest) {
  return proxyJson("/api/conversations", req);
}

export function POST(req: NextRequest) {
  return proxyJson("/api/conversations", req, { method: "POST", successStatus: 201 });
}
