// One rule for every user-supplied filename this app hands to Ordo or puts in a
// URL.
//
// Two call sites used to spell it out separately — `isSafeUploadName` in
// `lib/route-helpers.ts` (the multipart part and the `{ upload }` turn field)
// and `isSafeDownloadFilename` in `lib/download-token.ts` (the file routes and
// the signed-URL minter) — and both accepted names that a normalising
// filesystem does not preserve: `evil.txt.` and `evil.txt ` collapse to
// `evil.txt` on Windows/SMB and in several normalisers, so "this file is not
// that file" could be defeated. Neither checked the Unicode normal form or
// bidi controls either.
//
// The check is still a shape allow-list, not a sanitiser: a name that fails it
// is refused, never rewritten, because a silent rename makes the name the user
// sees differ from the name Ordo stores. `normalizeSafeName` returns the NFC
// canonical form of an *accepted* name; callers may use that when they
// re-serialise a body, and must refuse anything it returns `null` for.

import { MAX_UPLOAD_NAME_BYTES } from "@/lib/limits";

/** Re-exported for the callers that historically imported it from here. */
export { MAX_UPLOAD_NAME_BYTES };

const encoder = new TextEncoder();

/**
 * Bidi controls and other invisible format characters. A name carrying them
 * renders as a different name than it is stored as (`\u202E` reverses the
 * displayed tail), which is the visual half of `evil.txt.`'s trick.
 *
 * U+200E/U+200F (LRM/RLM), U+061C (ALM), U+202A–U+202E (embedding/override),
 * U+2066–U+2069 (isolates), U+FEFF (BOM).
 *
 * Exported so the display-side stripper (`lib/safe-filename.ts`) removes
 * exactly the characters this rule refuses — one character class, not two
 * drifting copies.
 */
export const BIDI_OR_FORMAT = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u;

/** One pass of percent-decoding; invalid escapes are left exactly as they are. */
function decodePercentEscapesOnce(value: string): string {
  return value.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

/** The plain-segment rule, applied to a name and to its decoded form. */
function isBareSegment(name: string): boolean {
  if (name.length === 0) return false;
  if (encoder.encode(name).length > MAX_UPLOAD_NAME_BYTES) return false;
  // `.` and `..` are directory references, and any `..` is traversal once Ordo
  // decides to normalise the path.
  if (name === "." || name.includes("..")) return false;
  if (name.includes("/") || name.includes("\\")) return false;
  // A trailing dot or space is dropped by Windows/SMB and by several
  // normalisers, so `evil.txt.` and `evil.txt ` are the same file as
  // `evil.txt` to whatever opens them next. A leading space is not a name any
  // picker produces either.
  if (name !== name.trim()) return false;
  if (name.endsWith(".")) return false;
  // An empty stem: `.env` names no file to the tools that treat a leading dot
  // as "hidden", and the stem before the extension is what identifies it.
  if ((name.split(".")[0] ?? "") === "") return false;
  if (BIDI_OR_FORMAT.test(name)) return false;
  for (const character of name) {
    const code = character.codePointAt(0) ?? 0;
    // C0 controls (including NUL) and DEL truncate or corrupt a path in every
    // C-based API Ordo might use to open the file.
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/**
 * The NFC canonical form of `raw` when it is safe as a single path segment;
 * `null` when it must be refused.
 *
 * Normalisation comes first, because macOS sends NFD (`e` + U+0301) and two
 * names that render identically must not be two different names downstream.
 * The decoded form is checked too: `%2e%2e%2fetc%2fpasswd` contains no `.` and
 * no `/` for the literal rule to see, but it is a traversal the moment anything
 * decodes it. One pass is enough — `%252e` decodes to `%2e`, which is inert here
 * and inert to a decoder that also runs once.
 */
export function normalizeSafeName(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.normalize("NFC");
  if (!isBareSegment(name)) return null;
  if (!isBareSegment(decodePercentEscapesOnce(name))) return null;
  return name;
}

/** True when `name` is safe to hand downstream as a single path segment. */
export function isSafeUploadName(name: string): boolean {
  return normalizeSafeName(name) !== null;
}
