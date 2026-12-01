// GET /api/conversations/[cid] — meta + stored message history for one
// conversation (docs/miniapp-api.md §4 "GET /api/conversations/{cid}").
//
// The `cid` is validated by `encodeCid` before it reaches the outbound path: an
// unvalidated id can rewrite the Ordo URL (path traversal / query injection —
// see lib/cid.ts). A rejected id answers the documented `404 not_found`, which
// is also what a foreign conversation returns, so a probe cannot tell the two
// apart (docs/miniapp-api.md §7).
//
// The order — session, then id — is the pipeline's (`withRoute({ cid: true })`):
// an unauthenticated caller always sees §3's `401 bad_session`, and a malformed
// id never answers 404 to someone who never had a session. `ctx.cid` is
// non-null here by construction, so this route cannot forget to check it.

import { proxyJsonForCid } from "@/lib/route-pipeline";

export const GET = proxyJsonForCid("");
