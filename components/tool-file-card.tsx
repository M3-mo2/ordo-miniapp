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
// scales in; the code body then folds away — the card rests as just its header
// — and the header becomes a toggle that opens it again, rendering the full
// highlighted Streamdown body.
//
// It is purely presentational: no state, no fetching. The only local state is
// the disclosure (open/closed) and the brief "copied" flash on the copy button.

import { Check, ChevronRight, Copy, FileCode2, FilePen, FilePlus2 } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { MessageResponse } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { countLines, editDiffText, toCodeFence } from "@/lib/tool-display";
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
 * How many trailing lines the live (streaming) body shows. The window is a
 * fixed-size tail rather than the whole growing file, so the card height is
 * bounded and the outer conversation (and its auto-scroll) never churns; the
 * full file is rendered highlighted once the card settles.
 */
const LIVE_TAIL_LINES = 12;

type ToolFileCardProps = {
  /** The settled structured result. Omitted while the code is still streaming. */
  display?: ToolDisplay;
  /** The filename, available before a `display` (from the streaming args). */
  filename?: string | null;
  /** The code / contents to render (settled text, or the live accumulated code). */
  code: string;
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

export function ToolFileCard({
  display,
  filename,
  code,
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
  // The disclosure follows the card's state BY DEFAULT: open while the file is
  // being written, folded once it finishes (so the settled card rests as just its
  // header and the thread stays compact). The header toggle overrides that for
  // good — once the user opens or closes it, the card no longer follows the
  // state. `null` means "no override yet", so we never call a setter inside an
  // effect; the default is derived during render.
  const [override, setOverride] = useState<boolean | null>(null);
  // Which body to render. The live body is a short, bounded plain `<pre>`; the
  // settled body is the full highlighted Streamdown mount. Swapping them on the
  // SAME frame the card starts folding made the collapse JUMP: the grid track
  // (`1fr`) re-resolved against the much taller settled body at the transition's
  // start, so it snapped up to full height before shrinking. Instead we keep the
  // live body through the fold and swap only once it has collapsed (see the
  // disclosure's `onTransitionEnd`), so the card shrinks smoothly from the height
  // it was actually showing. A card that mounts already settled (history) starts
  // on the settled body; a live card starts on the live one.
  const [settledBody, setSettledBody] = useState(!active);

  // The settled display's action wins; before it exists the streaming tool name
  // (a live `read_file` has no code body, so it must not read as "Writing…").
  const cardAction = display?.action ?? action;
  const Icon = cardAction ? ACTION_ICON[cardAction] : WRITE_ICON;
  const name = display?.filename ?? filename ?? null;
  // The live placeholder, shown only while active and not yet named.
  const liveLabel = cardAction === "read" ? "Reading…" : "Writing…";
  const markdown =
    display?.action === "edit"
      ? toCodeFence(editDiffText(display.old_string, display.new_string), "diff")
      : toCodeFence(code, language);
  // A settled display always renders (its body may be empty, e.g. a no-op edit);
  // the live card appears once at least one code fragment has arrived.
  const hasBody = display !== undefined || code !== "";

  // The green `+N` counter: the settled create's authoritative line count, or
  // the live code's own line count while it streams. A read is a passive view
  // and an edit is already a `+`/`−` diff, so neither gets a `+N` chip.
  const lines = display?.action === "create" ? display.lines : countLines(code);
  const showCounter = hasBody && (display === undefined || display.action === "create");

  // The disclosure. While writing the body is always shown; once settled it
  // follows the user's toggle if they made one, and otherwise folds shut (the
  // default is derived here, so no effect writes state on transition).
  const defaultOpen = active;
  const open = override ?? defaultOpen;
  const bodyVisible = hasBody && (active || open);
  const expandable = !active && hasBody;

  // Render the short live body until the collapse has finished, then the full
  // highlighted body. Keeping the SAME body mounted across the fold is what makes
  // the shrink smooth: the grid track animates from the height it is actually
  // showing, instead of re-resolving against the taller settled body on the first
  // frame. The swap happens off-screen (the disclosure is already at `0fr`), so it
  // is invisible; opening again grows the settled body from zero.
  //
  // Only create/edit stream a live body; a read has none (no `tool_delta`), so it
  // goes straight to the settled body — otherwise `settledBody` would never flip
  // (there is no fold to end) and a settled read would render as plain text.
  const streamsCode = cardAction !== "read";
  const liveBody = streamsCode && (active || !settledBody);

  // The live tail: only the newest `LIVE_TAIL_LINES` lines are rendered while
  // writing, in a fixed-height window. This bounds both the DOM and the card
  // height, so no inner scroll container is needed and the outer conversation
  // never churns against a moving inner window. The window is bottom-anchored
  // (see the CSS), so the newest — not the oldest — lines are the ones in view.
  const liveCode =
    code.split("\n").length > LIVE_TAIL_LINES
      ? code.split("\n").slice(-LIVE_TAIL_LINES).join("\n")
      : code;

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
      await navigator.clipboard.writeText(code);
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), COPY_FLASH_MS);
    } catch {
      setCopied(false);
    }
  }, [code]);

  return (
    <div
      data-testid="tool-file-card"
      data-action={cardAction ?? "write"}
      data-state={active ? "running" : "done"}
      className={cn(
        "flex w-full min-w-0 flex-col overflow-hidden rounded-lg border border-border/60 bg-card",
        animateIn &&
          "fade-in slide-in-from-bottom-1 animate-in fill-mode-both duration-300 motion-reduce:animate-none",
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

        <button
          type="button"
          onClick={() => expandable && setOverride((value) => !(value ?? defaultOpen))}
          aria-expanded={bodyVisible}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-start"
        >
          {name ? (
            <span
              data-testid="tool-file-name"
              dir="ltr"
              className={cn(
                "truncate font-mono text-[13px] transition-colors duration-300",
                // While writing: the name shimmers (the "reloading" glow) and a
                // warm caret blinks at its end. Once settled: a solid, clear
                // white with a soft glow.
                active
                  ? "tool-code-caret shimmer motion-reduce:animate-none text-foreground/60"
                  : "tool-file-name-done text-foreground",
              )}
            >
              {name}
            </span>
          ) : (
            <span
              data-testid="tool-file-name"
              className="shimmer motion-reduce:animate-none text-[13px] text-muted-foreground"
            >
              {liveLabel}
            </span>
          )}
          {/* The green `+N` line counter, shown once there is anything to count. */}
          {showCounter && lines > 0 ? (
            <span
              data-testid="tool-file-lines"
              className="shrink-0 font-mono text-[11px] font-medium tabular-nums text-emerald-400"
            >
              +{lines}
            </span>
          ) : null}
        </button>

        {/* Settled: a green check stamped in. */}
        {!active ? (
          <Check
            data-testid="tool-file-check"
            className="size-3.5 shrink-0 text-emerald-500"
            aria-hidden="true"
          />
        ) : null}
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-200",
            bodyVisible && "rotate-90",
          )}
        />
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
      </div>

      {/* The disclosure: a grid-rows 0fr↔1fr transition, so the body folds to
          nothing and opens again without any measured height. When the fold
          finishes (and only when it was a real collapse, not the initial mount)
          we swap the live body for the full highlighted one off-screen. */}
      <div
        aria-hidden={!bodyVisible}
        onTransitionEnd={(event) => {
          if (event.propertyName !== "grid-template-rows") return;
          if (!bodyVisible && !settledBody) setSettledBody(true);
        }}
        className={cn(
          "grid overflow-hidden transition-[grid-template-rows] duration-300 ease-[cubic-bezier(0.4,0,0.2,1)] motion-reduce:transition-none",
          bodyVisible ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        )}
      >
        <div className="min-h-0">
          {hasBody ? (
            <div className="border-t border-border/60">
              {liveBody ? (
                // The live body is a plain, non-scrolling monospace tail: no
                // Streamdown/Shiki (which would re-highlight the whole file per
                // fragment and flash), and no inner scroll to fight the outer
                // stick-to-bottom. The dissolve mask keeps the "fading in from
                // an edge" read. It also stays mounted through the settle fold so
                // the collapse animates smoothly (see `liveBody`).
                <div
                  data-tool-code=""
                  className="tool-code-dissolve min-w-0 max-w-full overflow-hidden"
                >
                  <pre data-tool-code-live="" dir="ltr">
                    {liveCode}
                  </pre>
                </div>
              ) : (
                <div
                  data-tool-code=""
                  className={cn(bodyVisible && "fade-in animate-in duration-300")}
                >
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
