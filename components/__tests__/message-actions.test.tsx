import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChatThread } from "@/components/chat-thread";
import { MessageActions } from "@/components/message-actions";
import type { ChatMessage } from "@/lib/types";

afterEach(() => {
  cleanup();
});

describe("MessageActions", () => {
  const writeText = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    writeText.mockClear();
  });

  it("copies the text and shows a checkmark briefly", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(<MessageActions text="copy me" />);

    const copy = screen.getByRole("button", { name: /copy message/i });
    await user.click(copy);

    expect(writeText).toHaveBeenCalledWith("copy me");
    expect(
      await screen.findByRole("button", { name: /copied/i }),
    ).toBeInTheDocument();

    await waitFor(
      () =>
        expect(
          screen.getByRole("button", { name: /copy message/i }),
        ).toBeInTheDocument(),
      { timeout: 2500 },
    );
  });

  it("does not take pointers while it is invisible", () => {
    // `opacity-0` still hit-tests: a tap in the 6 px gap above a bubble used to
    // land on an invisible Copy button and silently copy the message.
    const { rerender } = render(<MessageActions text="hi" />);
    expect(screen.getByTestId("message-actions").className).toContain(
      "pointer-events-none",
    );

    rerender(<MessageActions text="hi" revealed />);
    expect(screen.getByTestId("message-actions").className).toContain(
      "pointer-events-auto",
    );
  });

  it("reflects the revealed prop for long-press", () => {
    const { rerender } = render(<MessageActions text="hi" />);
    expect(screen.getByTestId("message-actions")).toHaveAttribute(
      "data-visible",
      "false",
    );

    rerender(<MessageActions text="hi" revealed />);
    expect(screen.getByTestId("message-actions")).toHaveAttribute(
      "data-visible",
      "true",
    );
  });
});

describe("ChatThread actions", () => {
  beforeEach(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  const THREAD: ChatMessage[] = [
    { role: "user", content: "What is Ordo?" },
    { role: "assistant", content: "Ordo is a chat assistant." },
  ];

  it("gives the user bubble actions but not the assistant bubble", () => {
    render(<ChatThread messages={THREAD} streaming={false} />);

    expect(
      screen.getByTestId("message-user").querySelector(
        '[data-testid="message-actions"]',
      ),
    ).not.toBeNull();
    expect(
      screen.getByTestId("message-assistant").querySelector(
        '[data-testid="message-actions"]',
      ),
    ).toBeNull();
  });
});
