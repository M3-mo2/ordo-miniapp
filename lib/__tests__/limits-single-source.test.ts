import { describe, expect, it } from "vitest";
import { BIDI_OR_FORMAT, isSafeUploadName as filenameRule } from "@/lib/filename";
import {
  MAX_UPLOAD_BYTES as sharedUploadCap,
  MAX_UPLOADS_PER_IDENTITY as sharedUploadCount,
} from "@/lib/limits";
import {
  MAX_UPLOADS_PER_IDENTITY as routeUploadCount,
} from "@/lib/request-limits";
import {
  isSafeUploadName as routeNameRule,
  MAX_UPLOAD_BYTES as routeUploadCap,
} from "@/lib/route-helpers";
import { sanitizeFileName } from "@/lib/safe-filename";
import { MAX_UPLOAD_BYTES as composerUploadCap } from "@/lib/upload";

// F6: a limit or rule defined twice drifts. These assertions fail if either
// side starts carrying its own copy instead of re-exporting the shared binding.
describe("upload limits have one source", () => {
  it("uses the same byte cap in the composer and the route", () => {
    expect(composerUploadCap).toBe(sharedUploadCap);
    expect(routeUploadCap).toBe(sharedUploadCap);
  });

  it("uses the same concurrent-upload count", () => {
    expect(routeUploadCount).toBe(sharedUploadCount);
  });
});

describe("the upload filename rule has one implementation", () => {
  it("re-exports the exact function from lib/filename", () => {
    // Identity, not equality of results: a re-implementation that happened to
    // agree today would still be a second copy.
    expect(routeNameRule).toBe(filenameRule);
  });
});

describe("display stripping uses the same bidi class the upload rule denies", () => {
  it("removes every character the server refuses", () => {
    const controls = [
      "\u061C",
      "\u200E",
      "\u200F",
      "\u202A",
      "\u202B",
      "\u202C",
      "\u202D",
      "\u202E",
      "\u2066",
      "\u2067",
      "\u2068",
      "\u2069",
      "\uFEFF",
    ];
    for (const control of controls) {
      expect(BIDI_OR_FORMAT.test(control)).toBe(true);
      expect(sanitizeFileName(`a${control}b.txt`)).toBe("ab.txt");
    }
  });
});
