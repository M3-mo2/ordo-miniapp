"use client";

// useTelegramViewport — tracks Telegram's stable viewport height.
//
// The Mini App shell is sized by `100dvh` (app/layout.tsx), but a resizable
// Telegram window (desktop) changes its available height without a browser
// resize, so nothing would re-layout. Telegram emits `viewportChanged` and
// `safeAreaChanged`; this hook re-reads `viewportStableHeight` on both and
// returns it to the caller. On a plain browser tab — or an older client — the
// hook stays `null` and the existing CSS layout is untouched.
//
// The SDK already throttles these events, so nothing is debounced here. The
// setter bails out when the value is unchanged, because `viewportChanged` fires
// continuously during scroll and a redundant `setState` would re-render the
// whole shell on every frame.

import { useEffect, useRef, useState } from "react";

/** The stable viewport height in CSS pixels, or `null` outside Telegram. */
export function useTelegramViewport(): number | null {
  const [stableHeight, setStableHeight] = useState<number | null>(null);
  // Mirror of `stableHeight` for the event handler. Comparing here (rather than
  // inside the state updater) avoids scheduling a render at all: a functional
  // `setState` returning the same value still costs a render pass.
  const lastHeightRef = useRef<number | null>(null);

  useEffect(() => {
    const webApp = window.Telegram?.WebApp;
    if (!webApp) return;

    const sync = (): void => {
      const next = webApp.viewportStableHeight;
      if (typeof next !== "number") return;
      if (lastHeightRef.current === next) return;
      lastHeightRef.current = next;
      setStableHeight(next);
    };

    // Seed from the current value — events only fire on later changes.
    sync();

    const events = ["viewportChanged", "safeAreaChanged"] as const;
    for (const event of events) webApp.onEvent?.(event, sync);

    return () => {
      for (const event of events) webApp.offEvent?.(event, sync);
    };
  }, []);

  return stableHeight;
}
