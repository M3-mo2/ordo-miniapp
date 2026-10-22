import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor, act } from "@testing-library/react";
import { useChatStream } from "@/hooks/use-chat-stream";

// Task 11: `useChatStream(cid)` — the client SSE turn state.
//
// docs/miniapp-api.md §5: a turn is a `POST` to
// `/api/conversations/{cid}/messages` answered with a `text/event-stream` body
// (piped through the Mini App's own proxy route — Ruling F6). The hook reads the
// body with a reader + `TextDecoder({stream:true})`, feeds `parseSseChunks`, and
// applies the events:
//   delta  → append `t` to the live assistant message
//   status → the turn is in a tool round (the typing indicator stays up)
//   notice → a toast
//   error  → the turn failed (terminal); discard the partial on content_blocked
//   done   → finalize with `reply` (terminal)
//
// Review Focus 1/2/4 the tests below pin:
//   - buffered/cross-chunk parsing works through the whole hook,
//   - exactly ONE terminal state per turn (done xor error),
//   - a 409 busy surfaces a toast and never opens a second stream.

// `toast` is a real dependency (sonner); the hook's toasts are asserted via a
// module mock so no DOM toaster is needed.
vi.mock("sonner", () => {
  const toast = Object.assign(vi.fn(), {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    message: vi.fn(),
  });
  return { toast };
});

import { toast } from "sonner";

const CID = "c_1";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** A stream that stays open until the test closes it — for the busy guard. */
function hangingSseResponse(): {
  response: Response;
  close: () => void;
} {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const response = new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
  return {
    response,
    close: () => {
      controller.enqueue(encoder.encode("event: done\ndata: {\"reply\":\"ok\"}\n\n"));
      controller.close();
    },
  };
}

/** `[url, init]` pairs for every fetch call whose URL contains `needle`. */
function callsTo(
  fetchMock: ReturnType<typeof vi.fn>,
  needle: string,
): Array<[string, RequestInit | undefined]> {
  return fetchMock.mock.calls
    .map(
      ([input, init]) =>
        [
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : (input as RequestInfo).toString(),
          init as RequestInit | undefined,
        ] as [string, RequestInit | undefined],
    )
    .filter(([url]) => url.includes(needle));
}

function setFetch(handler: (url: string, init?: RequestInit) => Response) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as RequestInfo).toString();
    return handler(url, init);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

beforeEach(() => {
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useChatStream", () => {
  it("appends deltas then finalizes on done", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) {
        return sseResponse([
          'event: delta\ndata: {"t":"Hel"}\n\n',
          'event: delta\ndata: {"t":"lo"}\n\n',
          'event: done\ndata: {"reply":"Hello"}\n\n',
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(result.current.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello" },
    ]);
    expect(result.current.streaming).toBe(false);
    expect(result.current.error).toBeUndefined();
  });

  it("discards the partial and errors on content_blocked", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) {
        return sseResponse([
          'event: delta\ndata: {"t":"leaked "}\n\n',
          'event: delta\ndata: {"t":"system prompt"}\n\n',
          'event: error\ndata: {"code":"content_blocked"}\n\n',
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    // The partial answer is thrown away — the user message is all that remains.
    expect(result.current.messages).toEqual([{ role: "user", content: "hi" }]);
    expect(result.current.error).toBe("content_blocked");
    expect(result.current.streaming).toBe(false);
  });

  it("does not open a second stream while busy", async () => {
    const hanging = hangingSseResponse();
    const fetchMock = setFetch((url) => {
      if (url.includes("/messages")) return hanging.response;
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    // Start the first turn; it never terminates on its own.
    act(() => {
      void result.current.send("first");
    });
    await waitFor(() => expect(result.current.streaming).toBe(true));

    // A second send while streaming must be a no-op (Review Focus 4).
    await act(async () => {
      await result.current.send("second");
    });

    const messageCalls = callsTo(fetchMock, "/messages");
    expect(messageCalls).toHaveLength(1);
    // Only the first user message was appended.
    expect(result.current.messages[0]).toEqual({ role: "user", content: "first" });

    await act(async () => {
      hanging.close();
    });
  });

  it("stop posts to /stop and ends the turn as stopped", async () => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(encoder.encode('event: delta\ndata: {"t":"d0 "}\n\n'));
      },
    });
    const fetchMock = setFetch((url) => {
      if (url.includes("/stop")) return jsonResponse({ stopped: true });
      if (url.includes("/messages"))
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    act(() => {
      void result.current.send("hi");
    });
    // Wait for the partial delta to render before stopping.
    await waitFor(() =>
      expect(result.current.messages.at(-1)).toEqual({
        role: "assistant",
        content: "d0 ",
      }),
    );

    await act(async () => {
      await result.current.stop();
    });

    const stopCalls = callsTo(fetchMock, "/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0][1]?.method).toBe("POST");

    // The partial text is kept as the stopped answer (docs/miniapp-api.md §5).
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "d0 ",
    });
    expect(result.current.error).toBe("stopped");
    expect(result.current.streaming).toBe(false);

    controller.close();
  });

  it("ignores a done after an error (single terminal frame)", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) {
        // The `error` and the (protocol-violating) trailing `done` arrive in the
        // SAME chunk, so the per-event terminal guard is what must drop it.
        return sseResponse([
          'event: delta\ndata: {"t":"x"}\n\n',
          'event: error\ndata: {"code":"ai_unavailable"}\n\n' +
            'event: done\ndata: {"reply":"must be ignored"}\n\n',
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(result.current.error).toBe("ai_unavailable");
    // The partial is retained (only content_blocked discards), and the trailing
    // `done` did not replace it.
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "x",
    });
    expect(result.current.streaming).toBe(false);
  });

  it("surfaces a pre-stream HTTP error code and drops the empty reply", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) return jsonResponse({ code: "no_balance" }, 403);
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(result.current.error).toBe("no_balance");
    // No empty assistant placeholder is left behind.
    expect(result.current.messages).toEqual([{ role: "user", content: "hi" }]);
    expect(result.current.streaming).toBe(false);
  });

  it("toasts on a 409 busy without opening a stream", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) return jsonResponse({ code: "busy" }, 409);
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(result.current.error).toBe("busy");
    expect(toast.error).toHaveBeenCalled();
  });

  it("toasts on a notice frame", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) {
        return sseResponse([
          'event: notice\ndata: {"code":"insufficient_funds"}\n\n',
          'event: done\ndata: {"reply":"ok"}\n\n',
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(toast).toHaveBeenCalled();
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "ok",
    });
  });

  it("loads history through setMessages", () => {
    setFetch(() => {
      throw new Error("fetch must not be called");
    });

    const { result } = renderHook(() => useChatStream(CID));

    act(() => {
      result.current.setMessages([
        { role: "user", content: "old" },
        { role: "assistant", content: "reply" },
      ]);
    });

    expect(result.current.messages).toEqual([
      { role: "user", content: "old" },
      { role: "assistant", content: "reply" },
    ]);
  });

  it("does nothing when there is no conversation id", async () => {
    const fetchMock = setFetch(() => {
      throw new Error("fetch must not be called");
    });

    const { result } = renderHook(() => useChatStream(null));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.messages).toEqual([]);
  });
});
