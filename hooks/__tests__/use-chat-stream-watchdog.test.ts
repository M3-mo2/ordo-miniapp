import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  TURN_WATCHDOG,
  useChatStream,
} from "@/hooks/use-chat-stream";

// The silence watchdog measures the *stream*, not the answer. Ordo sends a bare
// `: keep-alive` comment every 15 s, so any frame — data, reasoning, tool, or
// keep-alive — resets the clock. A turn with no frame at all for 20 s says
// "still working"; at 60 s (four missed keep-alives) it ends as `llm_timeout`.
// Fake timers — no real sleeping.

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

/** Pushes one wire frame and lets the reader loop apply it. */
async function pushFrame(
  hanging: ReturnType<typeof manualSse>,
  frame: string,
): Promise<void> {
  await act(async () => {
    hanging.push(frame);
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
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
  it("stays streaming through 5 minutes of keep-alives every 15 s", async () => {
    const hanging = manualSse();
    setFetch(hanging.response);

    const { result } = renderHook(() => useChatStream(CID));
    await startTurn(result);

    // 5 simulated minutes = 20 keep-alives. Each arrives before the 20 s
    // "still working" threshold, so the turn only ever sees live-stream silence.
    for (let i = 0; i < 20; i += 1) {
      await advance(15_000);
      expect(result.current.stillWorking).toBe(false);
      expect(result.current.streaming).toBe(true);
      await pushFrame(hanging, ": keep-alive\n\n");
    }

    expect(result.current.streaming).toBe(true);
    expect(result.current.error).toBeUndefined();
    expect(result.current.stillWorking).toBe(false);

    act(() => result.current.cancel());
    hanging.close();
  });

  it("flips to the still-working state after 20 s with no frame", async () => {
    const hanging = manualSse();
    setFetch(hanging.response);

    const { result } = renderHook(() => useChatStream(CID));
    await startTurn(result);
    expect(result.current.stillWorking).toBe(false);

    await advance(TURN_WATCHDOG.stillWorkingMs);

    expect(result.current.stillWorking).toBe(true);
    expect(result.current.streaming).toBe(true);
    expect(result.current.error).toBeUndefined();

    act(() => result.current.cancel());
    hanging.close();
  });

  it("ends a silent turn with llm_timeout at 60 s", async () => {
    const hanging = manualSse();
    setFetch(hanging.response);

    const { result } = renderHook(() => useChatStream(CID));
    await startTurn(result);

    await advance(TURN_WATCHDOG.timeoutMs);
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

  it("resets the clock on a reasoning delta at 19 s", async () => {
    const hanging = manualSse();
    setFetch(hanging.response);

    const { result } = renderHook(() => useChatStream(CID));
    await startTurn(result);

    await advance(19_000);
    expect(result.current.stillWorking).toBe(false);

    // A reasoning delta is activity even though no answer text arrived.
    await pushFrame(hanging, 'event: reasoning\ndata: {"t":"hmm"}\n\n');

    // At t=20 the old clock would have flipped; the reset keeps it quiet.
    await advance(1_000);
    expect(result.current.stillWorking).toBe(false);

    await advance(18_000);
    expect(result.current.stillWorking).toBe(false);

    // 20 s after the reasoning frame, silence finally flips the UI.
    await advance(1_000);
    expect(result.current.stillWorking).toBe(true);
    expect(result.current.streaming).toBe(true);

    act(() => result.current.cancel());
    hanging.close();
  });

  it("fires both watchdog boundaries at the injected timings", async () => {
    const hanging = manualSse();
    setFetch(hanging.response);

    const { result } = renderHook(() =>
      useChatStream(CID, { stillWorkingMs: 100, watchdogTimeoutMs: 300 }),
    );
    await startTurn(result);

    await advance(99);
    expect(result.current.stillWorking).toBe(false);

    await advance(1);
    expect(result.current.stillWorking).toBe(true);
    expect(result.current.streaming).toBe(true);

    await advance(200);
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.error).toBe("llm_timeout");
    expect(result.current.streaming).toBe(false);

    hanging.close();
  });

  it("keeps the turn alive past the old 90 s threshold after a keep-alive at 59 s", async () => {
    const hanging = manualSse();
    setFetch(hanging.response);

    const { result } = renderHook(() => useChatStream(CID));
    await startTurn(result);

    await advance(59_000);
    expect(result.current.streaming).toBe(true);

    await pushFrame(hanging, ": keep-alive\n\n");
    expect(result.current.stillWorking).toBe(false);

    // t=99 s, well past the old 90 s fail-fast threshold, and only 40 s after
    // the keep-alive — the live stream must not be ended.
    await advance(40_000);

    expect(result.current.streaming).toBe(true);
    expect(result.current.error).toBeUndefined();

    act(() => result.current.cancel());
    hanging.close();
  });
});
