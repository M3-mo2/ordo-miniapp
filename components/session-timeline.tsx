"use client";

// components/session-timeline.tsx — one run of tool activity as a single
// collapsed line that expands into a vertical trace of steps, using the
// vendored assistant-ui Tool timeline element.
//
// It is purely presentational: `steps`/`stats` in, no fetching, no parsing. The
// thread walks the reply with the pure `lib/tool-timeline.ts` and mounts one of
// these at each run's real position, so the model's narration stays next to the
// step it introduced instead of every step being hoisted to the top of the
// turn. The timeline is pinned to LTR because its content (tool names,
// filenames) is technical, matching how code blocks and tables are pinned in
// `globals.css`.

import { useState } from "react";
import type {
  TimelineStat,
  TimelineStep,
} from "@/components/assistant-ui/elements/tool-timeline";
import { ToolTimeline } from "@/components/assistant-ui/elements/tool-timeline";

export type SessionTimelineProps = {
  steps: TimelineStep[];
  stats: TimelineStat[];
  streaming: boolean;
  className?: string;
};

/**
 * One run of tool steps. Renders nothing when the run is empty, so the thread
 * can place it unconditionally.
 */
export function SessionTimeline({
  steps,
  stats,
  streaming,
  className,
}: SessionTimelineProps) {
  const [open, setOpen] = useState(false);

  if (steps.length === 0) return null;

  const restingLabel =
    `${steps.length} step${steps.length === 1 ? "" : "s"}` +
    (stats.length
      ? ` · ${stats.length} file${stats.length === 1 ? "" : "s"} changed`
      : "");

  return (
    <ToolTimeline
      steps={steps}
      visibleSteps={steps.length}
      streaming={streaming}
      open={open}
      onOpenChange={setOpen}
      restingLabel={restingLabel}
      activeLabel="Working"
      // The trigger crossfades two labels; name it explicitly so a settled run
      // is never announced as "Working" (present tense for finished work).
      ariaLabel={streaming ? `Working, ${restingLabel}` : restingLabel}
      stats={stats}
      className={className}
    />
  );
}
