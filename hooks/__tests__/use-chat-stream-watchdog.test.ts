import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  TURN_WATCHDOG,
  useChatStream,
} from "@/hooks/use-chat-stream";

// The silence watchdog: a turn that receives no frame at all (data or a bare
// `: keep-alive` comment) for 20 s says "still working"; at 90 s it ends as
// `llm_timeout` instead of hanging forever. Fake timers — no real sleeping.

const CID = "c_1";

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
    close: () => controller.close(),
  };
}

function setFetch(response: Response) {
  const fn = vi.fn(async () => response);
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

async function startTurn(result: {
  current: ReturnType<typeof useChatStream>;
}): Promise<void> {
  await act(async () => {
    void result.current.send("hi");
    await Promise.resolve();
  });
  expect(result.current.streaming).toBe(true);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useChatStream — silence watchdog", () => {
  it("flips to the still-working state after 20 s with no frame", async () => {
    const hanging = manualSse();
    setFetch(hanging.response);

    const { result } = renderHook(() => useChatStream(CID));
    await startTurn(result);
    expect(result.current.stillWorking).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TURN_WATCHDOG.stillWorkingMs);
    });

    expect(result.current.stillWorking).toBe(true);
    expect(result.current.streaming).toBe(true);
    expect(result.current.error).toBeUndefined();

    act(() => result.current.cancel());
    hanging.close();
  });

  it("ends a silent turn with llm_timeout at 90 s", async () => {
    const hanging = manualSse();
    setFetch(hanging.response);

    const { result } = renderHook(() => useChatStream(CID));
    await startTurn(result);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TURN_WATCHDOG.timeoutMs);
    });
    // The watchdog aborts the reader; let its rejection settle.
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.error).toBe("llm_timeout");
    expect(result.current.streaming).toBe(false);
    expect(result.current.stillWorking).toBe(false);
    // The user's message is all there is to keep; nothing was invented.
    expect(result.current.messages).toEqual([{ role: "user", content: "hi" }]);

    hanging.close();
  });

  it("resets the clock on a keep-alive comment at 19 s", async () => {
    const hanging = manualSse();
    setFetch(hanging.response);

    const { result } = renderHook(() => useChatStream(CID));
    await startTurn(result);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(19_000);
    });
    expect(result.current.stillWorking).toBe(false);

    // A comment frame is not an event, but it is activity: the clock restarts.
    await act(async () => {
      hanging.push(": keep-alive\n\n");
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(19_000);
    });

    expect(result.current.stillWorking).toBe(false);
    expect(result.current.streaming).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(result.current.stillWorking).toBe(true);

    act(() => result.current.cancel());
    hanging.close();
  });
});
