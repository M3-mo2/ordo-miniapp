import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/csp-report/route";
import {
  MAX_CSP_REPORT_BYTES,
  MAX_LOG_BYTES_PER_REQUEST,
  MAX_REPORTS_PER_REQUEST,
} from "@/lib/csp";

// S-2's missing half: a Report-Only policy needs somewhere to send its
// violations, or "no violations in a real Telegram session" can never be
// measured. These pin the properties that make the sink safe to expose
// unauthenticated: it never echoes, never grows a log line past the cap, and
// never answers a reporter with an error it might retry on.

const LEGACY = "application/csp-report";
const REPORT_TO = "application/reports+json";

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
});

function report(
  body: string,
  options: { type?: string | null; site?: string | null; length?: number } = {},
): NextRequest {
  const headers: Record<string, string> = {};
  const type = options.type === undefined ? LEGACY : options.type;
  if (type !== null) headers["content-type"] = type;
  if (options.site !== null) headers["sec-fetch-site"] = options.site ?? "same-origin";
  if (options.length !== undefined) headers["content-length"] = String(options.length);
  return new NextRequest("http://localhost/api/csp-report", {
    method: "POST",
    headers,
    body,
  });
}

function legacyBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    "csp-report": {
      "document-uri": "https://chat.example.com/c/7?tok=secret#frag",
      "violated-directive": "img-src",
      "effective-directive": "img-src",
      "blocked-uri": "https://cdn.example.net/a.png?x=1",
      disposition: "report",
      "source-file": "https://chat.example.com/app.js",
      "line-number": 42,
      ...overrides,
    },
  });
}

describe("POST /api/csp-report", () => {
  it("accepts the legacy report-uri shape and logs one redacted line", async () => {
    const res = await POST(report(legacyBody()));

    expect(res.status).toBe(204);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(warn).toHaveBeenCalledTimes(1);

    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain("img-src");
    expect(line).toContain("https://cdn.example.net/a.png");
    expect(line).toContain("https://chat.example.com/c/7");
    // The query string is where a document URL leaks a token, and the fragment
    // can carry one too; neither may reach a log line.
    expect(line).not.toContain("secret");
    expect(line).not.toContain("x=1");
    expect(line).not.toContain("#frag");
  });

  it("accepts the report-to batch shape and ignores other report types", async () => {
    const body = JSON.stringify([
      {
        type: "csp-violation",
        url: "https://chat.example.com/",
        body: {
          documentURL: "https://chat.example.com/",
          blockedURL: "inline",
          effectiveDirective: "script-src",
          disposition: "report",
        },
      },
      {
        type: "deprecation",
        url: "https://chat.example.com/",
        body: { id: "something-else" },
      },
    ]);

    const res = await POST(report(body, { type: REPORT_TO }));

    expect(res.status).toBe(204);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("script-src blocked inline");
  });

  it("answers 204 for a body it cannot read, so no reporter retries", async () => {
    expect((await POST(report("{not json"))).status).toBe(204);
    expect((await POST(report(JSON.stringify({ "csp-report": {} })))).status).toBe(204);
    expect((await POST(report(JSON.stringify({ nothing: true })))).status).toBe(204);
    expect(warn).not.toHaveBeenCalled();
  });

  it("caps how many lines one request can add", async () => {
    const many = Array.from({ length: MAX_REPORTS_PER_REQUEST + 10 }, () => ({
      type: "csp-violation",
      body: {
        documentURL: "https://chat.example.com/",
        blockedURL: "https://evil.example/x",
        effectiveDirective: "img-src",
      },
    }));

    const res = await POST(report(JSON.stringify(many), { type: REPORT_TO }));

    expect(res.status).toBe(204);
    expect(warn).toHaveBeenCalledTimes(MAX_REPORTS_PER_REQUEST);
  });

  it("refuses an oversize body before parsing it", async () => {
    const huge = JSON.stringify({ "csp-report": { pad: "x".repeat(MAX_CSP_REPORT_BYTES) } });

    // Declared up front: refused from the header alone.
    const declared = await POST(report("{}", { length: huge.length }));
    expect(declared.status).toBe(413);

    // And again on the decoded length when nothing was declared (chunked).
    const undeclared = await POST(report(huge));
    expect(undeclared.status).toBe(413);
    expect(warn).not.toHaveBeenCalled();
  });

  it("refuses a media type that is not a CSP report", async () => {
    expect((await POST(report("{}", { type: "application/json" }))).status).toBe(415);
    expect((await POST(report("{}", { type: null }))).status).toBe(415);
    expect(warn).not.toHaveBeenCalled();
  });

  it("accepts a charset parameter on either report media type", async () => {
    // Engines differ on whether they append one; a 415 here would silently
    // drop every report from that engine, which is the exact failure mode this
    // endpoint exists to remove.
    expect(
      (await POST(report(legacyBody(), { type: "application/csp-report; charset=utf-8" })))
        .status,
    ).toBe(204);
    expect(
      (
        await POST(
          report("[]", { type: "application/reports+json; charset=UTF-8" }),
        )
      ).status,
    ).toBe(204);
  });

  it("refuses a cross-site initiator", async () => {
    const res = await POST(report(legacyBody(), { site: "cross-site" }));
    expect(res.status).toBe(403);
    expect(warn).not.toHaveBeenCalled();
  });
});

// N13 (QA, at 9f7b43a): the cap compared `raw.length` (UTF-16 units) with a
// constant named in bytes, so a 32157-byte body of 3-byte characters passed a
// "16 KB" check. Content-Length is bytes, so the decoded body is measured in
// bytes too.
describe("the body cap is bytes, not UTF-16 units", () => {
  it("refuses a chunked body that is under the unit cap but over the byte cap", async () => {
    const body = JSON.stringify({ "csp-report": { pad: "\u00e9".repeat(9000) } });

    expect(body.length).toBeLessThan(MAX_CSP_REPORT_BYTES);
    expect(new TextEncoder().encode(body).length).toBeGreaterThan(MAX_CSP_REPORT_BYTES);

    const res = await POST(report(body));

    expect(res.status).toBe(413);
    expect(warn).not.toHaveBeenCalled();
  });
});

// N12 (QA, at 9f7b43a): the caps bound one request, not one client, and there is
// no rate limiter here — so a 16 KB body wrote ~16 KB of log (~13 GB/day at 10
// req/s). Disk is the exposure, so the output is budgeted per request.
describe("output is budgeted, not just the input", () => {
  it("stops writing once one request's log budget is spent", async () => {
    const long = (n: number) => `https://evil.example/${"a".repeat(190)}?i=${n}`;
    const many = Array.from({ length: MAX_REPORTS_PER_REQUEST }, (_, i) => ({
      type: "csp-violation",
      body: {
        documentURL: long(i),
        blockedURL: long(i),
        effectiveDirective: "img-src",
      },
    }));

    const res = await POST(report(JSON.stringify(many), { type: REPORT_TO }));

    expect(res.status).toBe(204);
    const lines = (warn.mock.calls as unknown[][]).map((call) => String(call[0]));
    expect(lines.length).toBeLessThan(MAX_REPORTS_PER_REQUEST);
    expect(lines.length).toBeGreaterThan(0);

    const written = lines.reduce(
      (sum, line) => sum + new TextEncoder().encode(line).length + 1,
      0,
    );
    expect(written).toBeLessThanOrEqual(MAX_LOG_BYTES_PER_REQUEST);
    // A real report (< 2 KB) is never affected by this.
    expect(
      (await POST(report(legacyBody()))).status,
    ).toBe(204);
  });
});
