// lib/tool-timeline.ts — the pure mapping from an assistant reply's tool
// sections to the assistant-ui Tool timeline's props.
//
// `parseToolCalls` splits a reply into Markdown and `## Tool: <name>` sections.
// This module turns those tool sections into the element's `TimelineStep[]`
// (verb + one-line chip + icon) and `TimelineStat[]` (a filename chip for each
// file a tool modified). It also extracts the remaining Markdown so the thread
// can render the answer below the timeline.
//
// It is **pure** and **isomorphic** (no DOM, no `next/*`) so it can be unit
// tested directly and can run while the reply is still streaming. It never
// throws on an unrecognized body: an unknown tool still yields a step, and a
// body that matches no extractor falls back to its first line.

import {
  Eye,
  FilePen,
  FilePlus2,
  FolderTree,
  PenLine,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type {
  TimelineStat,
  TimelineStep,
} from "@/components/assistant-ui/elements/tool-timeline";
import { parseToolCalls } from "@/lib/tool-calls";

/** The verb + glyph shown for one known tool name. */
type ToolMeta = { verb: string; icon: LucideIcon };

/**
 * A small, data-driven tool → verb/icon map. `Object.hasOwn` guards the lookup
 * so a name like `constructor` cannot reach the prototype and yield a
 * non-icon (which would crash React).
 */
const TOOL_META: Record<string, ToolMeta> = {
  read_file: { verb: "Read", icon: Eye },
  create_file: { verb: "Created", icon: FilePlus2 },
  edit_file: { verb: "Edited", icon: PenLine },
  write_file: { verb: "Wrote", icon: FilePen },
  list_files: { verb: "Listed", icon: FolderTree },
  grep: { verb: "Searched", icon: Search },
  web_search: { verb: "Searched", icon: Search },
  run: { verb: "Ran", icon: Terminal },
  bash: { verb: "Ran", icon: Terminal },
  shell: { verb: "Ran", icon: Terminal },
};

/** Tools whose work changes a file, so they contribute a file stat. */
const FILE_MODIFYING = new Set(["create_file", "write_file", "edit_file"]);

/**
 * The first `'…'` quoted token in a line, anchored so a filename containing an
 * apostrophe (`'it's.txt'`) still resolves to its final `' …` group. Matches
 * Ordo's headers: `Contents of 'x.py' (N lines)`, `'x.py' is empty.`, and
 * `Created 'x.py' (N characters)`.
 */
const QUOTED_IN_LINE = /^[^']*'(.+)'/;

/** The `"…"` query in `Found N results for "query".`. */
const SEARCH_QUERY = /Found\s+\d+\s+results?\s+for\s+"([^"]*)"/;

const CHIP_MAX = 48;

/** The first non-empty line of a body, or `""` when the body is blank. */
function firstNonEmptyLine(body: string): string {
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return "";
}

/** A one-line fallback chip, clamped to `CHIP_MAX` with an ellipsis. */
function fallbackChip(body: string): string {
  const line = firstNonEmptyLine(body);
  if (line.length <= CHIP_MAX) return line;
  return `${line.slice(0, CHIP_MAX - 1).trimEnd()}…`;
}

/**
 * The filename in a body's first line, or `null` when it carries no quoted
 * token. Shared by the read/create/edit chips and the file stats.
 */
export function fileNameFromBody(body: string): string | null {
  const line = firstNonEmptyLine(body);
  if (line === "") return null;
  const match = QUOTED_IN_LINE.exec(line);
  return match ? match[1] : null;
}

/** One tool body → the chip shown beside its verb in the timeline. */
function chipFor(name: string, body: string): string {
  if (name === "web_search") {
    const query = SEARCH_QUERY.exec(body);
    return query ? query[1] : fallbackChip(body);
  }
  if (name === "read_file" || name === "create_file" || name === "edit_file" || name === "write_file") {
    return fileNameFromBody(body) ?? fallbackChip(body);
  }
  return fallbackChip(body);
}

/**
 * Splits an assistant reply into the timeline element's `steps`/`stats` and
 * the prose that renders below it. A step is produced for every tool section,
 * in order; a `stats` entry is produced only for a file-modifying tool when a
 * filename is present — line counts are never invented (honesty).
 */
export function toTimeline(content: string): {
  steps: TimelineStep[];
  stats: TimelineStat[];
} {
  const steps: TimelineStep[] = [];
  const stats: TimelineStat[] = [];
  const statFiles = new Set<string>();

  parseToolCalls(content).forEach((segment, index) => {
    if (segment.type !== "tool") return;

    const known = Object.hasOwn(TOOL_META, segment.name);
    const meta = known
      ? TOOL_META[segment.name]
      : { verb: segment.name, icon: Wrench };

    steps.push({
      id: String(index),
      verb: meta.verb,
      chip: chipFor(segment.name, segment.body),
      icon: meta.icon,
    });

    if (FILE_MODIFYING.has(segment.name)) {
      const file = fileNameFromBody(segment.body);
      // Dedupe by filename: the element keys each stat by its file, and several
      // edits to one file are one changed file, not several rows.
      if (file && !statFiles.has(file)) {
        statFiles.add(file);
        stats.push({ file });
      }
    }
  });

  return { steps, stats };
}

/**
 * The Markdown that remains once the tool sections are removed — the parts of
 * the reply the model wrote as prose, joined with a blank line. `""` when the
 * whole reply is tool sections.
 */
export function proseFromContent(content: string): string {
  return parseToolCalls(content)
    .filter(
      (segment): segment is { type: "markdown"; text: string } =>
        segment.type === "markdown",
    )
    .map((segment) => segment.text.trim())
    .filter((text) => text !== "")
    .join("\n\n");
}
