// GET /api/me — the wallet balance pill (docs/miniapp-api.md §4 "GET /api/me").
//
// Thin authenticated proxy: only the balance is returned. The cookie check, the
// cross-site guard and Ordo's error mapping are the pipeline's
// (`lib/route-pipeline.ts`), so the route is one line and cannot drift from the
// other five.

import { proxyJson } from "@/lib/route-pipeline";

export const GET = proxyJson("/api/me");
