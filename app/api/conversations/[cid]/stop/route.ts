// POST /api/conversations/[cid]/stop — interrupt the in-flight turn
// (docs/miniapp-api.md §4 "POST /api/conversations/{cid}/stop").
// Request body: none. Ownership is enforced by Ordo (404 for a foreign id).
//
// The `cid` is validated before it reaches the outbound path (lib/cid.ts). The
// order is guard → session → id, and it is the pipeline's: this handler used to
// read the session first, so a cross-site POST got 401 (no session) or 404
// (foreign cid) while the same request to /messages got 403 — one rule, two
// answers. 69810e5 fixed this file; the refactor deletes the copy so the next
// route cannot answer a fourth way.

import { proxyJsonForCid } from "@/lib/route-pipeline";

export const POST = proxyJsonForCid("/stop", { method: "POST" });
