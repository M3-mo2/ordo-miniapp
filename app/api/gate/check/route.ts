// POST /api/gate/check — re-run the live membership check ("I've joined —
// continue"), docs/miniapp-api.md §4 "POST /api/gate/check". Request body: none.
//
// Bodyless on purpose: a mutating route still has its declared-length checked
// by the pipeline, but nothing is read.

import { proxyJson } from "@/lib/route-pipeline";

export const POST = proxyJson("/api/gate/check", { method: "POST" });
