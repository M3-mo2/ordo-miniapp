import { describe, expect, it } from "vitest";
import { isSafeUploadName, MAX_UPLOAD_NAME_BYTES } from "@/lib/route-helpers";

// S-7 — the upload-name allow-list, unit level.
//
// The name reaches Ordo as `{ upload: "<name>" }` (docs/miniapp-api.md §4),
// carrying our service key. If Ordo joins it to a path, anything with a
// separator or a `..` is an escape, so the check is "a single plain path
// segment or nothing". The encoded forms are checked by decoding once: the
// literal rule cannot see `%2e%2e%2f`, and one decode pass is what any decoder
// downstream would do.

describe("isSafeUploadName", () => {
  it.each([
    "notes.txt",
    "photo 1.png",
    "a.b.c.jpg",
    "ünïcode-fïle.txt",
    "UPPER_CASE.PDF",
    "50%-off.txt",
    "a%20b.txt",
    "a%2Etxt",
  ])("accepts %s", (name) => {
    expect(isSafeUploadName(name)).toBe(true);
  });

  it.each([
    ["../x", "traversal"],
    ["..", "parent directory"],
    [".", "current directory"],
    ["a..b", "embedded traversal"],
    ["a/b", "path separator"],
    ["a\\b", "windows separator"],
    ["/etc/passwd", "absolute path"],
    ["a\0b", "NUL byte"],
    ["a\tb", "tab"],
    ["a\nb", "newline"],
    ["", "empty"],
    ["%2e%2e%2fetc%2fpasswd", "fully encoded traversal"],
    ["%2E%2E%2Fetc%2Fpasswd", "fully encoded traversal, upper case"],
    ["%2E%2E%5Cwindows%5Cwin.ini", "fully encoded windows traversal"],
    ["a%00b", "encoded NUL"],
    ["%2Fetc%2Fpasswd", "encoded absolute path"],
  ])("rejects %j (%s)", (name) => {
    expect(isSafeUploadName(name)).toBe(false);
  });

  it("accepts a name exactly at the length cap", () => {
    expect(isSafeUploadName("a".repeat(MAX_UPLOAD_NAME_BYTES))).toBe(true);
  });

  it("rejects a 300-character name", () => {
    expect(isSafeUploadName("a".repeat(300))).toBe(false);
  });
});
