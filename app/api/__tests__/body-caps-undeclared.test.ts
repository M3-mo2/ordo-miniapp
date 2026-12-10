import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as messagesPost } from "@/app/api/conversations/[cid]/messages/route";
import { SESSION_COOKIE } from "@/lib/session";
import {
  MAX_JSON_BYTES,
  MAX_MULTIPART_SLACK_BYTES,
  MAX_UPLOAD_BYTES,
} from "@/lib/route-helpers";
import { POST as sessionPost } from "@/app/api/session/route";
import { POST as uploadsPost } from "@/app/api/conversations/[cid]/uploads/route";

// S-4, the residual case — a body that declares no length.
//
// `rejectOversizedBody` can only read `Content-Length`, and a chunked request
// sends none, so a declared-length check alone let an unbounded body be
// buffered by `req.json()` and then forwarded to Ordo. These drive a real
// `ReadableStream` body: the route has to stop at the cap itself, and a normal
// chunked turn must still go through.

const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";
const TOKEN = "payload.signature";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function context(cid: string): { params: Promise<{ cid: string }> } {
  return { params: Promise.resolve({ cid }) };
}

function sseResponse(): Response {
  return new Response('data: {"delta":"hi"}\n\n', {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** A body sent as two chunks, so the cap has to be crossed inside the read loop. */
function chunked(body: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(body);
  const half = Math.ceil(bytes.byteLength / 2);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, half));
      controller.enqueue(bytes.slice(half));
      controller.close();
    },
  });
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

function turnRequest(body: ReadableStream<Uint8Array>): NextRequest {
  return new NextRequest("http://localhost/api/conversations/c1/messages", {
    method: "POST",
    headers: {
      cookie: `${SESSION_COOKIE}=${TOKEN}`,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body,
    duplex: "half",
  } as unknown as NextRequestInit);
}

/** A chunked POST with no `Content-Length`, which is the case under test. */
function streamRequest(
  path: string,
  contentType: string,
  body: ReadableStream<Uint8Array>,
  cookie?: string,
): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "content-type": contentType,
      "sec-fetch-site": "same-origin",
      ...(cookie === undefined ? {} : { cookie }),
    },
    body,
    duplex: "half",
  } as unknown as NextRequestInit);
}

