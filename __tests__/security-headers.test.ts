import { describe, expect, it } from "vitest";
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
 * - CSP stays Report-Only until promotion is deliberate; if an enforcing header
 *   ever appears it must carry the identical policy, so a half-promotion cannot
 *   ship two different policies.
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

describe("security headers", () => {
  it("never sets X-Frame-Options", async () => {
    const list = await headerList();
    expect(byKey(list, "X-Frame-Options")).toBeUndefined();
  });

  it("builds one CSP and applies it as Report-Only", async () => {
    const list = await headerList();
    const reportOnly = byKey(list, "Content-Security-Policy-Report-Only");
    const enforcing = byKey(list, "Content-Security-Policy");

    expect(reportOnly).toBeDefined();
    if (enforcing !== undefined) {
      expect(enforcing).toBe(reportOnly);
    }
  });

  it("keeps Telegram in frame-ancestors and our own origin too", async () => {
    const csp = byKey(await headerList(), "Content-Security-Policy-Report-Only")!;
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
    const csp = byKey(await headerList(), "Content-Security-Policy-Report-Only")!;
    const directives = csp.split(";").map((d) => d.trim());

    expect(directives).toContain("connect-src 'self'");
    expect(directives).toContain("object-src 'none'");
    expect(directives).toContain("base-uri 'none'");
    expect(directives).toContain("form-action 'self'");
    expect(directives).toContain("frame-src 'none'");
    expect(directives).toContain("default-src 'self'");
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

  it("sends the nosniff and referrer headers", async () => {
    const list = await headerList();
    expect(byKey(list, "X-Content-Type-Options")).toBe("nosniff");
    expect(byKey(list, "Referrer-Policy")).toBe(
      "strict-origin-when-cross-origin",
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
