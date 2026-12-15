"use client";

// components/thinking-panel.tsx — the assistant's live "thinking" panel.
//
// Reasonable models (e.g. the DeepSeek-style endpoints Ordo can route to) stream
// their hidden chain-of-thought BEFORE the visible answer. Ordo forwards that as
// `reasoning` SSE frames (docs/miniapp-api.md §5 "Reasoning / thinking"), and
// this panel renders them so a hard question is not a silent wait.
//
// Presentational only (like `TypingIndicator`): it owns no state beyond the
// collapse toggle and never fetches. It renders nothing when `text` is empty, so
// a non-reasoning provider (which emits no `reasoning` frames) is unaffected.
//
// The reasoning is a transient UI signal, never part of the answer: the caller
// passes it separately from `messages` and clears it when the turn ends.

import { ChevronDown, Sparkles } from "lucide-react";
import { useState } from "react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/cn";

type ThinkingPanelProps = {
  /** The accumulated reasoning text ("" hides the panel entirely). */
  text: string;
  /** True while the reasoning phase is still streaming (shows the pulse). */
  streaming?: boolean;
  className?: string;
};

export function ThinkingPanel({ text, streaming = false, className }: ThinkingPanelProps) {
  // Open by default so the thinking is visible while it happens; the user can
  // collapse it. Re-mounts per turn (the parent clears `text`), so each turn
  // opens fresh.
  const [open, setOpen] = useState(true);

  if (!text) return null;

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-testid="thinking-panel"
      className={cn(
        "w-full rounded-xl border border-border/60 bg-muted/40 text-sm text-muted-foreground",
        className,
      )}
    >
      <CollapsibleTrigger
        data-testid="thinking-trigger"
        className="flex w-full items-center gap-2 px-3 py-2 text-xs font-medium"
      >
        <Sparkles
          className={cn("size-3.5 shrink-0", streaming && "animate-pulse")}
          aria-hidden="true"
        />
        <span>{streaming ? "Thinking…" : "Thinking"}</span>
        <ChevronDown
          className={cn("ml-auto size-3.5 shrink-0 transition-transform", open && "rotate-180")}
          aria-hidden="true"
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div
          data-testid="thinking-content"
          className="max-h-64 overflow-y-auto whitespace-pre-wrap px-3 pb-3 leading-relaxed"
        >
          {text}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
