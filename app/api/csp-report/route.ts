// POST /api/csp-report — the sink for the enforced CSP in next.config.ts.
//
// Why this route exists: a CSP header with no `report-uri`/`report-to`
// destination blocks (or reports) nothing observable. Before promotion, that
// left the decision ("does this policy break Telegram Web?") resting on a human
// opening devtools inside a webview. This endpoint keeps that channel open now
// that the policy is enforced, so regressions are read off real traffic.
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
//   - **Bounded while reading, not after.** Declared `Content-Length` is
//     refused above 16 KB before the body is touched, and the body itself is
//     read through a reader that stops the moment it passes 16 KB. `req.text()`
//     was the bug: a chunked request declares no length, so it buffered
//     whatever the client sent — review measured one unauthenticated POST at
//     256 MB pushing RSS 253 → 531 MB, and two concurrent 64 MB bodies killing
//     the process under this container's 1 GiB cap. One request can also
//     contribute at most 20 lines and 2 KB of log output; the per-client budget
//     below is keyed on the identity the edge reports, so rotating
//     `X-Forwarded-For` does not multiply it, and only a body that parses
//     spends it (findings 7 and 8).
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
// the lines are now shaped so they cannot be mistaken for several. The budget
// is in-process (one Railway replica, no Redis) and keyed on the trusted edge
// identity: a caller the edge cannot attribute shares the single app-wide
// ceiling, so rotating headers buys nothing, but a genuinely distributed caller
// still has one budget per address. At 30 accepted reports/minute that is
// ~60 KB of log per minute per client; the app-wide ceiling is 600/minute, far
// above what normal traffic produces, so one client cannot fill it alone.
// That is acceptable for a log line; it would not be for anything that changes
// state.

import { NextResponse, type NextRequest } from "next/server";
import {
  MAX_CSP_REPORT_BYTES,
  MAX_LOG_BYTES_PER_REQUEST,
  allowCspReport,
  formatViolation,
  parseCspReports,
} from "@/lib/csp";
import { mediaType } from "@/lib/route-helpers";
import { trustedClientIp } from "@/lib/request-limits";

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

/**
 * The budget is keyed on the **trusted** edge address, **not** on the first
 * `X-Forwarded-For` hop: that is a value the caller types, and rotating it used
 * to give every request a fresh bucket (finding 8). Only the header named by
 * `TRUSTED_CLIENT_IP_HEADER` is read, and only when the operator has named one;
 * with no trusted header (this deployment, whose port is public) the identity
 * is `null` and the app-wide ceiling is the whole budget, so a rotating header
 * cannot multiply the allowance at all.
 */

/** Why a read stopped: too large to accept, or broken mid-body. */
type BoundedRead = { ok: true; text: string } | { ok: false; reason: "too-large" | "unreadable" };

/**
 * Reads the body up to `max` bytes and cancels the stream past it.
 *
 * The header check above only covers what the client *declares*. Review sent a
 * chunked 256 MB body with no `Content-Length`: `await req.text()` buffered all
 * of it (RSS 253 → 531 MB) before the size check could refuse it, and two
 * 64 MB requests at once removed the `next-server` process outright
 * (`memory.events: oom_kill 7`). A cap that is applied after the read is not a
 * cap, so the bound is enforced chunk by chunk and the rest is never pulled.
 */
async function readBounded(req: NextRequest, max: number): Promise<BoundedRead> {
  const stream = req.body;
  if (stream === null) return { ok: true, text: "" };

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > max) {
        // Stop the transfer here: whatever is left on the wire is not read.
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "too-large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(bytes) };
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

  // One body in this deployment must never be allowed to exceed the declared
  // cap by simply not declaring one.
  const body = await readBounded(req, MAX_CSP_REPORT_BYTES);
  if (!body.ok) return empty(body.reason === "too-large" ? 413 : 204);
  const raw = body.text;

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return empty(204);
  }

  // The windowed budget is spent only by a report that parsed. It used to run
  // before the parse, so 240 unparseable 2-byte bodies consumed the whole
  // global allowance and dropped every real violation in that minute
  // (finding 8). An over-budget report still answers 204, not an error, so a
  // browser reporter stops rather than retrying forever.
  if (!allowCspReport(trustedClientIp(req))) return empty(204);

  // Output is budgeted too: the caps above bound one body, not one client, and
  // this deployment has no rate limiter. Disk is the exposure, so the cap is on
  // bytes written, not just on lines.
  const violations = parseCspReports(payload);
  let written = 0;
  let logged = 0;
  for (const violation of violations) {
    const line = formatViolation(violation);
    const size = byteLength(line) + 1; // + newline
    if (written + size > MAX_LOG_BYTES_PER_REQUEST) break;
    written += size;
    logged += 1;
    console.warn(line);
  }
  // Silent truncation would make the log look like a complete sample, and this
  // log is only useful if it can be read as evidence. The marker is a fixed
  // string inside the same budget, so it cannot become a second channel and
  // cannot push the request past 2 KB.
  if (logged < violations.length) {
    const marker = `[csp] truncated ${violations.length - logged} of ${violations.length}`;
    if (written + byteLength(marker) + 1 <= MAX_LOG_BYTES_PER_REQUEST) {
      console.warn(marker);
    }
  }
  return empty(204);
}
