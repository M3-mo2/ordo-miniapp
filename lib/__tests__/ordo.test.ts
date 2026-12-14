import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_ERROR_CODES, OrdoError } from "@/lib/types";
import { ordoFetch, ordoStream } from "@/lib/ordo";

// The client under test reads its base URL and service key from the server
// environment, so every test stubs both before exercising it. `fetch` is
// stubbed globally — no network is ever touched. None of the tests set a
// Telegram/browser global; `lib/ordo.ts` is framework-free by design.
const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

/** The `[url, init]` pair of the most recent `fetch` call. */
function lastFetchCall() {
  const call = fetchMock.mock.calls.at(-1);
  if (!call) throw new Error("fetch was never called");
  return call;
}

function headersOf(init: RequestInit | undefined): Headers {
  return new Headers(init?.headers);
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
  vi.resetModules();
});

describe("ApiErrorCode", () => {
  it("matches the documented codes: Ordo's fifteen plus three Mini-App-local ones", () => {
    // Guards against silent drift from the contract: Ordo's table has fifteen
    // codes, and `invalid_session`/`too_many_uploads`/`rate_limited` are this
    // app's own (docs §3 "Mini-App-local refusals"). `channels` appears only on
    // `not_subscribed`.
    expect([...API_ERROR_CODES].sort()).toEqual(
      [
        "bad_api_key",
        "bad_request",
        "bad_initdata",
        "bad_session",
        "banned",
        "not_subscribed",
        "no_balance",
        "busy",
        "empty_text",
        "not_found",
        "no_file",
        "file_too_large",
        "bad_upload",
        "unsupported_file_type",
        "error",
        "invalid_session",
        "too_many_uploads",
        "rate_limited",
      ].sort(),
    );
  });
});

describe("ordoFetch", () => {
  it("adds the api key and session headers", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ balance_cents: 0, balance_usd: 0 }));

    await ordoFetch("/api/me", { session: "sess-token" });

    const [url, init] = lastFetchCall();
    expect(String(url)).toBe(`${ORDO_URL}/api/me`);
    const headers = headersOf(init);
    expect(headers.get("x-api-key")).toBe(API_KEY);
    expect(headers.get("authorization")).toBe("Bearer sess-token");
  });

  it("omits the Authorization header when no session is given", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ token: "t" }, 201));

    await ordoFetch("/api/session", { method: "POST", body: { initData: "x" } });

    const [, init] = lastFetchCall();
    const headers = headersOf(init);
    expect(headers.get("x-api-key")).toBe(API_KEY);
    expect(headers.get("authorization")).toBeNull();
  });

  it("prefixes the base url and serializes a JSON body", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: "c_1" }));

    await ordoFetch("/api/conversations/c_1/messages", {
      method: "POST",
      body: { text: "hello" },
      session: "sess-token",
    });

    const [url, init] = lastFetchCall();
    expect(String(url)).toBe(`${ORDO_URL}/api/conversations/c_1/messages`);
    expect(init?.method).toBe("POST");
    expect(headersOf(init).get("content-type")).toBe("application/json");
    expect(init?.body).toBe(JSON.stringify({ text: "hello" }));
  });

  it("parses the JSON success body", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ balance_cents: 250, balance_usd: 2.5 }));

    await expect(ordoFetch("/api/me", { session: "s" })).resolves.toEqual({
      balance_cents: 250,
      balance_usd: 2.5,
    });
  });

  it("maps a {code} envelope to OrdoError with the code", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ code: "no_balance" }, 403));

    await expect(ordoFetch("/api/me", { session: "s" })).rejects.toMatchObject({
      code: "no_balance",
      status: 403,
    });
    await expect(ordoFetch("/api/me", { session: "s" })).rejects.toBeInstanceOf(OrdoError);
  });

  it("keeps channels on not_subscribed", async () => {
    const channels = [
      { target: "@news_channel", title: "Ordo News", url: "https://t.me/news_channel" },
    ];
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ code: "not_subscribed", channels }, 403),
    );

    await expect(
      ordoFetch("/api/conversations/c_1/messages", {
        method: "POST",
        body: { text: "hi" },
        session: "s",
      }),
    ).rejects.toMatchObject({
      code: "not_subscribed",
      status: 403,
      payload: { channels },
    });
  });

  it("falls back to the generic error code for an unrecognized envelope", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "who_knows" }, 500));

    await expect(ordoFetch("/api/me", { session: "s" })).rejects.toMatchObject({
      code: "error",
      status: 500,
    });
  });

  it("throws a clear error when ORDO_API_URL is unset", async () => {
    vi.stubEnv("ORDO_API_URL", undefined);

    await expect(ordoFetch("/api/me", { session: "s" })).rejects.toThrow(/ORDO_API_URL/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws a clear error when ORDO_API_KEY is unset", async () => {
    vi.stubEnv("ORDO_API_KEY", undefined);

    await expect(ordoFetch("/api/me", { session: "s" })).rejects.toThrow(/ORDO_API_KEY/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not throw at import time when the env is absent", async () => {
    vi.stubEnv("ORDO_API_URL", undefined);
    vi.stubEnv("ORDO_API_KEY", undefined);
    vi.resetModules();

    await expect(import("@/lib/ordo")).resolves.toMatchObject({
      ordoFetch: expect.any(Function),
      ordoStream: expect.any(Function),
    });
  });
});

