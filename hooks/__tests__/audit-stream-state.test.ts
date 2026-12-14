import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { liveRender, useChatStream } from "@/hooks/use-chat-stream";

// Audit fixes in the turn state machine:
//   - a re-attach that replays the frames already applied must not append them
//     a second time (the 30 s "answer" that kept growing);
//   - a byte-identical duplicate `delta` must not double the text;
//   - the optimistic user turn carries the upload filename;
//   - a retry replaces the failed partial instead of stacking a second copy;
//   - unmount aborts the reader and leaves no timer behind.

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

function manualSse(onCancel?: () => void): {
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
    cancel() {
      onCancel?.();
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
        // already closed by the reader
      }
    },
  };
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("stream truth — frame cursor and duplicate deltas", () => {
  it("does not append a replayed attach prefix again", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) {
        return sseResponse([
          frame("turn_started", { turn_id: "t_replay" }),
          frame("delta", { t: "Partial answer that " }),
        ]);
      }
      if (url.includes("/turns/t_replay/stream")) {
        // A contract-legal replay: the attach starts at frame 0.
        return sseResponse([
          frame("delta", { t: "Partial answer that " }),
          frame("delta", { t: "will never finish" }),
          frame("done", { reply: "Partial answer that will never finish" }),
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));
    await act(async () => {
      await result.current.send("go");
    });

    // Once, not twice, and without the compounding growth of the old loop.
    expect(result.current.messages.at(-1)?.content).toBe(
      "Partial answer that will never finish",
    );
    expect(result.current.messages).toHaveLength(2);
  });

  it("ignores a byte-identical duplicate delta", async () => {
    setFetch(() =>
      sseResponse([
        frame("turn_started", { turn_id: "t_dup" }),
        frame("delta", { t: "Hello " }),
        frame("delta", { t: "Hello " }),
        frame("delta", { t: "world" }),
        frame("delta", { t: "world" }),
        frame("done", { reply: "Hello world" }),
      ]),
    );

    const { result } = renderHook(() => useChatStream(CID));
    await act(async () => {
      await result.current.send("go");
    });

    expect(result.current.messages.at(-1)?.content).toBe("Hello world");
  });
});

describe("the optimistic user turn", () => {
  it("carries the uploaded filename into the thread", async () => {
    setFetch(() =>
      sseResponse([
        frame("turn_started", { turn_id: "t_file" }),
        frame("done", { reply: "Read it." }),
      ]),
    );

    const { result } = renderHook(() => useChatStream(CID));
    await act(async () => {
      await result.current.send("", "notes for review.txt");
    });

    expect(result.current.messages[0]).toEqual({
      role: "user",
      content: "",
      attachments: [{ filename: "notes for review.txt" }],
    });
    // The settled thread keeps the name too (the composer chip is long gone).
    expect(result.current.messages[1]).toEqual({
      role: "assistant",
      content: "Read it.",
    });
  });
});

describe("retry", () => {
  it("replaces the failed partial and keeps the upload", async () => {
    let attempt = 0;
    const bodies: Array<Record<string, unknown>> = [];
    setFetch((url, init) => {
      if (!url.includes("/messages")) throw new Error(`unexpected ${url}`);
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      attempt += 1;
      if (attempt === 1) {
        return sseResponse([
          frame("turn_started", { turn_id: "t_fail" }),
          frame("delta", { t: "Partial " }),
          frame("error", { code: "ai_unavailable" }),
        ]);
      }
      return sseResponse([
        frame("turn_started", { turn_id: "t_ok" }),
        frame("done", { reply: "Complete answer." }),
      ]);
    });

    const { result } = renderHook(() => useChatStream(CID));
    await act(async () => {
      await result.current.send("", "notes.txt");
    });
    expect(result.current.error).toBe("ai_unavailable");
    expect(result.current.messages).toHaveLength(2);

    await act(async () => {
      await result.current.send("", "notes.txt", undefined, {
        appendUser: false,
        replaceFailed: true,
      });
    });

    // One user row, one assistant row: the failed partial was replaced, not
    // duplicated beside the retry's answer.
    expect(result.current.messages).toEqual([
      { role: "user", content: "", attachments: [{ filename: "notes.txt" }] },
      { role: "assistant", content: "Complete answer." },
    ]);
    expect(result.current.error).toBeUndefined();
    // The retry still names the file (a file-only turn is not an empty send).
    expect(bodies[1]).toMatchObject({ text: "", upload: "notes.txt", retry: true });
  });
});

describe("unmount", () => {
  it("aborts the reader and clears every timer", async () => {
    vi.useFakeTimers();
    // The mock body has no fetch signal wiring, so aborting is observed on the
    // controller itself (the real reader rejects as soon as its signal aborts).
    const abortSpy = vi.spyOn(AbortController.prototype, "abort");
    const stream = manualSse();
    setFetch(() => stream.response);

    const { result, unmount } = renderHook(() => useChatStream(CID));
    act(() => {
      void result.current.send("go");
    });
    // Let the fetch resolve and the reader start (two watchdog timers armed).
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    unmount();

    expect(abortSpy).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("live rendering", () => {
  it("coalesces a burst of deltas into fewer commits", async () => {
    const previous = liveRender.ms;
    liveRender.ms = 30;
    try {
      const stream = manualSse();
      setFetch(() => stream.response);
      let renders = 0;
      const { result } = renderHook(() => {
        renders += 1;
        return useChatStream(CID);
      });
      act(() => {
        void result.current.send("go");
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const before = renders;
      await act(async () => {
        for (let i = 0; i < 20; i += 1) stream.push(frame("delta", { t: `${i} ` }));
        await Promise.resolve();
      });
      // The 20 deltas have not each forced a full render.
      expect(renders - before).toBeLessThan(20);
      await waitFor(() => {
        expect(result.current.messages.at(-1)?.content).toContain("19 ");
      });
      stream.push(frame("done", { reply: "done" }));
      stream.close();
    } finally {
      liveRender.ms = previous;
    }
  });
});
