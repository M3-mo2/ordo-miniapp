import { describe, expect, it } from "vitest";
import {
  MAX_SESSION_TOKEN_CHARS,
  isWellFormedSessionToken,
} from "@/lib/session-token";

// Review F3 — the local check must be the *mint's* grammar, not a narrower
// guess. The reviewed build rejected `=` padding and a fourth segment, so a
// legitimate upstream change would have made every request answer
// `401 invalid_session` while `/api/session` kept storing the same token: a
// re-exchange loop with no working exit.
//
// The documented grammar: 2–4 dot-separated segments of the RFC 7235 token68
// alphabet (`A-Z a-z 0-9 - . _ ~ + /`), optional `=` padding at the end of a
// segment, at most 2048 characters.

describe("isWellFormedSessionToken — the documented mint", () => {
  it("accepts the token Ordo mints today", () => {
    expect(isWellFormedSessionToken("T1.1700000000.abcdef")).toBe(true);
    expect(isWellFormedSessionToken("T1.1797857923.mac")).toBe(true);
  });

  it("accepts a two-segment token (docs §2 `<payload>.<signature>`)", () => {
    expect(isWellFormedSessionToken("eyJhbGciOiJIUzI1NiJ9.c2ln")).toBe(true);
  });

  it("accepts base64 padding", () => {
    expect(isWellFormedSessionToken("T1.1700000000.abc+/def==")).toBe(true);
    expect(isWellFormedSessionToken("T1.1700000000.dGVzdA==")).toBe(true);
  });

  it("accepts a fourth segment", () => {
    expect(isWellFormedSessionToken("T1.1700000000.mac.extra")).toBe(true);
  });

  it("still rejects garbage", () => {
    expect(isWellFormedSessionToken("")).toBe(false);
    // One segment is not a token: there is no signature part.
    expect(isWellFormedSessionToken("single-segment-token")).toBe(false);
    // Empty segments (leading, trailing, doubled dot).
    expect(isWellFormedSessionToken(".abcdef")).toBe(false);
    expect(isWellFormedSessionToken("T1.1700000000.")).toBe(false);
    expect(isWellFormedSessionToken("T1..abcdef")).toBe(false);
    // Five segments is past the documented shape.
    expect(isWellFormedSessionToken("a.b.c.d.e")).toBe(false);
    // A header cannot carry whitespace, and `=` only pads a segment's end.
    expect(isWellFormedSessionToken("T1.1700000000.ab cd")).toBe(false);
    expect(isWellFormedSessionToken("T1.1700000000.a=b")).toBe(false);
    expect(isWellFormedSessionToken("T1.1700000000.ab\ncd")).toBe(false);
    expect(isWellFormedSessionToken("T1.1700000000.abc\u0000")).toBe(false);
    // Non-ASCII.
    expect(isWellFormedSessionToken("T1.1700000000.é")).toBe(false);
  });

  it("bounds the length", () => {
    const segment = "a".repeat(MAX_SESSION_TOKEN_CHARS);
    expect(isWellFormedSessionToken(`T1.${segment}`)).toBe(false);
    expect(isWellFormedSessionToken("a".repeat(MAX_SESSION_TOKEN_CHARS))).toBe(false);
  });
});
