import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useChatStream } from "@/hooks/use-chat-stream";
import { ChatThread } from "@/components/chat-thread";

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

const CID = "c_1";
const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function manualSse() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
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
      <button onClick={() => void send("make a file")}>go</button>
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

describe("realistic wire shape", () => {
  it("observe card presence at each step", async () => {
    const log: string[] = [];
    const snap = (label: string) => {
      const cards = screen.queryAllByTestId("tool-file-card");
      const rows = screen.queryAllByTestId("live-tool-row");
      log.push(
        `${label}: cards=${cards.length} rows=${rows.length} ` +
          `states=[${cards.map((c) => c.getAttribute("data-state")).join(",")}] ` +
          `names=[${cards
            .map((c) => c.querySelector('[data-testid="tool-file-name"]')?.textContent)
            .join(",")}]`,
      );
    };
    render(<Harness cid={CID} />);
    await act(async () => { screen.getByText("go").click(); });
    await waitFor(() => expect(screen.queryByTestId("chat-thread")).not.toBeNull());

    await act(async () => { hanging.push(frame("delta", { t: "Let me create it." })); });
    snap("1 delta(prose)");

    // REALISTIC: the first tool_call fragment has NO name yet.
    await act(async () => {
      hanging.push(frame("tool_call", { i: 0, name: "", a: '{"filename":"mai' }));
    });
    snap("2 tool_call name='' a=partial");

    // More args; name still absent.
    await act(async () => {
      hanging.push(frame("tool_call", { i: 0, name: "", a: 'n.py","content":"x = 1\\n' }));
    });
    snap("3 tool_call name='' more args");

    // Name finally resolves.
    await act(async () => {
      hanging.push(frame("tool_call", { i: 0, name: "create_file", a: 'x = 2"}' }));
    });
    snap("4 tool_call name=create_file");

    await act(async () => {
      hanging.push(frame("tool_delta", { i: 0, name: "create_file", f: "content", t: "x = 1\n" }));
    });
    snap("5 tool_delta");

    await act(async () => {
      hanging.push(frame("status", { phase: "tools", tools: ["create_file"] }));
    });
    snap("6 status");

    const display = {
      action: "create",
      filename: "main.py",
      language: "python",
      content: "x = 1\n",
      chars: 6,
      lines: 1,
      truncated: false,
    };
    await act(async () => {
      hanging.push(frame("tool_result", { i: 0, name: "create_file", display }));
      hanging.push(
        frame("delta", { t: "\n\n## Tool: create_file\n\nCreated 'main.py'.\n<!-- /tool -->\n\n" }),
      );
    });
    snap("7 tool_result + section");

    await act(async () => {
      hanging.push(
        frame("done", {
          reply: "Let me create it.\n\n## Tool: create_file\n\nCreated 'main.py'.\n<!-- /tool -->\n\n",
        }),
      );
    });
    snap("8 done");

    writeFileSync("/tmp/opencode/realistic.txt", log.join("\n"));
    expect(true).toBe(true);
  });
});
