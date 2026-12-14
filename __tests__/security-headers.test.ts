import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig from "@/next.config";
import {
  buildEnforcedCsp,
  buildSecurityHeaders,
  FRAME_ANCESTORS,
  TELEGRAM_WEB_ORIGINS,
} from "@/lib/security-headers";

/**
 * These headers are the only thing standing between a Telegram-framed session
 * and a third-party page. This file pins the decisions, not cosmetics:
 *
 * - `script-src` is ENFORCED and hash-based. No `'unsafe-inline'`, no
 *   `'strict-dynamic'` (it would make `'self'` inert), no telegram.org host.
 *   `scripts/apply-csp-hashes.mjs` fills the exact build hashes after
 *   `next build`; the builder's hash path is asserted directly below.
 * - `img-src`/`connect-src`/`font-src`/`default-src` are enforced `'self'`.
 * - `style-src` is enforced `'self'`; `style-src-attr 'unsafe-inline'` is the
 *   documented exception because React writes a height as a style attribute.
 * - `frame-ancestors` names only the four Telegram Web Mini App hosts
 *   (`web`, `webk`, `weba`, `webz`) and our own origin.
 *   `https://*.telegram.org` let any subdomain frame the app.
 * - no X-Frame-Options ever: Telegram renders the Mini App in a frame.
 * - HSTS stays short until Mohamed signs off on the ramp.
 */

async function headerList(): Promise<{ key: string; value: string }[]> {
  const entries = (await nextConfig.headers?.()) ?? [];
  const entry = entries.find((e) => e.source === "/(.*)" || e.source === "/:path*");
  expect(entry, "a catch-all headers() source must exist").toBeDefined();
  return entry!.headers;
}

function byKey(list: { key: string; value: string }[], key: string) {
  return list.find((h) => h.key.toLowerCase() === key.toLowerCase())?.value;
}

function directives(value: string): string[] {
  return value
    .split(";")
    .map((d) => d.trim())
    .filter((d) => d.length > 0);
}

describe("security headers", () => {
  it("never sets X-Frame-Options", async () => {
    const list = await headerList();
    expect(byKey(list, "X-Frame-Options")).toBeUndefined();
  });

  it("enforces the fetch/script/style policy instead of reporting it", async () => {
    const list = await headerList();
    const enforcing = byKey(list, "Content-Security-Policy")!;
    const policy = directives(enforcing);

    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("img-src 'self'");
    expect(policy).toContain("connect-src 'self'");
    expect(policy).toContain("font-src 'self'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("base-uri 'none'");
    expect(policy).toContain("form-action 'self'");
    expect(policy).toContain("frame-src 'none'");

    const scriptSrc = policy.find((d) => d.startsWith("script-src"))!;
    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toContain("'strict-dynamic'");
    expect(scriptSrc).not.toContain("telegram.org");

    const styleSrc = policy.find((d) => d.startsWith("style-src "))!;
    expect(styleSrc).toBe("style-src 'self'");
    expect(policy).toContain("style-src-attr 'unsafe-inline'");

    // The old permissive policy is gone; a Report-Only copy may only return for
    // a directive we genuinely cannot enforce yet, and never with unsafe-inline.
    const reportOnly = byKey(list, "Content-Security-Policy-Report-Only");
    expect(reportOnly).toBeUndefined();
  });

  it("narrows frame-ancestors to the Telegram Web hosts and our own origin", async () => {
    const csp = byKey(await headerList(), "Content-Security-Policy")!;
    expect(csp).toContain(FRAME_ANCESTORS);
    // Every host that can frame a Mini App must be here: dropping one blanks the
    // app on that client (web/k/a are all live, webz redirects to weba).
    expect(FRAME_ANCESTORS).toBe(
      "frame-ancestors 'self' https://web.telegram.org https://webk.telegram.org https://weba.telegram.org https://webz.telegram.org",
    );
    expect(TELEGRAM_WEB_ORIGINS).toHaveLength(4);
    expect(csp).not.toContain("https://*.telegram.org");
    expect(csp).not.toContain("frame-ancestors 'none'");
  });

  it("keeps the enforcing policy's report destination wired", async () => {
    const list = await headerList();
    const csp = byKey(list, "Content-Security-Policy")!;
    expect(csp.split(";").map((d) => d.trim())).toContain(
      "report-uri /api/csp-report",
    );
  });

  it("builds a production policy from exact inline hashes", () => {
    const hash = "'sha256-abc123='";
    const value = buildSecurityHeaders({
      inlineScriptHashes: [hash],
      inlineStyleHashes: ["'sha256-style='"],
    });
    const csp = byKey(value, "Content-Security-Policy")!;

    const policy = directives(csp);
    expect(policy.find((d) => d.startsWith("script-src"))).toBe(
      `script-src 'self' ${hash}`,
    );
    expect(policy.find((d) => d.startsWith("style-src"))).toBe(
      "style-src 'self' 'sha256-style='",
    );
    expect(policy).toContain("style-src-attr 'unsafe-inline'");
    expect(csp).not.toContain("'unsafe-inline' https://telegram.org");
  });

  it("adds unsafe-eval only for development", () => {
    const production = directives(buildEnforcedCsp());
    const development = directives(buildEnforcedCsp({ development: true }));
    expect(production.find((d) => d.startsWith("script-src"))).toBe(
      "script-src 'self'",
    );
    expect(development.find((d) => d.startsWith("script-src"))).toContain(
      "'unsafe-eval'",
    );
  });

  it("sends the nosniff, referrer and permissions headers", async () => {
    const list = await headerList();
    expect(byKey(list, "X-Content-Type-Options")).toBe("nosniff");
    expect(byKey(list, "Referrer-Policy")).toBe(
      "strict-origin-when-cross-origin",
    );
    expect(byKey(list, "Permissions-Policy")).toBe(
      "camera=(), microphone=(), geolocation=(), usb=()",
    );
  });

  it("keeps HSTS short until Mohamed signs off on the ramp", async () => {
    const hsts = byKey(await headerList(), "Strict-Transport-Security")!;
    const maxAge = /max-age=(\d+)/.exec(hsts);

    expect(maxAge).not.toBeNull();
    expect(Number(maxAge![1])).toBeLessThanOrEqual(86400);
    expect(hsts).not.toContain("includeSubDomains");
  });
});

describe("CSP reporting destination", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("keeps report-to and Reporting-Endpoints paired or absent together", async () => {
    const list = await headerList();
    const csp = byKey(list, "Content-Security-Policy")!;
    const endpoints = byKey(list, "Reporting-Endpoints");
    const hasReportTo = csp
      .split(";")
      .map((d) => d.trim())
      .includes("report-to csp-endpoint");

    expect(hasReportTo).toBe(endpoints !== undefined);
  });

  it("emits both shapes once the public origin is pinned", async () => {
    vi.resetModules();
    vi.stubEnv("APP_ORIGIN", "https://chat.example.com/");
    const { default: config } = await import("@/next.config");
    const list = (await config.headers?.())![0].headers;
    const csp = byKey(list, "Content-Security-Policy")!;

    expect(csp.split(";").map((d) => d.trim())).toContain(
      "report-to csp-endpoint",
    );
    expect(csp).toContain("report-uri /api/csp-report");
    // Trailing slash on the pin must not become a double slash in the endpoint.
    expect(byKey(list, "Reporting-Endpoints")).toBe(
      'csp-endpoint="https://chat.example.com/api/csp-report"',
    );
  });
});
