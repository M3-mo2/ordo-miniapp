// lib/tool-timeline.ts — the pure mapping from an assistant reply's tool
// sections to the assistant-ui Tool timeline's props, kept in message order.
//
// `parseToolCalls` splits a reply into Markdown and `## Tool: <name>` sections.
// The model interleaves both: it narrates ("Now the keyboards, states, and
// filters:") and then calls the tool that narrates. Collapsing every tool into
// one timeline and joining the prose hoists all the activity to the top of the
// turn, stranding each narration from the step it introduced.
//
// `toTimelineBlocks` instead walks the segments **in order**: prose stays put,
// and each maximal run of consecutive tool sections becomes one inline
// timeline block (steps + file stats) rendered exactly where it occurred. It is
// **pure** and **isomorphic** (no DOM, no `next/*`) so it can run while the
// reply is still streaming, and it never throws on an unrecognized body: an
// unknown tool still yields a step, and a body that matches no extractor falls
// back to its first line.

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

/** One tool segment → its timeline step, plus a file stat when it changed one. */
function describeTool(
  name: string,
  body: string,
  id: string,
): { step: TimelineStep; stat: TimelineStat | null } {
  const known = Object.hasOwn(TOOL_META, name);
  const meta = known ? TOOL_META[name] : { verb: name, icon: Wrench };

  const step: TimelineStep = {
    id,
    verb: meta.verb,
    chip: chipFor(name, body),
    icon: meta.icon,
  };

  if (!FILE_MODIFYING.has(name)) return { step, stat: null };
  const file = fileNameFromBody(body);
  // Line counts are never invented (honesty): only the filename is known.
  return { step, stat: file ? { file } : null };
}

/**
 * One slice of a turn in message order: either the model's prose or one inline
 * timeline for a run of consecutive tool sections.
 */
export type TimelineBlock =
  | { type: "prose"; text: string }
  | { type: "tools"; steps: TimelineStep[]; stats: TimelineStat[] };

/**
 * Walks an assistant reply in order and yields blocks the thread renders top to
 * bottom: prose where the model wrote it, and a timeline for each run of
 * consecutive tool sections. Prose segments are trimmed and empties dropped; a
 * reply with no tools is a single prose block.
 */
export function toTimelineBlocks(content: string): TimelineBlock[] {
  const blocks: TimelineBlock[] = [];

  parseToolCalls(content).forEach((segment, index) => {
    if (segment.type === "markdown") {
      const text = segment.text.trim();
      if (text !== "") blocks.push({ type: "prose", text });
      return;
    }

    const { step, stat } = describeTool(segment.name, segment.body, String(index));
    const last = blocks.at(-1);
    if (last && last.type === "tools") {
      last.steps.push(step);
      // Dedupe by filename within the run: several edits to one file are one
      // changed file, not several rows.
      if (stat && !last.stats.some((entry) => entry.file === stat.file)) {
        last.stats.push(stat);
      }
    } else {
      blocks.push({ type: "tools", steps: [step], stats: stat ? [stat] : [] });
    }
  });

  return blocks;
}
