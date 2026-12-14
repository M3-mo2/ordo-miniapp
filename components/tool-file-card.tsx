"use client";

// components/tool-file-card.tsx — one file a tool wrote, read as "a file being
// written" (docs/miniapp-api.md §5 "Structured tool results").
//
// The card is a single framed surface with a clickable header and a code body:
//
//   [icon]  filename  +N lines            [check ✓] [chevron] [copy]
//   ┌───────────────────────────────────────────────────────────────┐
//   │  <the file's code, fading in from the top and bottom edges>     │
//   └───────────────────────────────────────────────────────────────┘
//
// While the tool is still writing (`active`), the icon pulses amber, the
// filename shimmers, and the green `+N` line counter climbs as the code
// streams. The body is a plain monospace `<pre>` of only the newest lines in a
// fixed-height, non-scrolling window — Streamdown/Shiki are deliberately NOT
// mounted for the live body: re-highlighting the whole file on every fragment
// was both O(n²) and a visible unhighlighted→highlighted flash, and a nested
// scroll container fought the outer conversation's stick-to-bottom.
//
// The instant the tool settles the icon settles to white and a green check
// crossfades in. A short pause later the body folds away through the measured
// height animator and the card rests as a compact header. A click during that
// pause (or the fold) cancels it and leaves the card open; a history card that
// mounts already settled starts folded, with no transition.
//
// It is purely presentational: no state, no fetching. The only local state is
// the disclosure (open/closed) and the brief "copied" flash on the copy button.

import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  FileCode2,
  FilePen,
  FilePlus2,
  Maximize2,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { MessageResponse } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { useAnimatedHeight } from "@/hooks/use-animated-height";
import { sanitizeFileName } from "@/lib/safe-filename";
import { cn } from "@/lib/utils";
import {
  countLines,
  editDiffText,
  fileErrorSentence,
  toCodeFence,
} from "@/lib/tool-display";
import type { ToolDisplay } from "@/lib/types";

/** The glyph shown for a file tool, chosen by its action. */
const ACTION_ICON: Record<ToolDisplay["action"], LucideIcon> = {
  create: FilePlus2,
  edit: FilePen,
  read: FileCode2,
};

/** The live fallback (no settled display yet) always reads as "writing". */
const WRITE_ICON: LucideIcon = FilePlus2;

/**
 * A calm crossfade between two header values. The outgoing value fades out while
 * the incoming one fades in, both stacked in the same grid cell so nothing in
 * the header shifts. Under reduced motion the value simply swaps.
 */
function Crossfade({
  token,
  children,
  className,
  durationMs = 120,
}: {
  /** Identity of the value; a change starts the crossfade. */
  token: string;
  children: ReactNode;
  className?: string;
  durationMs?: number;
}) {
  const [shown, setShown] = useState<{ token: string; node: ReactNode }>({
    token,
    node: children,
  });
  const [exiting, setExiting] = useState<{ token: string; node: ReactNode } | null>(null);

  // Adjust state during render (the documented pattern) so the crossfade starts
  // on the same paint the value changes. No ref is read or written in render.
  if (token !== shown.token) {
    setExiting(shown);
    setShown({ token, node: children });
  }

  useEffect(() => {
    if (!exiting) return;
    const timer = setTimeout(() => setExiting(null), durationMs);
    return () => clearTimeout(timer);
  }, [exiting, durationMs]);

  return (
    <span className={cn("relative inline-grid items-center", className)}>
      {exiting ? (
        <span
          key={`out-${exiting.token}`}
          aria-hidden="true"
          className="fade-out animate-out fill-mode-forwards pointer-events-none col-start-1 row-start-1 motion-reduce:animate-none"
          style={{ animationDuration: `${durationMs}ms` }}
        >
          {exiting.node}
        </span>
      ) : null}
      <span
        key={`in-${shown.token}`}
        className="fade-in animate-in fill-mode-both col-start-1 row-start-1 motion-reduce:animate-none"
        style={{ animationDuration: `${durationMs}ms` }}
      >
        {shown.node}
      </span>
    </span>
  );
}

/**
 * How many trailing lines the live (streaming) body shows. The window is a
 * fixed max-height tail rather than the whole growing file, so the card height
 * grows smoothly while the window fills and then stays flat; the full file is
 * rendered highlighted once the card settles.
 */
const LIVE_TAIL_LINES = 12;

