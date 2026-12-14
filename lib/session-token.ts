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

/** Longest token this app will consider: real ones are well under 1 KB. */
export const MAX_SESSION_TOKEN_CHARS = 2048;

/** The characters a token segment may contain (base64url plus `.`, `~`, `+`, `/`). */
const SESSION_TOKEN_CHARS = /^[A-Za-z0-9_.~+/-]+$/;

/**
 * True when `token` could be an Ordo session token: 2 or 3 non-empty
 * dot-separated segments. docs/miniapp-api.md §2 documents
 * `"<payload>.<signature>"`; the deployed Ordo mints `T<uid>.<exp>.<mac>`.
 */
export function isWellFormedSessionToken(token: string): boolean {
  if (token.length === 0 || token.length > MAX_SESSION_TOKEN_CHARS) return false;
  if (!SESSION_TOKEN_CHARS.test(token)) return false;
  const segments = token.split(".");
  return (
    segments.length >= 2 &&
    segments.length <= 3 &&
    segments.every((segment) => segment.length > 0)
  );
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
