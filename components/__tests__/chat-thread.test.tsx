import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChatThread } from "@/components/chat-thread";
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
  await preloadMarkdownRenderer();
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

  it("shows the live tool card above the answer while a tool call streams", () => {
    renderThread({
      messages: [...THREAD, { role: "assistant", content: "" }],
      liveTools: [{ index: 0, name: "create_file", filename: "main.py" }],
      streaming: true,
    });

    const card = screen.getByTestId("live-tool-card");
    expect(card).toHaveTextContent("Creating");
    expect(card).toHaveTextContent("main.py");
    // It lives in the last assistant bubble, not the settled one.
    const bubbles = screen.getAllByTestId("message-assistant");
    expect(bubbles.at(-1)).toContainElement(card);
    // The live card is itself the activity signal — no typing indicator.
    expect(screen.queryByTestId("typing-indicator")).not.toBeInTheDocument();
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
