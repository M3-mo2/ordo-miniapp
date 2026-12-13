import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, within } from "@testing-library/react";
import { preloadMarkdownRenderer } from "@/components/ai-elements/message";
import BeuiThread from "@/components/skins/beui/thread";
import type { ChatMessage, ToolDisplayCreate, ToolDisplayEdit } from "@/lib/types";

// Invariants the beUI skin must not regress:
//   - assistant prose and every file card fill the column (no shrink-to-fit);
//   - `prefers-reduced-motion: reduce` removes every looping animation class.

vi.mock("shiki", () => ({
  createHighlighter: async () => ({
    codeToTokensWithThemes: (code: string) =>
      code.split("\n").map((line) => [
        { content: line, offset: 0, variants: {} },
      ]),
  }),
}));

beforeAll(async () => {
  await preloadMarkdownRenderer();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SHRINK_UTILITY = /(^|:)(w-fit|w-auto|inline-flex|inline-block)$/;

function offendingWidthClasses(element: Element): string[] {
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

const createDisplay: ToolDisplayCreate = {
  action: "create",
  filename: "created.py",
  language: "python",
  content: "x = 1\n",
  chars: 6,
  lines: 1,
  truncated: false,
};

const editDisplay: ToolDisplayEdit = {
  action: "edit",
  filename: "edited.py",
  language: "python",
  old_string: "old = 1\n",
  new_string: "new = 2\n",
  replace_all: false,
  start_line: 1,
  occurrences: 1,
  preview: "old = 1 -> new = 2",
  truncated: false,
};

const MESSAGES: ChatMessage[] = [
  { role: "user", content: "make a file" },
  {
    role: "assistant",
    content:
      "Here is the change.\n\n" +
      "## Tool: create_file\n\nCreated 'created.py'.\n<!-- /tool -->\n\n" +
      "## Tool: edit_file\n\nEdited 'edited.py'.\n<!-- /tool -->",
    tools: [
      { name: "create_file", display: createDisplay },
      { name: "edit_file", display: editDisplay },
    ],
  },
];

const LIVE_TOOLS = [
  {
    index: 0,
    name: "create_file",
    filename: "active.py",
    code: "x = 1\n",
  },
] as const;

function matchMedia(matches: boolean) {
  return (query: string) => ({
    matches,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  });
}

describe("beUI skin invariants", () => {
  // Install the preference before the first render: motion caches the media
  // query result, and the reduced-motion test depends on it being `true`.
  beforeEach(() => {
    vi.stubGlobal("matchMedia", matchMedia(true));
  });

  it("keeps the assistant prose and every file card full-width", () => {
    const { container } = render(
      <BeuiThread messages={MESSAGES} streaming={false} />,
    );

    // The real skin is mounted (not the Task 1 placeholder).
    expect(
      container.querySelector('[data-slot="message-scroller"]'),
    ).not.toBeNull();

    const prose = within(container).getByTestId("message-prose");
    expect(prose.classList.contains("w-full")).toBe(true);
    expect(offendingWidthClasses(prose)).toEqual([]);
    for (const element of ancestorsUntilColumn(prose)) {
      expect(offendingWidthClasses(element)).toEqual([]);
    }

    const cards = within(container).getAllByTestId("tool-file-card");
    expect(cards.length).toBeGreaterThan(0);
    for (const card of cards) {
      expect(card.classList.contains("w-full")).toBe(true);
      expect(offendingWidthClasses(card)).toEqual([]);
      for (const element of ancestorsUntilColumn(card)) {
        expect(offendingWidthClasses(element)).toEqual([]);
      }
    }
  });

  it("renders no looping animation class under prefers-reduced-motion", () => {
    const { container } = render(
      <BeuiThread
        messages={[
          ...MESSAGES,
          { role: "assistant", content: "Streaming the rest" },
        ]}
        liveTools={LIVE_TOOLS}
        streaming
      />,
    );

    expect(
      container.querySelector('[data-slot="message-scroller"]'),
    ).not.toBeNull();

    const looping = /(^|\s)animate-(spin|pulse|bounce|ping)(\s|$)/;
    const offenders = Array.from(container.querySelectorAll<HTMLElement>("*"))
      .filter((element) =>
        Array.from(element.classList).some((token) => looping.test(token)),
      )
      .map((element) => element.outerHTML.slice(0, 160));

    expect(offenders).toEqual([]);
  });
});
