import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as messagesPost } from "@/app/api/conversations/[cid]/messages/route";
import { SESSION_COOKIE } from "@/lib/session";

// Task 11 (Ruling F6): the SSE pipe-through proxy route.
//
// Browser → this Next.js route → Ordo `POST /api/conversations/{cid}/messages`
// (no CORS, the service key is server-only). The route:
//   - 401s `{ code: "bad_session" }` on a missing cookie **without** calling Ordo,
//   - forwards the request `{ text?, upload? }` body with the session bearer,
//   - returns the upstream `text/event-stream` body unchanged (status 200,
//     `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`),
//   - passes a pre-stream `OrdoError` (e.g. `busy` 409) through verbatim.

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

function sseResponse(text: string): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** A request to the Mini App route with a JSON body and optional session. */
function request(
  cid: string,
  options: { body?: unknown; withSession?: boolean } = {},
): NextRequest {
  const { body = { text: "hello" }, withSession = true } = options;
  return new NextRequest(`http://localhost/api/conversations/${cid}/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(withSession ? { cookie: `${SESSION_COOKIE}=${TOKEN}`, "sec-fetch-site": "same-origin" } : {}),
    },
    body: JSON.stringify(body),
  });
}

/** Next 16 dynamic route context: `params` is a Promise of the route params. */
function context(cid: string): { params: Promise<{ cid: string }> } {
  return { params: Promise.resolve({ cid }) };
}

beforeEach(() => {
  vi.stubEnv("ORDO_API_URL", ORDO_URL);
  vi.stubEnv("ORDO_API_KEY", API_KEY);
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("POST /api/conversations/[cid]/messages", () => {
  it("401s without a session and does not call Ordo", async () => {
    const res = await messagesPost(
      request("c1", { withSession: false }),
      context("c1"),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "bad_session" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards the session, cid and body to Ordo", async () => {
    fetchMock.mockResolvedValueOnce(sseResponse('event: done\ndata: {"reply":"hi"}\n\n'));

    const res = await messagesPost(
      request("c_9f2a1b", { body: { text: "summarize this", upload: "notes.txt" } }),
      context("c_9f2a1b"),
    );
    await res.body?.cancel();

    const [url, init] = fetchMock.mock.calls.at(-1) ?? [];
    expect(String(url)).toBe(`${ORDO_URL}/api/conversations/c_9f2a1b/messages`);
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("x-api-key")).toBe(API_KEY);
    expect(init?.body).toBe(
      JSON.stringify({ text: "summarize this", upload: "notes.txt" }),
    );
  });

  it("forwards `retry: true` and drops anything else retry-shaped", async () => {
    // ordo #231: a retry must not append a duplicate user row, so the flag has
    // to reach Ordo — and only the literal `true`.
    for (const [value, expected] of [
      [true, { text: "again", retry: true }],
      ["true", { text: "again" }],
      [1, { text: "again" }],
      [false, { text: "again" }],
    ] as const) {
      fetchMock.mockResolvedValueOnce(sseResponse('event: done\ndata: {"reply":"hi"}\n\n'));
      const res = await messagesPost(
        request("c_retry", { body: { text: "again", retry: value } }),
        context("c_retry"),
      );
      await res.body?.cancel();
      expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual(expected);
    }
  });

  it("pipes the SSE body through with the right status and headers", async () => {
    const frame = 'event: delta\ndata: {"t":"Hello"}\n\n';
    fetchMock.mockResolvedValueOnce(sseResponse(frame));

    const res = await messagesPost(request("c1"), context("c1"));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
    // A reverse proxy in front of Next buffers by default and would hold the
    // whole turn, so the live frames never reach the browser incrementally.
    expect(res.headers.get("x-accel-buffering")).toBe("no");

    const reader = res.body?.getReader();
    const { value } = (await reader?.read()) ?? {};
    expect(new TextDecoder().decode(value)).toBe(frame);
    await reader?.cancel();
  });

  it("passes through a pre-stream OrdoError (busy 409)", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "busy" }, 409));

    const res = await messagesPost(request("c1"), context("c1"));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: "busy" });
    // A per-session envelope must not be cached by a shared proxy.
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("passes through no_balance (403) and not_subscribed (403, with channels)", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "no_balance" }, 403));
    const noBalance = await messagesPost(request("c1"), context("c1"));
    expect(noBalance.status).toBe(403);
    expect(await noBalance.json()).toEqual({ code: "no_balance" });

    const channels = [
      { target: "@news", title: "News", url: "https://t.me/news" },
    ];
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ code: "not_subscribed", channels }, 403),
    );
    const gated = await messagesPost(request("c1"), context("c1"));
    expect(gated.status).toBe(403);
    expect(await gated.json()).toEqual({ code: "not_subscribed", channels });
  });

  it("maps a non-Ordo failure to 502 error without leaking internals", async () => {
    fetchMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:8080"));

    const res = await messagesPost(request("c1"), context("c1"));

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "error" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
