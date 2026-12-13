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
// content (`height: auto`); the first measurement matches that same height.
// A wrapper that mounts already folded starts at `height: 0` with no
// transition, and keeps that zero height when its (off-screen) content is
// remeasured later.

import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";

/** How long the height takes to settle. */
const DURATION_MS = 280;
/** The body's opacity is faster than the height, so a closing card never reads
 * as an empty box collapsing. */
const OPACITY_DURATION_MS = 140;
/** A calm, decisive ease — the same curve the card has always folded with. */
const EASING = "cubic-bezier(0.4, 0, 0.2, 1)";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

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

/** The height the wrapper would take right now, which is what it animates from
 * (`0` for a body that is not rendered yet). */
function measure(element: HTMLElement): number {
  return element.getBoundingClientRect().height;
}

export function useAnimatedHeight(open: boolean): AnimatedHeight {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [contentHeight, setContentHeight] = useState<number | null>(null);
  const measuredRef = useRef(0);
  const frameRef = useRef<number | null>(null);
  const [reducedMotion, setReducedMotion] = useState(false);

  // Follow the OS preference, including a change made while the card is open.
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(REDUCED_MOTION_QUERY);
    const update = () => setReducedMotion(query.matches);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);

  useEffect(() => {
    const element = contentRef.current;
    // jsdom (and any non-observing host) simply keeps the content height.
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
      if (frameRef.current === null) frameRef.current = requestAnimationFrame(commit);
    };

    const observer = new ResizeObserver((entries) => {
      // `contentRect` is the untransformed content box; fall back to the used
      // height for a browser that reports a zero box.
      const next = entries[0]?.contentRect?.height || measure(element);
      if (next === measuredRef.current) return;
      measuredRef.current = next;
      schedule();
    });

    observer.observe(element);

    // Browsers fire an initial `ResizeObserver` callback, but some batch it to
    // the next frame; seed the first height so an already-settled card is at
    // its final size immediately.
    const initial = measure(element);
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
    opacity: open ? 1 : 0,
    overflow: "hidden",
    transition:
      reducedMotion || (!open && contentHeight === null)
        ? "none"
        : `height ${DURATION_MS}ms ${EASING}, opacity ${OPACITY_DURATION_MS}ms ease-out`,
  };

  return { containerRef, contentRef, style, reducedMotion };
}
