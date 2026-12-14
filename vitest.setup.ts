// Adds jest-dom matchers (toBeInTheDocument, etc.) to Vitest's expect.
// The /vitest entry point is the officially supported integration and does
// not require Vitest globals to be enabled.
import "@testing-library/jest-dom/vitest";
import { beforeEach } from "vitest";
import { resetRequestLimits } from "@/lib/request-limits";

// The per-identity token buckets and upload slots are process-global state
// (like the proxy semaphore). Every test starts from a clean budget so one
// test's flood cannot leak into the next, and a test that exercises a cap does
// not depend on file order.
beforeEach(() => {
  resetRequestLimits();
});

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

// jsdom also leaves `Element.prototype.scrollTo` unimplemented. Streamdown's
// code block calls it when it reveals new lines, so an animated code block
// (e.g. a file card while it is being written) would throw on the next frame.
// Nothing in jsdom scrolls, so a no-op stub is enough.
if (!Element.prototype.scrollTo) {
  Element.prototype.scrollTo = () => {};
}
