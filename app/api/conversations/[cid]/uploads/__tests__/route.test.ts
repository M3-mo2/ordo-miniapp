import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { File as NodeFile, Blob as NodeBlob } from "node:buffer";
import { POST as uploadsPost } from "@/app/api/conversations/[cid]/uploads/route";
import { SESSION_COOKIE } from "@/lib/session";

// Task 12 (Ruling F7): the multipart uploads pipe-through proxy route.
//
// Browser → this Next.js route → Ordo `POST /api/conversations/{cid}/uploads`
// (no CORS, the service key is server-only). The route:
//   - 401s `{ code: "bad_session" }` on a missing cookie **without** calling Ordo,
//   - reads the incoming multipart `FormData` and forwards it to Ordo with the
//     session bearer, without pinning a `Content-Type` (the multipart boundary
//     is set automatically by fetch/FormData — Ruling F7),
//   - returns Ordo's status + JSON verbatim, including `unsupported_file_type`
//     (400) and `file_too_large` (413),
//   - maps a non-Ordo failure to `502 { code: "error" }`.
//
// Test-environment note: `req.formData()` parses multipart with the Node/undici
// `File` brand, but vitest's jsdom environment replaces the global `File`/`Blob`
// with jsdom's (unrelated, incompatible) classes — undici's brand assertion then
// rejects the parsed `File`. This is purely a jsdom-vs-undici artifact (in a
// real Next runtime the globals match). The helpers below restore Node's
// `File`/`Blob` for the duration of this file so the route is exercised against
// a genuinely parsed multipart body.

const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";
const TOKEN = "payload.signature";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Builds a real `multipart/form-data` request body (field name `file`), so the
 * route's `req.formData()` performs an actual parse.
 */
function uploadRequest(
  cid: string,
  options: {
    withSession?: boolean;
    filename?: string;
    content?: string;
    field?: string;
  } = {},
): NextRequest {
  const {
    withSession = true,
    filename = "notes.txt",
    content = "hello",
    field = "file",
  } = options;
  const boundary = "----ordoUploadBoundary";
  const body =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${field}"; filename="${filename}"\r\n` +
    `Content-Type: text/plain\r\n\r\n` +
    `${content}\r\n` +
    `--${boundary}--\r\n`;
  return new NextRequest(
    `http://localhost/api/conversations/${cid}/uploads`,
    {
      method: "POST",
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`,
        ...(withSession ? { cookie: `${SESSION_COOKIE}=${TOKEN}`, "sec-fetch-site": "same-origin" } : {}),
      },
      body,
    },
  );
}

type NextRequestInit = NonNullable<ConstructorParameters<typeof NextRequest>[1]>;

/** Node's `Request` wants `duplex` for a stream body; a runtime may reject both. */
const STREAM_BODY_SUPPORTED = (() => {
  try {
    new Request("http://localhost/probe", {
      method: "POST",
      body: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
      duplex: "half",
    } as RequestInit);
    return true;
  } catch {
    return false;
  }
})();

/**
 * The same multipart body as `uploadRequest`, sent as a chunked stream with no
 * `Content-Length` — the shape `req.formData()` would buffer unbounded and
 * `readFormDataCapped` has to parse from the bytes it pulled itself.
 */
function streamUpload(cid: string): NextRequest {
  const boundary = "----ordoUploadBoundary";
  const text =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="notes.txt"\r\n` +
    `Content-Type: text/plain\r\n\r\n` +
    `hello\r\n` +
    `--${boundary}--\r\n`;
  const bytes = new TextEncoder().encode(text);
  const half = Math.ceil(bytes.byteLength / 2);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, half));
      controller.enqueue(bytes.slice(half));
      controller.close();
    },
  });
  return new NextRequest(`http://localhost/api/conversations/${cid}/uploads`, {
    method: "POST",
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      cookie: `${SESSION_COOKIE}=${TOKEN}`,
      "sec-fetch-site": "same-origin",
    },
    body,
    duplex: "half",
  } as unknown as NextRequestInit);
}

