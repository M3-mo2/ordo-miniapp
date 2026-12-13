import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { LiveToolCard } from "@/components/live-tool-card";

// components/live-tool-card.tsx — the live tool activity while arguments stream
// (docs §5 "Live tool calls"). A file tool with decoded code renders as a
// standalone file card ("being written"); every other tool stays a compact verb
// row. It renders nothing with no live tools.

afterEach(() => {
  cleanup();
});

describe("LiveToolCard", () => {
  it("renders nothing when there are no live tools", () => {
    render(<LiveToolCard tools={[]} />);

    expect(screen.queryByTestId("live-tool-card")).not.toBeInTheDocument();
  });

  it("shows the file card from the first moment, before code arrives", () => {
    // A create_file renders as a file card immediately (name glowing), so the
    // layout never flashes between a verb row and the card.
    render(
      <LiveToolCard tools={[{ index: 0, name: "create_file", filename: "main.py", code: "" }]} />,
    );

    const card = screen.getByTestId("tool-file-card");
    expect(card).toHaveAttribute("data-action", "create");
    expect(screen.getByTestId("tool-file-name")).toHaveTextContent("main.py");
    expect(screen.getByTestId("tool-file-name").querySelector(".shimmer")).not.toBeNull();
    expect(screen.queryByTestId("live-tool-row")).not.toBeInTheDocument();
  });

  it("streams a file tool's decoded code as a file card", () => {
    render(
      <LiveToolCard
        tools={[
          {
            index: 0,
            name: "create_file",
            filename: "main.py",
            code: "def add(a, b):\n    return a + b\n",
          },
        ]}
      />,
    );

    const card = screen.getByTestId("tool-file-card");
    expect(screen.getByTestId("tool-file-name")).toHaveTextContent("main.py");
    expect(card.querySelector("pre")?.textContent).toContain("def add(a, b):");
    // A streaming card glows its name.
    expect(screen.getByTestId("tool-file-name").querySelector(".shimmer")).not.toBeNull();
  });

  it("keeps one active file card and queues the earlier running files", () => {
    // The wire can stream several file tools concurrently. The newest gets the
    // live card; every earlier one stays visible as its own compact queued row
    // (never a fake done-looking card), in call order above the active card.
    render(
      <LiveToolCard
        tools={[
          { index: 0, name: "create_file", filename: "a.py", code: "x = 1\n" },
          { index: 1, name: "create_file", filename: "b.py", code: "y = 2\n" },
        ]}
      />,
    );

    const cards = screen.getAllByTestId("tool-file-card");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toHaveAttribute("data-state", "running");
    expect(cards[0]).toHaveTextContent("b.py");
    const queued = screen.getAllByTestId("tool-file-queued");
    expect(queued).toHaveLength(1);
    expect(queued[0]).toHaveTextContent("a.py");
    expect(queued[0]).toHaveAttribute("data-state", "running");
  });

  it("renders the active body as a plain pre, without mounting Streamdown", () => {
    const { container } = render(
      <LiveToolCard
        tools={[
          {
            index: 0,
            name: "create_file",
            filename: "main.py",
            code: "def add(a, b):\n    return a + b\n",
          },
        ]}
      />,
    );

    const pre = container.querySelector("pre[data-tool-code-live]");
    expect(pre?.textContent).toContain("def add(a, b):");
    expect(container.querySelector('[data-streamdown="code-block"]')).toBeNull();
  });

  it("renders a read_file as a file card (not a generic row)", () => {
    // The single classifier: a read carries a structured `display`, so it is a
    // file card for its whole life — never a "Reading" row that flips to a card
    // once settled (docs tool-component-conflict.md Conflict 1/3).
    render(
      <LiveToolCard tools={[{ index: 0, name: "read_file", filename: "a.py", code: "" }]} />,
    );

    const card = screen.getByTestId("tool-file-card");
    expect(card).toHaveAttribute("data-action", "read");
    expect(screen.getByTestId("tool-file-name")).toHaveTextContent("a.py");
    // A read has no live body (it emits no `tool_delta`).
    expect(card.querySelector("pre")).toBeNull();
    expect(screen.queryByTestId("live-tool-row")).not.toBeInTheDocument();
  });

  it("shows a reading placeholder for an unnamed read before its name resolves", () => {
    render(
      <LiveToolCard
        tools={[{ index: 0, name: "", filename: null, code: "", isFile: true, action: "read" }]}
      />,
    );

    expect(screen.getByTestId("tool-file-card")).toHaveTextContent("Reading…");
  });

  it("renders one row per live generic tool", () => {
    render(
      <LiveToolCard
        tools={[
          { index: 0, name: "grep", filename: null, code: "" },
          { index: 1, name: "web_search", filename: null, code: "" },
        ]}
      />,
    );

    expect(screen.getAllByTestId("live-tool-row")).toHaveLength(2);
  });
});
