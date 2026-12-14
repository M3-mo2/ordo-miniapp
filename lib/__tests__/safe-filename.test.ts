import { describe, expect, it } from "vitest";
import { sanitizeFileName } from "@/lib/safe-filename";

describe("sanitizeFileName", () => {
  it("strips a U+202E override and keeps the real extension", () => {
    const spoofed = "\u202Egpj.exe";
    expect(sanitizeFileName(spoofed)).toBe("gpj.exe");
    expect(sanitizeFileName(spoofed)).not.toContain("\u202E");
  });

  it("strips the whole bidi control set wherever it appears", () => {
    const name =
      "\u061C\u202Aev\u202Bil\u202C\u202D\u202E\u2066\u2067\u2068\u2069\u200E\u200F\uFEFF.txt";
    expect(sanitizeFileName(name)).toBe("evil.txt");
  });

  it("leaves ordinary names, including Arabic, untouched", () => {
    expect(sanitizeFileName("report #2.pdf")).toBe("report #2.pdf");
    expect(sanitizeFileName("تقرير.pdf")).toBe("تقرير.pdf");
  });
});
