import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { preloadMarkdownRenderer } from "@/components/ai-elements/message";
import { ChatThread, preloadThreadChunks } from "@/components/chat-thread";
import { LiveToolCard } from "@/components/live-tool-card";
import { ToolFileCard } from "@/components/tool-file-card";
import { useChatStream } from "@/hooks/use-chat-stream";
import { applyToolCall, applyToolDelta, toLiveTools, type LiveToolCall } from "@/lib/live-tools";
import type { ChatMessage, ToolDisplayCreate } from "@/lib/types";

// The file card must tell the truth: an edit is a diff of the two streamed
// fields (`old_string` and `new_string`), a parallel round keeps every running
// file visible, a settled file can be copied/opened, a failed file tool reads as
// a sentence, and the attachment list offers the individual files beside the ZIP.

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
  await Promise.all([preloadMarkdownRenderer(), preloadThreadChunks()]);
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
      <ChatThread
        messages={messages}
        liveTools={liveTools}
        streaming={streaming}
        conversationId={cid}
      />
    </div>
  );
}

const createDisplay = (filename: string, content: string): ToolDisplayCreate => ({
  action: "create",
  filename,
  language: "python",
  content,
  chars: content.length,
  lines: content.split("\n").length - (content.endsWith("\n") ? 1 : 0),
  truncated: false,
});

