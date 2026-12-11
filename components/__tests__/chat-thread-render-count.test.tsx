import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useEffect, type ComponentProps } from "react";
import { ChatThread } from "@/components/chat-thread";
import { preloadMarkdownRenderer } from "@/components/ai-elements/message";
import {
  useChatStream,
  type UseChatStreamResult,
} from "@/hooks/use-chat-stream";
import type { ChatMessage } from "@/lib/types";

// Render-count harness for the streaming thread.
//
// The `Message` wrapper renders exactly once per row render, so counting its
// render body counts row renders. Only the last row can be streaming, which is
// what turns the total into "non-streaming rows per delta" (total − 1).
const counter = vi.hoisted(() => ({ renders: 0 }));

vi.mock("@/components/ai-elements/message", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/components/ai-elements/message")>();
  const React = await import("react");
  function CountedMessage(props: ComponentProps<typeof actual.Message>) {
    counter.renders += 1;
    return React.createElement(actual.Message, props);
  }
  return { ...actual, Message: CountedMessage };
});

const CID = "c_render";

const apiRef: { current: UseChatStreamResult | null } = { current: null };

function Harness() {
  const chat = useChatStream(CID);
  useEffect(() => {
    apiRef.current = chat;
  }, [chat]);
  return (
    <ChatThread
      messages={chat.messages}
      thinking={chat.thinking}
      liveTools={chat.liveTools}
      streaming={chat.streaming}
    />
  );
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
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
    close: () => controller.close(),
  };
}

function setFetch(handler: (url: string) => Response) {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as RequestInfo).toString();
    return handler(url);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

/** Renders the real hook → ChatThread path with `history`, then starts a turn. */
async function startStream(history: ChatMessage[]) {
  const stream = manualSse();
  setFetch((url) => {
    if (url.includes("/messages")) return stream.response;
    throw new Error(`unexpected fetch: ${url}`);
  });

  render(<Harness />);
  await waitFor(() => expect(apiRef.current).not.toBeNull());
  await act(async () => {
    apiRef.current!.setMessages(history);
  });
  await waitFor(() =>
    expect(apiRef.current!.messages).toHaveLength(history.length),
  );

  await act(async () => {
    void apiRef.current!.send("stream this");
  });
  await waitFor(() => expect(apiRef.current!.streaming).toBe(true));
  await waitFor(() =>
    expect(apiRef.current!.messages).toHaveLength(history.length + 2),
  );

  return stream;
}

beforeAll(async () => {
  await preloadMarkdownRenderer();
});

afterEach(() => {
  cleanup();
  apiRef.current = null;
});

describe("ChatThread streaming render cost", () => {
  it("memoises settled rows while the last row streams", async () => {
    const history: ChatMessage[] = Array.from({ length: 28 }, (_, i) =>
      i % 2 === 0
        ? { role: "user", content: `question ${i}` }
        : { role: "assistant", content: `answer ${i}` },
    );
    const stream = await startStream(history);

    // 28 history + the user turn + the empty live assistant = N = 30.
    expect(apiRef.current!.messages).toHaveLength(30);

    const tokens = Array.from({ length: 50 }, (_, i) => `t${i} `);
    const perDelta: number[] = [];
    let expected = "";
    counter.renders = 0;

    for (const token of tokens) {
      expected += token;
      counter.renders = 0;
      await act(async () => {
        stream.push(frame("delta", { t: token }));
      });
      await waitFor(() =>
        expect(apiRef.current!.messages.at(-1)?.content).toBe(expected),
      );
      perDelta.push(counter.renders);
    }

    const total = perDelta.reduce((sum, n) => sum + n, 0);
    // Exactly one row (the live answer) is allowed to re-render per delta.
    const nonStreamingPerDelta = perDelta[0] - 1;
    console.log(
      `[thread-render] non-streaming rows per delta: ${nonStreamingPerDelta}; total row renders for 50 deltas: ${total}`,
    );

    expect(new Set(perDelta).size).toBe(1);
    expect(nonStreamingPerDelta).toBe(0);
    expect(total).toBe(50);

    await act(async () => {
      stream.push(frame("done", { reply: expected }));
      stream.close();
    });
  });

  it("changes only the last message's content per delta", async () => {
    const history: ChatMessage[] = [
      { role: "user", content: "earlier question" },
      { role: "assistant", content: "earlier answer" },
    ];
    const stream = await startStream(history);

    let expected = "";
    for (const token of ["one ", "two ", "three"]) {
      const before = apiRef.current!.messages;
      expected += token;
      await act(async () => {
        stream.push(frame("delta", { t: token }));
      });
      await waitFor(() =>
        expect(apiRef.current!.messages.at(-1)?.content).toBe(expected),
      );

      const after = apiRef.current!.messages;
      expect(after).toHaveLength(before.length);
      expect(after.at(-1)?.role).toBe("assistant");
      // Every settled row is the same object, untouched by the delta.
      after.slice(0, -1).forEach((message, index) => {
        expect(message).toBe(before[index]);
      });
      expect(after.slice(0, -1)).toEqual(before.slice(0, -1));
    }

    await act(async () => {
      stream.push(frame("done", { reply: expected }));
      stream.close();
    });
  });
});
