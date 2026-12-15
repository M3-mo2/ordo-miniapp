import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useChatStream } from "@/hooks/use-chat-stream";

const CID = "c_1";

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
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

function manualSse(): {
  response: Response;
  push: (data: string) => void;
  close: () => void;
} {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
    push: (data) => controller.enqueue(encoder.encode(data)),
    close: () => {
      try {
        controller.close();
      } catch {
        // Already closed by reader.cancel().
      }
    },
  };
}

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

const CREATE_DISPLAY = {
  action: "create",
  filename: "hello.py",
  language: "python",
  content: "print('hi')\n",
  chars: 12,
  lines: 1,
  truncated: false,
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useChatStream — resume after a dropped stream", { timeout: 20_000 }, () => {
  it("re-attaches with the turn id and finalizes without posting the message again", async () => {
    const partial = "Partial answer ";
    const fetchMock = setFetch((url) => {
      if (url.includes("/messages")) {
        return sseResponse([
          frame("turn_started", { turn_id: "t_1" }),
          frame("delta", { t: partial }),
        ]);
      }
      if (url.includes("/turns/t_1/stream")) {
        return sseResponse([
          frame("delta", { t: "continued." }),
          frame("done", { reply: "Partial answer continued." }),
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("keep this");
    });

    // One user bubble, one assistant bubble, finalized by the attach stream.
    expect(result.current.messages).toEqual([
      { role: "user", content: "keep this" },
      { role: "assistant", content: "Partial answer continued." },
    ]);
    expect(result.current.error).toBeUndefined();
    expect(result.current.streaming).toBe(false);
    expect(result.current.reconnecting).toBe(false);

    // The reconnect only ever attached; it never posted a second message.
    expect(callsTo(fetchMock, "/messages")).toHaveLength(1);
    const attach = callsTo(fetchMock, "/turns/t_1/stream");
    expect(attach).toHaveLength(1);
    expect(attach[0][1]?.method).toBe("GET");
  });

  it("lands attach-stream tool results at their positions before the reply finalizes", async () => {
    const section =
      "\n\n## Tool: create_file\n\nCreated 'hello.py'.\n<!-- /tool -->\n\n";
    setFetch((url) => {
      if (url.includes("/messages")) {
        return sseResponse([
          frame("turn_started", { turn_id: "t_tools" }),
          frame("delta", { t: "Working " }),
        ]);
      }
      if (url.includes("/turns/t_tools/stream")) {
        return sseResponse([
          frame("tool_result", {
            i: 0,
            name: "create_file",
            display: CREATE_DISPLAY,
          }),
          frame("delta", { t: section }),
          frame("done", { reply: `Working ${section}` }),
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("write the file");
    });

    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages[0]).toEqual({
      role: "user",
      content: "write the file",
    });
    const assistant = result.current.messages.at(-1)!;
    expect(assistant.role).toBe("assistant");
    expect(assistant.content).toContain("## Tool: create_file");
    expect(assistant.tools).toEqual([
      { name: "create_file", display: CREATE_DISPLAY },
    ]);
    expect(result.current.error).toBeUndefined();
  });

  it("shows the honest slow-reconnect line after two failures and still finalizes", async () => {
    // The reconnect ladder is timer-driven by the hook, so drive it with fake
    // timers at injected values instead of polling with `waitFor`: under load a
    // real-timer `waitFor` was the test that timed out.
    vi.useFakeTimers();
    let attaches = 0;
    setFetch((url) => {
      if (url.includes("/messages")) {
        return sseResponse([
          frame("turn_started", { turn_id: "t_slow" }),
          frame("delta", { t: "Part " }),
        ]);
      }
      if (url.includes("/turns/t_slow/stream")) {
        attaches += 1;
        if (attaches < 3) {
          return new Response(JSON.stringify({ code: "error" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        return sseResponse([
          frame("delta", { t: "done" }),
          frame("done", { reply: "Part done" }),
        ]);
      }
      // A 500 attach may fall back to history; make that a failed poll too.
      if (url.includes("/api/conversations/")) {
        throw new Error("history unavailable");
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() =>
      useChatStream(CID, {
        reconnectWindowMs: 5_000,
        reconnectBaseMs: 20,
        reconnectMaxMs: 4_000,
      }),
    );

    let sending!: Promise<void>;
    act(() => {
      sending = result.current.send("hi");
    });

    // t ≈ 30 ms: the first two attaches (at 0 and 20 ms) have failed and the
    // 40 ms backoff to the third is still pending.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30);
    });
    expect(result.current.stillWorkingOnServer).toBe(true);
    // The partial answer is kept while the server is still working.
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "Part ",
    });
    expect(result.current.reconnecting).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await sending;

    expect(result.current.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "Part done" },
    ]);
    expect(result.current.reconnecting).toBe(false);
    expect(result.current.stillWorkingOnServer).toBe(false);
    expect(attaches).toBe(3);
  });

  it("keeps the partial text and a finished tool card when stop lands mid-turn", async () => {
    const hanging = manualSse();
    setFetch((url) => {
      if (url.includes("/stop")) return new Response("{}", { status: 200 });
      if (url.includes("/messages")) return hanging.response;
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));
    act(() => {
      void result.current.send("go");
    });
    await waitFor(() => expect(result.current.streaming).toBe(true));

    await act(async () => {
      hanging.push(frame("turn_started", { turn_id: "t_stop" }));
      hanging.push(frame("delta", { t: "Partial " }));
      hanging.push(
        frame("tool_result", {
          i: 0,
          name: "create_file",
          display: CREATE_DISPLAY,
        }),
      );
    });
    await waitFor(() =>
      expect(result.current.messages.at(-1)?.content).toBe("Partial "),
    );

    await act(async () => {
      await result.current.stop();
    });
    await act(async () => {
      hanging.push(frame("error", { code: "stopped" }));
    });
    await waitFor(() => expect(result.current.error).toBe("stopped"));

    const assistant = result.current.messages.at(-1)!;
    expect(assistant.role).toBe("assistant");
    expect(assistant.content).toContain("Partial ");
    expect(assistant.tools).toEqual([
      { name: "create_file", display: CREATE_DISPLAY },
    ]);
    expect(result.current.streaming).toBe(false);
    hanging.close();
  });
});
