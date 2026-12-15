import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useChatStream } from "@/hooks/use-chat-stream";
import { ChatThread, preloadThreadChunks } from "@/components/chat-thread";

// End-to-end: the real `useChatStream` driving the real `ChatThread` over a
// hand-driven SSE stream. This pins the behavior the user cares about — the file
// card appears and shows its code WHILE the tool arguments are still streaming,
// not only once the call completes.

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
  await preloadThreadChunks();
});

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

let hanging: ReturnType<typeof manualSse>;

beforeEach(() => {
  hanging = manualSse();
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/messages")) return hanging.response;
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
});

afterEach(() => cleanup());

describe("live file card over a real SSE stream", () => {
  it("appears during tool_call and streams code before the call completes", async () => {
    render(<Harness cid={CID} />);
    await act(async () => {
      screen.getByText("go").click();
    });
    await waitFor(() => expect(screen.queryByTestId("chat-thread")).not.toBeNull());

    // Prose, then a still-open tool_call (filename not yet closed).
    await act(async () => {
      hanging.push(frame("delta", { t: "Let me create them." }));
    });
    expect(screen.queryAllByTestId("tool-file-card")).toHaveLength(0);

    await act(async () => {
      hanging.push(frame("tool_call", { i: 0, name: "create_file", a: '{"filename":"mai' }));
    });
    // The card exists the moment the call is parseable — no wait for `status`.
    expect(screen.queryAllByTestId("tool-file-card")).toHaveLength(1);
    expect(screen.queryAllByTestId("tool-file-card")[0]).toHaveAttribute(
      "data-state",
      "running",
    );

    // The filename resolves and the first decoded code fragment lands.
    await act(async () => {
      hanging.push(frame("tool_call", { i: 0, name: "create_file", a: 'n.py","content":"x = 1\\n' }));
      hanging.push(frame("tool_delta", { i: 0, name: "create_file", f: "content", t: "x = 1\n" }));
    });
    const card = screen.queryAllByTestId("tool-file-card")[0];
    expect(card).toHaveTextContent("main.py");
    expect(card.querySelector("pre[data-tool-code-live]")?.textContent).toContain("x = 1");
    // Still running — the call has not completed.
    expect(card).toHaveAttribute("data-state", "running");
    expect(screen.getByText("Let me create them.")).toBeInTheDocument();
  });

  it("shows the card at the first fragment, before the tool name resolves", async () => {
    // The real wire shape: `tool_call` frames carry `name: ""` on the earliest
    // fragments (the accumulated name is only known once the model writes it),
    // while the arguments already open a `"filename"` key. The card must appear
    // on that first fragment — keyed the same — and update IN PLACE as the name
    // and filename resolve, instead of sitting on a generic row for seconds.
    render(<Harness cid={CID} />);
    await act(async () => {
      screen.getByText("go").click();
    });
    await waitFor(() => expect(screen.queryByTestId("chat-thread")).not.toBeNull());

    await act(async () => {
      hanging.push(frame("delta", { t: "Let me create it." }));
      hanging.push(frame("tool_call", { i: 0, name: "", a: '{"file' }));
    });
    // No name and no filename key yet: still a generic "Working" row, no card.
    expect(screen.queryAllByTestId("tool-file-card")).toHaveLength(0);

    await act(async () => {
      hanging.push(frame("tool_call", { i: 0, name: "", a: 'name":' }));
    });
    // The `"filename"` key appears (name still `""`): the placeholder card is up
    // — never waiting for the name to resolve.
    const placeholder = screen.queryAllByTestId("tool-file-card")[0];
    expect(placeholder).toBeDefined();
    expect(placeholder).toHaveAttribute("data-state", "running");
    expect(placeholder).toHaveTextContent("Writing…");

    // Filename resolves; name still empty. Same card, now named.
    await act(async () => {
      hanging.push(frame("tool_call", { i: 0, name: "", a: '"main.py","content":"x = 1\\n' }));
    });
    const named = screen.queryAllByTestId("tool-file-card")[0];
    expect(named).toBe(placeholder);
    expect(named).toHaveTextContent("main.py");

    // The name resolves late; the card is still the SAME DOM node (in place).
    await act(async () => {
      hanging.push(frame("tool_call", { i: 0, name: "create_file", a: "" }));
      hanging.push(frame("tool_delta", { i: 0, name: "create_file", f: "content", t: "x = 1\n" }));
    });
    const streaming = screen.queryAllByTestId("tool-file-card")[0];
    expect(streaming).toBe(placeholder);
    expect(streaming.querySelector("pre[data-tool-code-live]")?.textContent).toContain("x = 1");
    expect(streaming).toHaveAttribute("data-state", "running");
  });

  it("keeps the handed-over card open once the file finishes", async () => {
    render(<Harness cid={CID} />);
    await act(async () => {
      screen.getByText("go").click();
    });
    await waitFor(() => expect(screen.queryByTestId("chat-thread")).not.toBeNull());

    await act(async () => {
      hanging.push(frame("delta", { t: "Let me create it." }));
      hanging.push(frame("tool_call", { i: 0, name: "create_file", a: '{"filename":"a.py","content":"x = 1\\n' }));
      hanging.push(frame("tool_delta", { i: 0, name: "create_file", f: "content", t: "x = 1\n" }));
    });
    const live = screen.queryAllByTestId("tool-file-card")[0];
    expect(live).toHaveAttribute("data-state", "running");
    // A live card cannot fold, so it exposes no dead disclosure control.
    expect(live.querySelector("button[aria-expanded]")).toBeNull();

    // The result + section land, then the turn ends.
    const display = {
      action: "create" as const,
      filename: "a.py",
      language: "python",
      content: "x = 1\n",
      chars: 6,
      lines: 1,
      truncated: false,
    };
    await act(async () => {
      hanging.push(frame("tool_result", { i: 0, name: "create_file", display }));
      hanging.push(
        frame("delta", { t: "\n\n## Tool: create_file\n\nCreated 'a.py'.\n<!-- /tool -->\n\n" }),
      );
    });
    await act(async () => {
      hanging.push(
        frame("done", {
          reply: "Let me create it.\n\n## Tool: create_file\n\nCreated 'a.py'.\n<!-- /tool -->\n\n",
        }),
      );
    });

    const settled = screen.queryAllByTestId("tool-file-card")[0];
    // Same DOM node across the handover, still open: settling does not fold.
    expect(settled).toBe(live);
    expect(settled).toHaveAttribute("data-state", "done");
    expect(settled.querySelector("button[aria-expanded]")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });
});
