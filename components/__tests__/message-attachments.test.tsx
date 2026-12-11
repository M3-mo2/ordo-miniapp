import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ChatThread } from "@/components/chat-thread";
import type { ChatMessage } from "@/lib/types";

afterEach(() => {
  cleanup();
});

describe("message attachments", () => {
  it("renders one chip per attachment under the message", () => {
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        content: "Here are the files.",
        attachments: [
          { filename: "notes.txt" },
          { filename: "report #2.pdf", size: 10 },
        ],
      },
    ];

    render(
      <ChatThread
        messages={messages}
        conversationId="c_9f2a1b"
        streaming={false}
      />,
    );

    const chips = screen.getAllByTestId("message-attachment");
    expect(chips).toHaveLength(2);
    expect(chips[0]).toHaveTextContent("notes.txt");
    expect(chips[1]).toHaveTextContent("report #2.pdf");

    expect(chips[0].getAttribute("href")).toBe(
      "/api/conversations/c_9f2a1b/files/notes.txt",
    );
    expect(chips[1].getAttribute("href")).toBe(
      "/api/conversations/c_9f2a1b/files/report%20%232.pdf",
    );

    const assistant = screen.getByTestId("message-assistant");
    expect(assistant).toContainElement(chips[0]);
    expect(assistant).toContainElement(chips[1]);
  });

  it("renders no chips for a message without attachments", () => {
    render(
      <ChatThread
        messages={[{ role: "assistant", content: "No files here." }]}
        conversationId="c1"
        streaming={false}
      />,
    );

    expect(screen.queryByTestId("message-attachments")).not.toBeInTheDocument();
    expect(screen.queryByTestId("message-attachment")).not.toBeInTheDocument();
  });
});
