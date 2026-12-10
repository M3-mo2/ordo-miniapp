import type { NextConfig } from "next";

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
 * Report-Only first: this policy blocks nothing until it is promoted to
 * `Content-Security-Policy`, which is the point — a strict policy shipped blind
 * across Telegram Web (webk/webz) would break the app with no way to see why.
 *
 * Notes on the directives that are not 'self':
 * - `script-src https://telegram.org` is `app/layout.tsx`'s beforeInteractive
 *   telegram-web-app.js. No other third-party origin is touched.
 * - `'unsafe-inline'` in script-src is Next's inline bootstrap + the Telegram
 *   SDK call; removing it needs a per-request nonce from middleware, which
 *   fights `cacheComponents: true` (see Architect ruling M5).
 * - `style-src 'unsafe-inline'` is Next's inline styles plus the markdown
 *   renderer's inline styles.
 * - `img-src 'self'` only. `data:` and `blob:` were dropped because nothing in
 *   the tree produces them: no createObjectURL, no blob: URL, no Worker, and the
 *   only <img> is the markdown override in components/ai-elements/message.tsx,
 *   which receives an http(s) src from hast-util-sanitize and from httpsUrl().
 *   An allowance nothing uses is one a future dev will "explain" later.
 *   Consequence, stated plainly: promoting this blocks remote markdown images.
 *   Whether to allow `https:` for them is Mohamed's call, not a default.
 * - `connect-src 'self'` holds because every backend call goes through this
 *   BFF; there is no direct browser -> Ordo traffic by design.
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
  FRAME_ANCESTORS,
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
  "script-src 'self' 'unsafe-inline' https://telegram.org",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "media-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "frame-src 'none'",
  "upgrade-insecure-requests",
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
  // The full policy stays Report-Only until promotion is measured, but the one
  // directive that stops a third-party page from framing the app must actually
  // enforce. `frame-ancestors` in a Report-Only header blocks nothing.
  { key: "Content-Security-Policy", value: FRAME_ANCESTORS },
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

const nextConfig: NextConfig = {
  /* config options here */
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
    return [{ source: "/(.*)", headers: SECURITY_HEADERS }];
  },
};

export default nextConfig;
