import { describe, expect, it } from "vitest";
import { encodeCid } from "@/lib/cid";

describe("encodeCid", () => {
  it("admits the documented and everyday id shapes", () => {
    // docs/miniapp-api.md §4-§5 id examples, plus dotted/slug forms the app
    // already relies on (chat_2026.10.23 stays legal on purpose: a trailing or
    // interior dot is a distinct segment and cannot rewrite the path).
    for (const cid of [
      "a_new",
      "c_9f2a1b",
      "own",
      "abc",
      "Abc9",
      "a-b",
      "a_b",
      "a.b",
      "chat_2026.10.23",
      "abc.",
      "0",
    ]) {
      expect(encodeCid(cid), cid).toBe(cid);
    }
  });

  it("is the identity on everything it admits", () => {
    // The admitted class is a subset of RFC 3986 unreserved, so encodeURIComponent
    // must not change a single admitted value. If this ever fails, the class has
    // been widened and the outbound path can be rewritten.
    for (const cid of ["abc", "a.b", "a_b", "a-b", "Abc9", "chat_2026.10.23"]) {
      expect(encodeURIComponent(cid), cid).toBe(cid);
    }
  });

  it("rejects the reproduced traversal and query-injection values", () => {
    for (const cid of [
      "../api/me",
      "..%2F..%2Fapi%2Fme",
      "%2E%2E%2F%2E%2E/api/me",
      "..\\..\\api\\me",
      "abc?admin=1",
      "abc#frag",
      "abc/def",
      "abc%2Fdef",
      "..",
      ".",
      "",
      " ",
      "abc def",
      "abc\ndef",
      "abc\tdef",
    ]) {
      expect(encodeCid(cid), cid).toBeNull();
    }
  });

  it("rejects ids that would resolve as relative references", () => {
    // A leading dot is the only admitted character that changes segment
    // resolution; the first-character rule closes it.
    for (const cid of [".abc", "..abc", "-abc", "~abc"]) {
      expect(encodeCid(cid), cid).toBeNull();
    }
  });

  it("rejects a segment containing '..' (documented availability tradeoff)", () => {
    // Not a security control — `..` cannot cross a segment boundary here. It
    // costs a legitimate `abc..def` a 404; no Ordo example produces one.
    expect(encodeCid("abc..def")).toBeNull();
  });

  it("rejects non-strings", () => {
    expect(encodeCid(undefined)).toBeNull();
    expect(encodeCid(null)).toBeNull();
  });
});
