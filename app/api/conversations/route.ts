// /api/conversations — list and create (docs/miniapp-api.md §4).
//
//   GET  → the caller's conversations, newest-first.
//   POST → create a new conversation. Request body: none; Ordo answers 201.

import { proxyJson } from "@/lib/route-pipeline";

export const GET = proxyJson("/api/conversations");

export const POST = proxyJson("/api/conversations", {
  method: "POST",
  successStatus: 201,
});
