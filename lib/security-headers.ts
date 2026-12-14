// The one place the app's Content-Security-Policy is assembled.
//
// It lives outside next.config.ts so the build-time step that computes inline
// script hashes (`scripts/apply-csp-hashes.mjs`) can call the exact same
// builder as the config. A header that is assembled twice is a header that
// drifts, and this one is the line between model text and the DOM.

/** Where enforced violations are reported (docs §3, `app/api/csp-report`). */
export const CSP_REPORT_PATH = "/api/csp-report";

/**
 * Only the origins that actually frame a Mini App. `https://*.telegram.org`
 * used to be here, which let any telegram.org subdomain (a stale staging host,
 * a takeover-prone name) frame the app and drive its clicks.
 *
 * Telegram Web ships several hosts and a Mini App can be framed by any of them:
 * `web.telegram.org` (the default), `webk.telegram.org` and `weba.telegram.org`
 * (K / A clients; `webz` redirects to `weba`). Mobile is a native WebView and
 * needs no frame ancestor. Dropping a host here blanks the app on that client,
 * so this list is a deployment fact, not a preference.
 */
export const TELEGRAM_WEB_ORIGINS = [
  "https://web.telegram.org",
  "https://webk.telegram.org",
  "https://weba.telegram.org",
  "https://webz.telegram.org",
] as const;

export const FRAME_ANCESTORS = `frame-ancestors 'self' ${TELEGRAM_WEB_ORIGINS.join(
  " ",
)}`;

export type CspHashOptions = {
  /** `'sha256-…'` tokens for every inline `<script>` in the built HTML. */
  inlineScriptHashes?: readonly string[];
  /** `'sha256-…'` tokens for every inline `<style>` in the built HTML. */
  inlineStyleHashes?: readonly string[];
};

export type SecurityHeaderOptions = CspHashOptions & {
  /** Absolute `report-to` endpoint, or `null` when no public origin is pinned. */
  reportUrl?: string | null;
  /** Dev-only convenience; production never gets `unsafe-inline`/`unsafe-eval`. */
  development?: boolean;
};

function uniqueSorted(values: readonly string[] | undefined): string[] {
  return [...new Set(values ?? [])].sort();
}

function reportDirectives(reportUrl: string | null | undefined): string[] {
  return [
    `report-uri ${CSP_REPORT_PATH}`,
    ...(reportUrl ? ["report-to csp-endpoint"] : []),
  ];
}

/**
 * The enforcing policy. `script-src` is hash-based: the config cannot know the
 * hashes at build start, so `scripts/apply-csp-hashes.mjs` rewrites the built
 * routes manifest after `next build` with the hashes of the exact inline
 * scripts it emitted. External scripts are same-origin and allowed by `'self'`.
 *
 * `style-src-attr 'unsafe-inline'` is deliberate: React renders the chat
 * height as a `style` attribute, and CSP has no hash/nonce mechanism for style
 * attributes. The element-level `style-src` itself is still locked to `'self'`
 * plus any inline `<style>` hashes.
 */
export function buildEnforcedCsp(options: SecurityHeaderOptions = {}): string {
  const development = options.development === true;
  const scriptHashes = uniqueSorted(options.inlineScriptHashes);
  const styleHashes = uniqueSorted(options.inlineStyleHashes);

  return [
    "default-src 'self'",
    [
      "script-src",
      "'self'",
      ...(development ? ["'unsafe-inline'", "'unsafe-eval'"] : []),
      ...scriptHashes,
    ].join(" "),
    ["style-src", "'self'", ...styleHashes].join(" "),
    "style-src-attr 'unsafe-inline'",
    "img-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    "media-src 'none'",
    "worker-src 'none'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-src 'none'",
    FRAME_ANCESTORS,
    ...reportDirectives(options.reportUrl),
  ].join("; ");
}

export type SecurityHeader = { key: string; value: string };

export function buildSecurityHeaders(
  options: SecurityHeaderOptions = {},
): SecurityHeader[] {
  const reportUrl = options.reportUrl ?? null;
  return [
    { key: "Content-Security-Policy", value: buildEnforcedCsp(options) },
    // Keep a Report-Only header only when it names a directive we cannot
    // enforce yet. With none, the enforcing policy still reports through its
    // own `report-uri`/`report-to`.
    ...(reportUrl === null
      ? []
      : [{ key: "Reporting-Endpoints", value: `csp-endpoint="${reportUrl}"` }]),
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    {
      key: "Permissions-Policy",
      value: "camera=(), microphone=(), geolocation=(), usb=()",
    },
    { key: "Strict-Transport-Security", value: "max-age=300" },
    { key: "X-DNS-Prefetch-Control", value: "off" },
  ];
}
