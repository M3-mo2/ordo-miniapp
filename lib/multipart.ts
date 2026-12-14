// The one place a multipart upload's *raw* filenames are read.
//
// Why not trust `FormData` (security finding 1): Node's (undici) parser prefers
// the RFC 5987 `filename*` parameter, while python-multipart — what the Ordo
// backend uses — ignores it and takes `filename`. A body carrying
//   Content-Disposition: form-data; name="file"; filename="../../etc/passwd"; filename*=UTF-8''ok.txt
// therefore validated as `ok.txt` here, and Ordo stored it as
// `../../etc/passwd`. `formData()` cannot tell us that both parameters were
// present, because by then one has won.
//
// So the body's own header block is parsed before anything is forwarded. The
// rules are deliberately fail-closed: a file part must carry exactly one
// filename parameter; a second one (or `filename` plus `filename*`, even if
// they agree) is a body two parsers can disagree about and is refused. Every
// name that survives is NFC-normalised and checked by `normalizeSafeName`.
//
// This module does not keep the body: it reads the header block of each part
// and returns the canonical names in part order. The route re-serialises the
// body from the parsed form with those names, so Ordo never sees the original
// bytes.

import { normalizeSafeName } from "@/lib/filename";

/** A part as far as this module cares: its name parameter and its filenames. */
type Part = {
  /** The `name` parameter, or `null` when the part has none. */
  field: string | null;
  /** The `filename*`/`filename` values found, in the order they appeared. */
  filenames: string[];
};

export type MultipartInspection =
  | { ok: true; names: string[] }
  | { ok: false };

/** The boundary parameter of a `multipart/form-data` content type. */
function boundaryOf(contentType: string): string | null {
  const match = /boundary=(?:"([^"]{1,200})"|([^;]{1,200}))/i.exec(contentType);
  const value = (match?.[1] ?? match?.[2] ?? "").trim();
  return value.length > 0 ? value : null;
}

/**
 * Splits a header value on `;`, respecting quoted strings, so a filename that
 * contains `;` (legal inside quotes) is not cut in half.
 */
