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
// checked afterwards.

import { NextResponse } from "next/server";
import { OrdoError } from "@/lib/types";
import { ordoFetch } from "@/lib/ordo";
import {
  badUpload,
  errorBody,
  fileTooLarge,
  isSafeUploadName,
  MAX_MULTIPART_SLACK_BYTES,
  MAX_UPLOAD_BYTES,
  NO_STORE,
  uploadedBytes,
} from "@/lib/route-helpers";
import { withRoute } from "@/lib/route-pipeline";

export const POST = withRoute(
  {
    cid: true,
    body: { kind: "multipart", limit: MAX_UPLOAD_BYTES + MAX_MULTIPART_SLACK_BYTES },
    limit: "upload",
  },
  async ({ session, cid, body }) => {
    const { form, raw, contentType } = body;
    // A body that is not valid multipart cannot be forwarded; an empty form is
    // sent instead so Ordo answers its documented `400 no_file` rather than this
    // route inventing a different failure.
    if (uploadedBytes(form) > MAX_UPLOAD_BYTES) {
      // Nothing is forwarded: Ordo would only repeat this answer after we had
      // already paid for the upload twice.
      return fileTooLarge();
    }

    // S-7: every file part's name is forwarded to Ordo with the service key, so
    // every one of them is checked — not just the part named `file`. A body can
    // carry further file parts, and they used to travel unchanged: `file2;
    // filename="../../etc/passwd"` reached Ordo even when `file` itself was
    // clean.
    //
    // An unsafe name is rejected, never renamed: a silent rename would make the
    // name the user sees differ from the name Ordo stores. A second upload part
    // is refused rather than dropped — the client sends exactly one `file`, so
    // an extra one is a body we cannot vouch for, and dropping it silently would
    // hide that from whoever has to debug the upload.
    //
    // Refusing keeps the body forwarded unchanged, so the invariant is simple:
    // what reaches Ordo is exactly what a client sent, and it carries no file
    // part this route did not look at.
    //
    // The forwarded body is the capped `Blob` (`raw`) with the original
    // multipart boundary, not the parsed `FormData`: serialising FormData would
    // materialise a second full copy of an upload that is already up to 20 MB.
    let uploadParts = 0;
    for (const [name, value] of form.entries()) {
      if (typeof value === "string") continue;
      if (!isSafeUploadName(value.name)) return badUpload();
      uploadParts += 1;
      if (name !== "file" || uploadParts > 1) return badUpload();
    }

    let data: unknown;
    try {
      data = await ordoFetch(`/api/conversations/${cid}/uploads`, {
        method: "POST",
        session,
        init:
          raw === null || contentType === null
            ? { body: form }
            : { body: raw, headers: { "content-type": contentType } },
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
