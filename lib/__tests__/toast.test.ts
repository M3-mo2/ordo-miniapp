import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TOAST_LIFETIME_MS,
  dismiss,
  getToasts,
  resetToasts,
  subscribeToasts,
  toast,
} from "@/lib/toast";

// The tiny toast store behind `components/toast-host.tsx`: the audit defect was
// that toast calls went nowhere, so the surface must actually queue, show at
// most three, and dismiss itself.

afterEach(() => {
  resetToasts();
  vi.useRealTimers();
});

describe("toast store", () => {
  it("queues a toast and notifies subscribers", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToasts(listener);

    toast.error("Images aren't supported");

    expect(listener).toHaveBeenCalled();
    expect(getToasts()).toEqual([
      expect.objectContaining({
        message: "Images aren't supported",
        kind: "error",
      }),
    ]);
    unsubscribe();
  });

  it("keeps at most three and dismisses one by id", () => {
    toast("one");
    toast("two");
    toast.info("three");
    const fourth = toast.success("four");
    expect(getToasts().map((item) => item.message)).toEqual([
      "two",
      "three",
      "four",
    ]);

    dismiss(fourth);
    expect(getToasts().map((item) => item.message)).toEqual(["two", "three"]);
  });

  it("dismisses itself after its lifetime", () => {
    vi.useFakeTimers();
    toast("short-lived");
    expect(getToasts()).toHaveLength(1);
    vi.advanceTimersByTime(TOAST_LIFETIME_MS);
    expect(getToasts()).toHaveLength(0);
  });
});
