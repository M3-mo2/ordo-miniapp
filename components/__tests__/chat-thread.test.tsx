import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChatThread, preloadThreadChunks } from "@/components/chat-thread";
import { preloadMarkdownRenderer } from "@/components/ai-elements/message";
import { Composer } from "@/components/composer";
import type { ChatMessage } from "@/lib/types";

// Task 11: the chat thread and the composer.
//
// ChatThread is presentational: user bubbles right/blue, assistant left/dark,
// code blocks preserved as monospace `<pre>`, and the typing indicator shown
// while `streaming`. The composer owns the keyboard contract — Enter sends,
// Shift+Enter inserts a newline — and shows the stop control only while a turn
// is streaming.

afterEach(() => {
  cleanup();
});

// The Markdown engine is lazy now; load it once so these presentational tests
// exercise the real renderer rather than racing its first chunk.
beforeAll(async () => {
  await Promise.all([preloadMarkdownRenderer(), preloadThreadChunks()]);
});

const THREAD: ChatMessage[] = [
  { role: "user", content: "What is Ordo?" },
  { role: "assistant", content: "Ordo is a chat assistant." },
];

function renderThread(overrides: Partial<Parameters<typeof ChatThread>[0]> = {}) {
  return render(<ChatThread messages={THREAD} streaming={false} {...overrides} />);
}

function renderComposer(
  overrides: Partial<Parameters<typeof Composer>[0]> = {},
) {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const utils = render(
    <Composer onSend={onSend} onStop={onStop} {...overrides} />,
  );
  return { onSend, onStop, ...utils };
}