type ToolFileCardProps = {
  /** The settled structured result. Omitted while the code is still streaming. */
  display?: ToolDisplay;
  /** The filename, available before a `display` (from the streaming args). */
  filename?: string | null;
  /** The code / contents to render (settled text, or the live accumulated code). */
  code: string;
  /** The live `edit_file` before-text written so far (docs §5 `old_string`). */
  oldString?: string;
  /** The live `edit_file` after-text written so far (docs §5 `new_string`). */
  newString?: string;
  /**
   * The conversation the file belongs to, used to build the download/open link
   * (`/api/conversations/{cid}/files/{filename}`). When absent the link is not
   * rendered (a standalone preview has no route to point at).
   */
  conversationId?: string | null;
  /**
   * A failed file tool: the machine code the server sent and its raw text. The
   * card leads with a human sentence and keeps the raw text in a disclosure.
   */
  error?: { code: string; details: string } | null;
  /** The Shiki/Streamdown language id for `code`. */
  language: string;
  /**
   * The card action before a settled `display` exists (from the streaming tool
   * name). Drives the live icon and placeholder: `read` reads as "Reading…" with
   * no body (a read emits no `tool_delta`), `create`/`edit` as "Writing…" with
   * the streaming code. Ignored once `display` is present.
   */
  action?: ToolDisplay["action"];
  /**
   * True while this file is still being written: the icon pulses amber, the
   * name shimmers, the counter climbs, and the body shows the newest lines in a
   * plain non-scrolling `<pre>` (no Streamdown/Shiki). When false the card is
   * settled — a green check, the full highlighted body.
   */
  active?: boolean;
  /**
   * Whether to play the mount (entrance) animation. A card that takes over from
   * a live card at the same document position passes `false` so the 300 ms
   * slide does not re-fire at handover (which read as a "sudden" pop).
   */
  entered?: boolean;
  className?: string;
};

/** How long the "Copied" confirmation stays on the copy button. */
const COPY_FLASH_MS = 1500;

/** How long the finished check stays up before the body starts folding. */
const SETTLE_FOLD_DELAY_MS = 600;

/** The one-shot entrance: a 160 ms fade with a 4 px rise. A card that takes
 * over from a live card at the same position mounts with `entered={false}`, so
 * this never replays on handover. */
const ENTRANCE_CLASS =
  "fade-in slide-in-from-bottom-1 animate-in fill-mode-both duration-[160ms] motion-reduce:animate-none";

