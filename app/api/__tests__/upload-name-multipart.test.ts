import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { File as NodeFile, Blob as NodeBlob } from "node:buffer";
import { POST as uploadsPost } from "@/app/api/conversations/[cid]/uploads/route";
import { SESSION_COOKIE } from "@/lib/session";

// S-7 — the multipart file's *own* name, not just `{ upload }` on a turn.
//
// `isSafeUploadName` guarded the turn field but the uploads route forwarded the
// parsed file unchanged, so `filename="../../etc/passwd"` reached Ordo with the
// service key attached. The name is rejected, never renamed.

const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";
const TOKEN = "payload.signature";
const BOUNDARY = "----ordoNameBoundary";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function context(cid: string): { params: Promise<{ cid: string }> } {
  return { params: Promise.resolve({ cid }) };
}

function multipart(name: string): string {
  return (
    `--${BOUNDARY}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${name}"\r\n` +
    "Content-Type: text/plain\r\n\r\n" +
    "hello\r\n" +
    `--${BOUNDARY}--\r\n`
  );
}

function uploadRequest(name: string): NextRequest {
  return new NextRequest("http://localhost/api/conversations/c1/uploads", {
    method: "POST",
    headers: {
      cookie: `${SESSION_COOKIE}=${TOKEN}`,
      "sec-fetch-site": "same-origin",
      "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
    },
    body: multipart(name),
  });
}

const originalFile = globalThis.File;
const originalBlob = globalThis.Blob;

beforeEach(() => {
  // jsdom's File/Blob fail undici's brand assertion inside `req.formData()`.
  globalThis.File = NodeFile as unknown as typeof File;
  globalThis.Blob = NodeBlob as unknown as typeof Blob;

  vi.stubEnv("ORDO_API_URL", ORDO_URL);
  vi.stubEnv("ORDO_API_KEY", API_KEY);
  fetchMock = vi.fn<typeof fetch>();
  fetchMock.mockImplementation(
    async () =>
      new Response(JSON.stringify({ upload: "stored" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  globalThis.File = originalFile;
  globalThis.Blob = originalBlob;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("uploads: the multipart filename", () => {
  it("forwards a plain name unchanged", async () => {
    const res = await uploadsPost(uploadRequest("notes.txt"), context("c1"));

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  const hostile = [
    "../../etc/passwd",
    "..\\..\\windows\\win.ini",
    "../",
    "a".repeat(300),
  ];

  for (const name of hostile) {
    it(`400s ${JSON.stringify(name)} without calling Ordo`, async () => {
      const res = await uploadsPost(uploadRequest(name), context("c1"));

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ code: "bad_upload" });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }
});