describe("ordoStream", () => {
  it("posts to Ordo with the api key and session headers", async () => {
    fetchMock.mockResolvedValueOnce(sseResponse(streamOf("event: done\ndata: {\"reply\":\"hi\"}\n\n")));

    await ordoStream("/api/conversations/c_1/messages", {
      body: { text: "hi" },
      session: "sess-token",
    });

    const [url, init] = lastFetchCall();
    expect(String(url)).toBe(`${ORDO_URL}/api/conversations/c_1/messages`);
    expect(init?.method).toBe("POST");
    const headers = headersOf(init);
    expect(headers.get("x-api-key")).toBe(API_KEY);
    expect(headers.get("authorization")).toBe("Bearer sess-token");
    expect(headers.get("content-type")).toBe("application/json");
  });

  it("returns the raw unparsed SSE body for pipe-through", async () => {
    const frame = "event: done\ndata: {\"reply\":\"hi\"}\n\n";
    fetchMock.mockResolvedValueOnce(sseResponse(streamOf(frame)));

    const body = await ordoStream("/api/conversations/c_1/messages", {
      body: { text: "hi" },
      session: "s",
    });

    const reader = body.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toBe(frame);
  });

  it("throws OrdoError with the code on a non-2xx response", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "busy" }, 409));

    await expect(
      ordoStream("/api/conversations/c_1/messages", { body: { text: "hi" }, session: "s" }),
    ).rejects.toMatchObject({ code: "busy", status: 409 });
  });

  it("keeps channels in the OrdoError payload on not_subscribed", async () => {
    const channels = [
      { target: "@news_channel", title: "Ordo News", url: "https://t.me/news_channel" },
    ];
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "not_subscribed", channels }, 403));

    await expect(
      ordoStream("/api/conversations/c_1/messages", { body: { text: "hi" }, session: "s" }),
    ).rejects.toMatchObject({ code: "not_subscribed", status: 403, payload: { channels } });
  });

  it("throws a clear error when ORDO_API_URL is unset", async () => {
    vi.stubEnv("ORDO_API_URL", undefined);

    await expect(
      ordoStream("/api/conversations/c_1/messages", { body: { text: "hi" }, session: "s" }),
    ).rejects.toThrow(/ORDO_API_URL/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("ordoFetch deadline (S-3)", () => {
  it("maps a stalled upstream to OrdoError 504 within the deadline", async () => {
    vi.stubEnv("ORDO_JSON_TIMEOUT_MS", "50");
    // A stub that only settles when its signal aborts, like a real hung socket.
    fetchMock.mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        }),
    );

    await expect(ordoFetch("/api/me", { session: "s" })).rejects.toMatchObject({
      code: "error",
      status: 504,
    });
  });

  it("still resolves a normal call before the deadline", async () => {
    vi.stubEnv("ORDO_JSON_TIMEOUT_MS", "5000");
    fetchMock.mockResolvedValueOnce(jsonResponse({ balance_cents: 1, balance_usd: 0.01 }));

    await expect(ordoFetch("/api/me", { session: "s" })).resolves.toEqual({
      balance_cents: 1,
      balance_usd: 0.01,
    });
    // The deadline was cleaned up rather than firing later against another call.
    const signal = fetchMock.mock.calls.at(-1)?.[1]?.signal as AbortSignal | undefined;
    expect(signal?.aborted).toBe(false);
  });
});
