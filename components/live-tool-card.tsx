"use client";

// components/live-tool-card.tsx — the live "creating <file>…" card.
//
// While a tool call's arguments stream, Ordo sends `tool_call` frames
// (docs/miniapp-api.md §5 "Live tool calls") and the hook accumulates them into
// `LiveTool[]`. This presentational card renders them immediately — so a big
// file shows "Creating main.py…" from the first moment instead of the user
// waiting minutes in silence for the settled tool timeline to appear.
//
// It owns no state and never fetches. It renders nothing when there are no live
// tools, so a turn without tool calls (or after the settled timeline takes over)
// is visually unchanged.

import { FilePen, FilePlus2, FolderTree, PenLine, Search, Sparkles, Wrench } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "cn";
import { liveVerb, type LiveTool } from "@/lib/live-tools";

/** The glyph shown beside each live tool's present-tense verb. */
const TOOL_ICON: Record<string, LucideIcon> = {
  read_file: FilePen,
  create_file: FilePlus2,
  edit_file: PenLine,
  write_file: FilePen,
  list_files: FolderTree,
  grep: Search,
  web_search: Search,
};

function iconFor(name: string): LucideIcon {
  return Object.hasOwn(TOOL_ICON, name) ? TOOL_ICON[name] : Wrench;
}

type LiveToolCardProps = {
  /** The in-flight turn's live tool calls (empty renders nothing). */
  tools: readonly LiveTool[];
  className?: string;
};

export function LiveToolCard({ tools, className }: LiveToolCardProps) {
  if (tools.length === 0) return null;

  return (
    <div
      data-testid="live-tool-card"
      className={cn("flex w-full flex-col gap-1.5", className)}
    >
      {tools.map((tool) => {
        const Icon = iconFor(tool.name);
        return (
          <div
            key={tool.index}
            data-testid="live-tool-row"
            className="text-muted-foreground flex items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-[13px]"
          >
            <Icon className="size-3.5 shrink-0 animate-pulse" aria-hidden="true" />
            <span className="shimmer motion-reduce:animate-none">{liveVerb(tool.name)}</span>
            {tool.filename ? (
              <span className="bg-foreground/[0.06] text-foreground/70 rounded-md px-1.5 py-0.5 font-mono text-[11px]">
                {tool.filename}
              </span>
            ) : (
              <Sparkles className="size-3 shrink-0 opacity-60" aria-hidden="true" />
            )}
          </div>
        );
      })}
    </div>
  );
}
