// The shape of an Ordo session token — the one rule `lib/session.ts` (which
// owns the cookie) and `lib/ordo.ts` (which builds the bearer header) share.
//
// It lives in its own module because `lib/ordo.ts` may not import
// `lib/session.ts`: the lint boundary in `eslint.config.mjs` keeps a
// secret-holding module from being reached through a re-export. This module
// holds no secret and no framework import, so both sides can use it.
//
// Neither check authenticates: the signature is Ordo's decision. They are
// transport checks, so a value that is empty, junk, over-long, or contains a
// byte a header cannot hold never becomes an upstream `Authorization` value
// (security findings 5 and 6).
//
// ## The grammar
//
// A token is 2 to 4 dot-separated segments of the RFC 7235 `token68` alphabet
// (`A-Z a-z 0-9 - . _ ~ + /`), optionally ending in `=` padding:
//
//   token   = segment *( "." segment )            ; 2..4 segments
//   segment = 1*( ALPHA / DIGIT / "-" / "_" / "~" / "+" / "/" ) *"="
//
// i.e. `T<uid>.<exp>.<mac>`, `eyJ…`/`…` (two segments), a padded base64 MAC
// (`abc+/def==`) and an upstream that adds a fourth segment all parse; `=`
// only at the end of a segment, never in the middle; every segment non-empty;
// at most `MAX_SESSION_TOKEN_CHARS` characters in total.
//
// The grammar is deliberately the *mint's* grammar, not a narrower guess. This
// check used to reject `=` and a fourth segment, so a legitimate upstream change
// would have answered `401 invalid_session` to every request while
// `POST /api/session` kept storing the same token — a re-exchange loop with no
// working exit (review F3). It stays a transport guard: anything outside this
// alphabet cannot be a cookie value or a header value either.

/** Longest token this app will consider: real ones are well under 1 KB. */
export const MAX_SESSION_TOKEN_CHARS = 2048;

/** One token segment: the token68 alphabet, with optional trailing padding. */
const SEGMENT = /^[A-Za-z0-9\-._~+/]+=*$/;

/**
 * True when `token` could be an Ordo session token: 2–4 non-empty
 * dot-separated segments over the token68 alphabet (see "The grammar" above).
 * docs/miniapp-api.md §2 documents `"<payload>.<signature>"`; the deployed
 * Ordo mints `T<uid>.<exp>.<mac>`.
 */
export function isWellFormedSessionToken(token: string): boolean {
  if (token.length === 0 || token.length > MAX_SESSION_TOKEN_CHARS) return false;
  const segments = token.split(".");
  if (segments.length < 2 || segments.length > 4) return false;
  return segments.every((segment) => SEGMENT.test(segment));
}

/**
 * True when `token` can be placed in an `Authorization` header at all: bounded,
 * non-empty, printable ASCII with no whitespace or control byte.
 *
 * `fetch` throws a `TypeError` on a header value containing NUL, CR or LF — a
 * cookie carrying `%00` used to turn a client error into `502` plus a stack log
 * (finding 6). Routes use the stricter `isWellFormedSessionToken`; this is the
 * narrower guard the Ordo client applies before it builds the header.
 */
export function isHeaderSafeSessionToken(token: string): boolean {
  if (token.length === 0 || token.length > MAX_SESSION_TOKEN_CHARS) return false;
  return /^[\x21-\x7e]+$/.test(token);
}
