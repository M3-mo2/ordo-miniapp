import type { NextConfig } from "next";
import {
  buildSecurityHeaders,
  CSP_REPORT_PATH,
} from "./lib/security-headers";

/**
 * `standalone` emits a self-contained server (`.next/standalone`) with only the
 * files it needs, so a deploy ships ~70 MB instead of ~350 MB of `node_modules`.
 * `zerops.yaml` copies `public/` and `.next/static` into it at build time,
 * because Next does not do that itself.
 */

/**
 * The enforcing policy is assembled in `lib/security-headers.ts`. At `next
 * build` time it carries `script-src 'self'` and no hashes: Next has not
 * emitted its inline bootstrap scripts yet. `scripts/apply-csp-hashes.mjs`
 * (npm's `postbuild`) then reads the built HTML and rewrites the routes
 * manifest with the exact SHA-256 hashes, so the header that a running server
 * sends allows every boot script and nothing else. Keeping the page static is
 * why this is hash-based instead of a per-request nonce: a nonce requires
 * dynamic rendering and would break the first-load budget.
 *
 * `frame-ancestors` is enforced here too. Telegram renders the Mini App in a
 * frame on several Web hosts, so X-Frame-Options is not an option; the shared
 * builder narrows the list to the four origins in `TELEGRAM_WEB_ORIGINS`
 * (web, webk, weba, webz).
 */

const PINNED_ORIGIN = (process.env.APP_ORIGIN ?? "").trim().replace(/\/+$/, "");

/** Absolute report URL, or `null` when the deployment has not pinned its origin. */
const CSP_REPORT_URL = /^https?:\/\//i.test(PINNED_ORIGIN)
  ? `${PINNED_ORIGIN}${CSP_REPORT_PATH}`
  : null;

/**
 * Where violations go. `report-uri` is deprecated but every engine we ship to
 * still honours it, and it accepts a document-relative path: no deploy-time
 * configuration. `report-to` is the Reporting API successor, but its endpoint
 * must be absolute, so it is emitted only once `APP_ORIGIN` is pinned —
 * the same single source of truth the cross-site check already uses.
 */
const DEV = process.env.NODE_ENV === "development";

const SECURITY_HEADERS = buildSecurityHeaders({
  reportUrl: CSP_REPORT_URL,
  development: DEV,
});

/**
 * HSTS is deliberately short-lived here. A year-long max-age is a one-way door
 * (browsers remember it long after the header is removed) and `includeSubDomains`
 * would pin every sibling name on the zone, which we do not control from this
 * repo. 300s proves the header flows without committing the domain; the ramp to
 * 31536000 is Mohamed's call, not a default.
 */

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
