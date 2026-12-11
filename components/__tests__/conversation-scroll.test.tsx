import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import type { StickToBottomContext } from "use-stick-to-bottom";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";

// The thread keeps following new content while the user is at the bottom, and
// stops following as soon as they scroll up (then resumes when they jump back).
// `use-stick-to-bottom` implements the rule; this pins the vendored
// `Conversation` wiring around it. jsdom has no layout, so the scroll geometry
// and the ResizeObserver callback are driven directly.

type ResizeCallback = (
  entries: ResizeObserverEntry[],
  observer: ResizeObserver,
) => void;

let resizeCallback: ResizeCallback | null = null;

class ControlledResizeObserver {
  constructor(callback: ResizeCallback) {
    resizeCallback = callback;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

const clientHeight = 200;
let scrollHeight = 1000;
let scrollTop = 799;

beforeAll(() => {
  if (!globalThis.requestAnimationFrame) {
    globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 0) as unknown as number) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) =>
      clearTimeout(id) as unknown as number) as typeof cancelAnimationFrame;
  }
});

afterEach(() => {
  cleanup();
  resizeCallback = null;
  globalThis.ResizeObserver =
    globalThis.ResizeObserver ?? (ControlledResizeObserver as unknown as typeof ResizeObserver);
});

describe("Conversation scroll follow", () => {
  it("follows at the bottom but stops after the user scrolls up", async () => {
    globalThis.ResizeObserver =
      ControlledResizeObserver as unknown as typeof ResizeObserver;

    const contextRef = createRef<StickToBottomContext>();
    render(
      <Conversation
        data-testid="conversation"
        contextRef={contextRef}
        initial="instant"
        resize="instant"
      >
        <ConversationContent>
          <div>message content</div>
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>,
    );

    const outer = screen.getByTestId("conversation");
    const scroll = outer.firstElementChild as HTMLElement;
    expect(scroll).not.toBeNull();
    scroll.style.overflow = "auto";

    Object.defineProperty(scroll, "clientHeight", {
      configurable: true,
      get: () => clientHeight,
    });
    Object.defineProperty(scroll, "scrollHeight", {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(scroll, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (next: number) => {
        scrollTop = next;
      },
    });

    const fireResize = (height: number) => {
      act(() => {
        resizeCallback?.(
          [{ contentRect: { height } } as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
    };

    // At the bottom: new content is followed to the new bottom.
    scrollHeight = 1200;
    fireResize(1200);
    await waitFor(() => expect(scrollTop).toBe(999));
    expect(contextRef.current?.isAtBottom).toBe(true);

    // The user scrolls up: followed content must stop moving.
    scrollTop = 700;
    await act(async () => {
      scroll.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -100, bubbles: true }),
      );
    });
    await waitFor(() => expect(contextRef.current?.isAtBottom).toBe(false));

    scrollHeight = 1400;
    fireResize(1400);
    // Give the resize path a chance to scroll before asserting it did not.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(scrollTop).toBe(700);

    // Jumping to latest re-enables following (instant so the test is not
    // racing the spring animation the production button uses).
    await act(async () => {
      contextRef.current?.scrollToBottom({ animation: "instant" });
    });
    await waitFor(() => expect(scrollTop).toBe(1199));
    expect(contextRef.current?.isAtBottom).toBe(true);

    scrollHeight = 1600;
    fireResize(1600);
    await waitFor(() => expect(scrollTop).toBe(1399));
  });
});
