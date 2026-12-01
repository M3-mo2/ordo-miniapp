import { describe, expect, it } from "vitest";
import { uploadErrorMessage } from "@/components/composer";
import { UploadError } from "@/lib/upload";

// N10: the upload route answers the same account/session refusals as every
// other user-scoped route (docs §6). A dead cookie is not a bad file, so the
// copy must not blame the upload or promise a retry that cannot succeed.

describe("the upload toast copy for account/session refusals", () => {
  it("does not blame the file for an expired session", () => {
    const copy = uploadErrorMessage(new UploadError("bad_session", 401));
    expect(copy).toMatch(/session expired/i);
    expect(copy).toMatch(/wasn't uploaded/i);
    expect(copy).not.toMatch(/try again/i);
    expect(copy).not.toMatch(/couldn't upload/i);
  });

  it("says the conversation is gone for a stale id", () => {
    const copy = uploadErrorMessage(new UploadError("not_found", 404));
    expect(copy).toMatch(/conversation is gone/i);
    expect(copy).not.toMatch(/try again/i);
  });

  it("keeps the generic line for a transport failure", () => {
    const copy = uploadErrorMessage(new UploadError("error", 0));
    expect(copy).toMatch(/couldn't upload/i);
  });
});
