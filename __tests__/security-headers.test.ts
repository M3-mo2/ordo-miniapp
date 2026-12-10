import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig from "@/next.config";

/**
 * These headers are the only thing standing between a Telegram-framed session
 * and a third-party page, and they were added (49ead7a) and then tightened
 * (2d927e1) with nothing asserting them — a silent drop would survive every
 * other test in the suite. This file pins the properties that are decisions,
 * not cosmetics:
 *
 * - no X-Frame-Options, ever: it only has DENY/SAMEORIGIN and Telegram renders
 *   the Mini App in a frame, so adding it breaks the product.
 * - frame-ancestors names Telegram and is delivered by header, never by meta.
 * - the enforcing CSP carries exactly the safe set (frame-ancestors plus the
 *   directives whose worst failure is a blocked navigation/plugin); the rest of
 *   the policy stays Report-Only until promotion is deliberate. A Report-Only
 *   `frame-ancestors` blocks nothing, so the app would be frameable by anyone.
 * - no 'strict-dynamic': it would drop the https://telegram.org allow-list that
 *   the SDK script needs.
 * - img-src has no data:/blob: — nothing in the tree produces them. Adding
 *   https: there is an open product decision (F2); changing it means editing
 *   this line on purpose.
 * - HSTS stays short. A year-long max-age is a one-way door; the ramp is
 *   Mohamed's call, so the test fails if someone quietly pins it.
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

  it("enforces exactly the safe set while the rest stays Report-Only", async () => {
    const list = await headerList();
    const reportOnly = byKey(list, "Content-Security-Policy-Report-Only");
    const enforcing = byKey(list, "Content-Security-Policy");

    expect(reportOnly).toBeDefined();
    expect(enforcing).toBeDefined();
    // Exactly the directives whose failure mode is a blocked navigation or
    // plugin. If a future edit adds script-src/style-src/etc. here, or drops one
    // of these protections, this fails on purpose.
    expect(directives(enforcing!)).toEqual([
      "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org",
      "base-uri 'none'",
      "form-action 'self'",
      "object-src 'none'",
      "frame-src 'none'",
    ]);

    // The split is a split: the enforced directives must not also live in the
    // Report-Only header, or the report stream stops showing their violations.
    const reportOnlyNames = directives(reportOnly!).map((d) => d.split(" ")[0]);
    for (const name of [
      "frame-ancestors",
      "base-uri",
      "form-action",
      "object-src",
      "frame-src",
    ]) {
      expect(reportOnlyNames).not.toContain(name);
    }
  });

  it("keeps Telegram in frame-ancestors and our own origin too", async () => {
    const csp = byKey(await headerList(), "Content-Security-Policy")!;
    const frameAncestors = csp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("frame-ancestors"));

    expect(frameAncestors).toBeDefined();
    expect(frameAncestors).toContain("https://web.telegram.org");
    expect(frameAncestors).toContain("https://*.telegram.org");
    expect(frameAncestors).toContain("'self'");
    // A page on our own origin already has full same-origin access, so 'self'
    // grants no privilege; it exists so local embedding keeps working.
    expect(frameAncestors).not.toContain("'none'");
  });

  it("allows the Telegram SDK script and no dynamic-trust shortcut", async () => {
    const csp = byKey(await headerList(), "Content-Security-Policy-Report-Only")!;
    const scriptSrc = csp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("script-src"))!;

    expect(scriptSrc).toContain("https://telegram.org");
    expect(scriptSrc).toContain("'unsafe-inline'");
    // 'strict-dynamic' would make the host allow-list below it inert, silently
    // blocking telegram-web-app.js while looking stricter.
    expect(scriptSrc).not.toContain("'strict-dynamic'");
  });

  it("pins the directives that remove an exfiltration channel", async () => {
    const list = await headerList();
    const enforced = directives(byKey(list, "Content-Security-Policy")!);
    const reportOnly = directives(
      byKey(list, "Content-Security-Policy-Report-Only")!,
    );

    expect(reportOnly).toContain("connect-src 'self'");
    expect(reportOnly).toContain("default-src 'self'");
    expect(enforced).toContain("object-src 'none'");
    expect(enforced).toContain("base-uri 'none'");
    expect(enforced).toContain("form-action 'self'");
    expect(enforced).toContain("frame-src 'none'");
  });

  it("keeps img-src to our own origin only", async () => {
    const csp = byKey(await headerList(), "Content-Security-Policy-Report-Only")!;
    const imgSrc = csp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("img-src"))!;

    // Nothing in the tree calls createObjectURL, builds a blob:, or renders a
    // data: image, and the markdown override only receives http(s) src, so
    // these tokens were removed as dead allowances. Allowing a remote origin
    // here is the F2 product decision and belongs on purpose.
    expect(imgSrc).toBe("img-src 'self'");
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

/**
 * The reporting half of S-2.
 *
 * A `Content-Security-Policy-Report-Only` header with no `report-uri`/`report-to`
 * is inert in both directions: it blocks nothing (by design) and reports nothing
 * (for want of a destination). That is how this policy spent its first hours —
 * "promote once QA confirms no violation" with nowhere for a violation to land.
 * These tests keep the destination wired, and keep the two ways of naming it
 * from drifting apart.
 */
describe("CSP reporting destination", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("always names a report-uri, relative so it needs no deploy config", async () => {
    const csp = byKey(await headerList(), "Content-Security-Policy-Report-Only")!;
    const directives = csp.split(";").map((d) => d.trim());

    expect(directives).toContain("report-uri /api/csp-report");
  });

  it("keeps report-to and Reporting-Endpoints paired or absent together", async () => {
    const list = await headerList();
    const csp = byKey(list, "Content-Security-Policy-Report-Only")!;
    const endpoints = byKey(list, "Reporting-Endpoints");
    const hasReportTo = csp.split(";").map((d) => d.trim()).includes("report-to csp-endpoint");

    // A `report-to` naming an endpoint that no header defines silently drops the
    // report; an endpoint nothing names is dead weight. Neither may ship alone.
    expect(hasReportTo).toBe(endpoints !== undefined);
  });

  it("emits both shapes once the public origin is pinned", async () => {
    vi.resetModules();
    vi.stubEnv("APP_ORIGIN", "https://chat.example.com/");
    const { default: config } = await import("@/next.config");
    const list = (await config.headers?.())![0].headers;
    const csp = byKey(list, "Content-Security-Policy-Report-Only")!;

    expect(csp.split(";").map((d) => d.trim())).toContain("report-to csp-endpoint");
    expect(csp).toContain("report-uri /api/csp-report");
    // Trailing slash on the pin must not become a double slash in the endpoint.
    expect(byKey(list, "Reporting-Endpoints")).toBe(
      'csp-endpoint="https://chat.example.com/api/csp-report"',
    );
  });
});
