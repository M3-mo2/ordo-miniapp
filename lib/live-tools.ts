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
 * (never mutating the input). Fragments are matched to a call by `index`; `name`
 * and `args` are concatenated onto that call's running values so a later
 * fragment that carries only a name (or only args) still accumulates correctly.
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
  next[at] = { index, name: calls[at].name + name, args: calls[at].args + args };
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
