import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { preloadMarkdownRenderer } from "@/components/ai-elements/message";
import { ToolFileCard } from "@/components/tool-file-card";
import type { ToolDisplay } from "@/lib/types";

// components/tool-file-card.tsx — the standalone "file being written" card
// (docs §5 "Structured tool results"). These pin the header (icon + name + the
// green `+N` counter), the glowing (active) vs clear-white (settled) filename,
// the action-specific body (code / diff / read), and the settled fold-away.

beforeAll(async () => {
  await preloadMarkdownRenderer();
});

afterEach(() => {
  cleanup();
});

const create: ToolDisplay = {
  action: "create",
  filename: "main.py",
  language: "python",
  content: "def add(a, b):\n    return a + b\n",
  chars: 34,
  lines: 2,
  truncated: false,
};

describe("ToolFileCard", () => {
  it("shows the filename, the line counter, and the created code", () => {
    render(<ToolFileCard display={create} code={create.content} language="python" />);

    const card = screen.getByTestId("tool-file-card");
    expect(card).toHaveAttribute("data-action", "create");
    expect(screen.getByTestId("tool-file-name")).toHaveTextContent("main.py");
    // The green counter reads the display's authoritative line count.
    expect(screen.getByTestId("tool-file-lines")).toHaveTextContent("+2");
    expect(card.querySelector("pre")?.textContent).toContain("def add(a, b):");
    expect(card.textContent).not.toContain("## Tool:");
  });


  it("strips bidi controls from a model filename but keeps an Arabic one", () => {
    render(
      <>
        <ToolFileCard
          display={{ ...create, filename: "\u202Egpj.txt" }}
          code={create.content}
          language="python"
        />
        <ToolFileCard
          display={{ ...create, filename: "تقرير.pdf" }}
          code={create.content}
          language="python"
        />
      </>,
    );

    const names = screen.getAllByTestId("tool-file-name");
    expect(names[0]).toHaveTextContent("gpj.txt");
    expect(names[0].textContent).not.toContain("\u202E");
    // A normal right-to-left filename is not mangled.
    expect(names[1]).toHaveTextContent("تقرير.pdf");
  });

  it("glows the filename while writing and settles it clear when done", async () => {
    const { rerender } = render(
      <ToolFileCard filename="main.py" code="x = 1" language="python" active />,
    );
    // While writing: the name shimmers (the "reloading" glow) and the check is
    // only a transparent layer waiting to crossfade in.
    expect(screen.getByTestId("tool-file-name").querySelector(".shimmer")).not.toBeNull();
    expect(screen.getByTestId("tool-file-check").getAttribute("class")).toContain("opacity-0");

    rerender(<ToolFileCard display={create} code={create.content} language="python" />);
    // Once settled: solid white, with the check crossfaded in.
    const name = screen.getByTestId("tool-file-name");
    expect(name.querySelector(".tool-file-name-done")).not.toBeNull();
    await waitFor(() => expect(name.querySelector(".shimmer")).toBeNull());
    expect(screen.getByTestId("tool-file-check").getAttribute("class")).toContain("opacity-100");
  });

  it("counts the live code lines while writing", () => {
    render(
      <ToolFileCard filename="main.py" code={"x = 1\ny = 2\nz = 3\n"} language="python" active />,
    );

    // The trailing newline adds no extra line.
    expect(screen.getByTestId("tool-file-lines")).toHaveTextContent("+3");
  });

  it("renders an edit as a diff", () => {
    render(
      <ToolFileCard
        display={{
          action: "edit",
          filename: "main.py",
          language: "python",
          old_string: "return a - b",
          new_string: "return a + b",
          replace_all: false,
          start_line: 12,
          occurrences: 1,
          preview: "",
          truncated: false,
        }}
        code=""
        language="python"
      />,
    );

    const pre = screen.getByTestId("tool-file-card").querySelector("pre");
    expect(pre?.textContent).toContain("-return a - b");
    expect(pre?.textContent).toContain("+return a + b");
  });

  it("renders a read's contents", () => {
    render(
      <ToolFileCard
        display={{
          action: "read",
          filename: "main.py",
          language: "python",
          content: "import os\n",
          start_line: 1,
          end_line: 2,
          total_lines: 240,
          truncated: true,
        }}
        code="import os\n"
        language="python"
      />,
    );

    expect(screen.getByTestId("tool-file-card").querySelector("pre")?.textContent).toContain(
      "import os",
    );
  });

  it("shows a writing placeholder when no filename is known yet", () => {
    render(<ToolFileCard filename={null} code="" language="text" active />);
    expect(screen.getByTestId("tool-file-card")).toHaveTextContent("Writing…");
  });

  it("keeps a streaming body open while it writes", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ToolFileCard filename="main.py" code="x = 1\n" language="python" active />,
    );

    // A live card cannot be folded, so its header is not a disclosure at all:
    // no button claiming `aria-expanded`, no chevron, nothing to press.
    expect(screen.queryByRole("button", { expanded: true })).toBeNull();
    expect(container.querySelector("[aria-expanded]")).toBeNull();
    expect(screen.getByTestId("tool-file-card").querySelector("pre")).not.toBeNull();

    // Clicking the header is inert — the body stays open.
    const header = screen.getByTestId("tool-file-name").closest("div");
    if (header) await user.click(header);
    expect(screen.getByTestId("tool-file-card").querySelector("pre")).not.toBeNull();
  });

  it("wires the settled disclosure to the panel it controls", async () => {
    const user = userEvent.setup();
    render(<ToolFileCard display={create} code={create.content} language="python" />);

    const trigger = screen.getByRole("button", { expanded: false });
    const controls = trigger.getAttribute("aria-controls");
    expect(controls).toBeTruthy();
    const panel = document.getElementById(controls!);
    expect(panel).not.toBeNull();
    expect(panel).toHaveAttribute("aria-hidden", "true");
    // A folded body is inert, so it cannot be tabbed into or hit-tested.
    expect(panel).toHaveAttribute("inert");

    await user.click(trigger);
    expect(panel).toHaveAttribute("aria-hidden", "false");
    expect(panel).not.toHaveAttribute("inert");
  });

  it("renders the live body as a plain, non-scrolling pre (no Streamdown)", () => {
    // The live body must NOT mount Streamdown/Shiki: re-highlighting the whole
    // file on every fragment was O(n²) and flashed unhighlighted→highlighted,
    // and a nested scroll container fought the outer stick-to-bottom.
    const { container } = render(
      <ToolFileCard filename="main.py" code="x = 1\ny = 2\n" language="python" active />,
    );

    const pre = container.querySelector("pre[data-tool-code-live]");
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toContain("x = 1");
    // No Streamdown markup and no inner auto-scroll container.
    expect(container.querySelector('[data-streamdown="code-block"]')).toBeNull();
    expect(container.querySelector("[data-tool-code]")?.className).not.toContain(
      "overflow-auto",
    );
  });

  it("renders only the last N lines while writing", () => {
    // The window is a fixed-size tail, so the card height — and the outer
    // conversation's scroll — never churns with the growing file.
    const code = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const { container } = render(
      <ToolFileCard filename="main.py" code={code} language="python" active />,
    );

    const pre = container.querySelector("pre[data-tool-code-live]");
    // The newest lines show…
    expect(pre?.textContent).toContain("line 30");
    // …and the oldest are not rendered (bounded window).
    expect(pre?.textContent).not.toContain("line 1\n");
    // The green counter still reflects the full line total.
    expect(screen.getByTestId("tool-file-lines")).toHaveTextContent("+30");
    // The rendered window is exactly the tail and no more lines, so nothing is
    // clipped away by a smaller CSS box: every rendered line is one of the
    // newest, and the earliest do not survive.
    const rendered = (pre?.textContent ?? "").split("\n").filter(Boolean);
    expect(rendered.length).toBeLessThanOrEqual(12);
    expect(rendered.at(-1)).toBe("line 30");
  });

  it("keeps the check's pause before the settled fold", () => {
    // The check lands first: the finished card is still open on that frame,
    // and only after the 600 ms pause does the body fold.
    const { rerender } = render(
      <ToolFileCard filename="main.py" code="x = 1" language="python" active />,
    );
    expect(screen.queryByRole("button", { expanded: true })).toBeNull();
    expect(screen.getByTestId("tool-file-card").querySelector("pre")).not.toBeNull();

    rerender(<ToolFileCard display={create} code={create.content} language="python" />);
    // Settled: the header is now the real disclosure, and still expanded during
    // the 600 ms pause before the fold.
    const trigger = screen.getByRole("button", { expanded: true });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const disclosure = screen
      .getByTestId("tool-file-card")
      .querySelector("[data-animated-height]");
    expect(disclosure).not.toBeNull();
    expect(disclosure).not.toHaveAttribute("aria-hidden", "true");
  });

  it("keeps the streaming tail while the settled card is still open", () => {
    // The full highlighted body is only swapped in as the card folds. Swapping
    // it on the settle frame grew the open card to the whole file (a bloom the
    // conversation's auto-scroll had to chase) and then collapsed it 600 ms
    // later; the bound test is in `file-card-settle-collapse.test.tsx`.
    const { rerender } = render(
      <ToolFileCard filename="main.py" code={"x = 1\ny = 2\n"} language="python" active />,
    );
    expect(
      screen.getByTestId("tool-file-card").querySelector("pre[data-tool-code-live]"),
    ).not.toBeNull();

    rerender(<ToolFileCard display={create} code={create.content} language="python" />);
    const card = screen.getByTestId("tool-file-card");
    expect(screen.getByRole("button", { expanded: true })).toBeInTheDocument();
    expect(card.querySelector("pre[data-tool-code-live]")).not.toBeNull();
    expect(card.querySelector('[data-streamdown="code-block"]')).toBeNull();
  });

  it("starts a history card folded and toggles it on click", async () => {
    const user = userEvent.setup();
    render(<ToolFileCard display={create} code={create.content} language="python" />);

    const trigger = screen.getByRole("button", { expanded: false });
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("suppresses the entrance animation on a handed-over card", () => {
    // A card that takes over from its live card mounts with `entered={false}`,
    // so the 160ms entrance never re-fires at the handover.
    const handedOver = render(
      <ToolFileCard display={create} code={create.content} language="python" entered={false} />,
    );
    expect(handedOver.container.firstElementChild?.className).not.toContain("animate-in");
    cleanup();

    // A genuinely fresh card keeps its entrance animation.
    const fresh = render(
      <ToolFileCard display={create} code={create.content} language="python" entered />,
    );
    expect(fresh.container.firstElementChild?.className).toContain("animate-in");
  });

  it("copies the code from the header button", async () => {
    // `userEvent.setup()` installs its own clipboard stub, so define ours after.
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(<ToolFileCard display={create} code={create.content} language="python" />);

    await user.click(screen.getByRole("button", { name: /copy file contents/i }));
    expect(writeText).toHaveBeenCalledWith(create.content);
  });
});
