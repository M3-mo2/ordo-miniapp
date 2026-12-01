import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { File as NodeFile, Blob as NodeBlob } from "node:buffer";
import { POST as messagesPost } from "@/app/api/conversations/[cid]/messages/route";
import { POST as uploadsPost } from "@/app/api/conversations/[cid]/uploads/route";
import { POST as sessionPost } from "@/app/api/session/route";
import { SESSION_COOKIE } from "@/lib/session";
import {
  MAX_INIT_DATA_CHARS,
  MAX_JSON_BYTES,
  MAX_UPLOAD_BYTES,
} from "@/lib/route-helpers";

// S-4 — the request body caps, at the route level.
//
// Route Handlers buffer the whole body in memory, so the cap has to be applied
// before the body is touched. Two attacks are pinned here: a declared-oversize
// `Content-Length` (refused from the header alone) and a request that simply
// sends an oversize body without declaring it (refused after parsing, before
// Ordo is called).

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

function context(cid: string): { params: Promise<{ cid: string }> } {
  return { params: Promise.resolve({ cid }) };
}

/** A POST whose `Content-Length` claims `length` bytes but whose body is empty. */
function declaringLength(
  path: string,
  length: number,
  type = "application/json",
): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: {
      cookie: `${SESSION_COOKIE}=${TOKEN}`,
      "sec-fetch-site": "same-origin",
      // S-3(b): the media-type gate runs before the cap, so fixtures have to
      // send the type the route really accepts.
      "content-type": type,
      "content-length": String(length),
    },
  });
}

const originalFile = globalThis.File;
const originalBlob = globalThis.Blob;

beforeEach(() => {
  // See app/api/conversations/[cid]/uploads/__tests__/route.test.ts: jsdom's
  // File/Blob fail undici's brand assertion inside `req.formData()`.
  globalThis.File = NodeFile as unknown as typeof File;
  globalThis.Blob = NodeBlob as unknown as typeof Blob;

  vi.stubEnv("ORDO_API_URL", ORDO_URL);
  vi.stubEnv("ORDO_API_KEY", API_KEY);
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  globalThis.File = originalFile;
  globalThis.Blob = originalBlob;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("upload body cap", () => {
  it("413s on a declared oversize Content-Length without touching the body", async () => {
    const res = await uploadsPost(
      declaringLength(
        "/api/conversations/c1/uploads",
        MAX_UPLOAD_BYTES + 1024 * 1024,
        "multipart/form-data; boundary=----ordoUploadBoundary",
      ),
      context("c1"),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "file_too_large" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("413s an oversize file that arrives without a declared length", async () => {
    // A chunked body declares no `Content-Length`, so the header check cannot
    // see it: the cap has to be re-applied to the parsed form. Built as raw
    // multipart text so the body really is parsed rather than handed over.
    const boundary = "----ordoOversizeBoundary";
    const payload = "a".repeat(MAX_UPLOAD_BYTES + 1);
    const body =
      `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="file"; filename="big.bin"\r\n' +
      "Content-Type: application/octet-stream\r\n\r\n" +
      `${payload}\r\n` +
      `--${boundary}--\r\n`;

    const res = await uploadsPost(
      new NextRequest("http://localhost/api/conversations/c1/uploads", {
        method: "POST",
        headers: {
          cookie: `${SESSION_COOKIE}=${TOKEN}`,
          "sec-fetch-site": "same-origin",
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        body,
      }),
      context("c1"),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "file_too_large" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("JSON body cap", () => {
  it("413s an oversize turn body", async () => {
    const res = await messagesPost(
      declaringLength("/api/conversations/c1/messages", MAX_JSON_BYTES + 1),
      context("c1"),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "bad_request" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("413s an oversize /api/session body and keeps the existing session", async () => {
    const res = await sessionPost(
      declaringLength("/api/session", MAX_JSON_BYTES + 1),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "bad_request" });
    // A cap rejection is not a failed sign-in: do not clear the cookie.
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("413s an absurdly long initData inside an otherwise small body", async () => {
    const res = await sessionPost(
      new NextRequest("http://localhost/api/session", {
        method: "POST",
        // A real sign-in carries the old cookie: without it `set-cookie` is
        // null whether or not the route clears it, so the assertion below
        // could never fail. Same-origin because a POST here is guarded.
        headers: {
          cookie: `${SESSION_COOKIE}=${TOKEN}`,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        body: JSON.stringify({ initData: "a".repeat(MAX_INIT_DATA_CHARS + 1) }),
      }),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "bad_request" });
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still exchanges a normal session (regression guard for the cap)", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ token: TOKEN, user: { id: 7 } }),
    );

    const res = await sessionPost(
      new NextRequest("http://localhost/api/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ initData: "query_id=AAE&hash=abc" }),
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user: { id: 7 } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("a declared oversize length is refused from the header alone", () => {
  type NextRequestInit = NonNullable<ConstructorParameters<typeof NextRequest>[1]>;

  /**
   * A body that counts every read and fails the test if one happens. A cap
   * enforced from `Content-Length` must decide before the stream is touched;
   * the existing cases only assert that by sending no body at all.
   *
   * `highWaterMark: 0` is load-bearing: with the default queue the stream pulls
   * its source once, eagerly, as soon as a microtask runs — no reader involved
   * — so a default stream would report one read even when nothing consumed it.
   */
  function unreadableBody(): { body: ReadableStream<Uint8Array>; reads: () => number } {
    let reads = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          reads += 1;
          controller.error(new Error("body read past a declared oversize length"));
        },
      },
      { highWaterMark: 0 },
    );
    return { body, reads: () => reads };
  }

  function oversizeRequest(
    path: string,
    length: number,
    type: string,
    body: ReadableStream<Uint8Array>,
  ): NextRequest {
    return new NextRequest(`http://localhost${path}`, {
      method: "POST",
      headers: {
        cookie: `${SESSION_COOKIE}=${TOKEN}`,
        "sec-fetch-site": "same-origin",
        "content-type": type,
        "content-length": String(length),
      },
      body,
      duplex: "half",
    } as unknown as NextRequestInit);
  }

  it("413s an oversize turn with zero reads of the body stream", async () => {
    const { body, reads } = unreadableBody();

    const res = await messagesPost(
      oversizeRequest("/api/conversations/c1/messages", MAX_JSON_BYTES + 1, "application/json", body),
      context("c1"),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "bad_request" });
    expect(reads()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("413s an oversize upload with zero reads of the body stream", async () => {
    const { body, reads } = unreadableBody();

    const res = await uploadsPost(
      oversizeRequest(
        "/api/conversations/c1/uploads",
        MAX_UPLOAD_BYTES + 1024 * 1024,
        "multipart/form-data; boundary=----ordo",
        body,
      ),
      context("c1"),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "file_too_large" });
    expect(reads()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
