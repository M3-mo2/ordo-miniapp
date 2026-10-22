"use client"

// components/tool-call.tsx — a presentational card for one tool section parsed
// out of an assistant reply by `lib/tool-calls.ts`.
//
// Ordo echoes a tool's result inside the assistant Markdown as a
// `## Tool: <name>` section. `parseToolCalls` turns that into structured
// segments, and this card renders those segments as a compact, modern block
// instead of a raw heading + paragraph.
//
// Design intent: quiet and refined, not bulky. A single hairline row (tinted
// glyph, monospaced tool name, one-line preview, status, chevron) that expands
// in place to reveal the result. It leans on the app's warm-amber accent and
// solid fills — no gradients — to stay on-system.
//
// It is purely presentational: `name` and `body` in, no fetching, no state
// beyond the Collapsible's own open/closed toggle.

import {
  ChevronDown,
  FilePen,
  FilePlus2,
  FileText,
  FolderTree,
  Search,
  Terminal,
  Wrench,
} from "lucide-react"
import type { LucideIcon } from "lucide-react"
import { cn } from "cn"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"

/** Presentation metadata for a known tool name (icon + short status label). */
type ToolMeta = { icon: LucideIcon; status: string }

/**
 * A small, data-driven tool → icon/status map. Unknown tools fall back to a
 * wrench and the generic "Completed" status, so a new server-side tool never
 * renders as a blank card.
 */
const TOOL_META: Record<string, ToolMeta> = {
  create_file: { icon: FilePlus2, status: "Created" },
  write_file: { icon: FilePen, status: "Wrote" },
  read_file: { icon: FileText, status: "Read" },
  web_search: { icon: Search, status: "Searched" },
  list_files: { icon: FolderTree, status: "Listed" },
  run: { icon: Terminal, status: "Ran" },
  bash: { icon: Terminal, status: "Ran" },
  shell: { icon: Terminal, status: "Ran" },
}

const DEFAULT_META: ToolMeta = { icon: Wrench, status: "Completed" }

export type ToolCallProps = {
  name: string
  body: string
  className?: string
}

/**
 * One tool-call card. The header row (tinted icon tile, monospaced tool name,
 * one-line preview, status, chevron) collapses/expands the tool body; the body
 * is monospaced pre-wrap text that wraps rather than overflowing the bubble.
 */
export function ToolCall({ name, body, className }: ToolCallProps) {
  // `Object.hasOwn` keeps a name like "constructor" from hitting the prototype
  // and yielding a non-icon (which would crash React).
  const { icon: Icon, status } = Object.hasOwn(TOOL_META, name)
    ? TOOL_META[name]
    : DEFAULT_META
  const hasBody = body.trim().length > 0
  const summary = body.split("\n")[0]?.trim() ?? ""

  return (
    <div
      data-slot="tool-call"
      className={cn(
        "min-w-0 max-w-full overflow-hidden rounded-xl border border-border/60 bg-card/60 shadow-sm transition-colors",
        "hover:border-amber-500/25",
        className,
      )}
    >
      <Collapsible className="group/tool">
        <CollapsibleTrigger
          aria-label={`Tool call: ${name}`}
          className={cn(
            "flex w-full min-w-0 cursor-pointer items-center gap-2.5 px-2.5 py-2 text-left outline-none",
            "transition-colors hover:bg-amber-500/[0.04]",
            "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-amber-500/40",
          )}
        >
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-amber-500/12 text-amber-400 ring-1 ring-inset ring-amber-500/20 transition-transform duration-200 group-hover/tool:scale-105 group-data-[state=open]/tool:scale-105">
            <Icon className="size-3.5" aria-hidden="true" />
          </span>

          <span className="shrink-0 font-mono text-xs font-medium text-foreground/90">
            {name}
          </span>

          <span className="flex min-w-0 flex-1 items-center">
            {hasBody ? (
              <span className="truncate text-xs text-muted-foreground/70 group-data-[state=open]/tool:hidden">
                {summary}
              </span>
            ) : null}
          </span>

          <span className="flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-muted-foreground/70">
            <span
              className="size-1.5 rounded-full bg-amber-400/80"
              aria-hidden="true"
            />
            {status}
          </span>

          <ChevronDown
            className="size-3.5 shrink-0 text-muted-foreground/60 transition-transform duration-200 group-data-[state=open]/tool:rotate-180"
            aria-hidden="true"
          />
        </CollapsibleTrigger>

        {hasBody ? (
          <CollapsibleContent className="overflow-hidden data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:slide-in-from-top-1 data-[state=open]:duration-200">
            <div className="min-w-0 border-t border-border/50 bg-black/40 px-3 py-2.5 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
              {body}
            </div>
          </CollapsibleContent>
        ) : null}
      </Collapsible>
    </div>
  )
}
