import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChatThread } from "@/components/chat-thread";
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

  it("renders a live tool section that follows prose on the same line", () => {
    // Regression: the live SSE buffer joins the pre-tool prose and the tool
    // section without a guaranteed newline (`"Let me check. ## Tool: …"`). The
    // card must still render and the raw heading must never leak. History
    // folding emits the section on its own line, so both shapes must match.
    const content =
      "Let me check. ## Tool: web_search\n\nFound 3 results.\n<!-- /tool -->\n\nAll done.";

    renderThread({ messages: [{ role: "assistant", content }] });

    const assistant = screen.getByTestId("message-assistant");
    expect(assistant).toHaveTextContent("web_search");
    expect(assistant).toHaveTextContent("Let me check.");
    expect(assistant.textContent).not.toContain("## Tool:");
    expect(assistant.querySelector("h2")).toBeNull();
  });

  it("does not absorb post-tool prose into the tool card", () => {
    // The exact reported bug: the model narrates after the tool result. The
    // section terminator must close the card so the closing prose renders as
    // normal text, not as part of the tool body.
    const content =
      "Make the file. \n\n" +
      "## Tool: create_file\n\n" +
      "Created 'test.txt' (33 characters), saved it and delivered it.\n" +
      "<!-- /tool -->\n\n" +
      "It's done, it's with me like this ready.";

    renderThread({ messages: [{ role: "assistant", content }] });

    const assistant = screen.getByTestId("message-assistant");
    // The closing prose is rendered OUTSIDE the tool card…
    const card = assistant.querySelector('[data-slot="tool-call"]');
    expect(card).not.toBeNull();
    expect(card?.textContent).not.toContain("It's done");
    // …and the card body contains only the tool result.
    expect(card?.textContent).toContain("Created 'test.txt'");
    expect(assistant.textContent).not.toContain("<!-- /tool -->");
  });

  it("renders embedded tool sections as ToolCall cards, not raw headings", () => {
    const content =
      "Let me create that file.\n\n" +
      "## Tool: create_file\n\n" +
      "Created 'config.py' (698 characters).\n\n" +
      "## Tool: create_file\n\n" +
      "Created 'requirements.txt' (15 characters).";

    renderThread({ messages: [{ role: "assistant", content }] });

    const assistant = screen.getByTestId("message-assistant");

    // The tool name is rendered as a card…
    expect(assistant).toHaveTextContent("create_file");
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