/** The quiet icon link shared by the open-file and show-full-file actions. */
const FILE_LINK_CLASS =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function ToolFileCard({
  display,
  filename,
  code,
  oldString,
  newString,
  conversationId,
  error,
  language,
  action,
  active = false,
  entered = true,
  className,
}: ToolFileCardProps) {
  // The entrance animation is a **mount-time** decision, captured once. The
  // live card and the settled card are reconciled as the same element across
  // handover (same key/position), so a later `entered` flip must not toggle the
  // class: adding `animate-in` to an already-mounted element would replay the
  // slide. A card that takes over from a live card mounts with `entered={false}`.
  const [animateIn] = useState(entered);
  // The disclosure panel's id, so `aria-expanded` on the header names the
  // region it actually controls (an unverifiable "expanded" is worse than none).
  const bodyId = useId();
  // A card mounted already settled (history) starts folded, at once and with
  // no transition; a live card starts open and folds only after it settles.
  const [open, setOpen] = useState(active);
  // Which body renders: the bounded live tail, or the full highlighted body.
  // A history card mounts on the highlighted body; a live card keeps the tail
  // through the settle pause and switches as it folds (see the effect below).
  const [settledBody, setSettledBody] = useState(!active);
  // The pending auto-fold. A click while it is set cancels it (stay open).
  const foldTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The settled row shows how long the write took (spec: name + counter + ✓ +
  // duration), stamped when the card finishes rather than from a live clock.
  const activeStartedAt = useRef<number | null>(null);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);

  // The settled display's action wins; before it exists the streaming tool name
  // (a live `read_file` has no code body, so it must not read as "Writing…").
  const cardAction = display?.action ?? action;
  const Icon = cardAction ? ACTION_ICON[cardAction] : WRITE_ICON;
  const name = display?.filename ?? filename ?? null;
  const displayName = name === null ? null : sanitizeFileName(name);
  // The live placeholder, shown only while active and not yet named.
  const liveLabel = cardAction === "read" ? "Reading…" : "Writing…";
  const isEdit = cardAction === "edit";
  const liveOldString = oldString ?? "";
  const liveNewString = newString ?? "";

  // An edit is rendered as a diff in both phases: the streamed before/after
  // fields stay apart (never concatenated), `old` lines first, then `new`.
  const liveDiff = useMemo(
    () => (isEdit ? editDiffText(liveOldString, liveNewString) : code),
    [isEdit, liveOldString, liveNewString, code],
  );
  const markdown =
    display?.action === "edit"
      ? toCodeFence(editDiffText(display.old_string, display.new_string), "diff")
      : toCodeFence(code, language);
  // A settled display always renders (its body may be empty, e.g. a no-op edit);
  // the live card appears once at least one fragment of it has arrived.
  const hasBody =
    display !== undefined || code !== "" || liveOldString !== "" || liveNewString !== "";

  // The create counter is the settled authoritative line count, or the live
  // code's own count. An edit is counted per side (`−A +B`) so the header tells
  // the truth before the tool finishes. Never show `+0` while text is arriving:
  // the added half is shown only once a new line actually exists.
  // Counts are memoised on their inputs: the live buffer grows with every
  // fragment, but the settled halves never change, so a re-render that is not
  // caused by new text must not rescan the file.
  const createLines = useMemo(
    () => (display?.action === "create" ? display.lines : countLines(code)),
    [display, code],
  );
  const removedSource =
    display?.action === "edit" ? display.old_string : liveOldString;
  const addedSource =
    display?.action === "edit" ? display.new_string : liveNewString;
  const removedLines = useMemo(() => countLines(removedSource), [removedSource]);
  const addedLines = useMemo(() => countLines(addedSource), [addedSource]);
  const showCreateCounter =
    !isEdit && hasBody && (display === undefined || display.action === "create") && createLines > 0;
  const showEditCounter = isEdit && hasBody && (removedLines > 0 || addedLines > 0);
  // The removed half is only shown when a line was actually removed. The server
  // streams `new_string` alone for an edit (`LIVE_FIELDS` in ordo/llm/tool_args),
  // so `old_string` reaches the card with the settled `tool_call`; a settled
  // pure insertion (empty `old_string`) has `removedLines === 0` and must read
  // as `+N`, never as a red `−0`.
  const showRemovedHalf = removedLines > 0;

  // The disclosure: open while writing, then folded by the settled auto-fold
  // (or by the header toggle). A live card cannot be folded mid-write.
  const bodyVisible = hasBody && (active || open);
  const expandable = !active && hasBody;
  const {
    containerRef,
    contentRef,
    style: heightStyle,
    reducedMotion,
  } = useAnimatedHeight(open);

  // Keep the reduced-motion read available to the transition effect without
  // making a mid-delay preference change tear the pending fold down.
  const reducedMotionRef = useRef(reducedMotion);
  useEffect(() => {
    reducedMotionRef.current = reducedMotion;
  }, [reducedMotion]);

  // On the active → settled transition, let the check land first and then fold
  // the body through the animator. Under reduced motion the fold is instant.
  // The same effect stamps the duration the settled row shows.
  const wasActive = useRef(active);
  useEffect(() => {
    if (active && activeStartedAt.current === null) {
      activeStartedAt.current = Date.now();
    }
    const settled = wasActive.current && !active && hasBody;
    wasActive.current = active;
    if (!settled) return;

    if (activeStartedAt.current !== null) {
      setElapsedMs(Date.now() - activeStartedAt.current);
      activeStartedAt.current = null;
    }

    // The full highlighted body takes over in the same commit as the fold:
    // invisible while the card clips to zero, and measured off-screen so a
    // later click opens it in one move.
    const fold = () => {
      setSettledBody(true);
      setOpen(false);
    };

    // Never take the card out from under the reader: if focus is inside the
    // panel when the pause ends, keep it open (and just swap to the full body).
    const focusIsInside = () => {
      const panel = containerRef.current;
      const focused = document.activeElement;
      return Boolean(panel && focused && panel.contains(focused));
    };
    const foldUnlessFocused = () => {
      if (focusIsInside()) {
        setSettledBody(true);
        return;
      }
      fold();
    };

    if (reducedMotionRef.current) {
      foldUnlessFocused();
      return;
    }

    foldTimer.current = setTimeout(() => {
      foldTimer.current = null;
      foldUnlessFocused();
    }, SETTLE_FOLD_DELAY_MS);

    return () => {
      if (foldTimer.current !== null) {
        clearTimeout(foldTimer.current);
        foldTimer.current = null;
      }
    };
  }, [active, hasBody, containerRef]);

  const toggle = useCallback(() => {
    if (!expandable) return;
    if (foldTimer.current !== null) {
      // A click during the pause means "keep it open" — and now that the user
      // is looking, show the whole file rather than the streaming tail.
      clearTimeout(foldTimer.current);
      foldTimer.current = null;
      setSettledBody(true);
      return;
    }
    setOpen((value) => !value);
  }, [expandable]);

  // Only create/edit stream a live body; a read has none (no `tool_delta`), so
  // it goes straight to the settled body. The live tail stays mounted through
  // the settle pause and the fold: swapping it for the tall highlighted body
  // while the card is still open would balloon the card to the whole file and
  // then collapse it again (and drag the conversation's auto-scroll with it).
  const streamsCode = cardAction !== "read";
  const liveBody = streamsCode && !settledBody && (active || open);

  // The live tail: only the newest `LIVE_TAIL_LINES` lines are rendered while
  // writing, in a fixed max-height window (see the JSX). This bounds both the
  // DOM and the card height: the card grows smoothly while the window fills and
  // then stays flat, with the newest — not the oldest — lines in view.
  const liveLines = liveBody ? liveDiff.split("\n") : [];
  const liveCode =
    liveLines.length > LIVE_TAIL_LINES
      ? liveLines.slice(-LIVE_TAIL_LINES).join("\n")
      : liveDiff;

  // What Copy puts on the clipboard: the file's text. For an edit that is the
  // new text (the file after the change), never the removed side.
  const copyText = display
    ? display.action === "edit"
      ? display.new_string
      : display.content
    : isEdit
      ? liveNewString
      : code;
  // The relative download route the token flow already serves. It is a plain
  // `<a href>`: opening it never POSTs and never starts a second turn.
  // A name containing a path separator cannot be served by the files route
  // (`isSafeDownloadFilename` answers 404), so offering Open/download would
  // navigate the Mini App to a JSON error. Hide the affordances instead.
  const servableName =
    Boolean(name) && !name!.includes("/") && !name!.includes("\\");
  const downloadHref =
    !active && conversationId && name && servableName
      ? `/api/conversations/${encodeURIComponent(conversationId)}/files/${encodeURIComponent(name)}`
      : null;

  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );
  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), COPY_FLASH_MS);
    } catch {
      setCopied(false);
    }
  }, [copyText]);

  if (error) {
    return (
      <div
        data-testid="tool-file-card"
        data-action={cardAction ?? "write"}
        data-state="error"
        data-error-code={error.code}
        className={cn(
          "flex w-full min-w-0 flex-col overflow-hidden rounded-lg border border-border/60 bg-card",
          animateIn && ENTRANCE_CLASS,
          className,
        )}
      >
        <div className="flex flex-col gap-2 px-3 py-2">
          <div className="flex items-center gap-2.5">
            <AlertTriangle
              className="size-4 shrink-0 text-amber-500"
              aria-hidden="true"
            />
            <span
              data-testid="tool-file-name"
              dir="ltr"
              className="truncate font-mono text-[13px] text-foreground"
            >
              {displayName ?? "File tool"}
            </span>
            <span
              data-testid="tool-file-error"
              className="min-w-0 flex-1 text-[12px] text-muted-foreground"
            >
              {fileErrorSentence(error.code)}
            </span>
          </div>
          <details data-testid="tool-file-error-details" className="min-w-0">
            <summary className="cursor-pointer text-[11px] text-muted-foreground/70">
              Details
            </summary>
            <pre
              dir="ltr"
              className="mt-1 max-w-full overflow-hidden whitespace-pre-wrap break-words font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]"
            >
              {error.details}
            </pre>
          </details>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="tool-file-card"
      data-action={cardAction ?? "write"}
      data-state={active ? "running" : "done"}
      className={cn(
        "flex w-full min-w-0 flex-col overflow-hidden rounded-lg border border-border/60 bg-card",
        animateIn && ENTRANCE_CLASS,
        className,
      )}
    >
      <div className="flex items-center gap-2.5 px-3 py-2">
        <Icon
          className={cn(
            "size-4 shrink-0 transition-colors duration-300",
            active ? "animate-pulse text-primary" : "text-foreground/70",
          )}
          aria-hidden="true"
        />

        {expandable ? (
          <button
            type="button"
            onClick={toggle}
            aria-expanded={bodyVisible}
            aria-controls={bodyId}
            className="flex min-w-0 flex-1 items-center gap-2.5 text-start"
          >
          {/* The name and counter crossfade instead of snapping: the outgoing
              value fades out as the incoming one fades in, in the same cell. */}
          {name ? (
            <span data-testid="tool-file-name" dir="ltr" className="min-w-0 truncate">
              <Crossfade
                token={`${active ? "writing" : "done"}:${name}`}
                className="max-w-full"
              >
                {/* While writing: the name shimmers (the "reloading" glow) and
                    a warm caret blinks at its end. Once settled: a solid, clear
                    white with a soft glow. */}
                <span
                  className={cn(
                    "block truncate font-mono text-[13px]",
                    active
                      ? "tool-code-caret shimmer motion-reduce:animate-none text-foreground/60"
                      : "tool-file-name-done text-foreground",
                  )}
                >
                  {displayName}
                </span>
              </Crossfade>
            </span>
          ) : (
            <span data-testid="tool-file-name" className="min-w-0 truncate">
              <Crossfade token={`placeholder:${liveLabel}`} className="max-w-full">
                <span className="shimmer motion-reduce:animate-none block truncate text-[13px] text-muted-foreground">
                  {liveLabel}
                </span>
              </Crossfade>
            </span>
          )}
          {/* The counter tells the truth while streaming: create_file shows
              `+N` lines; an edit shows lines removed/added so far (`−A +B`),
              never a premature `+0`. */}
          {showCreateCounter ? (
            <span
              data-testid="tool-file-lines"
              className="shrink-0 font-mono text-[11px] font-medium tabular-nums text-emerald-400"
            >
              <Crossfade token={`create:${createLines}`}>
                <span className="block">+{createLines}</span>
              </Crossfade>
            </span>
          ) : null}
          {showEditCounter ? (
            <span
              data-testid="tool-file-lines"
              className="shrink-0 font-mono text-[11px] font-medium tabular-nums"
            >
              <Crossfade
                token={`edit:${showRemovedHalf ? removedLines : "?"}:${addedLines}`}
              >
                <span className="block whitespace-nowrap">
                  {showRemovedHalf ? (
                    <span className="text-red-400">−{removedLines}</span>
                  ) : null}
                  {showRemovedHalf && addedLines > 0 ? " " : null}
                  {addedLines > 0 ? (
                    <span className="text-emerald-400">+{addedLines}</span>
                  ) : null}
                </span>
              </Crossfade>
            </span>
          ) : null}
          </button>
        ) : (
          // While the card is writing (or has nothing to show) the header is a
          // plain row, not a disclosure: no `aria-expanded`, no dead control.
          <div className="flex min-w-0 flex-1 items-center gap-2.5 text-start">
          {/* The name and counter crossfade instead of snapping: the outgoing
              value fades out as the incoming one fades in, in the same cell. */}
          {name ? (
            <span data-testid="tool-file-name" dir="ltr" className="min-w-0 truncate">
              <Crossfade
                token={`${active ? "writing" : "done"}:${name}`}
                className="max-w-full"
              >
                {/* While writing: the name shimmers (the "reloading" glow) and
                    a warm caret blinks at its end. Once settled: a solid, clear
                    white with a soft glow. */}
                <span
                  className={cn(
                    "block truncate font-mono text-[13px]",
                    active
                      ? "tool-code-caret shimmer motion-reduce:animate-none text-foreground/60"
                      : "tool-file-name-done text-foreground",
                  )}
                >
                  {displayName}
                </span>
              </Crossfade>
            </span>
          ) : (
            <span data-testid="tool-file-name" className="min-w-0 truncate">
              <Crossfade token={`placeholder:${liveLabel}`} className="max-w-full">
                <span className="shimmer motion-reduce:animate-none block truncate text-[13px] text-muted-foreground">
                  {liveLabel}
                </span>
              </Crossfade>
            </span>
          )}
          {/* The counter tells the truth while streaming: create_file shows
              `+N` lines; an edit shows lines removed/added so far (`−A +B`),
              never a premature `+0`. */}
          {showCreateCounter ? (
            <span
              data-testid="tool-file-lines"
              className="shrink-0 font-mono text-[11px] font-medium tabular-nums text-emerald-400"
            >
              <Crossfade token={`create:${createLines}`}>
                <span className="block">+{createLines}</span>
              </Crossfade>
            </span>
          ) : null}
          {showEditCounter ? (
            <span
              data-testid="tool-file-lines"
              className="shrink-0 font-mono text-[11px] font-medium tabular-nums"
            >
              <Crossfade
                token={`edit:${showRemovedHalf ? removedLines : "?"}:${addedLines}`}
              >
                <span className="block whitespace-nowrap">
                  {showRemovedHalf ? (
                    <span className="text-red-400">−{removedLines}</span>
                  ) : null}
                  {showRemovedHalf && addedLines > 0 ? " " : null}
                  {addedLines > 0 ? (
                    <span className="text-emerald-400">+{addedLines}</span>
                  ) : null}
                </span>
              </Crossfade>
            </span>
          ) : null}
          </div>
        )}

        {/* The spec's settled row: name, counter, a check — and how long the
            write took. Stamped once, so it never ticks. */}
        {!active && elapsedMs !== null ? (
          <span className="text-[11px] text-muted-foreground/60">
            {Math.max(1, Math.round(elapsedMs / 1000))}s
          </span>
        ) : null}

        {/* The status icon lives in a fixed-size slot so active → settled never
            shifts the header; a quiet amber dot crossfades into the green check. */}
        <span className="relative inline-flex size-3.5 shrink-0 items-center justify-center">
          <span
            aria-hidden="true"
            className={cn(
              "absolute size-1.5 rounded-full bg-primary transition-opacity duration-150 motion-reduce:transition-none",
              active ? "animate-pulse opacity-100" : "opacity-0",
            )}
          />
          <Check
            data-testid="tool-file-check"
            className={cn(
              "absolute size-3.5 text-emerald-500 transition-opacity duration-150 motion-reduce:transition-none",
              active ? "opacity-0" : "opacity-100",
            )}
            aria-hidden="true"
          />
        </span>
        {expandable ? (
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-[280ms] ease-[cubic-bezier(0.4,0,0.2,1)] motion-reduce:transition-none",
              bodyVisible && "rotate-90",
            )}
          />
        ) : null}
        {hasBody ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={copied ? "Copied" : "Copy file contents"}
            onClick={() => void handleCopy()}
            className="text-muted-foreground/70 hover:text-foreground"
          >
            {copied ? (
              <Check className="text-amber-500" aria-hidden="true" />
            ) : (
              <Copy aria-hidden="true" />
            )}
          </Button>
        ) : null}
        {downloadHref ? (
          <a
            href={downloadHref}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${displayName}`}
            className={FILE_LINK_CLASS}
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </a>
        ) : null}
        {downloadHref && display?.truncated ? (
          <a
            href={downloadHref}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Show full file"
            className={FILE_LINK_CLASS}
          >
            <Maximize2 className="size-3.5" aria-hidden="true" />
          </a>
        ) : null}
      </div>

      {/* The disclosure: one measured height (`useAnimatedHeight`) that grows
          and shrinks to its content and folds to zero from the height the card
          is actually showing. The inner element is what is measured; the outer
          clips and animates. */}
      <div
        ref={containerRef}
        id={bodyId}
        data-animated-height=""
        aria-hidden={!bodyVisible}
        // `inert` closes the clipped subtree to focus and pointers too, so a
        // folded card can never be tabbed into or read.
        inert={!bodyVisible}
        style={heightStyle}
      >
        <div ref={contentRef}>
          {hasBody ? (
            <div className="border-t border-border/60">
              {liveBody ? (
                // The live body is a plain monospace tail: no Streamdown/Shiki
                // (re-highlighting the whole file per fragment was O(n²) and
                // flashed). The window has a fixed max height, clips overflow,
                // and pins the newest line to the bottom, with a soft top fade —
                // no scrollbar chrome, and no sudden jump as lines arrive.
                <div
                  data-tool-code=""
                  className="min-w-0 max-w-full overflow-hidden"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "flex-end",
                    maxHeight: `calc(${LIVE_TAIL_LINES} * 1.7 * 0.8125rem + 1.5rem)`,
                    maskImage:
                      "linear-gradient(to bottom, transparent 0%, #000 18%, #000 100%)",
                    WebkitMaskImage:
                      "linear-gradient(to bottom, transparent 0%, #000 18%, #000 100%)",
                  }}
                >
                  <pre data-tool-code-live="" dir="ltr" style={{ flexShrink: 0 }}>
                    {liveCode}
                  </pre>
                </div>
              ) : (
                <div data-tool-code="">
                  <MessageResponse mode="static">{markdown}</MessageResponse>
                </div>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
