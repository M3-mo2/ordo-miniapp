// Adds jest-dom matchers (toBeInTheDocument, etc.) to Vitest's expect.
// The /vitest entry point is the officially supported integration and does
// not require Vitest globals to be enabled.
import "@testing-library/jest-dom/vitest";

// jsdom does not implement ResizeObserver. `use-stick-to-bottom` (the
// scroll container behind the AI Elements `Conversation`) constructs one in a
// ref callback, so rendering a conversation would otherwise throw. A no-op
// stub is enough: nothing in jsdom lays out or scrolls.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

if (!("ResizeObserver" in globalThis)) {
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
}