/** Next 16 dynamic route context: `params` is a Promise of the route params. */
function context(cid: string): { params: Promise<{ cid: string }> } {
  return { params: Promise.resolve({ cid }) };
}

const originalFile = globalThis.File;
const originalBlob = globalThis.Blob;
const originalFormData = globalThis.FormData;

/**
 * Node's (undici) `FormData` constructor, recovered from a parsed response.
 * jsdom's `FormData.append` coerces a Node `File` to a plain `Blob`, dropping
 * `.name`; undici's keeps it, which is what the route uses in production. The
 * route is exercised against the real implementation, not the jsdom shim.
 */
async function nodeFormDataConstructor(): Promise<typeof FormData> {
  const parsed = await new Response(
    '--P\r\nContent-Disposition: form-data; name="x"\r\n\r\n1\r\n--P--\r\n',
    { headers: { "content-type": "multipart/form-data; boundary=P" } },
  ).formData();
  return parsed.constructor as typeof FormData;
}

beforeEach(async () => {
  // Restore Node's File/Blob/FormData so the multipart body round-trips (see
  // the file header). Scoped to this test file.
  globalThis.File = NodeFile as unknown as typeof File;
  globalThis.Blob = NodeBlob as unknown as typeof Blob;
  globalThis.FormData = await nodeFormDataConstructor();

  vi.stubEnv("ORDO_API_URL", ORDO_URL);
  vi.stubEnv("ORDO_API_KEY", API_KEY);
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  globalThis.File = originalFile;
  globalThis.Blob = originalBlob;
  globalThis.FormData = originalFormData;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("POST /api/conversations/[cid]/uploads", () => {
  it("401s without a session and does not call Ordo", async () => {
    const res = await uploadsPost(
      uploadRequest("c1", { withSession: false }),
      context("c1"),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "bad_session" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards the multipart form and the session to Ordo", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ filename: "notes.txt" }));

    const res = await uploadsPost(uploadRequest("c_9f2a1b"), context("c_9f2a1b"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ filename: "notes.txt" });
    // Upload metadata is per-session, like every other proxied body.
    expect(res.headers.get("cache-control")).toBe("no-store");

    const [url, init] = fetchMock.mock.calls.at(-1) ?? [];
    expect(String(url)).toBe(`${ORDO_URL}/api/conversations/c_9f2a1b/uploads`);
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("x-api-key")).toBe(API_KEY);
    // The body is re-serialised from the verified form (finding 1), so no
    // Content-Type is pinned here: fetch generates the multipart boundary.
    expect(headers.get("content-type")).toBeNull();

    const body = init?.body as FormData;
    expect(body).toBeInstanceOf(FormData);
    expect([...body.keys()]).toEqual(["file"]);
    const uploaded = body.get("file") as File;
    expect(uploaded.name).toBe("notes.txt");
    expect(await uploaded.text()).toBe("hello");
  });

  it("passes through an unsupported_file_type 400", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ code: "unsupported_file_type" }, 400),
    );

    const res = await uploadsPost(uploadRequest("c1"), context("c1"));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: "unsupported_file_type" });
  });

  it("passes through a file_too_large 413", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "file_too_large" }, 413));

    const res = await uploadsPost(uploadRequest("c1"), context("c1"));

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "file_too_large" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it.skipIf(!STREAM_BODY_SUPPORTED)(
    "parses and forwards an upload that declares no length",
    async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ filename: "notes.txt" }));

      const res = await uploadsPost(streamUpload("c1"), context("c1"));

      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const body = (fetchMock.mock.calls.at(-1)?.[1]?.body ?? {}) as FormData;
      expect(body).toBeInstanceOf(FormData);
      const uploaded = body.get("file") as File;
      expect(uploaded.name).toBe("notes.txt");
      expect(await uploaded.text()).toBe("hello");
    },
  );

  it("maps a non-Ordo failure to 502 error without leaking internals", async () => {
    fetchMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:8080"));

    const res = await uploadsPost(uploadRequest("c1"), context("c1"));

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "error" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
