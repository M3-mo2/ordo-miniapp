import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { preloadMarkdownRenderer } from "@/components/ai-elements/message";
import { ToolFileCard } from "@/components/tool-file-card";
import type { ToolDisplay } from "@/lib/types";

// components/tool-file-card.tsx — the card must move calmly:
//   1. a history card starts folded; a click opens and closes it;
//   2. the body is one measured height (`data-animated-height` + a height
//      transition), never a grid-track snap;
//   3. reduced motion makes the height change instant;
//   4. a burst of fragments coalesces into at most one height write per frame.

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

function body(): HTMLElement | null {
  return document.querySelector("[data-animated-height]");
}

describe("calm file card motion", () => {
  it("starts a history card folded and opens it on click", () => {
    render(<ToolFileCard display={create} code={create.content} language="python" />);

    // A card mounted already settled starts folded, at once.
    const trigger = screen.getByRole("button", { expanded: false });
    const panel = body();
    expect(panel).not.toBeNull();
    expect(panel).toHaveAttribute("aria-hidden", "true");

    // A user click reopens it.
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(panel).not.toHaveAttribute("aria-hidden", "true");
  });

  it("animates one measured height instead of a grid-row track", () => {
    const view = render(
      <ToolFileCard filename="main.py" code={"x = 1\n"} language="python" active />,
    );
    view.rerender(
      <ToolFileCard display={create} code={create.content} language="python" />,
    );

    const panel = body();
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute("data-animated-height")).not.toBeNull();
    expect(panel?.style.transition).toContain("height");
    expect(panel?.style.transition).toContain("280ms");

    // The old `0fr ↔ 1fr` settle path is gone.
    expect(document.body.innerHTML).not.toContain("grid-rows-[0fr]");
    expect(document.body.innerHTML).not.toContain("grid-rows-[1fr]");
  });

  it("drops the height transition under prefers-reduced-motion: reduce", async () => {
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
      render(<ToolFileCard display={create} code={create.content} language="python" />);
      await waitFor(() => {
        const panel = body();
        expect(panel).not.toBeNull();
        expect(panel?.style.transition).toBe("none");
      });
    } finally {
      window.matchMedia = original;
    }
  });

  it("coalesces a burst of fragments into one height write per frame", async () => {
    type ResizeCallback = (
      entries: ResizeObserverEntry[],
      observer: ResizeObserver,
    ) => void;

    let observerCallback: ResizeCallback | null = null;
    const originalResizeObserver = globalThis.ResizeObserver;
    class ManualResizeObserver {
      constructor(callback: ResizeCallback) {
        observerCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = ManualResizeObserver as unknown as typeof ResizeObserver;

    const originalRaf = globalThis.requestAnimationFrame;
    const originalCaf = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 0;
    globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      const id = ++nextFrameId;
      frames.set(id, callback);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      frames.delete(id);
    }) as typeof cancelAnimationFrame;
    const flushFrame = () => {
      const pending = [...frames.values()];
      frames.clear();
      act(() => {
        for (const callback of pending) callback(performance.now());
      });
      return pending.length;
    };

    // Count writes to the panel's inline `height` by watching its style
    // attribute (each React style write dirties the attribute once).
    let styleWrites = 0;

    try {
      const { rerender } = render(
        <ToolFileCard filename="main.py" code="line 0\n" language="python" active />,
      );

      const panel = body();
      expect(panel).not.toBeNull();
      expect(observerCallback).not.toBeNull();
      const styleObserver = new MutationObserver((records) => {
        for (const record of records) {
          if (record.attributeName === "style") styleWrites += 1;
        }
      });
      styleObserver.observe(panel!, { attributes: true, attributeFilter: ["style"] });

      // First measurement (if any) is instant; it is not part of the burst.
      flushFrame();
      await act(async () => {
        await Promise.resolve();
      });
      styleWrites = 0;

      const emitResize = (height: number) => {
        observerCallback?.(
          [{ contentRect: { height } } as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      };

      act(() => {
        for (let i = 1; i <= 20; i += 1) {
          rerender(
            <ToolFileCard
              filename="main.py"
              code={Array.from({ length: i }, (_, n) => `line ${n + 1}`).join("\n")}
              language="python"
              active
            />,
          );
          emitResize(20 + i * 10);
        }
      });

      // Nothing is written until the frame flushes…
      await act(async () => {
        await Promise.resolve();
      });
      expect(styleWrites).toBe(0);
      // …then exactly one coalesced step for the whole burst.
      expect(flushFrame()).toBe(1);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(styleWrites).toBe(1);
      styleObserver.disconnect();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
      globalThis.requestAnimationFrame = originalRaf;
      globalThis.cancelAnimationFrame = originalCaf;
    }
  });
});
