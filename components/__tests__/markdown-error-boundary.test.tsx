import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  preloadMarkdownRenderer,
} from "@/components/ai-elements/message";
import { ChatThread } from "@/components/chat-thread";
import type { ChatMessage } from "@/lib/types";

// Force the renderer itself to throw, the way a parser recursion (S1) or a
// future Streamdown regression would. The boundary must degrade that one
// message to escaped plain text and leave the rest of the thread rendered.

vi.mock("streamdown", () => ({
  Streamdown: ({ children }: { children: string }) => {
    if (children.includes("BOOM")) {
      throw new RangeError("Maximum call stack size exceeded");
    }
    return <div data-testid="streamdown-mock">{children}</div>;
  },
}));

afterEach(() => cleanup());

beforeAll(async () => {
  await preloadMarkdownRenderer();
});

describe("markdown error boundary", () => {
  it("shows escaped plain text for a throwing reply and keeps the thread", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const messages: ChatMessage[] = [
      { role: "assistant", content: "BOOM <script>alert(1)</script>" },
      { role: "assistant", content: "safe reply still renders" },
    ];

    render(
      <ChatThread
        messages={messages}
        conversationId="c_1"
        streaming={false}
      />,
    );

    const fallback = await screen.findByTestId("markdown-error-fallback");
    expect(fallback).toHaveTextContent("BOOM <script>alert(1)</script>");
    // React escapes text nodes; the fallback never parses the reply as HTML.
    expect(fallback.querySelector("script")).toBeNull();

    // The rest of the conversation is still there, not a blank thread.
    expect(screen.getAllByTestId("message-assistant")).toHaveLength(2);
    await waitFor(() =>
      expect(screen.getByTestId("streamdown-mock")).toHaveTextContent(
        "safe reply still renders",
      ),
    );

    consoleError.mockRestore();
  });
});
