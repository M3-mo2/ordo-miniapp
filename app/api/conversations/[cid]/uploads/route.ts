// POST /api/conversations/[cid]/uploads — the multipart pipe-through (Ruling F7).
//
// docs/miniapp-api.md §6: the browser cannot call Ordo's uploads route directly
// (no CORS, and the service key is server-only). This route reads the session
// cookie, parses the incoming `multipart/form-data` (field `file`), and forwards
// it to Ordo `POST /api/conversations/{cid}/uploads` server-to-server via
// `ordoFetch`'s `init` passthrough.
//
// The `Content-Type` header is deliberately **not** set: `fetch` derives the
// multipart boundary from the `FormData` body, and pinning the header would
// corrupt the request (Ruling F7).
//
// Errors are the §3 `{ code }` envelope:
//   - a missing cookie → 401 `{ code: "bad_session" }` **without** calling Ordo,
//   - a malformed id → 404 `{ code: "not_found" }` **without** calling Ordo,
//   - an `OrdoError` (unsupported_file_type 400, file_too_large 413,
//     no_file 400, not_subscribed/no_balance 403, not_found 404, …) → Ordo's
//     status + body verbatim,
//   - any non-Ordo failure (network, missing env) → 502 `{ code: "error" }`.
//
// Order is session → id, matching the other `{cid}` routes.
//
// Next 16 dynamic params: the second handler arg is `{ params: Promise<...> }`
// and must be awaited (matches the other [cid] routes).

import { NextResponse, type NextRequest } from "next/server";
import { OrdoError } from "@/lib/types";
import { ordoFetch } from "@/lib/ordo";
import { readSession } from "@/lib/session";
import {
  badSession,
  badUpload,
  errorBody,
  fileTooLarge,
  isSafeUploadName,
  MAX_MULTIPART_SLACK_BYTES,
  MAX_UPLOAD_BYTES,
  rejectCrossSite,
  rejectNonMultipartBody,
  readFormDataCapped,
  uploadedBytes,
} from "@/lib/route-helpers";
import { encodeCid } from "@/lib/cid";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ cid: string }> },
): Promise<Response> {
  const denied = rejectCrossSite(req);
  if (denied !== null) return denied;

  const session = readSession(req);
  if (session === null) {
    return badSession();
  }

  const { cid } = await params;
  const safeCid = encodeCid(cid);
  if (safeCid === null) {
    return NextResponse.json({ code: "not_found" }, { status: 404 });
  }

  // S-3(b): only a multipart body has a `file` part to forward. Anything else
  // used to reach `formData()`, throw, and be forwarded as an empty form; it is
  // refused at the header instead, so a JSON or text body costs us no parse.
  const wrongType = rejectNonMultipartBody(req);
  if (wrongType !== null) return wrongType;

  // S-4: refuse on the declared length before anything is buffered, and read
  // the stream through the same cap — a chunked request declares no length, and
  // a client can lie about one. `req.formData()` alone would buffer an
  // unbounded body before the handler could stop it.
  const parsedForm = await readFormDataCapped(
    req,
    MAX_UPLOAD_BYTES + MAX_MULTIPART_SLACK_BYTES,
  );
  if (!parsedForm.ok) return parsedForm.response;

  // A body that is not valid multipart cannot be forwarded; an empty form is
  // sent instead so Ordo answers its documented `400 no_file` rather than this
  // route inventing a different failure.
  const form = parsedForm.form;

  if (uploadedBytes(form) > MAX_UPLOAD_BYTES) {
    // Nothing is forwarded: Ordo would only repeat this answer after we had
    // already paid for the upload twice.
    return fileTooLarge();
  }

  // S-7: every file part's name is forwarded to Ordo with the service key, so
  // every one of them is checked — not just the part named `file`. A body can
  // carry further file parts, and they used to travel unchanged: `file2;
  // filename="../../etc/passwd"` reached Ordo even when `file` itself was clean.
  //
  // An unsafe name is rejected, never renamed: a silent rename would make the
  // name the user sees differ from the name Ordo stores. A second upload part is
  // refused rather than dropped — the client sends exactly one `file`, so an
  // extra one is a body we cannot vouch for, and dropping it silently would hide
  // that from whoever has to debug the upload.
  //
  // Refusing keeps the body forwarded unchanged (`init: { body: form }`), so the
  // invariant is simple: what reaches Ordo is exactly what a client sent, and it
  // carries no file part this route did not look at.
  let uploadParts = 0;
  for (const [name, value] of form.entries()) {
    if (typeof value === "string") continue;
    if (!isSafeUploadName(value.name)) return badUpload();
    uploadParts += 1;
    if (name !== "file" || uploadParts > 1) return badUpload();
  }

  let data: unknown;
  try {
    data = await ordoFetch(`/api/conversations/${safeCid}/uploads`, {
      method: "POST",
      session,
      init: { body: form },
    });
  } catch (error) {
    if (error instanceof OrdoError) {
      // S-10: re-emit the §3 envelope, not Ordo's body verbatim.
      return NextResponse.json(errorBody(error), {
        status: error.status,
      });
    }
    console.error(
      `POST /api/conversations/${safeCid}/uploads: Ordo proxy call failed`,
      error,
    );
    return NextResponse.json({ code: "error" }, { status: 502 });
  }

  return NextResponse.json(data ?? null, { status: 200 });
}