function splitParameters(value: string): string[] {
  const pieces: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? "";
    if (quoted) {
      current += ch;
      if (ch === "\\") {
        const escaped = value[i + 1];
        if (escaped !== undefined) {
          current += escaped;
          i += 1;
        }
      } else if (ch === '"') {
        quoted = false;
      }
    } else if (ch === '"') {
      quoted = true;
      current += ch;
    } else if (ch === ";") {
      pieces.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  pieces.push(current);
  return pieces;
}

/** A quoted-string value without its quotes and escapes, or `null`. */
function unquote(value: string): string | null {
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) return null;
    return value.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  // An unquoted value may not contain whitespace or a quote; anything else is a
  // malformed parameter, and this module refuses what it cannot read.
  if (/[\s"]/.test(value)) return null;
  return value;
}

/**
 * RFC 5987 `ext-value`: `charset'language'percent-encoded`. Only UTF-8 and the
 * two single-byte charsets are accepted; an unknown charset is refused rather
 * than guessed at.
 */
function decodeExtendedValue(value: string): string | null {
  const first = value.indexOf("'");
  const second = first === -1 ? -1 : value.indexOf("'", first + 1);
  if (first === -1 || second === -1) return null;
  const charset = value.slice(0, first).trim().toLowerCase();
  if (charset !== "utf-8" && charset !== "iso-8859-1" && charset !== "us-ascii") {
    return null;
  }
  const encoded = value.slice(second + 1);
  try {
    const bytes: number[] = [];
    for (let i = 0; i < encoded.length; i += 1) {
      const ch = encoded[i] ?? "";
      if (ch === "%") {
        const hex = encoded.slice(i + 1, i + 3);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
      } else {
        bytes.push(ch.codePointAt(0) ?? 0);
      }
    }
    if (charset === "utf-8") {
      return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
    }
    return String.fromCharCode(...bytes);
  } catch {
    return null;
  }
}

/** One part's interesting header values, or `null` when it is malformed. */
function parsePart(headerBlock: string): Part | null {
  // Unfold continuation lines before splitting into fields (RFC 5322 §2.2.3).
  const unfolded = headerBlock.replace(/\r\n[ \t]+/g, " ");
  let field: string | null = null;
  const filenames: string[] = [];

  for (const line of unfolded.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const header = line.slice(0, colon).trim().toLowerCase();
    if (header !== "content-disposition") continue;
    const value = line.slice(colon + 1);
    const [type = "", ...params] = splitParameters(value);
    if (type.trim().toLowerCase() !== "form-data") return null;

    for (const param of params) {
      const eq = param.indexOf("=");
      if (eq === -1) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      const raw = unquote(param.slice(eq + 1).trim());
      if (raw === null) return null;
      if (key === "name") {
        if (field !== null) return null; // duplicate name parameter
        field = raw;
      } else if (key === "filename" || key === "filename*") {
        const decoded = key === "filename*" ? decodeExtendedValue(raw) : raw;
        if (decoded === null) return null;
        filenames.push(decoded);
      }
    }
  }

  return { field, filenames };
}

/**
 * Reads every file part's raw filename from a multipart body and returns their
 * canonical (NFC) names. `ok: false` means the body must not be forwarded:
 * it is malformed, a part is ambiguous (two filename parameters), or a name is
 * not a safe single segment.
 *
 * No body part is forwarded as-is after this: the caller rebuilds the form from
 * the parsed parts, so the bytes Ordo sees are generated here.
 */
export function inspectMultipartFilenames(
  bytes: Uint8Array,
  contentType: string,
): MultipartInspection {
  const boundary = boundaryOf(contentType);
  if (boundary === null) return { ok: false };

  // Operate on a Buffer view of the same memory: `buf.indexOf` finds a
  // delimiter without decoding the body. Decoding the whole 20 MB body to a
  // string (the obvious implementation) allocates a second copy roughly twice
  // the size in UTF-16, which is exactly the memory this fix is trying to
  // bound.
  const buffer = Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
  const delimiter = Buffer.from(`--${boundary}`, "latin1");
  const nextDelimiter = Buffer.from(`\r\n--${boundary}`, "latin1");
  const headerTerminator = Buffer.from("\r\n\r\n", "latin1");
  const lineBreak = Buffer.from("\r\n", "latin1");
  const names: string[] = [];

  let cursor = buffer.indexOf(delimiter);
  if (cursor === -1) return { ok: false };
  // Preamble before the first delimiter is allowed (RFC 2046 §5.1.1).

  for (;;) {
    const afterDelimiter = cursor + delimiter.length;
    if (buffer.subarray(afterDelimiter, afterDelimiter + 2).equals(Buffer.from("--"))) {
      break; // closing delimiter
    }
    // The delimiter line ends with optional transport padding and CRLF.
    const lineEnd = buffer.indexOf(lineBreak, afterDelimiter);
    if (lineEnd === -1) return { ok: false };

    const partStart = lineEnd + 2;
    const headerEnd = buffer.indexOf(headerTerminator, partStart);
    if (headerEnd === -1) return { ok: false };
    const partEnd = buffer.indexOf(nextDelimiter, partStart);
    if (partEnd === -1) return { ok: false };

    // Headers are ASCII plus possibly UTF-8 in a quoted filename.
    const headerBlock = buffer.toString("utf8", partStart, headerEnd);
    const parsed = parsePart(headerBlock);
    if (parsed === null) return { ok: false };
    if (parsed.filenames.length > 0) {
      // Exactly one filename parameter: two is the parser-disagreement case.
      if (parsed.filenames.length !== 1) return { ok: false };
      if (parsed.field !== "file") return { ok: false };
      const canonical = normalizeSafeName(parsed.filenames[0] ?? "");
      if (canonical === null) return { ok: false };
      names.push(canonical);
    }

    cursor = partEnd + 2; // skip CRLF, land on the delimiter
  }

  return { ok: true, names };
}
