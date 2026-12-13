"use client";

// hooks/use-animated-height.ts — one measured height for a disclosure body.
//
// The card's body must never snap between an "open" track and a "closed" one.
// Instead a single wrapper measures its content with a `ResizeObserver`, then
// animates its own `height` between the measured content height and `0`. The
// measurement is committed at most once per animation frame, so a burst of
// streaming fragments (many renders in one frame) resolves into one smooth
// step rather than a staircase.
//
// The first render has no measured height and is therefore sized by its
// content (`height: auto`); the first measurement matches that same height, so
// a card that mounts settled appears at its final height with no animation.

import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";

/** How long the height takes to settle. */
const DURATION_MS = 220;
/** A calm, decisive ease-out — quick but never abrupt. */
const EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function readHeight(element: HTMLElement): number {
  const rect = element.getBoundingClientRect();
  if (rect && rect.height > 0) return rect.height;
  if (element.scrollHeight > 0) return element.scrollHeight;
  if (element.offsetHeight > 0) return element.offsetHeight;
  return 0;
}

/** `true` when the user asked the OS to remove non-essential motion. */
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const query = window.matchMedia(REDUCED_MOTION_QUERY);
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);

  return reduced;
}

export type AnimatedHeight = {
  /** Attach to the wrapper whose height animates (and clips its content). */
  containerRef: RefObject<HTMLDivElement | null>;
  /** Attach to the inner element whose natural height is measured. */
  contentRef: RefObject<HTMLDivElement | null>;
  /** The inline style for the wrapper (height + transition). */
  style: CSSProperties;
  /** Whether reduced motion is in effect (callers can skip other motion). */
  reducedMotion: boolean;
};

export function useAnimatedHeight(open: boolean): AnimatedHeight {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [contentHeight, setContentHeight] = useState<number | null>(null);
  const measuredRef = useRef(0);
  const frameRef = useRef<number | null>(null);
  const reducedMotion = usePrefersReducedMotion();

  useEffect(() => {
    const element = contentRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;

    const commit = () => {
      frameRef.current = null;
      const next = measuredRef.current;
      // React bails out when the value is unchanged, so the host re-renders —
      // and writes `style.height` — at most once per frame.
      setContentHeight((previous) => (previous === next ? previous : next));
    };

    const schedule = () => {
      // Coalesce: one commit for every measurement that lands in this frame.
      if (frameRef.current !== null) return;
      frameRef.current = requestAnimationFrame(commit);
    };

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      const reported = entry?.contentRect?.height;
      const next =
        typeof reported === "number" && reported > 0
          ? reported
          : readHeight(element);
      if (next === measuredRef.current) return;
      measuredRef.current = next;
      schedule();
    });

    observer.observe(element);

    // Browsers fire an initial `ResizeObserver` callback, but some batch it to
    // the next frame; seed the first height so an already-settled card is at
    // its final size immediately.
    const initial = readHeight(element);
    if (initial > 0 && initial !== measuredRef.current) {
      measuredRef.current = initial;
      schedule();
    }

    return () => {
      observer.disconnect();
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, []);

  const style: CSSProperties = {
    height: open ? (contentHeight ?? undefined) : 0,
    overflow: "hidden",
    transition: reducedMotion ? "none" : `height ${DURATION_MS}ms ${EASING}`,
    willChange: "height",
  };

  return { containerRef, contentRef, style, reducedMotion };
}
