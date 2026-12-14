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
const originalFormData = globalThis.FormData;

/** Node's (undici) FormData constructor; jsdom's drops a File's `.name`. */
async function nodeFormDataConstructor(): Promise<typeof FormData> {
  const parsed = await new Response(
    '--P\r\nContent-Disposition: form-data; name="x"\r\n\r\n1\r\n--P--\r\n',
    { headers: { "content-type": "multipart/form-data; boundary=P" } },
  ).formData();
  return parsed.constructor as typeof FormData;
}

beforeEach(async () => {
  // jsdom's File/Blob/FormData fail undici's brand assertions inside
  // `req.formData()` and drop the File name on append.
  globalThis.File = NodeFile as unknown as typeof File;
  globalThis.Blob = NodeBlob as unknown as typeof Blob;
  globalThis.FormData = await nodeFormDataConstructor();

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
  globalThis.FormData = originalFormData;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("uploads: the multipart filename", () => {
  it("forwards a plain name unchanged", async () => {
    const res = await uploadsPost(uploadRequest("notes.txt"), context("c1"));

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // QA's five, verbatim: the encoded-traversal and NUL names are the ones their
  // file added, and the unit test only reached them indirectly (the encoded form
  // fails on `..`, the NUL on the C0 check), so both are pinned here, at the
  // route that forwards the name.
  const hostile = [
    "../../etc/passwd",
    "..%2F..%2Fapi%2Fme",
    "..\\..\\windows\\win.ini",
    "a\0b",
    "../",
    "a".repeat(300),
    "%2e%2e%2fetc%2fpasswd",
    "%2E%2E%5Cwindows%5Cwin.ini",
  ];

  // The complement, so the encoded rule cannot be satisfied by refusing every
  // name with a `%` in it: a `%` that is not a traversal escape still uploads.
  it("forwards a percent sign that decodes to nothing dangerous", async () => {
    const res = await uploadsPost(uploadRequest("50%-off.txt"), context("c1"));

    expect(res.status).toBe(200);
    const uploaded = (await forwardedForm()).get("file");
    expect(uploaded).not.toBeNull();
    expect((uploaded as File).name).toBe("50%-off.txt");
  });

  for (const name of hostile) {
    it(`400s ${JSON.stringify(name)} without calling Ordo`, async () => {
      const res = await uploadsPost(uploadRequest(name), context("c1"));

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ code: "bad_upload" });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }
});

// S-7 residual: checking `form.get("file")` only covered the part we read. A
// body can carry a second file part, and that one travelled to Ordo unchanged
// with the service key attached — the same traversal name, one part over. These
// pin the whole body, not the one field.

function twoParts(second: { name: string; filename: string }): NextRequest {
  const body =
    `--${BOUNDARY}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="notes.txt"\r\n` +
    "Content-Type: text/plain\r\n\r\n" +
    "hello\r\n" +
    `--${BOUNDARY}\r\n` +
    `Content-Disposition: form-data; name="${second.name}"; filename="${second.filename}"\r\n` +
    "Content-Type: text/plain\r\n\r\n" +
    "hello\r\n" +
    `--${BOUNDARY}--\r\n`;

  return new NextRequest("http://localhost/api/conversations/c1/uploads", {
    method: "POST",
    headers: {
      cookie: `${SESSION_COOKIE}=${TOKEN}`,
      "sec-fetch-site": "same-origin",
      "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
    },
    body,
  });
}

/**
 * The multipart form the route actually handed to Ordo. The route re-serialises
 * the parsed form with the verified names (finding 1), so the body is a
 * `FormData`, not the original bytes.
 */
async function forwardedForm(): Promise<FormData> {
  const sent = fetchMock.mock.calls[0]?.[1]?.body as FormData;
  expect(sent).toBeInstanceOf(FormData);
  return sent;
}

describe("uploads: a second file part beside `file`", () => {
  it("400s a traversal name on the extra part, without calling Ordo", async () => {
    const res = await uploadsPost(
      twoParts({ name: "file2", filename: "../../etc/passwd" }),
      context("c1"),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: "bad_upload" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("400s a safe-named extra file part too: an unread part is not forwarded", async () => {
    const res = await uploadsPost(
      twoParts({ name: "file2", filename: "notes.txt" }),
      context("c1"),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: "bad_upload" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards one `file` part, and nothing the route did not read", async () => {
    const res = await uploadsPost(uploadRequest("notes.txt"), context("c1"));

    expect(res.status).toBe(200);
    const sent = await forwardedForm();
    expect([...sent.keys()]).toEqual(["file"]);
    const uploaded = sent.get("file");
    expect(uploaded).not.toBeNull();
    expect((uploaded as File).name).toBe("notes.txt");
  });
});
