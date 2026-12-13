import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChatThread } from "@/components/chat-thread";
import { Composer } from "@/components/composer";
import { preloadMarkdownRenderer } from "@/components/ai-elements/message";
import BeuiThread from "@/components/skins/beui/thread";
import type { ChatMessage, ToolDisplayCreate, ToolDisplayEdit } from "@/lib/types";

// Parity between the default skin and the beUI skin.
//
// The two are fed the exact same fixture and must expose the same observable
// contract: the same `data-testid` hooks, the same edit-counter diff, the same
// human error sentence (with the raw text only in the details disclosure), the
// same call order for queued files, and no network call from either render or
// a composer send.

vi.mock("shiki", () => ({
  createHighlighter: async () => ({
    codeToTokensWithThemes: (code: string) =>
      code.split("\n").map((line) => [
        { content: line, offset: 0, variants: {} },
      ]),
  }),
}));

vi.mock("sonner", () => {
  const toast = Object.assign(vi.fn(), {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    message: vi.fn(),
  });
  return { toast };
});

beforeAll(async () => {
  await preloadMarkdownRenderer();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const createDisplay: ToolDisplayCreate = {
  action: "create",
  filename: "created.py",
  language: "python",
  content: "x = 1\ny = 2\n",
  chars: 12,
  lines: 2,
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

const FAILED_RAW = "Error: invalid filename: use a plain name, not a path.";

const CONTENT =
  "I will create and edit.\n\n" +
  "## Tool: create_file\n\nCreated 'created.py' (12 characters).\n<!-- /tool -->\n\n" +
  "## Tool: edit_file\n\nEdited 'edited.py'.\n<!-- /tool -->\n\n" +
  "## Tool: create_file\n\n" +
  `${FAILED_RAW}\n<!-- /tool -->\n\n` +
  "Now streaming this part.";

const MESSAGES: ChatMessage[] = [
  { role: "user", content: "make the files" },
  {
    role: "assistant",
    content: CONTENT,
    tools: [
      { name: "create_file", display: createDisplay },
      { name: "edit_file", display: editDisplay },
      { name: "create_file", error: "invalid_filename" },
    ],
  },
  { role: "assistant", content: "Now streaming this part." },
];

const LIVE_TOOLS = [
  {
    index: 0,
    name: "create_file",
    filename: "queued-a.py",
    code: "a = 1\n",
  },
  {
    index: 1,
    name: "create_file",
    filename: "queued-b.py",
    code: "b = 2\n",
  },
  {
    index: 2,
    name: "edit_file",
    filename: "active.py",
    code: "",
    oldString: "before\n",
    newString: "after\n",
  },
] as const;

const PROPS = {
  messages: MESSAGES,
  liveTools: LIVE_TOOLS,
  conversationId: "c_parity",
  streaming: true,
};

function testIds(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-testid]"))
    .map((element) => element.getAttribute("data-testid") ?? "")
    .filter(Boolean);
}

function uniqueSorted(ids: string[]): string[] {
  return [...new Set(ids)].sort();
}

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

describe("beui parity with the default skin", () => {
  it("exposes the same data-testid contract for the same fixture", () => {
    vi.stubGlobal("matchMedia", matchMedia(false));

    const defaultView = render(<ChatThread {...PROPS} />);
    const beuiView = render(<BeuiThread {...PROPS} />);

    // The real beUI primitives are what render — not a placeholder wrapper.
    expect(
      beuiView.container.querySelector('[data-slot="message-scroller"]'),
    ).not.toBeNull();
    expect(
      beuiView.container.querySelector('[data-slot="message-bubble"]'),
    ).not.toBeNull();
    expect(
      beuiView.container.querySelector('[data-slot="file-diff-viewport"]'),
    ).not.toBeNull();
    // beUI's tool-result output is a live log region; the default file card
    // has none.
    expect(
      beuiView.container.querySelector(
        '[data-testid="tool-file-card"] [role="log"]',
      ),
    ).not.toBeNull();
    expect(
      screen.queryByTestId("beui-skin-placeholder"),
    ).not.toBeInTheDocument();

    const defaultIds = uniqueSorted(testIds(defaultView.container));
    const beuiIds = uniqueSorted(testIds(beuiView.container));
    const missing = defaultIds.filter((id) => !beuiIds.includes(id));
    const extra = beuiIds.filter((id) => !defaultIds.includes(id));

    expect({ missing, extra }).toEqual({ missing: [], extra: [] });
    expect(beuiIds).toEqual(defaultIds);
  });

  it("renders the edit as a real -old/+new diff with the −A +B counter", () => {
    vi.stubGlobal("matchMedia", matchMedia(false));
    const { container } = render(<BeuiThread {...PROPS} />);

    const editCard = within(container)
      .getAllByTestId("tool-file-card")
      .find((card) => card.getAttribute("data-action") === "edit");
    expect(editCard).toBeDefined();

    expect(within(editCard!).getByTestId("tool-file-lines")).toHaveTextContent(
      /−1\s*\+1/,
    );

    const diff = editCard!.querySelector('[data-slot="file-diff-viewport"]');
    expect(diff).not.toBeNull();
    const diffText = diff!.textContent ?? "";
    expect(diffText).toContain("old = 1");
    expect(diffText).toContain("new = 2");
    // The removed line is marked with the minus glyph and the added with plus.
    expect(diffText).toContain("−");
    expect(diffText).toContain("+");
  });

  it("shows the human error sentence and keeps the raw text in details", () => {
    vi.stubGlobal("matchMedia", matchMedia(false));
    const { container } = render(<BeuiThread {...PROPS} />);

    const failed = within(container)
      .getAllByTestId("tool-file-card")
      .find((card) => card.getAttribute("data-state") === "error");
    expect(failed).toBeDefined();
    expect(failed).toHaveAttribute("data-action", "create");
    expect(failed).toHaveAttribute("data-error-code", "invalid_filename");
    // beUI's tool-result header is a disclosure button; the default card has
    // a plain `<details>` instead, so this also proves the real skin is mounted.
    expect(failed!.querySelector("button[aria-expanded]")).not.toBeNull();

    const sentence = within(failed!).getByTestId("tool-file-error");
    expect(sentence).toHaveTextContent(/plain file name/i);
    expect(sentence.textContent).not.toContain("Error: invalid filename");

    const details = within(failed!).getByTestId("tool-file-error-details");
    expect(details).toHaveTextContent(FAILED_RAW);
  });

  it("shows the queued files in call order in both skins", () => {
    vi.stubGlobal("matchMedia", matchMedia(false));
    const defaultView = render(<ChatThread {...PROPS} />);
    const beuiView = render(<BeuiThread {...PROPS} />);

    for (const view of [defaultView, beuiView]) {
      const names = within(view.container)
        .getAllByTestId("tool-file-queued-name")
        .map((element) => element.textContent);
      expect(names).toEqual(["queued-a.py", "queued-b.py"]);
    }

    const active = within(beuiView.container)
      .getAllByTestId("tool-file-card")
      .find((card) => card.getAttribute("data-state") === "running");
    expect(active).toHaveTextContent("active.py");
  });

  it("never touches fetch while rendering or sending", async () => {
    vi.stubGlobal("matchMedia", matchMedia(false));
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    render(<BeuiThread {...PROPS} />);
    expect(fetchSpy).not.toHaveBeenCalled();

    const onSend = vi.fn();
    render(<Composer onSend={onSend} onStop={vi.fn()} />);
    const user = userEvent.setup();
    const input = screen.getByRole("textbox");
    await user.type(input, "hello");
    await user.keyboard("{Enter}");

    expect(onSend).toHaveBeenCalledWith("hello");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
