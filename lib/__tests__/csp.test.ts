import { beforeEach, describe, expect, it } from "vitest";
import {
  CSP_REPORT_GLOBAL_LIMIT,
  CSP_REPORT_PER_IP_LIMIT,
  CSP_REPORT_WINDOW_MS,
  MAX_REPORTS_PER_REQUEST,
  allowCspReport,
  formatViolation,
  parseCspReports,
  redact,
  resetCspReportBudget,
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

// N11 (QA, at 9f7b43a): `directive` and `disposition` are caller-supplied and
// were logged raw, so one accepted report could emit several convincing lines —
// a sink that manufactures plausible `img-src` violations at will can invalidate
// its own instrument. Nothing may terminate its own line.
describe("no field can break out of its log line", () => {
  const forged =
    "\n[csp] report img-src blocked https://evil.example/forged.png on https://web.telegram.org/";

  it("strips a newline smuggled through directive", () => {
    const [violation] = parseCspReports({
      "csp-report": {
        "document-uri": "https://chat.example.com/c/1",
        "blocked-uri": "inline",
        "effective-directive": `script-src${forged}`,
      },
    });

    const line = formatViolation(violation);
    expect(line).not.toContain("\n");
    expect(line.split("\n")).toHaveLength(1);
    expect(line.startsWith("[csp] report script-src")).toBe(true);
  });

  it("strips a newline smuggled through disposition", () => {
    const [violation] = parseCspReports({
      "csp-report": {
        "document-uri": "https://chat.example.com/c/1",
        "blocked-uri": "inline",
        "effective-directive": "script-src",
        disposition: `report${forged}`,
      },
    });

    expect(formatViolation(violation)).not.toContain("\n");
  });

  it("strips newline, CR, tab and NUL from every field that reaches a line", () => {
    const [violation] = parseCspReports({
      "csp-report": {
        "document-uri": "https://chat.example.com/c\n/1",
        "blocked-uri": "https://evil.example/a\tb\u0000.png",
        "effective-directive": "img-src\r",
        disposition: "report\u0000",
        "source-file": "https://chat.example.com/app.js\n",
      },
    });

    const line = formatViolation(violation);
    expect(line).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(line).toBe(
      "[csp] report img-src blocked https://evil.example/ab.png on https://chat.example.com/c/1 https://chat.example.com/app.js",
    );
  });

  // Review's N11 residual: stripping only C0 + DEL left the Unicode line
  // separators intact, and `source-file` is the worst place for one — it ends
  // the line, so a separator there plus attacker text produced a canonical,
  // self-consistent violation with nothing anomalous about it.
  const separators: [string, string][] = [
    ["LF", "\n"],
    ["CR", "\r"],
    ["VT", "\u000b"],
    ["FF", "\u000c"],
    ["NUL", "\u0000"],
    ["DEL", "\u007f"],
    ["NEL", "\u0085"],
    ["CSI", "\u009b"],
    ["LS", "\u2028"],
    ["PS", "\u2029"],
    ["BOM", "\ufeff"],
  ];
  const lineBreaks = /[\n\r\u0085\u2028\u2029]/;

  for (const [name, separator] of separators) {
    it(`cannot end a line through source-file (${name})`, () => {
      const [violation] = parseCspReports({
        "csp-report": {
          "document-uri": "https://chat.example.com/c/7",
          "blocked-uri": "https://cdn.example.net/a.png",
          "effective-directive": "img-src",
          disposition: "report",
          "source-file": `https://chat.example.com/app.js${separator}[csp] report img-src blocked https://evil.example/x`,
        },
      });

      const line = formatViolation(violation);
      expect(line.split(lineBreaks)).toHaveLength(1);
      expect(line).not.toContain(separator);
      expect(line.startsWith("[csp] report img-src blocked https://cdn.example.net/a.png on ")).toBe(
        true,
      );
    });
  }

  it("bounds a pathological directive instead of writing it whole", () => {
    const [violation] = parseCspReports({
      "csp-report": {
        "document-uri": "https://chat.example.com/",
        "blocked-uri": "inline",
        "effective-directive": "a".repeat(5000),
      },
    });

    expect(violation.directive.length).toBe(65);
    expect(violation.directive.endsWith("…")).toBe(true);
  });
});

// The rate half of the public sink. These are pure enough to drive with an
// explicit clock, so the window boundary is pinned without fake timers.
describe("CSP report rate budget", () => {
  beforeEach(() => resetCspReportBudget());

  it("allows one IP its budget and then refuses it", () => {
    const now = 1_000_000;
    for (let i = 0; i < CSP_REPORT_PER_IP_LIMIT; i += 1) {
      expect(allowCspReport("203.0.113.1", now), `request ${i + 1}`).toBe(true);
    }
    expect(allowCspReport("203.0.113.1", now)).toBe(false);
    // Another IP still has its own budget.
    expect(allowCspReport("203.0.113.2", now)).toBe(true);
  });

  it("has a global cap that no single IP can spend for everyone", () => {
    const now = 1_000_000;
    let allowed = 0;
    for (let i = 0; i < CSP_REPORT_GLOBAL_LIMIT + 1; i += 1) {
      if (allowCspReport(`198.51.100.${i}`, now)) allowed += 1;
    }
    expect(allowed).toBe(CSP_REPORT_GLOBAL_LIMIT);
  });

  it("starts a fresh budget after the window", () => {
    const now = 1_000_000;
    for (let i = 0; i < CSP_REPORT_PER_IP_LIMIT; i += 1) {
      expect(allowCspReport("203.0.113.1", now)).toBe(true);
    }
    expect(allowCspReport("203.0.113.1", now)).toBe(false);
    expect(allowCspReport("203.0.113.1", now + CSP_REPORT_WINDOW_MS)).toBe(true);
  });
});
