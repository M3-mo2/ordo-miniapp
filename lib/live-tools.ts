// lib/live-tools.ts — the pure accumulator for live `tool_call` frames.
//
// docs/miniapp-api.md §5 "Live tool calls": while the model writes a tool call's
// arguments (for `create_file`, the whole file body) Ordo streams `tool_call`
// frames (`{"i", "name", "a"}`) BEFORE the tool runs. The `a` fragments must be
// concatenated per `i` (in arrival order) to reconstruct the arguments string.
//
// This module turns that fragment stream into a small ordered list of tools the
// UI can render as a live "creating <file>…" card — so the card appears as soon
// as the filename is parseable, instead of after minutes of silence.
//
// It is **pure** and **isomorphic** (no DOM, no `next/*`) so it can be unit
// tested directly and run while the reply is still streaming. `filename` is
// derived best-effort from the partial JSON and is `null` until the filename
// value is complete; it is never guessed.
//
// Identity is the wire `i` (the tool-call index within a round). The caller
// clears the list between rounds (a `## Tool:` section marks a round's end), so
// `i` — which restarts at 0 each round — is a stable key for the live card.

import { parseToolCalls } from "@/lib/tool-calls";
import { fileNameFromBody } from "@/lib/tool-timeline";

/** One tool call being assembled from streamed `tool_call` fragments. */
export type LiveToolCall = {
  /** The tool-call index within the round (the wire `i`, stable across its
   * fragments). */
  index: number;
  /** The accumulated function name (may be `""` on the earliest fragments). */
  name: string;
  /** The accumulated raw JSON arguments string (fragments concatenated). */
  args: string;
};

/** A tool call's derived, renderable shape. */
export type LiveTool = {
  index: number;
  name: string;
  /** The filename parsed from the partial args, or `null` while unknown. */
  filename: string | null;
};

/** The `"filename"` key and the opening quote of its string value. */
const FILENAME_KEY = /"filename"\s*:\s*"/;

/** Maps a tool name to the present-tense verb shown while it runs. */
const LIVE_VERB: Record<string, string> = {
  create_file: "Creating",
  write_file: "Writing",
  edit_file: "Editing",
  read_file: "Reading",
  list_files: "Listing",
  grep: "Searching",
  web_search: "Searching",
};

/** The present-tense verb for a tool name (`name` itself when unknown). */
export function liveVerb(name: string): string {
  if (name === "") return "Working";
  return Object.hasOwn(LIVE_VERB, name) ? LIVE_VERB[name] : name;
}

/**
 * Applies one `tool_call` fragment to the running list, returning a new list
 * (never mutating the input). Fragments are matched to a call by `index`.
 *
 * The wire sends the **complete** tool name on every fragment (the server
 * forwards the SDK's accumulated name), so `name` is identity: first-wins —
 * adopt it only while the stored name is still `""`, and keep it thereafter.
 * `args` is a genuine fragment stream and is concatenated in arrival order.
 */
export function applyToolCall(
  calls: readonly LiveToolCall[],
  index: number,
  name: string,
  args: string,
): LiveToolCall[] {
  const at = calls.findIndex((call) => call.index === index);
  if (at === -1) {
    return [...calls, { index, name, args }];
  }
  const next = calls.slice();
  next[at] = {
    index,
    name: calls[at].name === "" ? name : calls[at].name,
    args: calls[at].args + args,
  };
  return next;
}

/**
 * The filename in a partial JSON arguments string, or `null`.
 *
 * Reads the `"filename"` string value and returns it only once its closing quote
 * has arrived (a value still being written — or ending in an incomplete escape —
 * yields `null`, so the UI never shows a truncated or wrong name). The substring
 * is decoded with `JSON.parse` so escapes resolve exactly as the final tool call
 * would see them.
 */
export function filenameFromPartialArgs(args: string): string | null {
  const match = FILENAME_KEY.exec(args);
  if (!match) return null;
  let i = match.index + match[0].length;
  let raw = '"';
  while (i < args.length) {
    const ch = args[i];
    if (ch === "\\") {
      const next = args[i + 1];
      if (next === undefined) return null; // incomplete escape
      // Copy the escape verbatim so JSON.parse resolves it (\uXXXX included).
      raw += args.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '"') {
      try {
        const value = JSON.parse(raw + '"') as unknown;
        return typeof value === "string" ? value : null;
      } catch {
        return null;
      }
    }
    raw += ch;
    i += 1;
  }
  return null; // value not yet closed
}

/** Derives the renderable tool list (name + best-effort filename) from state. */
export function toLiveTools(calls: readonly LiveToolCall[]): LiveTool[] {
  return calls.map((call) => ({
    index: call.index,
    name: call.name,
    filename: filenameFromPartialArgs(call.args),
  }));
}

/**
 * Tools whose live card and settled `## Tool:` section share a filename
 * identity. For these, matching by name alone is wrong: a round may create
 * several files, and the first settled section must not drop the other cards
 * that are still in flight.
 */
const FILENAME_IDENTITY = new Set([
  "create_file",
  "write_file",
  "edit_file",
  "read_file",
]);

/**
 * Drops the live calls whose settled `## Tool:` section is already present in
 * `content` (the accumulated reply), returning a new list. The match uses the
 * same identity the settled renderer derives — the tool name plus the filename
 * chip (`fileNameFromBody`, shared with `toTimelineBlocks`) — so four
 * `create_file` calls settle one at a time instead of all at the first section.
 * A file tool whose filename is not parseable yet matches by name (it can no
 * longer be in flight once a section with its name has arrived); tools without
 * a filename identity (grep, run, …) also match by name.
 */
export function dropSettledLiveTools(
  calls: readonly LiveToolCall[],
  content: string,
): LiveToolCall[] {
  const settled: Array<{ name: string; body: string }> = [];
  for (const segment of parseToolCalls(content)) {
    if (segment.type === "tool") {
      settled.push({ name: segment.name, body: segment.body });
    }
  }
  if (settled.length === 0) return calls.slice();

  return calls.filter((call) => {
    const liveFile = FILENAME_IDENTITY.has(call.name)
      ? filenameFromPartialArgs(call.args)
      : null;
    return !settled.some((segment) => {
      if (segment.name !== call.name) return false;
      if (!FILENAME_IDENTITY.has(call.name)) return true;
      return liveFile === null || fileNameFromBody(segment.body) === liveFile;
    });
  });
}
