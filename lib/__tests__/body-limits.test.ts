import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import {
  MAX_JSON_BYTES,
  MAX_MULTIPART_SLACK_BYTES,
  MAX_UPLOAD_BYTES,
  rejectOversizedBody,
  uploadedBytes,
} from "@/lib/route-helpers";

// S-4 — the body-cap helpers, unit level.
//
// `rejectOversizedBody` decides on headers only, so it is pure and cheap: it is
// the check that runs *before* anything is buffered. `uploadedBytes` is the
// second, exact check that runs after `formData()` in case the client lied
// about (or never sent) a `Content-Length`.

function requestWithLength(length: string | null): NextRequest {
  const headers: Record<string, string> = {};
  if (length !== null) headers["content-length"] = length;
  return new NextRequest("http://localhost/api/x", { method: "POST", headers });
}

describe("rejectOversizedBody", () => {
  it("allows a request that declares no length (chunked upload)", () => {
    expect(rejectOversizedBody(requestWithLength(null), MAX_JSON_BYTES, "json")).toBeNull();
  });

  it("allows a request exactly at the limit", () => {
    expect(
      rejectOversizedBody(requestWithLength(String(MAX_JSON_BYTES)), MAX_JSON_BYTES, "json"),
    ).toBeNull();
  });

  it("refuses one byte over the JSON limit with 413 bad_request", async () => {
    const res = rejectOversizedBody(
      requestWithLength(String(MAX_JSON_BYTES + 1)),
      MAX_JSON_BYTES,
      "json",
    );

    expect(res).not.toBeNull();
    expect(res?.status).toBe(413);
    expect(await res?.json()).toEqual({ code: "bad_request" });
  });

  it("refuses an oversize upload with 413 file_too_large", async () => {
    const res = rejectOversizedBody(
      requestWithLength(String(MAX_UPLOAD_BYTES + MAX_MULTIPART_SLACK_BYTES + 1)),
      MAX_UPLOAD_BYTES + MAX_MULTIPART_SLACK_BYTES,
      "upload",
    );

    expect(res?.status).toBe(413);
    expect(await res?.json()).toEqual({ code: "file_too_large" });
  });

  it("ignores an unparsable Content-Length instead of trusting it", () => {
    expect(
      rejectOversizedBody(requestWithLength("not-a-number"), MAX_JSON_BYTES, "json"),
    ).toBeNull();
  });
});

describe("uploadedBytes", () => {
  it("counts file parts and text parts", () => {
    const form = new FormData();
    form.append("file", new File([new Uint8Array(10)], "notes.txt"));
    form.append("caption", "abc");

    expect(uploadedBytes(form)).toBe(13);
  });

  it("is zero for an empty form", () => {
    expect(uploadedBytes(new FormData())).toBe(0);
  });
});
