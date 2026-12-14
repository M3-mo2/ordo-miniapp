"use client";

// lib/upload.ts — the client-side document upload helper (Task 12).
//
// docs/miniapp-api.md §6: uploads are a **two-step** flow. Step 1 is
// `POST /api/conversations/{cid}/uploads` — a `multipart/form-data` body with a
// single field named **`file`** — which stores the document and answers
// `{ "filename": "<stored name>" }`. Step 2 sends that returned name as the
// `upload` value of the next `messages` call.
//
// This is a **client** module: the browser calls only the Mini App's own proxy
// route (`/api/conversations/{cid}/uploads`, Ruling F7), never Ordo directly —
// there is no CORS and the service key is server-only. It therefore must never
// import `lib/ordo.ts` or `lib/session.ts` (Ruling F5).
//
// Error shape: a failed upload throws `UploadError`, a small client-local error
// carrying the §3 `{ code }` and the HTTP status. It is deliberately *not* the
// server-side `OrdoError` from `lib/types.ts`: that type describes an *Ordo*
// call, while these calls always go through the Mini App route, and the upload
// failures the composer must special-case (`unsupported_file_type`,
// `file_too_large`) are ordinary `code` strings. Keeping a distinct type makes
// the client boundary explicit and avoids implying the browser ever reached
// Ordo.

/** The single multipart field name the uploads route expects (§4/§6). */
const UPLOAD_FIELD = "file";

/** Fallback code for a failure that never produced a `{ code }` envelope. */
const GENERIC_ERROR = "error";

/**
 * The 20 MB document cap (docs §3 `file_too_large` / §6). This mirrors
 * `MAX_UPLOAD_BYTES` in `lib/route-helpers.ts`, which is server-only; the
 * client needs its own importable copy so it can refuse the file before
 * spending a slow-link upload on a request the server will reject.
 */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** Human-readable size for the local `file_too_large` refusal. */
export function uploadSizeMessage(size: number): string {
  const mb = (size / (1024 * 1024)).toFixed(1);
  return `That file is ${mb} MB — the limit is 20 MB.`;
}

/**
 * A failed `uploadDocument` call. `code` is the §3 machine-readable code
 * (`unsupported_file_type`, `file_too_large`, `no_file`, `no_balance`, …) or the
 * generic `"error"` when the failure had no envelope (network down).
 */
export class UploadError extends Error {
  readonly code: string;
  readonly status: number;
  /** The 429 `Retry-After` in seconds, when the refusal named a wait. */
  readonly retryAfterSeconds?: number;

  constructor(
    code: string,
    status: number,
    message?: string,
    retryAfterSeconds?: number,
  ) {
    super(message ?? `Upload failed: ${code} (HTTP ${status})`);
    this.name = "UploadError";
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function readRetryAfter(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (raw === null) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
}

/** Reads the §3 `{ code }` envelope, falling back to the generic code. */
async function readErrorCode(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { code?: unknown };
    if (typeof body?.code === "string") return body.code;
  } catch {
    // No JSON envelope — keep the generic code.
  }
  return GENERIC_ERROR;
}

/**
 * Stores a document in the conversation's workspace and returns its stored
 * filename (docs/miniapp-api.md §6).
 *
 * The caller must use the returned name — the route may rename to avoid
 * collisions (`notes.txt` → `notes-1.txt`), and the `messages` route rejects any
 * name that does not exist in the workspace (`400 bad_upload`).
 *
 * No `Content-Type` header is set: `fetch` derives the multipart boundary from
 * the `FormData` body, and pinning the header would corrupt the request.
 */
export async function uploadDocument(
  cid: string,
  file: File,
): Promise<{ filename: string }> {
  // Refuse an oversize file before creating the request: the server would
  // answer 413, but only after every byte crossed the wire. The 413 path stays
  // below as the fallback for a server-side cap change.
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new UploadError(
      "file_too_large",
      413,
      uploadSizeMessage(file.size),
    );
  }

  const form = new FormData();
  form.append(UPLOAD_FIELD, file);

  let res: Response;
  try {
    res = await fetch(`/api/conversations/${cid}/uploads`, {
      method: "POST",
      body: form,
      credentials: "include",
    });
  } catch {
    // A network failure has no envelope; the composer still needs a code.
    throw new UploadError(GENERIC_ERROR, 0);
  }

  if (!res.ok) {
    throw new UploadError(
      await readErrorCode(res),
      res.status,
      undefined,
      readRetryAfter(res),
    );
  }

  const data = (await res.json().catch(() => undefined)) as
    | { filename?: unknown }
    | undefined;
  if (typeof data?.filename !== "string" || data.filename.length === 0) {
    // A 2xx without a usable filename is a backend defect; never send an empty
    // `upload` name onward (the messages route would answer `bad_upload`).
    throw new UploadError(GENERIC_ERROR, res.status);
  }

  return { filename: data.filename };
}
