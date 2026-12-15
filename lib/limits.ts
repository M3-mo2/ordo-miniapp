// The numeric limits both sides of the app share.
//
// This module has no `"use client"` directive and imports nothing server-only,
// so the browser (the composer's pre-upload refusal) and a route handler (the
// body caps and the multipart check) import the *same* binding. Two copies that
// drift make the client refuse a file the server accepts, or worse.

/** docs/miniapp-api.md §6: the upload size limit Ordo enforces. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** ISO-9660 + Windows: 255 bytes is the practical maximum for one path segment. */
export const MAX_UPLOAD_NAME_BYTES = 255;

/**
 * How many uploads one identity may have in flight at once
 * (docs/miniapp-api.md §3 `too_many_uploads`). The composer reads this to name
 * the cap in copy instead of restating it as a literal.
 */
export const MAX_UPLOADS_PER_IDENTITY = 2;
