"use client";

// lib/download.ts — the client-side download helper (docs/miniapp-api.md §8(e)).
//
// The browser calls only the Mini App's own proxy route
// (`/api/conversations/{cid}/files/{filename}`), never Ordo directly — there is
// no CORS and the service key is server-only, so this is a **client** module
// and must never import `lib/ordo.ts` / `lib/session.ts` (Ruling F5).
//
// Saving must go through Telegram's **native** `WebApp.downloadFile` (Bot API
// 8.0+): a Blob + `<a download>` is silently ignored inside the Telegram
// webview — that is why "download" appeared to do nothing. Crucially, Telegram
// fetches the URL **itself, without cookies**, so a plain cookie-gated URL
// answers `401` and the panel shows "Failed. Retry". The client therefore asks
// the `.../link` route (authenticated by the cookie) to mint a short-lived,
// signed `https:` URL that carries the session, and hands that to
// `downloadFile`. A plain browser tab (no `WebApp`) keeps the Blob save.
//
// The cookie-gated GET route is still fetched first so a failure can be handled
// cleanly: Ordo answers `404 not_found` for a bad/foreign name, and the UI says
// "file no longer available" instead of handing Telegram a URL that fails
// inside its own prompt.

/**
 * The Bot API 8.0+ native downloader. Declared locally so the download feature
 * does not have to widen the shared `TelegramWebApp` ambient type; the SDK may
 * not expose `downloadFile` on older clients, so it stays optional here too.
 */
type NativeDownloadFile = (
  params: { url: string; file_name?: string },
  callback?: (accepted: boolean) => void,
) => void;

/** A failed download, carrying the §3 `{ code }` (or `"error"` when none). */
export class DownloadError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number) {
    super(`Download failed: ${code} (HTTP ${status})`);
    this.name = "DownloadError";
    this.code = code;
    this.status = status;
  }
}

/** Reads the §3 `{ code }` envelope, falling back to the generic code. */
async function readErrorCode(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { code?: unknown };
    if (typeof body?.code === "string") return body.code;
  } catch {
    // No JSON envelope — keep the generic code.
  }
  return "error";
}

/** The Mini App proxy path for one produced file. */
export function attachmentUrl(cid: string, filename: string): string {
  return `/api/conversations/${encodeURIComponent(cid)}/files/${encodeURIComponent(filename)}`;
}

/** The Mini App path that mints a signed, native-download URL. */
export function attachmentLinkUrl(cid: string, filename: string): string {
  return `${attachmentUrl(cid, filename)}/link`;
}

/**
 * Mints a signed URL for Telegram's native downloader. The route authenticates
 * with the session cookie and returns a relative path; it is resolved here
 * against the webview's own origin (the public HTTPS origin behind a tunnel).
 * Telegram rejects anything but `https:`.
 */
async function mintNativeDownloadUrl(
  cid: string,
  filename: string,
): Promise<string> {
  let res: Response;
  try {
    res = await fetch(attachmentLinkUrl(cid, filename), {
      method: "POST",
      credentials: "include",
    });
  } catch {
    throw new DownloadError("error", 0);
  }
  if (!res.ok) {
    throw new DownloadError(await readErrorCode(res), res.status);
  }
  const body = (await res.json()) as { url?: unknown };
  const raw = typeof body?.url === "string" ? body.url : "";
  // Resolve against our own origin: in production that is the public HTTPS
  // origin (Telegram requires `https:`); locally it stays http and the native
  // path simply isn't reachable without a real Telegram client.
  const url = raw ? new URL(raw, window.location.href).href : "";
  if (!url) {
    throw new DownloadError("error", res.status);
  }
  return url;
}

/** Saves a fetched blob under `filename` via a transient anchor. */
function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = "noopener";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // Revoke on the next tick so the click has started the save.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

/**
 * Downloads one file the agent produced, through the Mini App proxy route.
 *
 * Inside Telegram this mints a signed URL and uses the native `downloadFile`
 * prompt; a plain browser tab saves the fetched Blob. Throws `DownloadError` on
 * any failure (with Ordo's `code`, e.g. `not_found`).
 */
export async function downloadAttachment(
  cid: string,
  filename: string,
): Promise<void> {
  const downloadFile = (
    window.Telegram?.WebApp as
      | { downloadFile?: NativeDownloadFile }
      | undefined
  )?.downloadFile;

  // Native path: probe with the cookie first so `not_found`/auth surface as a
  // soft note, then hand Telegram a cookie-less signed URL it can actually
  // fetch (the probe bytes are discarded).
  if (typeof downloadFile === "function") {
    let probe: Response;
    try {
      probe = await fetch(attachmentUrl(cid, filename), {
        credentials: "include",
      });
    } catch {
      throw new DownloadError("error", 0);
    }
    if (!probe.ok) {
      throw new DownloadError(await readErrorCode(probe), probe.status);
    }
    // The probe only confirms auth + existence; don't keep the body, since
    // Telegram will fetch the bytes from the signed URL itself.
    try {
      await probe.body?.cancel();
    } catch {
      // Cancelling a drained body is harmless.
    }

    const url = await mintNativeDownloadUrl(cid, filename);
    await new Promise<void>((resolve) =>
      downloadFile({ url, file_name: filename }, () => resolve()),
    );
    return;
  }

  // Browser tab: fetch the bytes with the session cookie and save them.
  let res: Response;
  try {
    res = await fetch(attachmentUrl(cid, filename), { credentials: "include" });
  } catch {
    throw new DownloadError("error", 0);
  }
  if (!res.ok) {
    throw new DownloadError(await readErrorCode(res), res.status);
  }
  saveBlob(await res.blob(), filename);
}
