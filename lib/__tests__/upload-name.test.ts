import { describe, expect, it } from "vitest";
import { isSafeUploadName, MAX_UPLOAD_NAME_BYTES } from "@/lib/route-helpers";

// S-7 — the upload-name allow-list, unit level.
//
// The name reaches Ordo as `{ upload: "<name>" }` (docs/miniapp-api.md §4),
// carrying our service key. If Ordo joins it to a path, anything with a
// separator or a `..` is an escape, so the check is "a single plain path
// segment or nothing".

describe("isSafeUploadName", () => {
  it.each([
    "notes.txt",
    "photo 1.png",
    "a.b.c.jpg",
    "ünïcode-fïle.txt",
    "UPPER_CASE.PDF",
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
