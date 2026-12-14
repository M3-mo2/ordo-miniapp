import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_UPLOAD_BYTES,
  uploadDocument,
  UploadError,
} from "@/lib/upload";

// Task 12: `lib/upload.ts` — the client-side document upload helper.
//
// docs/miniapp-api.md §6: uploading is step 1 of the two-step flow —
// `POST /api/conversations/{cid}/uploads` with a multipart body whose single
// field is named **`file`**. The route returns `{ "filename": "<stored name>" }`
// which the next `messages` call references as `upload`.
//
// This is a **client** module: it calls only the Mini App's own proxy route
// (browser → Next.js → Ordo), never Ordo directly, and never imports
// `lib/ordo.ts`/`lib/session.ts` (Ruling F5 — the service key is server-only).
// `fetch` is stubbed so no network is touched.

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeFile(content: string, name = "notes.txt"): File {
  return new File([content], name, { type: "text/plain" });
}

beforeEach(() => {
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("uploadDocument", () => {
  it("uploads a file and returns the stored filename", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ filename: "notes-1.txt" }));

    const file = makeFile("hello");
    const result = await uploadDocument("c_9f2a1b", file);

    expect(result).toEqual({ filename: "notes-1.txt" });

    const [url, init] = fetchMock.mock.calls.at(-1) ?? [];
    // The proxy route, not Ordo (the browser never calls Ordo).
    expect(String(url)).toBe("/api/conversations/c_9f2a1b/uploads");
    expect(init?.method).toBe("POST");
    // The field is named `file` (docs/miniapp-api.md §4/§6) and carries the
    // exact File the picker produced.
    const body = init?.body as FormData;
    expect(body).toBeInstanceOf(FormData);
    const sent = body.get("file");
    expect(sent).toBeInstanceOf(File);
    expect((sent as File).name).toBe("notes.txt");
    expect(await (sent as File).text()).toBe("hello");
    // The multipart boundary is set by the browser; a client must NOT pin a
    // content type (that would break the boundary).
    expect(new Headers(init?.headers).get("content-type")).toBeNull();
  });

  it("D7: keeps a 429 Retry-After on the UploadError", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "too_many_uploads" }), {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": "1",
        },
      }),
    );

    const error = await uploadDocument("c_1", makeFile("hello")).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(UploadError);
    expect((error as UploadError).code).toBe("too_many_uploads");
    expect((error as UploadError).retryAfterSeconds).toBe(1);
  });

  it("throws UploadError carrying the {code} on failure", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ code: "unsupported_file_type" }, 400),
    );

    const error = await uploadDocument("c_1", makeFile("png-bytes")).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(UploadError);
    expect((error as UploadError).code).toBe("unsupported_file_type");
    expect((error as UploadError).status).toBe(400);
  });

  it("refuses an oversize file locally without issuing a request", async () => {
    const file = makeFile("x");
    Object.defineProperty(file, "size", { value: MAX_UPLOAD_BYTES + 1 });

    await expect(uploadDocument("c_1", file)).rejects.toMatchObject({
      code: "file_too_large",
      status: 413,
    });

    // The whole point: the bytes never start crossing the wire.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps a file_too_large 413 to its code", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "file_too_large" }, 413));

    await expect(uploadDocument("c_1", makeFile("x"))).rejects.toMatchObject({
      code: "file_too_large",
      status: 413,
    });
  });

  it("maps a network failure to the generic error code", async () => {
    fetchMock.mockRejectedValueOnce(new Error("network down"));

    await expect(uploadDocument("c_1", makeFile("x"))).rejects.toMatchObject({
      code: "error",
    });
  });
});
