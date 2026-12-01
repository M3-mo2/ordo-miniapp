import { describe, expect, it } from "vitest";
import { httpsUrl } from "@/lib/url";

// S-13 / F1: React 19 renders href/src verbatim, so every URL we render
// ourselves goes through httpsUrl(). Absolute http(s) only — no
// protocol-relative, no relative, no credentials.
describe("httpsUrl", () => {
  it("accepts absolute http(s) urls", () => {
    expect(httpsUrl("https://t.me/ordo_news")).toBe("https://t.me/ordo_news");
    expect(httpsUrl("http://example.com/a")).toBe("http://example.com/a");
    expect(httpsUrl("  https://t.me/x  ")).toBe("https://t.me/x");
  });

  it("rejects dangerous schemes", () => {
    for (const bad of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://x/y",
    ]) {
      expect(httpsUrl(bad), bad).toBeUndefined();
    }
  });

  it("rejects relative and protocol-relative urls", () => {
    for (const bad of ["/path", "path", "//evil.example/x", "#frag", ""]) {
      expect(httpsUrl(bad), bad).toBeUndefined();
    }
  });

  it("rejects credentials embedded in the url", () => {
    // https://t.me@evil.example looks like t.me to a human, but the host is evil.
    expect(httpsUrl("https://t.me@evil.example/x")).toBeUndefined();
    expect(httpsUrl("https://user:pw@t.me/x")).toBeUndefined();
  });

  it("rejects non-strings and whitespace", () => {
    for (const bad of [undefined, null, 42, {}, [], "   "]) {
      expect(httpsUrl(bad)).toBeUndefined();
    }
  });
});
