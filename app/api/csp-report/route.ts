// POST /api/csp-report — the sink for the Report-Only policy in next.config.ts.
//
// Why this route exists: a `Content-Security-Policy-Report-Only` header with no
// `report-uri`/`report-to` destination is inert in both directions — it blocks
// nothing (by design) and reports nothing (for lack of a place to send it). That
// left the promotion decision ("does this policy break Telegram Web?") resting
// on someone opening devtools inside a webview. This endpoint is that missing
// place, so promotion can be read off real traffic instead of guessed.
//
// Deliberate properties, each of which is a way this endpoint could have been a
// liability:
//
//   - **No session, no Ordo.** A violation report is not a user action and the
//     browser that sends one may never be authenticated (a boot failure is
//     exactly when a CSP violation is most interesting). Cookie is never read.
//   - **Nothing it receives is trusted.** The blocked URL is chosen by whatever
//     document triggered the violation, so `lib/csp.ts` allow-lists the fields
//     and reduces every URL to origin + path before it can reach a log line.
//   - **Bounded.** Declared `Content-Length` is refused above 16 KB before the
//     body is touched, the decoded length is checked again in the same unit
//     (UTF-8 bytes), one request can contribute at most 20 lines, and the log
//     output of one request is capped at 2 KB. The container this runs in has a
//     1 GiB cap and no body limit in Next at all (S-4), which is how a
//     "harmless" log endpoint becomes the outage — and because nothing here is
//     rate-limited per client, the output cap is what bounds disk rather than
//     memory (a 16 KB body used to write ~16 KB of log, ~13 GB/day at 10 req/s).
//   - **Never an error the browser cares about.** Malformed or unrecognised
//     bodies answer 204 like a good one: a reporter that is refused may retry,
//     and a retry loop driven by our own error is worse than a dropped report.
//   - **Not a cross-site log sink.** `Sec-Fetch-Site`, when the browser sends
//     it, must say this request came from our own document. A third-party page
//     could otherwise post here freely and flood the log; the header is the
//     only statement we can refuse on without breaking any real reporter.
//
// Residual, stated plainly: an attacker who POSTs directly from a script that
// omits `Sec-Fetch-Site` can still write bounded, redacted, prefixed lines, and
// the lines are now shaped so they cannot be mistaken for several. There is no
// rate-limit store in this deployment (one Railway replica, no Redis), so the
// cap is per request, not per client: 2 KB of log per request, 10 req/s ≈
// 17 MB/day. That is acceptable for a log line; it would not be for anything
// that changes state.

import { NextResponse, type NextRequest } from "next/server";
import {
  MAX_CSP_REPORT_BYTES,
  MAX_LOG_BYTES_PER_REQUEST,
  formatViolation,
  parseCspReports,
} from "@/lib/csp";
import { mediaType } from "@/lib/route-helpers";

/** The two wire formats a CSP reporter can send (see lib/csp.ts). */
const REPORT_MEDIA_TYPES = new Set([
  "application/csp-report",
  "application/reports+json",
]);

const NO_STORE = { "Cache-Control": "no-store" } as const;

/** UTF-8 byte length: `raw.length` counts UTF-16 units, which is 4x off. */
const encoder = new TextEncoder();
function byteLength(value: string): number {
  return encoder.encode(value).length;
}

/** A refused report still must not be cached, and must not be retried by hope. */
function empty(status: number): NextResponse {
  return new NextResponse(null, { status, headers: NO_STORE });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  // Our own document, or a non-browser caller that does not say. A cross-site
  // initiator has no business writing here.
  const site = req.headers.get("sec-fetch-site")?.trim().toLowerCase() ?? null;
  if (site !== null && site !== "same-origin" && site !== "none") {
    return empty(403);
  }

  const type = mediaType(req);
  if (type === null || !REPORT_MEDIA_TYPES.has(type)) return empty(415);

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_CSP_REPORT_BYTES) {
    return empty(413);
  }

  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return empty(204);
  }
  // Chunked requests declare nothing, and the declared length is a hint, so the
  // decoded body is measured again — in bytes, the same unit as Content-Length.
  if (byteLength(raw) > MAX_CSP_REPORT_BYTES) return empty(413);

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return empty(204);
  }

  // Output is budgeted too: the caps above bound one body, not one client, and
  // this deployment has no rate limiter. Disk is the exposure, so the cap is on
  // bytes written, not just on lines.
  let written = 0;
  for (const violation of parseCspReports(payload)) {
    const line = formatViolation(violation);
    const size = byteLength(line) + 1; // + newline
    if (written + size > MAX_LOG_BYTES_PER_REQUEST) break;
    written += size;
    console.warn(line);
  }
  return empty(204);
}
