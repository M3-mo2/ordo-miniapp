import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { preloadMarkdownRenderer } from "@/components/ai-elements/message";
import { ToolFileCard } from "@/components/tool-file-card";
import type { ToolDisplayCreate } from "@/lib/types";

// components/tool-file-card.tsx — the settled auto-fold, restored on top of the
// measured-height animator:
//   1. the check lands, then after 600 ms the body folds to zero (280 ms);
//   2. the fold goes through `data-animated-height`, never a grid track;
//   3. a click during the delay cancels it and leaves the card open;
//   4. a history card mounts already folded, with no first-frame transition;
//   5. reduced motion folds at once, with no height transition.

beforeAll(async () => {
  await preloadMarkdownRenderer();
});

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const create: ToolDisplayCreate = {
  action: "create",
  filename: "main.py",
  language: "python",
  content: "def add(a, b):\n    return a + b\n",
  chars: 34,
  lines: 2,
  truncated: false,
};

function body(): HTMLElement | null {
  return document.querySelector("[data-animated-height]");
}

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function renderWritingThenSettle() {
  const view = render(
    <ToolFileCard filename="main.py" code={"x = 1\n"} language="python" active />,
  );
  view.rerender(
    <ToolFileCard display={create} code={create.content} language="python" />,
  );
  // The settled card is the first frame with a real disclosure (a live card's
  // header is a plain row, so there is nothing to press).
  const trigger = screen.getByRole("button", { expanded: true });
  return { ...view, trigger };
}

describe("settled file card auto-collapse", () => {
  it("waits 600 ms after the check, then folds the body to zero", () => {
    const { trigger } = renderWritingThenSettle();

    // The check is up, but the card is still open a third of a second later.
    advance(300);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(body()).not.toHaveAttribute("aria-hidden", "true");

    // After the 600 ms pause the fold has run its 280 ms and the card rests
    // folded.
    advance(600);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(body()).toHaveAttribute("aria-hidden", "true");
    expect(body()?.style.height).toBe("0px");
  });

  it("folds through the measured-height animator, not a grid track", () => {
    renderWritingThenSettle();

    const panel = body();
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute("data-animated-height")).not.toBeNull();
    expect(panel?.style.transition).toContain("height");
    expect(panel?.style.transition).toContain("280ms");
    expect(panel?.style.transition).toContain("cubic-bezier(0.4, 0, 0.2, 1)");

    // No disclosure track remains, in the DOM or in the source.
    expect(document.body.innerHTML).not.toContain("grid-rows-[0fr]");
    const source = readFileSync("components/tool-file-card.tsx", "utf8");
    expect(source).not.toContain("grid-rows-[0fr]");
    expect(source).not.toContain("grid-rows-[1fr]");
  });

  it("cancels the pending fold when the user clicks during the delay", () => {
    const { trigger } = renderWritingThenSettle();

    advance(300);
    fireEvent.click(trigger);
    advance(900);

    // The click means "keep it open": no fold, and no timer still waiting.
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(body()).not.toHaveAttribute("aria-hidden", "true");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the live tail mounted until the fold, then swaps the full body", () => {
    renderWritingThenSettle();

    // The card is settled but still open: the bounded streaming tail is what is
    // on screen, so the card is not ballooned to the whole file before folding.
    expect(document.querySelector("pre[data-tool-code-live]")).not.toBeNull();
    expect(document.querySelector('[data-streamdown="code-block"]')).toBeNull();

    advance(600);
    // The fold is what swaps in the highlighted body — invisibly, clipped to
    // zero — so a later click opens the whole file in one move.
    expect(body()).toHaveAttribute("aria-hidden", "true");
    expect(document.querySelector("pre[data-tool-code-live]")).toBeNull();
    expect(document.querySelector('[data-streamdown="code-block"]')).not.toBeNull();
  });

  it("shows the whole file when a click cancels the pause", () => {
    const { trigger } = renderWritingThenSettle();

    advance(300);
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    // Cancelling means the user is reading it now: not a 12-line tail.
    expect(document.querySelector("pre[data-tool-code-live]")).toBeNull();
    expect(document.querySelector('[data-streamdown="code-block"]')).not.toBeNull();
  });

  it("reopens the folded card on a click during the fold", () => {
    const { trigger } = renderWritingThenSettle();

    advance(600);
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    // The height is still animating down; a click turns it back around and the
    // card stays open with the full body.
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector('[data-streamdown="code-block"]')).not.toBeNull();
  });

  it("stamps the settled row with how long the write took", () => {
    const view = render(
      <ToolFileCard filename="main.py" code={"x = 1\n"} language="python" active />,
    );
    advance(3000);
    view.rerender(
      <ToolFileCard display={create} code={create.content} language="python" />,
    );
    // One stamp, not a ticking clock (the spec's settled row: name + counter +
    // ✓ + duration).
    expect(screen.getByText("3s")).toBeInTheDocument();
  });

  it("renders a history card folded at once, with no first-frame transition", () => {
    render(<ToolFileCard display={create} code={create.content} language="python" />);

    const trigger = screen.getByRole("button", { expanded: false });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(body()).toHaveAttribute("aria-hidden", "true");
    expect(body()?.style.height).toBe("0px");
    expect(body()?.style.transition).toBe("none");
  });

  it("folds immediately under prefers-reduced-motion: reduce", async () => {
    const original = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    try {
      const view = render(
        <ToolFileCard filename="main.py" code={"x = 1\n"} language="python" active />,
      );
      // Let the reduced-motion preference land before the card settles.
      await act(async () => {
        await Promise.resolve();
      });
      view.rerender(
        <ToolFileCard display={create} code={create.content} language="python" />,
      );
      advance(0);
      // Settled and already folded: the disclosure exists, collapsed.
      const trigger = screen.getByRole("button", { expanded: false });

      // No 600 ms wait: folded in the same tick, and no height transition.
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(body()).toHaveAttribute("aria-hidden", "true");
      expect(body()?.style.transition).toBe("none");
      expect(body()?.style.height).toBe("0px");
    } finally {
      window.matchMedia = original;
    }
  });
});