describe("ChatThread", () => {
  it("renders user and assistant bubbles", () => {
    renderThread();

    const user = screen.getByTestId("message-user");
    const assistant = screen.getByTestId("message-assistant");
    expect(user).toHaveTextContent("What is Ordo?");
    expect(assistant).toHaveTextContent("Ordo is a chat assistant.");
    expect(screen.getByTestId("chat-thread")).toBeInTheDocument();
  });

  it("renders prose blocks that share a first line without a duplicate key", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    renderThread({
      messages: [
        {
          role: "assistant",
          content:
            "Sure,\n\nfirst paragraph.\n\n" +
            "## Tool: create_file\n\nCreated 'a.py'.\n<!-- /tool -->\n\n" +
            "Sure,\n\nsecond paragraph.",
        },
      ],
    });

    const prose = screen.getAllByTestId("message-prose");
    expect(prose).toHaveLength(2);
    expect(prose[0]).toHaveTextContent("first paragraph.");
    expect(prose[1]).toHaveTextContent("second paragraph.");
    // React keys must be unique: the index tiebreaker is what prevents the
    // same-first-line collision from remounting one block.
    expect(error.mock.calls.flat().join(" ")).not.toMatch(/same key/i);
    error.mockRestore();
  });

  it("renders code blocks in a pre element", () => {
    renderThread({
      messages: [
        { role: "assistant", content: "Try:\n```\nconsole.log(1)\n```\ndone" },
      ],
    });

    const pre = screen.getByTestId("message-assistant").querySelector("pre");
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toContain("console.log(1)");
  });

  it("shows the live thinking panel above the assistant answer", () => {
    renderThread({
      messages: [...THREAD, { role: "assistant", content: "" }],
      thinking: "working it out",
      streaming: true,
    });

    const panel = screen.getByTestId("thinking-panel");
    expect(panel).toHaveTextContent("working it out");
    // It lives in the last assistant bubble, not the settled one.
    const bubbles = screen.getAllByTestId("message-assistant");
    expect(bubbles.at(-1)).toContainElement(panel);
  });

  it("shows no thinking panel when there is no reasoning", () => {
    renderThread({ streaming: true });

    expect(screen.queryByTestId("thinking-panel")).not.toBeInTheDocument();
  });

  it("shows the live file card while a tool call streams", () => {
    renderThread({
      messages: [...THREAD, { role: "assistant", content: "" }],
      liveTools: [{ index: 0, name: "create_file", filename: "main.py", code: "" }],
      streaming: true,
    });

    // A create_file renders as a file card immediately, with its glowing name.
    const card = screen.getByTestId("tool-file-card");
    expect(within(card).getByTestId("tool-file-name")).toHaveTextContent("main.py");
    expect(card).toHaveAttribute("data-state", "running");
    // It lives in the last assistant bubble, not the settled one.
    const bubbles = screen.getAllByTestId("message-assistant");
    expect(bubbles.at(-1)).toContainElement(card);
    // The live card is itself the activity signal — no typing indicator.
    expect(screen.queryByTestId("typing-indicator")).not.toBeInTheDocument();
  });

  it("shows the live card after the narration, not above it", () => {
    // Regression: the live card used to render above the narration and then hop
    // down when its settled section landed. It must occupy its final slot from
    // the first fragment — after the prose already written.
    renderThread({
      messages: [
        ...THREAD,
        { role: "assistant", content: "Let me create that file." },
      ],
      liveTools: [{ index: 0, name: "create_file", filename: "main.py", code: "" }],
      streaming: true,
    });

    const assistant = screen.getAllByTestId("message-assistant").at(-1)!;
    const prose = within(assistant).getByText("Let me create that file.");
    const card = within(assistant).getByTestId("tool-file-card");
    // The card follows the prose in document order.
    expect(prose.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps the live file card's DOM node across the handover (tail → block)", () => {
    // Regression (P2): the live card used to render at the tail of the whole
    // reply, then remount + hop when its settled section landed between two
    // prose blocks. It must be the SAME element, in the SAME position, before
    // and after.
    const display = {
      action: "create" as const,
      filename: "main.py",
      language: "python",
      content: "x = 1\n",
      chars: 6,
      lines: 1,
      truncated: false,
    };
    const full =
      "Let me create that file.\n\n" +
      "## Tool: create_file\n\n" +
      "Created 'main.py' (34 characters).\n<!-- /tool -->\n\n" +
      "All done.";

    const { rerender } = renderThread({
      messages: [...THREAD, { role: "assistant", content: "Let me create that file." }],
      liveTools: [{ index: 0, name: "create_file", filename: "main.py", code: "x = 1\n" }],
      streaming: true,
    });
    const live = screen.getByTestId("tool-file-card");
    expect(live).toHaveAttribute("data-state", "running");

    // The section lands and the live card is dropped in the same commit: the
    // card becomes the settled block card, between the two prose blocks.
    rerender(
      <ChatThread
        messages={[
          ...THREAD,
          { role: "assistant", content: full, tools: [{ name: "create_file", display }] },
        ]}
        streaming={false}
      />,
    );
    const settled = screen.getByTestId("tool-file-card");
    expect(settled).toHaveAttribute("data-state", "done");
    // Same DOM node — React reconciled one element, never remounted it…
    expect(settled).toBe(live);
    // …so the entrance animation never re-fired.
    expect(settled.className).not.toContain("animate-in");

    const assistant = screen.getAllByTestId("message-assistant").at(-1)!;
    const leading = within(assistant).getByText("Let me create that file.");
    const trailing = within(assistant).getByText("All done.");
    // And it sits between the leading and trailing prose, not after the tail.
    expect(leading.compareDocumentPosition(settled) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(settled.compareDocumentPosition(trailing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps the active card's DOM node when an earlier concurrent file settles first", () => {
    // Regression (R2): with two file tools streamed in one round, the wire
    // settles them in call order (i=0 first), while the LAST is still writing.
    // The active (last) card must keep its identity — not remount/hop — when
    // the earlier file's section lands beneath it.
    const displayA = {
      action: "create" as const,
      filename: "a.py",
      language: "python",
      content: "x = 1\n",
      chars: 6,
      lines: 1,
      truncated: false,
    };
    const sectionA =
      "## Tool: create_file\n\nCreated 'a.py' (6 characters).\n<!-- /tool -->\n\n";

    // Both live: a.py (i=0) and b.py (i=1, the active one).
    const { rerender } = renderThread({
      messages: [...THREAD, { role: "assistant", content: "Making two files." }],
      liveTools: [
        { index: 0, name: "create_file", filename: "a.py", code: "x = 1\n" },
        { index: 1, name: "create_file", filename: "b.py", code: "y = 2\n" },
      ],
      streaming: true,
    });
    const activeCard = within(screen.getAllByTestId("message-assistant").at(-1)!)
      .getAllByTestId("tool-file-card")
      .find((card) => card.getAttribute("data-state") === "running")!;
    // The active card is b.py (the last file tool).
    expect(activeCard).toHaveTextContent("b.py");

    // a.py's section lands while b.py is still writing: a.py settles (its live
    // card is gone from the live set) and b.py stays active.
    rerender(
      <ChatThread
        messages={[
          ...THREAD,
          {
            role: "assistant",
            content: "Making two files.\n\n" + sectionA,
            tools: [{ name: "create_file", display: displayA }],
          },
        ]}
        liveTools={[{ index: 1, name: "create_file", filename: "b.py", code: "y = 2\n" }]}
        streaming
      />,
    );

    // The still-active b.py card is the SAME DOM node — it did not remount when
    // a.py settled beneath it.
    const running = document.querySelectorAll(
      '[data-testid="tool-file-card"][data-state="running"]',
    );
    expect(running).toHaveLength(1);
    expect(running[0]).toBe(activeCard);
    expect(running[0]).toHaveTextContent("b.py");
    // And a.py rendered as its own settled card.
    const settledA = document.querySelector(
      '[data-testid="tool-file-card"][data-state="done"]',
    );
    expect(settledA).toHaveTextContent("a.py");
  });

  it("keeps a settled create card when the same file is then edited (identity, not filename)", () => {
    // Regression (Conflict 5): the old guard matched the live card to the
    // trailing settled block by FILENAME, so a live `edit_file a.py` suppressed
    // the already-settled `create_file a.py` card. Both must show.
    const displayCreate = {
      action: "create" as const,
      filename: "a.py",
      language: "python",
      content: "x = 1\n",
      chars: 6,
      lines: 1,
      truncated: false,
    };
    const section =
      "## Tool: create_file\n\nCreated 'a.py' (6 characters).\n<!-- /tool -->\n\n";

    renderThread({
      messages: [
        ...THREAD,
        {
          role: "assistant",
          content: "Making it.\n\n" + section,
          tools: [{ name: "create_file", display: displayCreate }],
        },
      ],
      liveTools: [{ index: 1000, name: "edit_file", filename: "a.py", code: "" }],
      streaming: true,
    });

    const cards = screen.getAllByTestId("tool-file-card");
    // The settled create card AND the live edit card are both present.
    const done = cards.filter((card) => card.getAttribute("data-state") === "done");
    const running = cards.filter((card) => card.getAttribute("data-state") === "running");
    expect(done).toHaveLength(1);
    expect(done[0]).toHaveAttribute("data-action", "create");
    expect(running).toHaveLength(1);
    expect(running[0]).toHaveAttribute("data-action", "edit");
  });

  it("does not duplicate a live card with an unterminated settled section", () => {
    // Regression (Conflict 2): while a tool section's heading has parsed but its
    // `<!-- /tool -->` terminator has NOT arrived, it must not render as a
    // settled block alongside its still-live card. The trailing unterminated
    // section is held back by `toTimelineBlocks({ streaming })`.
    renderThread({
      messages: [
        ...THREAD,
        {
          role: "assistant",
          content: "Searching.\n\n## Tool: web_search\n\nFound 3 results for \"q\".",
        },
      ],
      liveTools: [{ index: 1000, name: "web_search", filename: null, code: "" }],
      streaming: true,
    });

    const assistant = screen.getAllByTestId("message-assistant").at(-1)!;
    // Exactly one live row, and NO settled timeline for the same call.
    expect(screen.getAllByTestId("live-tool-row")).toHaveLength(1);
    expect(assistant.querySelector('[data-slot="tool-timeline"]')).toBeNull();
  });

  it("does not duplicate a read card with an unterminated settled section", () => {
    renderThread({
      messages: [
        ...THREAD,
        {
          role: "assistant",
          content: "Reading it.\n\n## Tool: read_file\n\nContents of 'a.py' (1 lines)",
        },
      ],
      liveTools: [{ index: 1000, name: "read_file", filename: "a.py", code: "" }],
      streaming: true,
    });

    // Exactly one file card (the live read), no settled duplicate.
    const cards = screen.getAllByTestId("tool-file-card");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toHaveAttribute("data-state", "running");
    expect(cards[0]).toHaveAttribute("data-action", "read");
  });

  it("places the live card after trailing prose, not above it (Fix E)", () => {
    // Regression (Conflict 7): the live card used to be spliced after the last
    // TOOL block, so with settling prose after that block it rendered above the
    // prose then hopped down on settle. It now lands where its section will.
    const display = {
      action: "create" as const,
      filename: "a.py",
      language: "python",
      content: "x = 1\n",
      chars: 6,
      lines: 1,
      truncated: false,
    };
    const content =
      "Making a.py.\n\n" +
      "## Tool: create_file\n\nCreated 'a.py'.\n<!-- /tool -->\n\n" +
      "Now b.py:";
    renderThread({
      messages: [
        ...THREAD,
        { role: "assistant", content, tools: [{ name: "create_file", display }] },
      ],
      liveTools: [{ index: 1000, name: "create_file", filename: "b.py", code: "" }],
      streaming: true,
    });

    const assistant = screen.getAllByTestId("message-assistant").at(-1)!;
    const trailing = within(assistant).getByText("Now b.py:");
    const liveCard = assistant.querySelector(
      '[data-testid="tool-file-card"][data-state="running"]',
    )!;
    // The live b.py card follows the trailing prose, not the settled a.py block.
    expect(liveCard).toHaveTextContent("b.py");
    expect(
      trailing.compareDocumentPosition(liveCard) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows a row per live generic tool and a card for a live read", () => {
    renderThread({
      messages: [...THREAD, { role: "assistant", content: "" }],
      liveTools: [
        { index: 0, name: "grep", filename: null, code: "" },
        { index: 1, name: "read_file", filename: "a.py", code: "" },
        { index: 2, name: "web_search", filename: null, code: "" },
      ],
      streaming: true,
    });

    // Only the true generic tools are rows; the read is a file card (both live
    // and settled — docs tool-component-conflict.md Conflict 1).
    const rows = screen.getAllByTestId("live-tool-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Searching");
    expect(rows[1]).toHaveTextContent("Searching");

    const card = screen.getByTestId("tool-file-card");
    expect(card).toHaveAttribute("data-action", "read");
    expect(within(card).getByTestId("tool-file-name")).toHaveTextContent("a.py");
  });

  it("shows no live tool card when there are none", () => {
    renderThread({ streaming: true });

    expect(screen.queryByTestId("live-tool-card")).not.toBeInTheDocument();
  });

  it("shows the typing indicator only while streaming", () => {
    const { rerender } = renderThread({ streaming: false });
    expect(screen.queryByTestId("typing-indicator")).not.toBeInTheDocument();

    rerender(
      <ChatThread
        messages={[...THREAD, { role: "assistant", content: "" }]}
        streaming
      />,
    );
    expect(screen.getByTestId("typing-indicator")).toBeInTheDocument();
  });

  it("renders a live tool section that follows prose on the same line", async () => {
    // Regression: the live SSE buffer joins the pre-tool prose and the tool
    // section without a guaranteed newline (`"Let me check. ## Tool: …"`). The
    // timeline must still render and the raw heading must never leak. History
    // folding emits the section on its own line, so both shapes must match.
    const content =
      "Let me check. ## Tool: web_search\n\n" +
      'Found 2 results for "assistant ui timeline".\n<!-- /tool -->\n\nAll done.';

    renderThread({ messages: [{ role: "assistant", content }] });

    const assistant = screen.getByTestId("message-assistant");
    // The leading prose renders as normal text outside the timeline…
    expect(assistant).toHaveTextContent("Let me check.");
    // …the collapsed timeline reports the step…
    expect(assistant).toHaveTextContent("1 step");
    // …and expanding it reveals the tool's verb and chip.
    const user = userEvent.setup();
    await user.click(within(assistant).getByRole("button"));
    expect(assistant).toHaveTextContent("Searched");
    expect(assistant).toHaveTextContent("assistant ui timeline");
    // The raw Markdown heading never leaks into the DOM.
    expect(assistant.textContent).not.toContain("## Tool:");
    expect(assistant.querySelector("h2")).toBeNull();
  });

  it("does not absorb post-tool prose into the tool timeline", () => {
    // The exact reported bug: the model narrates after the tool result. The
    // section terminator must close the tool section so the closing prose
    // renders as normal text, not as part of the tool body.
    const content =
      "Make the file. \n\n" +
      "## Tool: create_file\n\n" +
      "Created 'test.txt' (33 characters), saved it and delivered it.\n" +
      "<!-- /tool -->\n\n" +
      "It's done, it's with me like this ready.";

    renderThread({ messages: [{ role: "assistant", content }] });

    const assistant = screen.getByTestId("message-assistant");
    // The closing prose is rendered OUTSIDE the timeline…
    const timeline = assistant.querySelector('[data-slot="tool-timeline"]');
    expect(timeline).not.toBeNull();
    expect(timeline?.textContent).not.toContain("It's done");
    // …the trailing prose renders as normal text…
    expect(assistant).toHaveTextContent("It's done, it's with me like this ready.");
    // …and the terminator never leaks.
    expect(assistant.textContent).not.toContain("<!-- /tool -->");
  });

  it("keeps each tool run next to the prose that introduced it", () => {
    // The reported bug: the model narrates before each tool. Every step used to
    // be hoisted into one timeline at the top of the turn, stranding the
    // narration. Each run must now render in place, in order.
    const content =
      "Now the keyboards, states, and filters:\n\n" +
      "## Tool: create_file\n\nCreated 'keyboards.py' (10 characters).\n" +
      "<!-- /tool -->\n\n" +
      "Now the user-facing handlers:\n\n" +
      "## Tool: create_file\n\nCreated 'handlers_user.py' (12 characters).\n" +
      "<!-- /tool -->";

    renderThread({ messages: [{ role: "assistant", content }] });

    const assistant = screen.getByTestId("message-assistant");
    // Two runs → two timelines, one under each narration.
    expect(
      assistant.querySelectorAll('[data-slot="tool-timeline"]'),
    ).toHaveLength(2);
    expect(assistant).toHaveTextContent(
      "Now the keyboards, states, and filters:",
    );
    expect(assistant).toHaveTextContent("Now the user-facing handlers:");
    // The raw headings and terminators never leak.
    expect(assistant.textContent).not.toContain("## Tool:");
    expect(assistant.textContent).not.toContain("<!-- /tool -->");
  });

  it("renders a standalone file card for a folded section with a display", () => {
    // docs §4/§5: a section whose tools[] entry carries a display renders its own
    // file card (not folded into an "N steps" timeline) and hides the raw prose.
    const content =
      "Let me create that file.\n\n" +
      "## Tool: create_file\n\n" +
      "Created 'main.py' (34 characters).\n<!-- /tool -->";
    renderThread({
      messages: [
        {
          role: "assistant",
          content,
          tools: [
            {
              name: "create_file",
              display: {
                action: "create",
                filename: "main.py",
                language: "python",
                content: "def add(a, b):\n    return a + b\n",
                chars: 34,
                lines: 2,
                truncated: false,
              },
            },
          ],
        },
      ],
    });

    const assistant = screen.getByTestId("message-assistant");
    // A standalone card, not inside a collapsed timeline.
    const card = within(assistant).getByTestId("tool-file-card");
    expect(card).toHaveAttribute("data-action", "create");
    expect(within(card).getByTestId("tool-file-name")).toHaveTextContent("main.py");
    expect(card.querySelector("pre")?.textContent).toContain("def add(a, b):");
    // No generic step timeline was produced for this section.
    expect(assistant.querySelector('[data-slot="tool-timeline"]')).toBeNull();
    // The raw model-facing result prose is not shown.
    expect(assistant.textContent).not.toContain("## Tool:");
    expect(assistant.textContent).not.toContain("Created 'main.py'");
  });

  it("keeps a display section standalone beside a generic step timeline", async () => {
    const content =
      "## Tool: web_search\n\nFound 1 results for \"q\".\n<!-- /tool -->\n\n" +
      "## Tool: create_file\n\nCreated 'main.py' (34 characters).\n<!-- /tool -->";
    renderThread({
      messages: [
        {
          role: "assistant",
          content,
          tools: [
            { name: "web_search" },
            {
              name: "create_file",
              display: {
                action: "create",
                filename: "main.py",
                language: "python",
                content: "x = 1\n",
                chars: 6,
                lines: 1,
                truncated: false,
              },
            },
          ],
        },
      ],
    });

    const assistant = screen.getByTestId("message-assistant");
    // The search section stays a (collapsed) timeline…
    expect(assistant.querySelector('[data-slot="tool-timeline"]')).not.toBeNull();
    // …and the file section is its own card.
    expect(within(assistant).getByTestId("tool-file-card")).toBeInTheDocument();
  });

  it("renders embedded tool sections as one collapsed timeline, not raw headings", () => {
    const content =
      "Let me create that file.\n\n" +
      "## Tool: create_file\n\n" +
      "Created 'config.py' (698 characters).\n\n" +
      "## Tool: create_file\n\n" +
      "Created 'requirements.txt' (15 characters).";

    renderThread({ messages: [{ role: "assistant", content }] });

    const assistant = screen.getByTestId("message-assistant");

    // The tool activity is collapsed into one timeline…
    expect(assistant.querySelector('[data-slot="tool-timeline"]')).not.toBeNull();
    expect(assistant).toHaveTextContent("2 steps · 2 files changed");
    // …the leading prose still renders…
    expect(assistant).toHaveTextContent("Let me create that file.");
    // …and the raw Markdown heading never leaks into the DOM.
    expect(assistant.querySelector("h2")).toBeNull();
    expect(screen.queryByText(/^## Tool:/)).toBeNull();
    expect(assistant.textContent).not.toContain("## Tool:");
  });
});

describe("Composer", () => {
  it("sends on Enter and inserts a newline on Shift+Enter", async () => {
    const user = userEvent.setup();
    const { onSend } = renderComposer();
    const input = screen.getByRole("textbox");

    await user.type(input, "hello");
    await user.keyboard("{Shift>}{Enter}{/Shift}");
    // Shift+Enter did NOT send; a newline was inserted instead.
    expect(onSend).not.toHaveBeenCalled();
    expect((input as HTMLTextAreaElement).value).toBe("hello\n");

    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledTimes(1);
    // The sent text is trimmed (blank input must never be sent).
    expect(onSend).toHaveBeenCalledWith("hello");
  });

  it("shows the stop button only while streaming", () => {
    const { rerender } = renderComposer({ streaming: false });
    expect(screen.queryByRole("button", { name: /stop/i })).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /send/i }),
    ).toBeInTheDocument();

    rerender(<Composer onSend={vi.fn()} onStop={vi.fn()} streaming />);
    const stop = screen.getByRole("button", { name: /stop/i });
    expect(stop).toBeInTheDocument();
    // While streaming, the send button is not offered.
    expect(
      screen.queryByRole("button", { name: /send/i }),
    ).not.toBeInTheDocument();
  });

  it("calls onStop when the stop button is clicked", async () => {
    const user = userEvent.setup();
    const { onStop } = renderComposer({ streaming: true });

    await user.click(screen.getByRole("button", { name: /stop/i }));

    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("does not send blank text", async () => {
    const user = userEvent.setup();
    const { onSend } = renderComposer();

    await user.type(screen.getByRole("textbox"), "   ");
    await user.keyboard("{Enter}");

    expect(onSend).not.toHaveBeenCalled();
  });

  it("disables the input and send button when disabled", () => {
    renderComposer({ disabled: true });

    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(screen.getByRole("button", { name: /send/i })).toBeDisabled();
  });
});

describe("audit: live-region and large-reply truth", () => {
  it("turns the thread's live region off while streaming and announces once", () => {
    const { rerender } = renderThread({
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "Streaming answer" },
      ],
      streaming: true,
    });

    const thread = screen.getByTestId("chat-thread");
    // `role=log` is an implicit polite region; left on, every token re-announces
    // the whole answer. While the turn is live it is off.
    expect(thread).toHaveAttribute("aria-live", "off");
    expect(thread).toHaveAttribute("aria-busy", "true");

    rerender(
      <ChatThread
        messages={[
          { role: "user", content: "hi" },
          { role: "assistant", content: "Streaming answer" },
        ]}
        streaming={false}
      />,
    );

    expect(screen.getByTestId("chat-thread")).toHaveAttribute("aria-live", "polite");
    expect(screen.getByTestId("chat-thread")).toHaveAttribute("aria-busy", "false");
    // One dedicated status node carries the finished reply, once.
    const status = screen.getByTestId("reply-announcement");
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveTextContent("Streaming answer");
  });

  it("renders a file-only user turn with its filename, not an empty bubble", () => {
    renderThread({
      messages: [
        {
          role: "user",
          content: "",
          attachments: [{ filename: "notes for review.txt" }],
        },
      ],
    });

    expect(screen.getByTestId("message-user")).toHaveTextContent(
      "notes for review.txt",
    );
  });

  it("caps a huge reply behind an explicit show-full control", async () => {
    const user = userEvent.setup();
    const head = "A".repeat(256_000);
    const tail = "END-OF-HUGE-REPORT";
    renderThread({
      messages: [{ role: "assistant", content: `${head}${tail}` }],
    });

    const answer = screen.getByTestId("message-assistant");
    expect(screen.getByTestId("show-full-answer")).toBeInTheDocument();
    expect(answer.textContent).not.toContain(tail);

    await user.click(screen.getByTestId("show-full-answer"));
    await waitFor(() => expect(answer.textContent).toContain(tail));
  });
});

describe("audit: a double-tap on Send does not stop the answer", () => {
  it("ignores a Stop tap inside the send window, then accepts a real one", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onStop = vi.fn();
    const clock = vi.spyOn(Date, "now");

    const { rerender } = render(<Composer onSend={onSend} onStop={onStop} />);
    clock.mockReturnValue(1_000);
    await user.type(screen.getByLabelText("Message"), "hello");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledTimes(1);

    // The shell re-renders with Stop in the same 32 px hit target; the tail of
    // the double-tap lands on it 150 ms later.
    rerender(<Composer onSend={onSend} onStop={onStop} streaming />);
    clock.mockReturnValue(1_150);
    await user.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStop).not.toHaveBeenCalled();

    // A deliberate stop after the window still works.
    clock.mockReturnValue(2_000);
    await user.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStop).toHaveBeenCalledTimes(1);
    clock.mockRestore();
  });
});
