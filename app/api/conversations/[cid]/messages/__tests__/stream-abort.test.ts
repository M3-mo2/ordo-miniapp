import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as messagesPost } from "@/app/api/conversations/[cid]/messages/route";
import { SESSION_COOKIE } from "@/lib/session";

// S-5 — the SSE pipe-through must forward the client's abort to Ordo.
//
// hooks/use-chat-stream.ts aborts its fetch on unmount and when a new turn
// starts. Before this patch the route carried on piping from Ordo regardless,
// so an abandoned turn kept running (and billing) with nobody reading. These
// tests pin the two things the route now does: it hands `req.signal` to the
// upstream call, and it applies a hard deadline of its own.

const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";
const TOKEN = "payload.signature";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function context(cid: string): { params: Promise<{ cid: string }> } {
  return { params: Promise.resolve({ cid }) };
}

function sseResponse(): Response {
  return new Response('event: delta\ndata: {"t":"Hi"}\n\n', {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function request(signal?: AbortSignal): NextRequest {
  return new NextRequest("http://localhost/api/conversations/c1/messages", {
    method: "POST",
    headers: {
      cookie: `${SESSION_COOKIE}=${TOKEN}`,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify({ text: "hi" }),
    signal,
  });
}

/**
 * The `RequestInit` of the (single) upstream fetch.
 *
 * The assertion is the point: this route makes exactly one `ordoStream` call, so
 * a second call means something new landed here, and reading index 0 would then
 * quietly test the wrong request. Fail loudly instead of picking one.
 */
function upstreamInit(): RequestInit {
  expect(fetchMock, "one turn, one upstream call").toHaveBeenCalledTimes(1);
  return fetchMock.mock.calls[0][1] as RequestInit;
}

beforeEach(() => {
  vi.stubEnv("ORDO_API_URL", ORDO_URL);
  vi.stubEnv("ORDO_API_KEY", API_KEY);
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("upstream abort propagation", () => {
  it("aborts the upstream call when the client aborts", async () => {
    const client = new AbortController();
    fetchMock.mockResolvedValueOnce(sseResponse());

    const res = await messagesPost(request(client.signal), context("c1"));
    expect(res.status).toBe(200);

    const signal = upstreamInit().signal as AbortSignal;
    expect(signal.aborted).toBe(false);

    client.abort();
    expect(signal.aborted).toBe(true);

    await res.body?.cancel();
  });

  it("aborts the upstream call when the maximum duration passes", async () => {
    vi.stubEnv("ORDO_STREAM_MAX_MS", "1000");
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(sseResponse());

    const res = await messagesPost(request(), context("c1"));
    const signal = upstreamInit().signal as AbortSignal;

    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(1001);
    expect(signal.aborted).toBe(true);

    await res.body?.cancel();
  });

  it("cancels the upstream body when the response consumer goes away", async () => {
    let upstreamCancelled = false;
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
      cancel() {
        upstreamCancelled = true;
      },
    });
    fetchMock.mockResolvedValueOnce(
      new Response(upstreamBody, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );

    const res = await messagesPost(request(), context("c1"));
    await res.body?.cancel();

    expect(upstreamCancelled).toBe(true);
  });

  it("answers 499 instead of a 502 envelope when the client left first", async () => {
    const client = new AbortController();
    client.abort();
    fetchMock.mockRejectedValueOnce(
      Object.assign(new Error("aborted"), { name: "AbortError" }),
    );

    const res = await messagesPost(request(client.signal), context("c1"));

    expect(res.status).toBe(499);
    expect(await res.text()).toBe("");
  });

  it("answers 504 when our own deadline passes before the first frame", async () => {
    vi.stubEnv("ORDO_STREAM_MAX_MS", "1000");
    vi.useFakeTimers();
    // A fetch that only settles when its signal aborts, like the real one.
    fetchMock.mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          (init?.signal as AbortSignal).addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        }),
    );

    const pending = messagesPost(request(), context("c1"));
    await vi.advanceTimersByTimeAsync(1001);
    const res = await pending;

    // 499 would claim the client left. It did not: the deadline cut the turn,
    // and the client needs to know enough to offer a retry.
    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({ code: "error" });
    // The turn did not happen; a cache must not replay the envelope as one.
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