beforeEach(() => {
  vi.stubEnv("ORDO_API_URL", ORDO_URL);
  vi.stubEnv("ORDO_API_KEY", API_KEY);
  fetchMock = vi.fn<typeof fetch>();
  fetchMock.mockImplementation(async () => sseResponse());
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("JSON body cap: a body that declares no length", () => {
  it.skipIf(!STREAM_BODY_SUPPORTED)(
    "413s a chunked turn body past the cap, without calling Ordo",
    async () => {
      const res = await messagesPost(
        turnRequest(chunked(JSON.stringify({ text: "a".repeat(MAX_JSON_BYTES) }))),
        context("c1"),
      );

      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ code: "bad_request" });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.skipIf(!STREAM_BODY_SUPPORTED)(
    "still forwards a normal chunked turn (regression guard for the cap)",
    async () => {
      const res = await messagesPost(
        turnRequest(chunked(JSON.stringify({ text: "hi" }))),
        context("c1"),
      );

      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await res.body?.cancel();
    },
  );
});

describe("multipart body cap: a body that declares no length", () => {
  const CAP = MAX_UPLOAD_BYTES + MAX_MULTIPART_SLACK_BYTES;

  function uploadStream(): ReadableStream<Uint8Array> {
    const boundary = "----ordoUndeclaredBoundary";
    const body =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="big.txt"\r\n` +
      `Content-Type: text/plain\r\n\r\n` +
      `${"a".repeat(CAP + 1024)}\r\n` +
      `--${boundary}--\r\n`;
    return chunked(body);
  }

  it.skipIf(!STREAM_BODY_SUPPORTED)(
    "413s a chunked upload past the cap, without calling Ordo",
    async () => {
      const res = await uploadsPost(
        streamRequest(
          "/api/conversations/c1/uploads",
          "multipart/form-data; boundary=----ordoUndeclaredBoundary",
          uploadStream(),
          `${SESSION_COOKIE}=${TOKEN}`,
        ),
        context("c1"),
      );

      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ code: "file_too_large" });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

/**
 * A stream that offers `total` bytes in `chunkSize` slices and counts how many
 * it was actually asked for. The count is the point: a 413 alone is not proof
 * that the read stopped at the cap — `req.formData()` would also produce a 413
 * on the route's own size check after buffering all of it.
 */
function countedStream(
  total: number,
  chunkSize: number,
): { stream: ReadableStream<Uint8Array>; pulled: () => number } {
  const slice = new Uint8Array(chunkSize).fill(0x61);
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= total) {
        controller.close();
        return;
      }
      const size = Math.min(chunkSize, total - pulled);
      pulled += size;
      controller.enqueue(size === chunkSize ? slice : slice.slice(0, size));
    },
  });
  return { stream, pulled: () => pulled };
}

describe("the read stops at the cap, it does not buffer the whole body", () => {
  const CHUNK = 64 * 1024;

  it.skipIf(!STREAM_BODY_SUPPORTED)(
    "upload: pulls at most the cap plus one chunk of an offered 3x",
    async () => {
      const cap = MAX_UPLOAD_BYTES + MAX_MULTIPART_SLACK_BYTES;
      const offered = cap * 3;
      const counter = countedStream(offered, CHUNK);

      const res = await uploadsPost(
        streamRequest(
          "/api/conversations/c1/uploads",
          "multipart/form-data; boundary=----ordoUndeclaredBoundary",
          counter.stream,
          `${SESSION_COOKIE}=${TOKEN}`,
        ),
        context("c1"),
      );

      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ code: "file_too_large" });
      expect(fetchMock).not.toHaveBeenCalled();

      // Two chunks of slack: one carries the read past the cap, and the queue
      // keeps one prefetched. What matters is the total, not the exact slice.
      expect(counter.pulled()).toBeLessThanOrEqual(cap + CHUNK * 2);
      expect(counter.pulled(), "a buffering read would pull all of it").toBeLessThan(
        offered,
      );
    },
  );

  // The 1 MiB slice is the coarsest a real client uses (undici reads 64 KiB,
  // a proxy in front of us may hand us more). The cushion is per-chunk, so this
  // case pins the widest honest bound rather than the tightest one.
  it.skipIf(!STREAM_BODY_SUPPORTED)(
    "upload: still bounded when the client sends 1 MiB slices of the same 24 MB",
    async () => {
      const cap = MAX_UPLOAD_BYTES + MAX_MULTIPART_SLACK_BYTES;
      const chunk = 1024 * 1024;
      const offered = 24 * 1024 * 1024;
      const counter = countedStream(offered, chunk);

      const res = await uploadsPost(
        streamRequest(
          "/api/conversations/c1/uploads",
          "multipart/form-data; boundary=----ordoUndeclaredBoundary",
          counter.stream,
          `${SESSION_COOKIE}=${TOKEN}`,
        ),
        context("c1"),
      );

      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ code: "file_too_large" });
      expect(fetchMock).not.toHaveBeenCalled();

      expect(counter.pulled()).toBeLessThanOrEqual(cap + chunk * 2);
      expect(
        counter.pulled(),
        "a buffering read would pull all 24 MiB",
      ).toBeLessThan(offered);
    },
  );

  it.skipIf(!STREAM_BODY_SUPPORTED)(
    "session: pulls at most the JSON cap plus one chunk of an offered 8x",
    async () => {
      const chunk = 8 * 1024;
      const offered = MAX_JSON_BYTES * 8;
      const counter = countedStream(offered, chunk);

      const res = await sessionPost(
        streamRequest("/api/session", "application/json", counter.stream),
      );

      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ code: "bad_request" });

      expect(counter.pulled()).toBeLessThanOrEqual(MAX_JSON_BYTES + chunk * 2);
      expect(counter.pulled()).toBeLessThan(offered);
    },
  );

  it.skipIf(!STREAM_BODY_SUPPORTED)(
    "messages: pulls at most the JSON cap plus one chunk of an offered 8x",
    async () => {
      const chunk = 8 * 1024;
      const offered = MAX_JSON_BYTES * 8;
      const counter = countedStream(offered, chunk);

      const res = await messagesPost(
        turnRequest(counter.stream),
        context("c1"),
      );

      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ code: "bad_request" });
      expect(fetchMock).not.toHaveBeenCalled();

      expect(counter.pulled()).toBeLessThanOrEqual(MAX_JSON_BYTES + chunk * 2);
      expect(
        counter.pulled(),
        "a buffering read would pull all of it",
      ).toBeLessThan(offered);
    },
  );
});

describe("session body cap: a body that declares no length", () => {
  it.skipIf(!STREAM_BODY_SUPPORTED)(
    "413s a chunked sign-in body past the cap, without calling Ordo",
    async () => {
      const res = await sessionPost(
        streamRequest(
          "/api/session",
          "application/json",
          chunked(JSON.stringify({ initData: "a".repeat(MAX_JSON_BYTES) })),
        ),
      );

      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ code: "bad_request" });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});
