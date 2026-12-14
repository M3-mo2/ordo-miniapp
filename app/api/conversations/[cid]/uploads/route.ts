// POST /api/conversations/[cid]/uploads — the multipart pipe-through (Ruling F7).
//
// docs/miniapp-api.md §6: the browser cannot call Ordo's uploads route directly
// (no CORS, and the service key is server-only). This route reads the session
// cookie, parses the incoming `multipart/form-data` (field `file`), and forwards
// it to Ordo `POST /api/conversations/{cid}/uploads` with the service key.
//
// The guard → session → id → media type → capped body order is the pipeline's
// (`withRoute`), including the answer to "a chunked body declares no length":
// the form is parsed *through* the cap, never buffered by `req.formData()` and
// checked afterwards. Admission (2 uploads per identity, 8 process-wide) is the
// pipeline's too, so an unauthenticated caller cannot buy a buffered 20 MB body
// with a made-up cookie (findings 1 and 2).
//
// **What is forwarded is not the bytes that arrived.** The raw part headers are
// read by `lib/multipart.ts` first, because `FormData` cannot see a second
// filename parameter (`filename="../../etc/passwd"; filename*=UTF-8''ok.txt`
// parses as `ok.txt` here and as `../../etc/passwd` in python-multipart). Every
// file part must carry exactly one filename parameter, its name must pass the
// shared name rule, and the form is then rebuilt from the parsed parts so Ordo
// never receives a byte this route did not verify.

import { NextResponse } from "next/server";
import { OrdoError } from "@/lib/types";
import { ordoFetch } from "@/lib/ordo";
import { normalizeSafeName } from "@/lib/filename";
import { inspectMultipartFilenames } from "@/lib/multipart";
import {
  badUpload,
  errorBody,
  fileTooLarge,
  MAX_MULTIPART_SLACK_BYTES,
  MAX_UPLOAD_BYTES,
  NO_STORE,
  uploadedBytes,
} from "@/lib/route-helpers";
import { withRoute } from "@/lib/route-pipeline";

/**
 * Rebuilds the multipart form with the canonical (NFC) name of every file part.
 *
 * `new File([value], …)` references the parsed part's blob rather than copying
 * it, and `fetch` serialises the form as a stream, so this does not hold a
 * second 20 MB copy. Returns `null` if a parsed name is not safe — which is a
 * body the raw-header check should already have refused, kept as a second line
 * because the two parsers are allowed to disagree.
 */
function canonicalForm(form: FormData): FormData | null {
  const out = new FormData();
  for (const [field, value] of form.entries()) {
    if (typeof value === "string") {
      out.append(field, value);
      continue;
    }
    const name = normalizeSafeName(value.name);
    if (name === null) return null;
    out.append(field, new File([value], name, { type: value.type }));
  }
  return out;
}

export const POST = withRoute(
  {
    cid: true,
    body: { kind: "multipart", limit: MAX_UPLOAD_BYTES + MAX_MULTIPART_SLACK_BYTES },
    limit: "upload",
  },
  async ({ session, cid, body }) => {
    const { form, bytes, contentType } = body;
    // A body that is not valid multipart cannot be forwarded; an empty form is
    // sent instead so Ordo answers its documented `400 no_file` rather than this
    // route inventing a different failure.
    if (uploadedBytes(form) > MAX_UPLOAD_BYTES) {
      // Nothing is forwarded: Ordo would only repeat this answer after we had
      // already paid for the upload twice.
      return fileTooLarge();
    }

    // S-7 / finding 1: every file part's *raw* name is inspected, and only a
    // body whose names all validate is forwarded. A second filename parameter,
    // or a raw name that differs from the parsed one, is refused — never
    // "fixed".
    if (bytes !== null && contentType !== null) {
      const inspection = inspectMultipartFilenames(bytes, contentType);
      if (!inspection.ok) return badUpload();

      const parsedFiles = [...form.entries()].filter(
        (entry): entry is [string, File] => typeof entry[1] !== "string",
      );
      // The two parsers must agree on how many file parts there are; a
      // disagreement means one of them is reading a body this route did not.
      if (parsedFiles.length !== inspection.names.length) return badUpload();
      for (let i = 0; i < parsedFiles.length; i += 1) {
        const [field, value] = parsedFiles[i] as [string, File];
        const canonical = normalizeSafeName(value.name);
        if (field !== "file" || canonical === null) return badUpload();
        if (canonical !== inspection.names[i]) return badUpload();
      }
    } else if ([...form.entries()].some(([, value]) => typeof value !== "string")) {
      // No raw bytes to verify, yet the form produced a file part: not a body
      // this route can vouch for.
      return badUpload();
    }

    const forwarded = canonicalForm(form);
    if (forwarded === null) return badUpload();

    let data: unknown;
    try {
      data = await ordoFetch(`/api/conversations/${cid}/uploads`, {
        method: "POST",
        session,
        // The form, not the original `raw` blob: fetch sets a fresh boundary
        // and serialises the names this route verified.
        init: { body: forwarded },
      });
    } catch (error) {
      if (error instanceof OrdoError) {
        // S-10: re-emit the §3 envelope, not Ordo's body verbatim.
        return NextResponse.json(errorBody(error), {
          status: error.status,
          headers: NO_STORE,
        });
      }
      console.error(
        `POST /api/conversations/${cid}/uploads: Ordo proxy call failed`,
        error,
      );
      return NextResponse.json(
        { code: "error" },
        { status: 502, headers: NO_STORE },
      );
    }

    return NextResponse.json(data ?? null, {
      status: 200,
      headers: NO_STORE,
    });
  },
);
