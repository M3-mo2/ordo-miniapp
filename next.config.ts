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
].join("; ");

/**
 * HSTS is deliberately short-lived here. A year-long max-age is a one-way door
 * (browsers remember it long after the header is removed) and `includeSubDomains`
 * would pin every sibling name on the zone, which we do not control from this
 * repo. 300s proves the header flows without committing the domain; the ramp to
 * 31536000 is Mohamed's call, not a default.
 */
const SECURITY_HEADERS = [
  { key: "Content-Security-Policy-Report-Only", value: CSP_REPORT_ONLY },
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
