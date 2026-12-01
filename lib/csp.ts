// CSP violation reports — the instrument that makes promotion of the CSP a
// measured decision instead of a guess.
//
// The policy ships as `Content-Security-Policy-Report-Only` (next.config.ts) and
// its own comment says promotion waits until "QA confirms no violation in a real
// Telegram session". Until now there was nowhere for a violation to go: a
// report-only header without `report-uri`/`report-to` blocks nothing and tells
// nobody anything, so the only way to look was a human opening devtools inside
// a Telegram webview — which is exactly the step that never happens.
//
// This module is the parsing half (pure, unit-tested); the route is the sink.
//
// Two wire formats must be accepted, because the browsers we actually run in
// disagree:
//   - `report-uri` (deprecated but universal, and what webk/webz still send):
//     `application/csp-report`, body `{ "csp-report": { "document-uri": … } }`
//   - `report-to` (Chrome/Edge): `application/reports+json`, body
//     `[ { "type": "csp-violation", "body": { "documentURL": … } } ]`
//
// Reports are attacker-influenced data: the blocked URL is chosen by whatever
// document triggered the violation. So nothing here is trusted — fields are
// allow-listed, every URL is reduced to origin + path (query and fragment
// dropped, which is where a document URL leaks a token or an initData blob),
// and everything is length-bounded before it can reach a log line.

/** A violation, already narrowed to what is safe to log. */
export type CspViolation = {
  /** `script-src`, `img-src`, … — the directive that refused the load. */
  directive: string;
  /** The refused resource, origin + path only. */
  blocked: string;
  /** The page that reported it, origin + path only. */
  document: string;
  /** `report` for a Report-Only policy, `enforce` once promoted. */
  disposition: string;
  source: string | null;
  line: number | null;
};

/**
 * Cap on a report body. A real violation is well under 2 KB; anything past this
 * is either a bug or someone using the endpoint as a free log sink. Declared
 * length is checked first and the decoded length again, because a chunked
 * request declares nothing.
 */
export const MAX_CSP_REPORT_BYTES = 16 * 1024;

/** A single request may batch reports; this bounds how many lines one can add. */
export const MAX_REPORTS_PER_REQUEST = 20;

/** Longer than any real URL we would need to recognise; keeps log lines sane. */
const MAX_URL_CHARS = 200;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * `value` reduced to what is safe to log: origin + path, no query, no fragment,
 * bounded length.
 *
 * Not everything here is a URL — CSP reports `inline`, `eval`, `data:` and
 * `blob:` as the blocked value — so a value that does not parse is passed
 * through with the same stripping, never dropped: "blocked: inline" is the
 * interesting case for a script violation.
 */
export function redact(value: string): string {
  const cut = value.split("#")[0].split("?")[0];
  // `blob:` URLs wrap an http(s) URL (one level only). Unwrapping it means a
  // blocked blob is logged as the origin that made it, not as the opaque
  // `blob:https://host/uuid` whose "path" is really a second URL — reading that
  // with `new URL` folds the origin in twice and prints it doubled.
  const target = cut.startsWith("blob:") ? cut.slice("blob:".length) : cut;
  let out = cut;
  try {
    const url = new URL(target);
    if (url.protocol === "http:" || url.protocol === "https:") {
      out = `${url.origin}${url.pathname}`;
    }
  } catch {
    // Not a URL: keep the (already de-parameterised) token as-is.
  }
  return out.length > MAX_URL_CHARS ? `${out.slice(0, MAX_URL_CHARS)}…` : out;
}

/** One violation from the `report-to` body shape (camelCase keys). */
function fromReportTo(body: Record<string, unknown>): CspViolation | null {
  const directive = asString(body.effectiveDirective) ?? asString(body.directive);
  const blocked = asString(body.blockedURL);
  const document = asString(body.documentURL);
  if (directive === null || blocked === null || document === null) return null;
  const source = asString(body.sourceFile);
  return {
    directive,
    blocked: redact(blocked),
    document: redact(document),
    disposition: asString(body.disposition) ?? "report",
    source: source === null ? null : redact(source),
    line: asNumber(body.lineNumber),
  };
}

/** One violation from the legacy `report-uri` body shape (hyphenated keys). */
function fromLegacy(report: Record<string, unknown>): CspViolation | null {
  const directive =
    asString(report["effective-directive"]) ?? asString(report["violated-directive"]);
  const blocked = asString(report["blocked-uri"]);
  const document = asString(report["document-uri"]);
  if (directive === null || blocked === null || document === null) return null;
  const source = asString(report["source-file"]);
  return {
    directive,
    blocked: redact(blocked),
    document: redact(document),
    disposition: asString(report.disposition) ?? "report",
    source: source === null ? null : redact(source),
    line: asNumber(report["line-number"]),
  };
}

/**
 * Parses either wire format into at most `MAX_REPORTS_PER_REQUEST` violations.
 *
 * Anything unrecognised yields an empty array rather than an error: this runs on
 * a path a browser calls by itself, and a report we cannot read is not the
 * client's problem to fix (the route answers 204 either way, so a reporter never
 * retries in a loop).
 */
export function parseCspReports(payload: unknown): CspViolation[] {
  const out: CspViolation[] = [];

  if (Array.isArray(payload)) {
    for (const entry of payload) {
      if (out.length >= MAX_REPORTS_PER_REQUEST) break;
      const envelope = asRecord(entry);
      if (envelope === null) continue;
      if (asString(envelope.type) !== "csp-violation") continue;
      const body = asRecord(envelope.body);
      if (body === null) continue;
      const violation = fromReportTo(body);
      if (violation !== null) out.push(violation);
    }
    return out;
  }

  const envelope = asRecord(payload);
  const legacy = envelope === null ? null : asRecord(envelope["csp-report"]);
  if (legacy === null) return out;
  const violation = fromLegacy(legacy);
  if (violation !== null) out.push(violation);
  return out;
}

/** One log line per violation, bounded and already redacted. */
export function formatViolation(violation: CspViolation): string {
  const where = violation.line === null ? "" : `:${violation.line}`;
  const source = violation.source === null ? "" : ` ${violation.source}${where}`;
  return `[csp] ${violation.disposition} ${violation.directive} blocked ${violation.blocked} on ${violation.document}${source}`;
}
