// lib/download-token.ts — short-lived, signed URLs for the native download.
//
// Telegram's `WebApp.downloadFile` shows a native panel, and the **client
// fetches the URL itself** — cookie-less, from Telegram's own network stack.
// Our file route is gated on the `ordo_session` httpOnly cookie, so that fetch
// answered `401 bad_session` ("Failed. Retry") even though the same URL works
// when opened in a browser. Telegram's script also rejects anything but an
// `https:` URL, so a `blob:`/`data:` URL is not an option.
//
// The fix is a **bearer-in-the-query** URL: the signed token is minted by an
// authenticated route, travels in `?t=`, and carries (encrypted) the Ordo
// session token, so the cookie-less fetch still authenticates against Ordo. It
// is scoped to one conversation+file and expires shortly, so a leaked URL is
// low-value and brief.
//
// This module is **server-only**: it reads a secret and must only ever be
// imported by route handlers (AGENTS.md, Ruling F5). The primitive is
// AES-256-GCM with the key derived from `ORDO_API_KEY` — no second secret to
// configure, no new dependency.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { NextRequest } from "next/server";
import { normalizeSafeName } from "@/lib/filename";

/** How long a minted download URL stays valid. */
const TOKEN_TTL_SECONDS = 300;

/** Query parameter the signed token travels in. */
export const DOWNLOAD_TOKEN_PARAM = "t";

function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * The one shape a download filename may have, on **both** the cookie and token
 * paths: a single bare segment, equal to its own decoded form, with no
 * separator, traversal marker or control character. The token seals a filename,
 * so a token minted for a crafted name must still be refused by the route.
 */
export function isSafeDownloadFilename(
  raw: string | undefined,
): raw is string {
  if (typeof raw !== "string" || raw.length === 0) return false;
  // One rule with the upload path (`lib/filename.ts`): NFC, no trailing dot or
  // space, no bidi controls, no separators, no control bytes, bounded length.
  // A download name that could not have been uploaded is not served either.
  if (normalizeSafeName(raw) === null) return false;
  return decodeOnce(raw) === raw;
}

/** The fields sealed into a download token. */
type DownloadTokenPayload = {
  /** Conversation the file belongs to (the route re-checks ownership via Ordo). */
  cid: string;
  /** The bare workspace filename. */
  filename: string;
  /** Ordo session token, carried so the cookie-less fetch can authenticate. */
  session: string;
  /** Expiry, epoch seconds. */
  exp: number;
};

/** AES-256 key derived from the service key (stable per environment). */
function deriveKey(): Buffer {
  const secret = process.env.ORDO_API_KEY;
  if (!secret) {
    throw new Error(
      "ORDO_API_KEY is not set. It is used to sign file-download URLs.",
    );
  }
  // A domain-separated hash keeps the derivation purpose-specific without
  // requiring a dedicated signing secret.
  return createHash("sha256")
    .update("ordo-download-token:")
    .update(secret)
    .digest();
}

/**
 * Mints a signed, expiring token that authorizes one file download.
 *
 * Format: `base64url(iv).base64url(ciphertext).base64url(tag)`.
 */
export function mintDownloadToken(
  cid: string,
  filename: string,
  session: string,
): string {
  const payload: DownloadTokenPayload = {
    cid,
    filename,
    session,
    exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
  };
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    iv.toString("base64url"),
    ciphertext.toString("base64url"),
    tag.toString("base64url"),
  ].join(".");
}

/**
 * Verifies a token and returns its payload, or `null` when it is malformed,
 * forged, or expired. The caller still compares `cid`/`filename` to the route
 * params before trusting it.
 */
export function readDownloadToken(token: string): DownloadTokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const [rawIv, rawCiphertext, rawTag] = parts;
  let plaintext: string;
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      deriveKey(),
      Buffer.from(rawIv, "base64url"),
    );
    decipher.setAuthTag(Buffer.from(rawTag, "base64url"));
    plaintext = Buffer.concat([
      decipher.update(Buffer.from(rawCiphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    // Bad base64, wrong key, or a broken auth tag: not a token we issued.
    return null;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(plaintext);
  } catch {
    return null;
  }

  const { cid, filename, session, exp } = (payload ?? {}) as Partial<
    DownloadTokenPayload
  >;
  if (
    typeof cid !== "string" ||
    typeof filename !== "string" ||
    typeof session !== "string" ||
    typeof exp !== "number"
  ) {
    return null;
  }
  if (exp <= Math.floor(Date.now() / 1000)) return null;

  return { cid, filename, session, exp };
}

/**
 * Resolves the session for a download request: the cookie when present, else
 * the session sealed in a valid `?t=` token. Returns `null` when neither
 * authenticates.
 */
export function readDownloadSession(
  req: NextRequest,
  cid: string,
  filename: string,
  cookieSession: string | null,
): string | null {
  if (cookieSession !== null) return cookieSession;

  const token = req.nextUrl.searchParams.get(DOWNLOAD_TOKEN_PARAM);
  if (!token) return null;

  const payload = readDownloadToken(token);
  if (!payload) return null;
  // The token may only authorize the exact file it was minted for.
  if (payload.cid !== cid || payload.filename !== filename) return null;

  return payload.session;
}
