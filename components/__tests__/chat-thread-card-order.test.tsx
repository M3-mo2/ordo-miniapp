import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { ChatThread } from "@/components/chat-thread";
import { preloadMarkdownRenderer } from "@/components/ai-elements/message";
import { useChatStream } from "@/hooks/use-chat-stream";
import type { ChatMessage } from "@/lib/types";

// The rendered thread must read chronologically by STATE, not arrival: every
// finished file card above the one still being written, and never two cards for
// the same file. These pin the reported bug — a running card sitting above a
// done one — and its structural fix (partition by `data-state`).

vi.mock("@/lib/toast", () => {
  const toast = Object.assign(vi.fn(), {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    message: vi.fn(),
  });
  return { toast };
});

beforeAll(async () => {
  await preloadMarkdownRenderer();
});

afterEach(() => cleanup());

const CID = "c_1";

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function manualSse() {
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
    push: (d: string) => controller.enqueue(encoder.encode(d)),
    close: () => controller.close(),
  };
}

function Harness({ cid }: { cid: string }) {
  const { send, liveTools, streaming, messages } = useChatStream(cid);
  return (
    <div>
      <button onClick={() => void send("make files")}>go</button>
      <ChatThread messages={messages} liveTools={liveTools} streaming={streaming} />
    </div>
  );
}

const display = (filename: string) => ({
  action: "create" as const,
  filename,
  language: "python",
  content: "x = 1\n",
  chars: 6,
  lines: 1,
  truncated: false,
});

const section = (filename: string) =>
  `\n\n## Tool: create_file\n\nCreated '${filename}'.\n<!-- /tool -->\n\n`;

/** The file cards in document order, with their file name and rendered state. */
function cardOrder(): Array<{ name: string; state: string | null }> {
  return screen.queryAllByTestId("tool-file-card").map((card) => ({
    name: within(card).getByTestId("tool-file-name").textContent,
    state: card.getAttribute("data-state"),
  }));
}

const THREAD: ChatMessage[] = [
  { role: "user", content: "make files" },
  { role: "assistant", content: "" },
];

let hanging: ReturnType<typeof manualSse>;

beforeEach(() => {
  hanging = manualSse();
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/messages")) return hanging.response;
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
});

describe("file card order is a property of state, not arrival", () => {
  it("keeps the running card last when parallel results arrive reversed", async () => {
    render(<Harness cid={CID} />);
    await act(async () => {
      screen.getByText("go").click();
    });
    await waitFor(() => expect(screen.queryByTestId("chat-thread")).not.toBeNull());

    // A then B start together; only B gets the live card, and A waits as its own
    // compact queued row above it — neither file disappears while it runs.
    await act(async () => {
      hanging.push(frame("delta", { t: "Making two files." }));
      hanging.push(frame("tool_call", { i: 0, name: "create_file", a: '{"filename":"a.py"' }));
      hanging.push(frame("tool_call", { i: 1, name: "create_file", a: '{"filename":"b.py"' }));
    });
    await waitFor(() =>
      expect(cardOrder()).toEqual([{ name: "b.py", state: "running" }]),
    );
    expect(screen.getByTestId("tool-file-queued")).toHaveTextContent("a.py");

    // B's result + section land FIRST: B is done while A takes the live card.
    await act(async () => {
      hanging.push(frame("tool_result", { i: 1, name: "create_file", display: display("b.py") }));
      hanging.push(frame("delta", { t: section("b.py") }));
    });
    await waitFor(() =>
      expect(cardOrder()).toEqual([
        { name: "b.py", state: "done" },
        { name: "a.py", state: "running" },
      ]),
    );

    // Then A's section lands: done cards in completion order, no duplicate.
    await act(async () => {
      hanging.push(frame("tool_result", { i: 0, name: "create_file", display: display("a.py") }));
      hanging.push(frame("delta", { t: section("a.py") }));
    });
    await waitFor(() =>
      expect(cardOrder()).toEqual([
        { name: "b.py", state: "done" },
        { name: "a.py", state: "done" },
      ]),
    );

    hanging.close();
  });

  it("drops a stale live card whose file already settled", () => {
    // Even if the stream leaves a completed call in `liveTools`, the thread must
    // not render the same file twice (running below its own done card).
    render(
      <ChatThread
        messages={[
          THREAD[0],
          {
            role: "assistant",
            content: "Making two files." + section("b.py"),
            tools: [{ name: "create_file", display: display("b.py") }],
          },
        ]}
        liveTools={[
          { index: 0, name: "create_file", filename: "a.py", code: "x = 1\n" },
          { index: 1, name: "create_file", filename: "b.py", code: "x = 1\n" },
        ]}
        streaming
      />,
    );

    expect(cardOrder()).toEqual([
      { name: "b.py", state: "done" },
      { name: "a.py", state: "running" },
    ]);
    // No stale `running` card remains for b.py.
    expect(
      document.querySelector(
        '[data-testid="tool-file-card"][data-state="running"] [data-testid="tool-file-name"]',
      )?.textContent,
    ).toBe("a.py");
  });

  it("keeps a single sequential turn in its original order", () => {
    // The simple case must not regress: the finished a.py stays above the live
    // b.py, exactly as the turn wrote them.
    render(
      <ChatThread
        messages={[
          THREAD[0],
          {
            role: "assistant",
            content: "Making a.py then b.py." + section("a.py"),
            tools: [{ name: "create_file", display: display("a.py") }],
          },
        ]}
        liveTools={[{ index: 0, name: "create_file", filename: "b.py", code: "y = 2\n" }]}
        streaming
      />,
    );

    expect(cardOrder()).toEqual([
      { name: "a.py", state: "done" },
      { name: "b.py", state: "running" },
    ]);
  });
});
