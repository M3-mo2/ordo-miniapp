// CSP violation reports — the instrument that makes promotion of the CSP a
// measured decision instead of a guess.
//
// The policy ships as an enforcing `Content-Security-Policy` (next.config.ts).
// Its reports still need somewhere to go: a CSP header without
// `report-uri`/`report-to` blocks what it blocks but tells nobody anything, so
// the only way to see a regression was a human opening devtools inside a
// Telegram webview — which is exactly the step that never happens.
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
 * Cap on a report body, in **bytes** (not UTF-16 units: `Content-Length` is
 * bytes, and a multi-byte body measured in `String.length` lets ~4x the cap in).
 * A real violation is well under 2 KB; anything past this is either a bug or
 * someone using the endpoint as a free log sink. Declared length is checked
 * first, and the body behind it is read through a bounded reader, because a
 * chunked request declares nothing at all.
 */
export const MAX_CSP_REPORT_BYTES = 16 * 1024;

/** A single request may batch reports; this bounds how many lines one can add. */
export const MAX_REPORTS_PER_REQUEST = 20;

/**
 * Total bytes one request may add to the log.
 *
 * The per-request caps above bound a *single* body; they say nothing about how
 * many requests one client sends, and this deployment has no rate-limit store
 * (one replica, no Redis). So the durable cost of an open log sink is disk, not
 * memory: a 16 KB body measured 1.00 bytes of log per input byte, i.e. ~13 GB/day
 * from one client at 10 req/s. A real report is under 2 KB, so this budget costs
 * nothing legitimate and removes the flood.
 */
export const MAX_LOG_BYTES_PER_REQUEST = 2 * 1024;

/**
 * Rate budget for the public sink. The per-request caps bound one body; a plain
 * HTTP client can still send that body as fast as it likes.
 *
 * Two dimensions, and the comment below now describes both:
 *   - per identity (`CSP_REPORT_PER_IP_LIMIT`), so one client cannot spend
 *     anyone else's allowance;
 *   - app-wide (`CSP_REPORT_GLOBAL_LIMIT`), as the hard ceiling on log volume.
 *
 * The app-wide number must be high enough that normal traffic never reaches it:
 * 240/min was not — eight identities at 30 each filled it, so one client could
 * silence the channel whose only purpose is to be evidence (review F4). It is
 * deliberately far above what the app produces: a real violation is a handful
 * per page load, and only a regression across everyone produces dozens a minute.
 *
 * A report from an identity the deployment cannot attribute (no trusted edge
 * header — the default, see `lib/request-limits.ts`) skips the per-identity
 * dimension and draws only from the app-wide ceiling, because the two would be
 * the same bucket. So a caller rotating `CF-Connecting-IP` on a public port
 * buys nothing: the header is not read at all.
 *
 * Over-budget reports are accepted and dropped silently (204), so a browser
 * reporter never retries in a loop.
 */
export const CSP_REPORT_WINDOW_MS = 60_000;
export const CSP_REPORT_PER_IP_LIMIT = 30;
export const CSP_REPORT_GLOBAL_LIMIT = 600;

/** The configured app-wide ceiling, read at call time so a deploy can change it. */
export function cspReportGlobalLimit(): number {
  const raw = process.env.ORDO_CSP_REPORT_GLOBAL_PER_MINUTE;
  if (raw === undefined) return CSP_REPORT_GLOBAL_LIMIT;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : CSP_REPORT_GLOBAL_LIMIT;
}

type ReportWindow = {
  startedAt: number;
  /** The ceiling this window was opened with; a change starts a fresh window. */
  limit: number;
  perIdentity: Map<string, number>;
  total: number;
};

let reportWindow: ReportWindow = {
  startedAt: Date.now(),
  limit: CSP_REPORT_GLOBAL_LIMIT,
  perIdentity: new Map(),
  total: 0,
};

