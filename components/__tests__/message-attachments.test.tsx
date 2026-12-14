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


  it("strips bidi controls from a user-bubble attachment name but keeps Arabic", () => {
    const messages: ChatMessage[] = [
      {
        role: "user",
        content: "",
        attachments: [
          { filename: "\u202Egpj.txt" },
          { filename: "تقرير.pdf" },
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
    expect(chips[0]).toHaveTextContent("gpj.txt");
    expect(chips[0].textContent).not.toContain("\u202E");
    expect(chips[0]).toHaveAttribute("download", "gpj.txt");
    expect(chips[0].getAttribute("aria-label")).toBe("Download gpj.txt");
    expect(chips[0].getAttribute("href")).toBe(
      "/api/conversations/c_9f2a1b/files/%E2%80%AEgpj.txt",
    );
    // A normal right-to-left filename is rendered verbatim.
    expect(chips[1]).toHaveTextContent("تقرير.pdf");
    expect(chips[1]).toHaveAttribute("download", "تقرير.pdf");
    expect(chips[1].getAttribute("aria-label")).toBe("Download تقرير.pdf");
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
