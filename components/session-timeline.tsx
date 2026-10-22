"use client";

// components/session-timeline.tsx — one assistant turn's tool activity as a
// single collapsed line that expands into a vertical trace of steps, using the
// vendored assistant-ui Tool timeline element.
//
// It is purely presentational: `content` in, no fetching. The tool sections
// are mapped to the element's props by the pure `lib/tool-timeline.ts`, and the
// timeline is pinned to LTR because its content (tool names, filenames) is
// technical, matching how code blocks and tables are pinned in `globals.css`.

import { useMemo, useState } from "react";
import { ToolTimeline } from "@/components/assistant-ui/elements/tool-timeline";
import { toTimeline } from "@/lib/tool-timeline";

export type SessionTimelineProps = {
  content: string;
  streaming: boolean;
  className?: string;
};

/**
 * One turn's collapsed tool timeline. Renders nothing when the reply carries
 * no tool sections, so the thread can place it unconditionally above the
 * Markdown answer.
 */
export function SessionTimeline({
  content,
  streaming,
  className,
}: SessionTimelineProps) {
  const { steps, stats } = useMemo(() => toTimeline(content), [content]);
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
      stats={stats}
      className={className}
    />
  );
}
