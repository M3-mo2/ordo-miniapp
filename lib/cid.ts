// Conversation-id validation for the [cid] proxy routes.
//
// Why this exists (reproduced, not theoretical): `cid` arrives from the URL and
// was interpolated straight into the outbound Ordo path
// (`/api/conversations/${cid}`). A crafted value therefore rewrote the outbound
// URL after Next.js had already decoded the dynamic segment:
//
//   ..%2F..%2Fapi%2Fme     -> Ordo received GET /api/me
//   %2E%2E%2F%2E%2E/api/me -> Ordo received GET /api/me
//   ..%5C..%5Capi%5Cme     -> Ordo received GET /api/me
//   ..%2F..%2Fsession      -> Ordo received GET /session   (outside /api at all)
//   abc%3Fadmin=1          -> Ordo received GET /api/conversations/abc?admin=1
//
// Every one of those calls carries the service key, so a crafted id is a write
// into Ordo's whole surface on the user's behalf — not a broken link.
//
// Ordo conversation ids are opaque (docs/miniapp-api.md §7): every documented
// example (`a_new`, `c_9f2a1b`, `own`) is a short token and the API never
// promises a shape. So this module does not try to describe Ordo's ids. It
// promises something narrower and provable: **whatever is admitted cannot
// change the URL it is placed in.**
//
// The admitted set is a subset of RFC 3986 `unreserved` — ALPHA / DIGIT / "-" /
// "." / "_" / "~" — so no admitted value can introduce `/`, `?`, `#`, `%` or
// `\`, and `..` can never span a segment boundary. `lib/__tests__/cid.test.ts`
// pins both properties.
const CID_PATTERN = /^[A-Za-z0-9._~-]+$/;

// A leading "." is the only member of the set that changes how a *segment* is
// resolved (`.` and `..` are relative references). Requiring an alphanumeric or
// "_" first closes that class without touching a trailing dot, which is a
// distinct segment (`abc.` routes to `abc.`, not to `abc`).
const CID_FIRST_CHAR = /^[A-Za-z0-9_]/;

/**
 * Validates and normalizes a conversation id for the outbound Ordo path.
 *
 * Returns the encoded id, or `null` when the value is not admissible and the
 * route must answer the documented `404 not_found` instead of forwarding.
 *
 * A rejected id and a *foreign* id both answer `404 not_found`, so the response
 * tells a prober nothing about which conversations exist (docs/miniapp-api.md
 * §7).
 */
export function encodeCid(raw: string | undefined | null): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (!CID_FIRST_CHAR.test(raw)) return null;
  if (!CID_PATTERN.test(raw)) return null;
  // Substring ".." cannot span a segment boundary in an admitted value (there
  // is no separator in the set), so this is not a traversal guard: it keeps a
  // legitimate `abc..def` — which no Ordo example produces — from being sent to
  // an endpoint that has no meaning here. Documented tradeoff: such an id would
  // get a false 404.
  if (raw.includes("..")) return null;
  // Every character above is unreserved in a path segment, so this is a no-op
  // today; it stays so a later widening of the pattern cannot leak a reserved
  // character into the path.
  return encodeURIComponent(raw);
}
