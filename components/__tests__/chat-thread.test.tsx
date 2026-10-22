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
