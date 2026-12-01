// GET /api/gate — required chats the user has not joined (docs/miniapp-api.md
// §4 "GET /api/gate"). A live membership check on Ordo's side.
//
// The pipeline does the guard and the session; this route only says where.

import { proxyJson } from "@/lib/route-pipeline";

export const GET = proxyJson("/api/gate");