describe("file card truth", () => {
  it("renders an edit as a live -old / +new diff with a −A +B counter", () => {
    // The wire shape: `tool_delta` for an edit carries `f="old_string"` and
    // then `f="new_string"`, each in several fragments.
    let calls: LiveToolCall[] = [];
    calls = applyToolCall(calls, 0, "edit_file", '{"filename":"app.py"');
    calls = applyToolDelta(calls, 0, "edit_file", "old_string", "return a - b\n");
    calls = applyToolDelta(calls, 0, "edit_file", "old_string", "print(a)\n");
    calls = applyToolDelta(calls, 0, "edit_file", "new_string", "return a + b\n");
    calls = applyToolDelta(calls, 0, "edit_file", "new_string", "print(b)\n");

    render(<LiveToolCard tools={toLiveTools(calls)} />);

    const card = screen.getByTestId("tool-file-card");
    const pre = card.querySelector("pre[data-tool-code-live]");
    expect(pre).not.toBeNull();
    const lines = (pre?.textContent ?? "").split("\n");
    const removed = lines.filter((line) => line.startsWith("-"));
    const added = lines.filter((line) => line.startsWith("+"));

    expect(removed).toEqual(["-return a - b", "-print(a)"]);
    expect(added).toEqual(["+return a + b", "+print(b)"]);
    // The old text never leaks into the added block and vice versa.
    expect(added.join("\n")).not.toContain("return a - b");
    expect(removed.join("\n")).not.toContain("return a + b");
    // The header counts what the user is actually watching.
    expect(screen.getByTestId("tool-file-lines")).toHaveTextContent("−2 +2");
  });

  it("keeps create_file content-only with a +N counter", () => {
    let calls: LiveToolCall[] = [];
    calls = applyToolDelta(calls, 0, "create_file", "content", "x = 1\n");
    calls = applyToolDelta(calls, 0, "create_file", "content", "y = 2\n");

    expect(calls[0].code).toBe("x = 1\ny = 2\n");
    expect(calls[0].content).toBe("x = 1\ny = 2\n");
    expect(calls[0].oldString ?? "").toBe("");
    expect(calls[0].newString ?? "").toBe("");

    render(<LiveToolCard tools={toLiveTools(calls)} />);

    const card = screen.getByTestId("tool-file-card");
    expect(card.querySelector("pre[data-tool-code-live]")?.textContent).toContain(
      "x = 1\ny = 2",
    );
    expect(screen.getByTestId("tool-file-lines")).toHaveTextContent("+2");
  });

  it("never shows a −0 for an edit whose before-text has not arrived yet", () => {
    // The wire truth: `LIVE_FIELDS` streams only `new_string` for `edit_file`, so
    // `old_string` lands with the settled `tool_call`. Until then the counter must
    // not claim that zero lines were removed.
    let calls: LiveToolCall[] = [];
    calls = applyToolCall(calls, 0, "edit_file", '{"filename":"app.py"');
    calls = applyToolDelta(calls, 0, "edit_file", "new_string", "return a + b\n");
    calls = applyToolDelta(calls, 0, "edit_file", "new_string", "print(b)\n");

    render(<LiveToolCard tools={toLiveTools(calls)} />);

    const counter = screen.getByTestId("tool-file-lines");
    expect(counter).toHaveTextContent("+2");
    expect(counter.textContent ?? "").not.toContain("−");
  });

  it("queues every earlier running file above the newest live card", () => {
    let calls: LiveToolCall[] = [];
    calls = applyToolCall(calls, 0, "create_file", '{"filename":"a.py"');
    calls = applyToolCall(calls, 1, "create_file", '{"filename":"b.py"');
    calls = applyToolDelta(calls, 0, "create_file", "content", "x = 1\n");
    calls = applyToolDelta(calls, 1, "create_file", "content", "y = 2\n");

    render(<LiveToolCard tools={toLiveTools(calls)} />);

    const queued = screen.getAllByTestId("tool-file-queued");
    expect(queued).toHaveLength(1);
    expect(queued[0]).toHaveTextContent("a.py");
    expect(queued[0]).toHaveTextContent(/queued/i);

    const cards = screen.getAllByTestId("tool-file-card");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toHaveAttribute("data-state", "running");
    expect(cards[0]).toHaveTextContent("b.py");
    // Call order: the queued earlier file is above the newest active card.
    expect(
      queued[0].compareDocumentPosition(cards[0]) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("exposes Copy and a relative Open link on a settled card", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const display = createDisplay("main.py", "x = 1\n");
    render(
      <ToolFileCard
        display={display}
        code={display.content}
        language="python"
        conversationId={CID}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /copy file contents/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("x = 1\n"));

    const open = screen.getByRole("link", { name: /open main\.py/i });
    expect(open).toHaveAttribute("href", "/api/conversations/c_1/files/main.py");
    expect(open.getAttribute("href")?.startsWith("/")).toBe(true);
    expect(open.getAttribute("href")).not.toContain("http");
  });

  it("shows a human sentence and a raw-details disclosure for a failed file tool", async () => {
    const hanging = manualSse();
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return hanging.response;
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    render(<Harness cid={CID} />);
    await act(async () => {
      screen.getByText("go").click();
    });
    await waitFor(() => expect(screen.queryByTestId("chat-thread")).not.toBeNull());

    const raw = "Error: invalid filename: use a plain name, not a path.";
    await act(async () => {
      hanging.push(
        frame("tool_result", { i: 0, name: "create_file", error: "invalid_filename" }),
      );
      hanging.push(
        frame("delta", { t: `\n\n## Tool: create_file\n\n${raw}\n<!-- /tool -->\n\n` }),
      );
      hanging.push(
        frame("done", {
          reply: `\n\n## Tool: create_file\n\n${raw}\n<!-- /tool -->\n\n`,
        }),
      );
    });

    expect(await screen.findByText(/plain file name/i)).toBeInTheDocument();
    const details = screen.getByTestId("tool-file-error-details");
    expect(details).toHaveTextContent(raw);
  });

  it("lists each produced file with the ZIP last, each with a relative link", () => {
    const a = createDisplay("a.py", "a = 1\n");
    const b = createDisplay("b.py", "b = 2\n");
    const c = createDisplay("c.py", "c = 3\n");
    const message: ChatMessage = {
      role: "assistant",
      content: "Done.",
      tools: [
        { name: "create_file", display: a },
        { name: "create_file", display: b },
        { name: "create_file", display: c },
      ],
      attachments: [
        { filename: "files-tok.zip", size: 12288, zipped: true, count: 3 },
      ],
    };

    render(
      <ChatThread
        messages={[message]}
        streaming={false}
        conversationId={CID}
      />,
    );

    const rows = screen.getAllByTestId("attachment-row");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("a.py"),
      expect.stringContaining("b.py"),
      expect.stringContaining("c.py"),
      expect.stringContaining("files-tok.zip"),
    ]);

    const links = screen.getAllByTestId("attachment-link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/api/conversations/c_1/files/a.py",
      "/api/conversations/c_1/files/b.py",
      "/api/conversations/c_1/files/c.py",
      "/api/conversations/c_1/files/files-tok.zip",
    ]);
    for (const link of links) {
      expect(link.getAttribute("href")?.startsWith("/")).toBe(true);
    }
  });
});
