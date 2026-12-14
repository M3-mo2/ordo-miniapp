"use client";

// components/live-tool-card.tsx — the in-flight tool activity.
//
// While a tool call's arguments stream, Ordo sends `tool_call` frames (raw JSON
// fragments) and, for `create_file`/`edit_file`, `tool_delta` frames (the
// already-decoded code) — docs/miniapp-api.md §5 "Live tool calls". The hook
// accumulates both into `LiveTool[]`, and this presentational component renders
// them:
//
//   - a file tool (create/edit/read) → a `ToolFileCard` reading as "a file
//     being written" (create/edit) or "reading" (read, which has no live body):
//     the filename glowing while the call runs, then clear white when done, with
//     the code streaming below for create/edit;
//   - any other tool → a compact "Creating <file>…" row with its present-tense
//     verb (unchanged).
//
// The file-tool set is the SAME one the settled phase uses for its structured
// cards (`isFileToolCall`), so a `read_file` is a card while it runs instead of
// a generic "Reading" row that flips to a card once settled.
//
// It owns no state and never fetches. It renders nothing when there are no live
// tools, so a turn without tool calls (or after the settled cards take over) is
// visually unchanged.

import {
  FileCode2,
  FilePen,
  FilePlus2,
  FolderTree,
  Search,
  Sparkles,
  Wrench,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "cn";
import { ToolFileCard } from "@/components/tool-file-card";
import {
  isFileToolCall,
  liveToolAction,
  liveVerb,
  type LiveTool,
  type LiveToolAction,
} from "@/lib/live-tools";
import { sanitizeFileName } from "@/lib/safe-filename";
import { languageFromFilename } from "@/lib/tool-display";

/** The glyph shown beside each generic live tool's present-tense verb. */
const TOOL_ICON: Record<string, LucideIcon> = {
  write_file: Wrench,
  list_files: FolderTree,
  grep: Search,
  web_search: Search,
};

/** The glyph shown on a queued (not-yet-active) file row. */
const FILE_ICON: Record<LiveToolAction, LucideIcon> = {
  create: FilePlus2,
  edit: FilePen,
  read: FileCode2,
};

function fileIconFor(tool: LiveTool): LucideIcon {
  const action = liveToolAction(tool);
  return action ? FILE_ICON[action] : Wrench;
}

function iconFor(name: string): LucideIcon {
  return Object.hasOwn(TOOL_ICON, name) ? TOOL_ICON[name] : Wrench;
}

/**
 * The file card currently writing — the LAST file call in the list — or `null`.
 * The chat thread uses it to render the single active live card in the exact
 * slot its settled card will occupy (so the handover does not remount/hop).
 */
export function activeFileTool(tools: readonly LiveTool[]): LiveTool | null {
  let found: LiveTool | null = null;
  for (const tool of tools) {
    if (isFileToolCall(tool)) found = tool;
  }
  return found;
}

type LiveToolCardProps = {
  /** The in-flight turn's live tool calls (empty renders nothing). */
  tools: readonly LiveTool[];
  /**
   * When passed, the caller renders the active file card itself (in the block
   * slot its settled card will occupy), so this wrapper shows no running file
   * card at all: the matching tool is skipped and every other file tool rests.
   * The chat thread passes the active tool (or `null`); a standalone render
   * omits it and this wrapper picks the newest file tool as active itself.
   */
  activeTool?: LiveTool | null;
  className?: string;
};

export function LiveToolCard({ tools, activeTool, className }: LiveToolCardProps) {
  if (tools.length === 0) return null;

  // Whether the caller owns the active card. In that case no file card here is
  // running (they rest); otherwise the newest file tool writes.
  const ownsActive = activeTool !== undefined;

  // The newest file tool is the one live card. Every other running file is a
  // compact queued row above it (never a fake "done" card), so a parallel round
  // shows every file that is still in flight. When the caller owns the active
  // card, it is skipped here and every other file is queued beneath its card.
  let activeFileIndex = -1;
  if (!ownsActive) {
    tools.forEach((tool, index) => {
      if (isFileToolCall(tool)) activeFileIndex = index;
    });
  }

  // Nothing left to render (the caller owns the only file card): stay absent
  // rather than leave an empty wrapper in the thread.
  const renders = tools.some(
    (tool) => !(isFileToolCall(tool) && ownsActive && tool === activeTool),
  );
  if (!renders) return null;

  return (
    <div
      data-testid="live-tool-card"
      className={cn("flex w-full flex-col gap-1.5", className)}
    >
      {tools.map((tool, index) => {
        // A file call streams its code live as a file card once it is the newest
        // file tool. An earlier concurrent file stays visible as a compact
        // "queued" row (name + icon, no code body); nothing disappears while it
        // is running. An unnamed call renders the placeholder card ("Writing…")
        // until its name and filename resolve.
        if (isFileToolCall(tool)) {
          // The caller renders this one in a block instead (see `activeTool`).
          if (ownsActive && activeTool === tool) return null;
          const active = !ownsActive && index === activeFileIndex;
          if (!active) {
            const QueueIcon = fileIconFor(tool);
            return (
              <div
                key={tool.index}
                data-testid="tool-file-queued"
                data-state="running"
                className="text-muted-foreground flex w-full min-w-0 items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-[13px]"
              >
                <QueueIcon
                  className="size-3.5 shrink-0 animate-pulse text-primary motion-reduce:animate-none"
                  aria-hidden="true"
                />
                <span
                  data-testid="tool-file-queued-name"
                  dir="ltr"
                  className="min-w-0 truncate font-mono text-[12px]"
                >
                  {tool.filename === null || tool.filename === undefined
                    ? liveVerb(tool.name)
                    : sanitizeFileName(tool.filename)}
                </span>
                <span className="bg-foreground/[0.06] text-foreground/60 shrink-0 rounded-md px-1.5 py-0.5 text-[10px] uppercase tracking-wide">
                  queued
                </span>
              </div>
            );
          }
          return (
            <ToolFileCard
              key={tool.index}
              filename={tool.filename}
              code={tool.code}
              oldString={tool.oldString}
              newString={tool.newString}
              language={languageFromFilename(tool.filename)}
              action={liveToolAction(tool)}
              active
            />
          );
        }

        const Icon = iconFor(tool.name);
        return (
          <div
            key={tool.index}
            data-testid="live-tool-row"
            className="text-muted-foreground flex w-full min-w-0 items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-[13px]"
          >
            <Icon className="size-3.5 shrink-0 animate-pulse" aria-hidden="true" />
            <span className="shimmer motion-reduce:animate-none">{liveVerb(tool.name)}</span>
            {tool.filename ? (
              <span className="bg-foreground/[0.06] text-foreground/70 rounded-md px-1.5 py-0.5 font-mono text-[11px]">
                {sanitizeFileName(tool.filename)}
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