function rollWindow(now: number): void {
  const limit = cspReportGlobalLimit();
  if (
    now < reportWindow.startedAt ||
    now - reportWindow.startedAt >= CSP_REPORT_WINDOW_MS ||
    reportWindow.limit !== limit
  ) {
    reportWindow = { startedAt: now, limit, perIdentity: new Map(), total: 0 };
  }
}

/**
 * True when this report may be logged; false means it is dropped silently.
 *
 * `identity` is the trusted edge address, or `null` when the deployment cannot
 * attribute the caller (no trusted header configured). `null` skips the
 * per-identity budget: it would be a single shared bucket, so the app-wide
 * ceiling is its budget.
 *
 * A refused report does not consume budget, so a client that has spent its own
 * allowance cannot starve anyone else — and the app-wide ceiling sits far above
 * the per-identity one, so filling it takes traffic that is not normal.
 */
export function allowCspReport(identity: string | null, now: number = Date.now()): boolean {
  rollWindow(now);
  const key = identity !== null && identity.length > 0 ? identity : null;
  const used = key === null ? 0 : (reportWindow.perIdentity.get(key) ?? 0);
  if (key !== null && used >= CSP_REPORT_PER_IP_LIMIT) return false;
  if (reportWindow.total >= reportWindow.limit) return false;
  if (key !== null) reportWindow.perIdentity.set(key, used + 1);
  reportWindow.total += 1;
  return true;
}

/** Clears the window between tests. */
export function resetCspReportBudget(): void {
  reportWindow = {
    startedAt: Date.now(),
    limit: cspReportGlobalLimit(),
    perIdentity: new Map(),
    total: 0,
  };
}

/** Longer than any real URL we would need to recognise; keeps log lines sane. */
const MAX_URL_CHARS = 200;

/** Same bound for the free-text-enough fields (`directive`, `disposition`). */
const MAX_FIELD_CHARS = 64;

/**
 * Control characters are stripped from everything that reaches a log line.
 *
 * Without this the sink forgeries itself: `directive` and `disposition` are
 * caller-supplied strings, and a `\n` inside one turns a single accepted report
 * into several plausible-looking lines — e.g. a forged
 * `[csp] report img-src blocked https://evil.example/x on https://web.telegram.org/`.
 * The whole point of this endpoint is that its output can be read as evidence,
 * so no field is allowed to terminate its own line.
 */
function stripControl(value: string): string {
  // C0 + DEL is not the whole class. U+0085 (NEL), U+2028 (LS) and U+2029 (PS)
  // end a line in `str.splitlines()`, in the ECMAScript `LineTerminator` set,
  // and in Java/Ruby/Rust `lines()`; U+FEFF is a BOM those readers may strip,
  // and the C1 range carries NEL/CSI. Review forged a canonical, tell-free
  // violation line through `source-file` with U+2028 while only C0 was
  // stripped, so the class covers C0/C1 plus the Unicode line separators.
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]/g, "");
}

/** A bounded, control-free field: nothing here may break out of its line. */
function field(value: string, max: number): string {
  const clean = stripControl(value);
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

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
  const cut = stripControl(value).split("#")[0].split("?")[0];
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
    directive: field(directive, MAX_FIELD_CHARS),
    blocked: redact(blocked),
    document: redact(document),
    disposition: field(asString(body.disposition) ?? "report", MAX_FIELD_CHARS),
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
    directive: field(directive, MAX_FIELD_CHARS),
    blocked: redact(blocked),
    document: redact(document),
    disposition: field(asString(report.disposition) ?? "report", MAX_FIELD_CHARS),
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
  // Every field is already sanitised where it is parsed; this is the last gate,
  // so a future field added without `field()`/`redact()` still cannot break out.
  const disposition = stripControl(violation.disposition);
  const directive = stripControl(violation.directive);
  const blocked = stripControl(violation.blocked);
  const document = stripControl(violation.document);
  const where = violation.line === null ? "" : `:${violation.line}`;
  const source =
    violation.source === null ? "" : ` ${stripControl(violation.source)}${where}`;
  return `[csp] ${disposition} ${directive} blocked ${blocked} on ${document}${source}`;
}
