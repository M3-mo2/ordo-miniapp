import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { ChatThread, preloadThreadChunks } from "@/components/chat-thread";
import type { ChatMessage, ToolDisplay } from "@/lib/types";

// components/chat-thread.tsx + components/ai-elements/message.tsx — assistant
// blocks must fill the conversation column, not shrink to their text.
//
// jsdom cannot measure pixels, so these pin the structure that causes the
// width: full-width intent on the block and no shrink-to-fit utility on it or
// on any ancestor up to the thread column.

beforeAll(async () => {
  await preloadThreadChunks();
});

const SHRINK_UTILITY = /(^|:)(w-fit|w-auto|inline-flex|inline-block)$/;

function isWidthRelated(token: string): boolean {
  return /(^|:)(w-|min-w-|max-w-|inline|flex|grid|block)/.test(token);
}

function offendingClasses(element: Element): string[] {
  return Array.from(element.classList).filter((token) =>
    SHRINK_UTILITY.test(token),
  );
}

function ancestorsUntilColumn(element: Element): Element[] {
  const chain: Element[] = [];
  let node = element.parentElement;
  while (node) {
    chain.push(node);
    if (node.matches('[data-testid="chat-thread"]')) break;
    node = node.parentElement;
  }
  return chain;
}

function widthSignature(card: Element): string[] {
  return [card, ...ancestorsUntilColumn(card)].flatMap((element) =>
    Array.from(element.classList).filter(isWidthRelated),
  );
}

const display: ToolDisplay = {
  action: "create",
  filename: "main.py",
  language: "python",
  content: "x = 1\n",
  chars: 6,
  lines: 1,
  truncated: false,
};

const section = (filename: string) =>
  `\n\n## Tool: create_file\n\nCreated '${filename}'.\n<!-- /tool -->\n\n`;

const HISTORY: ChatMessage[] = [
  { role: "user", content: "make a file" },
  {
    role: "assistant",
    content: `Creating 'main.py'.${section("main.py")}`,
    tools: [{ name: "create_file", display }],
  },
];

afterEach(() => cleanup());

describe("assistant blocks fill the message column", () => {
  it("keeps a settled file card full-width on its whole ancestor chain", () => {
    render(<ChatThread messages={HISTORY} streaming={false} />);

    const card = screen.getByTestId("tool-file-card");
    expect(card).toHaveAttribute("data-state", "done");
    // The card itself carries full-width intent (block-level flex, not inline).
    expect(card.classList.contains("w-full")).toBe(true);

    // Neither the card nor any ancestor between it and the column may collapse
    // it to its content width.
    for (const element of [card, ...ancestorsUntilColumn(card)]) {
      expect(offendingClasses(element)).toEqual([]);
    }
  });

  it("gives the assistant row and its prose block the same full-width invariant", () => {
    render(
      <ChatThread
        messages={[
          { role: "user", content: "hello" },
          { role: "assistant", content: "A one-line answer." },
        ]}
        streaming={false}
      />,
    );

    const assistant = screen.getByTestId("message-assistant");
    expect(assistant.classList.contains("w-full")).toBe(true);
    expect(offendingClasses(assistant)).toEqual([]);

    // The prose block must carry the same invariant as the row that holds it.
    const prose = within(assistant).getByTestId("message-prose");
    expect(prose.classList.contains("w-full")).toBe(true);
    expect(offendingClasses(prose)).toEqual([]);

    // The user side keeps today's right-pinned, shrink-to-fit bubble.
    const user = screen.getByTestId("message-user");
    expect(user.classList.contains("ml-auto")).toBe(true);
    expect(user.classList.contains("is-user")).toBe(true);
    expect(user.firstElementChild?.classList.contains("w-fit")).toBe(true);
  });

  it("gives a short live body and a 200-char live body identical width classes", () => {
    const live = (code: string) => (
      <ChatThread
        messages={[
          { role: "user", content: "make a file" },
          { role: "assistant", content: "" },
        ]}
        liveTools={[
          { index: 0, name: "create_file", filename: "main.py", code },
        ]}
        streaming
      />
    );

    const short = render(live("x = 1\n"));
    const shortCard = screen.getByTestId("tool-file-card");
    const shortSignature = widthSignature(shortCard);
    expect(shortCard.classList.contains("w-full")).toBe(true);
    for (const element of [shortCard, ...ancestorsUntilColumn(shortCard)]) {
      expect(offendingClasses(element)).toEqual([]);
    }
    short.unmount();

    render(live("a".repeat(200)));
    const longCard = screen.getByTestId("tool-file-card");
    const longSignature = widthSignature(longCard);

    // Content decides only the height: the width-related classes are identical.
    expect(longSignature).toEqual(shortSignature);
    cleanup();
  });
});
