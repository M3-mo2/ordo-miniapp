import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { File as NodeFile, Blob as NodeBlob } from "node:buffer";
import { POST as messagesPost } from "@/app/api/conversations/[cid]/messages/route";
import { POST as uploadsPost } from "@/app/api/conversations/[cid]/uploads/route";
import { GET as meGet } from "@/app/api/me/route";
import { SESSION_COOKIE } from "@/lib/session";
import { resetProxySlots } from "@/lib/route-helpers";

// S-2 — the key-holding proxies need a concurrency cap, not just a body cap.
//
// A cookie could open many SSE turns at once, and every upload buffers its
// multipart body before Ordo answers. These tests pin the two dimensions the
// limiter adds: one turn and one upload per session, and a configured global
// cap. A slot must also come back on abort — the same class of bug as the
// stream's `releaseOnClose`.

const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";
const TOKEN = "payload.signature";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function sseResponse(): Response {
  return new Response('event: delta\ndata: {"t":"hi"}\n\n', {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function context(cid: string): { params: Promise<{ cid: string }> } {
  return { params: Promise.resolve({ cid }) };
}

function turnRequest(
  signal?: AbortSignal,
  token: string = TOKEN,
): NextRequest {
  return new NextRequest("http://localhost/api/conversations/c1/messages", {
    method: "POST",
    headers: {
      cookie: `${SESSION_COOKIE}=${token}`,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify({ text: "hi" }),
    signal,
  });
}

function uploadRequest(token: string = TOKEN): NextRequest {
  const boundary = "----ordoUploadBoundary";
  const body =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="notes.txt"\r\n` +
    `Content-Type: text/plain\r\n\r\n` +
    `hello\r\n` +
    `--${boundary}--\r\n`;
  return new NextRequest("http://localhost/api/conversations/c1/uploads", {
    method: "POST",
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      cookie: `${SESSION_COOKIE}=${token}`,
      "sec-fetch-site": "same-origin",
    },
    body,
  });
}

function meRequest(token: string): NextRequest {
  return new NextRequest("http://localhost/api/me", {
    method: "GET",
    headers: {
      cookie: `${SESSION_COOKIE}=${token}`,
      "sec-fetch-site": "same-origin",
    },
  });
}

const originalFile = globalThis.File;
const originalBlob = globalThis.Blob;

beforeEach(() => {
  resetProxySlots();
  vi.stubEnv("ORDO_API_URL", ORDO_URL);
  vi.stubEnv("ORDO_API_KEY", API_KEY);
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  resetProxySlots();
  globalThis.File = originalFile;
  globalThis.Blob = originalBlob;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("proxy concurrency limits", () => {
  it("refuses a second in-flight turn for the same session with 429 busy", async () => {
    fetchMock.mockImplementation(async () => sseResponse());

    const first = await messagesPost(turnRequest(), context("c1"));
    expect(first.status).toBe(200);

    const second = await messagesPost(turnRequest(), context("c1"));
    expect(second.status).toBe(429);
    expect(await second.json()).toEqual({ code: "busy" });
    expect(second.headers.get("cache-control")).toBe("no-store");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await first.body?.cancel();

    const third = await messagesPost(turnRequest(), context("c1"));
    expect(third.status).toBe(200);
    await third.body?.cancel();
  });

  it("D7: a second concurrent upload from one session is too_many_uploads with Retry-After", async () => {
    // The upload route parses multipart with the Node/undici File brand.
    globalThis.File = NodeFile as unknown as typeof File;
    globalThis.Blob = NodeBlob as unknown as typeof Blob;

    let releaseFirst!: (response: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          releaseFirst = resolve;
        }),
    );

    const first = uploadsPost(uploadRequest(), context("c1"));
    // Wait until the first upload has passed admission and is held upstream.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const second = await uploadsPost(uploadRequest(), context("c1"));
    expect(second.status).toBe(429);
    expect(await second.json()).toEqual({ code: "too_many_uploads" });
    expect(second.headers.get("Retry-After")).toBe("1");
    expect(second.headers.get("cache-control")).toBe("no-store");

    releaseFirst(jsonResponse({ filename: "notes.txt" }));
    const firstResponse = await first;
    expect(firstResponse.status).toBe(200);
  });

  it("allows a turn and an upload for the same session together", async () => {
    // The upload route parses multipart with the Node/undici File brand; jsdom
    // replaces those globals, so restore them for this file (same note as the
    // upload route tests).
    globalThis.File = NodeFile as unknown as typeof File;
    globalThis.Blob = NodeBlob as unknown as typeof Blob;

    fetchMock
      .mockResolvedValueOnce(sseResponse())
      .mockResolvedValueOnce(jsonResponse({ filename: "notes.txt" }));

    const turn = await messagesPost(turnRequest(), context("c1"));
    expect(turn.status).toBe(200);

    const upload = await uploadsPost(uploadRequest(), context("c1"));
    expect(upload.status).toBe(200);
    expect(await upload.json()).toEqual({ filename: "notes.txt" });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await turn.body?.cancel();
  });

  it("frees the turn slot when the client aborts", async () => {
    const client = new AbortController();
    fetchMock.mockImplementation(async () => sseResponse());

    const first = await messagesPost(turnRequest(client.signal), context("c1"));
    expect(first.status).toBe(200);

    // No body cancel here: the abort itself must release the slot.
    client.abort();

    const second = await messagesPost(turnRequest(), context("c1"));
    expect(second.status).toBe(200);

    await first.body?.cancel().catch(() => undefined);
    await second.body?.cancel();
  });

  it("applies the configured global cap across different sessions", async () => {
    vi.stubEnv("ORDO_MAX_CONCURRENT_REQUESTS", "1");
    fetchMock.mockImplementation(async () => sseResponse());

    const turn = await messagesPost(turnRequest(undefined, "session.a"), context("c1"));
    expect(turn.status).toBe(200);

    const blocked = await meGet(meRequest("session.b"));
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ code: "busy" });

    await turn.body?.cancel();

    fetchMock.mockResolvedValueOnce(jsonResponse({ balance_cents: 0, balance_usd: 0 }));
    const allowed = await meGet(meRequest("session.b"));
    expect(allowed.status).toBe(200);
  });
});
