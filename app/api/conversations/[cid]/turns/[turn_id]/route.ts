// GET /api/conversations/[cid]/turns/[turn_id] — one turn's status
// (docs/miniapp-api.md §5 "Turn recovery"). Ownership is enforced by Ordo.

import { proxyJsonForTurn } from "@/lib/route-pipeline";

export const GET = proxyJsonForTurn("");
