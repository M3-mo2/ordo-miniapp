import type { NextConfig } from "next";

/**
 * `standalone` emits a self-contained server (`.next/standalone`) with only the
 * files it needs, so a deploy ships ~70 MB instead of ~350 MB of `node_modules`.
 * `zerops.yaml` copies `public/` and `.next/static` into it at build time,
 * because Next does not do that itself.
 */

/**
 * Telegram renders the Mini App inside a frame on web.telegram.org, so the app
 * cannot use `X-Frame-Options` (it only has DENY/SAMEORIGIN, both of which would
 * break Telegram). `frame-ancestors` is the equivalent with a name list.
 *
 * Mobile is a native WebView, not a frame, so it is unaffected either way.
 */
const FRAME_ANCESTORS =
  "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org";

/**
 * Enforced today: directives whose worst failure mode is a blocked navigation
 * or plugin, never a broken page. None of them governs script execution,
 * styling, fonts or images, so a blocked `base`/`form`/`object`/frame is an
 * attack being stopped, not a feature being lost. `frame-ancestors` belongs here
 * for the same reason: in a Report-Only header it would block nothing.
 */
const CSP_ENFORCED = [
  FRAME_ANCESTORS,
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
  "frame-src 'none'",
].join("; ");

/**
 * Report-Only: everything whose promotion needs a nonce/hash or real report
 * data first. Two CSP headers may be sent together and the browser enforces
 * their intersection, so this list deliberately omits the enforced directives
 * above. Per-directive reasons:
 *
 * - `default-src 'self'` — the fallback for every fetch directive; it cannot be
 *   promoted before the directives it backstops are measured, or one unseen
 *   origin becomes a broken page instead of a report.
 * - `script-src ... 'unsafe-inline'` — Next inlines its bootstrap scripts and
 *   the Telegram SDK call (`app/layout.tsx`); `'unsafe-inline'` must be replaced
 *   by a nonce or hash first (Architect ruling M5).
 * - `style-src ... 'unsafe-inline'` — Next and the UI/markdown components emit
 *   inline styles; same nonce/hash dependency before it can be enforced.
 * - `connect-src 'self'` — all backend traffic goes through this BFF, but the
 *   fetch/EventSource/prefetch set has not been inventoried from report data.
 * - `img-src 'self'` — remote markdown images are an open product decision
 *   (F2); promotion waits on collected violation data, not a guess.
 * - `font-src 'self'` — next/font self-hosts both families, but report data must
 *   confirm no other origin (e.g. via the SDK) is needed.
 * - `media-src 'self'` — no media element exists yet; enforcing a directive
 *   that has never seen a request is postponed until there is data to promote.
 * - `worker-src 'self'` — no Worker in the tree, and an inline/blob worker
 *   would first need the script-src story settled.
 * - `manifest-src 'self'` — no manifest is emitted, so this is kept measurable
 *   rather than pinned before a request exists.
 * - `upgrade-insecure-requests` — deliberately absent. Browsers ignore it in a
 *   Report-Only policy and log a console error on every load, so listing it
 *   protected nothing and made every cold start look broken. It belongs in the
 *   enforced policy once mixed content is actually being blocked.
 */
/**
 * Where a Report-Only violation goes.
 *
 * A Report-Only policy with no destination is inert twice over: it blocks
 * nothing (by design) and reports nothing (for want of an address). Its own
 * promotion criterion — "QA confirms no violation in a real Telegram session" —
 * was therefore unmeasurable, and the open product question behind it (whether
 * `img-src 'self'` may stay) could only be answered by opening devtools inside
 * a webview. `app/api/csp-report/route.ts` is the sink; these are the two ways
 * of naming it.
 *
 * - `report-uri` is deprecated but every engine we ship to still honours it,
 *   and it accepts a document-relative path: no deploy-time configuration.
 * - `report-to` is where the Reporting API moved, but a Reporting-Endpoints
 *   value must be an absolute URL, so it can only be emitted once the public
 *   origin is known. `APP_ORIGIN` is already the deploy-time pin that
 *   `lib/route-helpers.ts` uses for the cross-site check, so it is the same
 *   single source of truth here rather than a second knob.
 *
 * Without `APP_ORIGIN` the policy carries `report-uri` only and loses nothing:
 * Chromium in Telegram Web/WebView and WebKit both send violations that way.
 */
const CSP_REPORT_PATH = "/api/csp-report";

const PINNED_ORIGIN = (process.env.APP_ORIGIN ?? "").trim().replace(/\/+$/, "");

/** Absolute report URL, or `null` when the deployment has not pinned its origin. */
const CSP_REPORT_URL = /^https?:\/\//i.test(PINNED_ORIGIN)
  ? `${PINNED_ORIGIN}${CSP_REPORT_PATH}`
  : null;

/** `report-uri`, plus `report-to` once the origin is pinned. */
const REPORT_DIRECTIVES = [
  `report-uri ${CSP_REPORT_PATH}`,
  ...(CSP_REPORT_URL === null ? [] : ["report-to csp-endpoint"]),
];

const CSP_REPORT_ONLY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://telegram.org",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "media-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  ...REPORT_DIRECTIVES,
].join("; ");

/**
 * HSTS is deliberately short-lived here. A year-long max-age is a one-way door
 * (browsers remember it long after the header is removed) and `includeSubDomains`
 * would pin every sibling name on the zone, which we do not control from this
 * repo. 300s proves the header flows without committing the domain; the ramp to
 * 31536000 is Mohamed's call, not a default.
 */
const SECURITY_HEADERS = [
  // The two headers are sent together; the browser enforces their intersection.
  // Only the safe directives (`CSP_ENFORCED`) block anything today. The rest
  // remains Report-Only until nonces/report data make promotion deliberate.
  { key: "Content-Security-Policy", value: CSP_ENFORCED },
  { key: "Content-Security-Policy-Report-Only", value: CSP_REPORT_ONLY },
  // Names the `report-to` target above. Only meaningful with an absolute URL.
  ...(CSP_REPORT_URL === null
    ? []
    : [{ key: "Reporting-Endpoints", value: `csp-endpoint="${CSP_REPORT_URL}"` }]),
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), usb=()",
  },
  { key: "Strict-Transport-Security", value: "max-age=300" },
  { key: "X-DNS-Prefetch-Control", value: "off" },
];

/**
 * Cache policy, stated here instead of inherited from Next's render defaults.
 *
 * Two classes are wrong by default behind a shared proxy:
 *
 * - `/` is rendered from a cacheable app shell and was measured as
 *   `s-maxage=31536000` — a year in Cloudflare's cache for the HTML entry point.
 * - `/api/health` is a static handler, so it inherited the same year-long
 *   `s-maxage`; a health answer frozen in an edge cache is not a health check.
 *
 * `/_next/static/**` is deliberately absent: Next already serves those files
 * with `public, max-age=31536000, immutable`, and a second header would only
 * risk replacing that. The API rule is the default for every present and future
 * handler; the SSE route overrides it in the handler with its own
 * `no-cache, no-transform` because a stream cannot be replayed from a cache.
 */
const CACHE_HEADERS = [
  { source: "/", headers: [{ key: "Cache-Control", value: "no-store" }] },
  {
    source: "/api/:path*",
    headers: [{ key: "Cache-Control", value: "no-store" }],
  },
];

const nextConfig: NextConfig = {
  /* config options here */
  output: "standalone",
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [
      { source: "/(.*)", headers: SECURITY_HEADERS },
      ...CACHE_HEADERS,
    ];
  },
};

export default nextConfig;
