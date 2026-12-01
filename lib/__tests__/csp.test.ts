import { describe, expect, it } from "vitest";
import {
  MAX_REPORTS_PER_REQUEST,
  formatViolation,
  parseCspReports,
  redact,
} from "@/lib/csp";

// The pure half of the CSP sink. Reports are attacker-influenced — the blocked
// URL is picked by whatever document triggered the violation — so these pin the
// two rules that matter: unknown input is dropped rather than trusted, and no
// URL reaches a log with its query, fragment, or full length intact.

describe("redact", () => {
  it("keeps origin and path, drops query and fragment", () => {
    expect(redact("https://chat.example.com/c/12?tok=abc#top")).toBe(
      "https://chat.example.com/c/12",
    );
  });

  it("keeps non-URL tokens, which is where the interesting violations are", () => {
    expect(redact("inline")).toBe("inline");
    expect(redact("eval")).toBe("eval");
    expect(redact("data")).toBe("data");
    expect(redact("blob:https://chat.example.com/9?x=1")).toBe(
      "https://chat.example.com/9",
    );
  });

  it("bounds the length", () => {
    const long = `https://chat.example.com/${"a".repeat(500)}`;
    const out = redact(long);
    expect(out.length).toBe(201);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("parseCspReports", () => {
  it("reads the legacy hyphenated shape", () => {
    const [violation] = parseCspReports({
      "csp-report": {
        "document-uri": "https://chat.example.com/",
        "blocked-uri": "https://cdn.example.net/a.png",
        "effective-directive": "img-src",
        disposition: "report",
        "source-file": "https://chat.example.com/app.js",
        "line-number": 7,
      },
    });

    expect(violation).toEqual({
      directive: "img-src",
      blocked: "https://cdn.example.net/a.png",
      document: "https://chat.example.com/",
      disposition: "report",
      source: "https://chat.example.com/app.js",
      line: 7,
    });
  });

  it("falls back to violated-directive when effective-directive is absent", () => {
    const [violation] = parseCspReports({
      "csp-report": {
        "document-uri": "https://chat.example.com/",
        "blocked-uri": "inline",
        "violated-directive": "script-src 'self'",
      },
    });

    expect(violation.directive).toBe("script-src 'self'");
    expect(violation.disposition).toBe("report");
    expect(violation.source).toBeNull();
    expect(violation.line).toBeNull();
  });

  it("reads the report-to batch shape and skips other types", () => {
    const violations = parseCspReports([
      { type: "deprecation", body: { id: "x" } },
      {
        type: "csp-violation",
        body: {
          documentURL: "https://chat.example.com/",
          blockedURL: "inline",
          effectiveDirective: "script-src",
          lineNumber: 3,
        },
      },
      "not an object",
    ]);

    expect(violations).toHaveLength(1);
    expect(violations[0].directive).toBe("script-src");
    expect(violations[0].line).toBe(3);
  });

  it("yields nothing for a report missing the fields we need", () => {
    expect(parseCspReports({ "csp-report": { "document-uri": "https://x/" } })).toEqual([]);
    expect(parseCspReports({ "csp-report": "string" })).toEqual([]);
    expect(parseCspReports(null)).toEqual([]);
    expect(parseCspReports("string")).toEqual([]);
    expect(parseCspReports([])).toEqual([]);
  });

  it("bounds a batch", () => {
    const batch = Array.from({ length: MAX_REPORTS_PER_REQUEST + 5 }, () => ({
      type: "csp-violation",
      body: { documentURL: "https://x/", blockedURL: "inline", effectiveDirective: "img-src" },
    }));

    expect(parseCspReports(batch)).toHaveLength(MAX_REPORTS_PER_REQUEST);
  });
});

describe("formatViolation", () => {
  it("produces one searchable line with a stable prefix", () => {
    const line = formatViolation({
      directive: "img-src",
      blocked: "https://cdn.example.net/a.png",
      document: "https://chat.example.com/",
      disposition: "report",
      source: "https://chat.example.com/app.js",
      line: 4,
    });

    expect(line).toBe(
      "[csp] report img-src blocked https://cdn.example.net/a.png on https://chat.example.com/ https://chat.example.com/app.js:4",
    );
  });
});
