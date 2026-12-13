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
  /**
   * The decoded `create_file` content as it is written. Kept as `code` for the
   * existing card API; it is the same string as `content`.
   */
  code: string;
  /**
   * The decoded `create_file` content as it is written (`f="content"`).
   * Accumulated separately from the edit fields so an edit can never blend its
   * before/after text into one blob.
   */
  content?: string;
  /** The decoded `edit_file` before-text as it is written (`f="old_string"`). */
  oldString?: string;
  /** The decoded `edit_file` after-text as it is written (`f="new_string"`). */
  newString?: string;
  /**
   * True when this card's name is authoritative from a non-`tool_call` source
   * (a `tool_delta` or a `status` seed). `tool_call` name fragments are then
   * ignored — the seed already carries the full name — so a name can never be
   * doubled and the streamed code is never dropped.
   */
  seeded: boolean;
};

/** The settled card action a file tool renders as (docs §5). */
export type LiveToolAction = "create" | "edit" | "read";

/** A tool call's derived, renderable shape. */
export type LiveTool = {
  index: number;
  name: string;
  /** The filename parsed from the partial args, or `null` while unknown. */
  filename: string | null;
  /** The decoded code written so far, or `""` when there is none. */
  code: string;
  /**
   * The decoded `edit_file` before/after text streamed so far. Present only for
   * an edit; a create keeps its whole body in `code` (the `content` field).
   */
  oldString?: string;
  newString?: string;
  /**
   * Whether this call should render as a file card. `true` for a known file
   * tool, and also for an **unnamed** call whose streamed args already carry a
   * `filename` key — the model streams a file tool's arguments with `filename`
   * first, and the function name can arrive late (or as `""` on the earliest
   * fragments). Without this the card did not appear until the name resolved,
   * so the UI sat on a generic row for seconds and the file card only flashed
   * in at the end of the call. Optional so hand-built fixtures keep working;
   * when absent the caller falls back to the name alone.
   */
  isFile?: boolean;
  /**
   * The card action, when known. `create`/`edit` stream decoded code
   * (`tool_delta`); `read` has no live body (a read emits no `tool_delta`) and
   * settles as a contents card. `undefined` for an unnamed placeholder call.
   */
  action?: LiveToolAction;
};

/** The `"filename"` key and the opening quote of its string value. */
const FILENAME_KEY = /"filename"\s*:\s*"/;

/** The bare `"filename"` key (value may still be mid-write). */
const FILENAME_KEY_PRESENT = /"filename"\s*:/;

/**
 * The file tools that render as a `ToolFileCard`, mapped to their card action.
 * This is the SINGLE classifier shared by the live and settled phases: it is
 * exactly the set of tools that carry a structured `display` (docs §5
 * "Structured tool results" — `create_file`/`edit_file`/`read_file`), so a read
 * is a card for its whole life instead of a generic "Reading" row that flips to
 * a card once settled. A tool NOT in this map (`write_file`, `grep`,
 * `web_search`, `list_files`, …) never carries a `display`, so it is a generic
 * row/step in both phases.
 */
const FILE_TOOL_ACTION: Record<string, LiveToolAction> = {
  create_file: "create",
  edit_file: "edit",
  read_file: "read",
};

/** True for a tool name that renders as a file card (docs §5 display-capable). */
export function isFileTool(name: string): boolean {
  return Object.hasOwn(FILE_TOOL_ACTION, name);
}

/** The card action for a tool name, or `undefined` for a non-file tool. */
export function fileToolAction(name: string): LiveToolAction | undefined {
  return Object.hasOwn(FILE_TOOL_ACTION, name) ? FILE_TOOL_ACTION[name] : undefined;
}

/**
 * Whether a live call should render as a file card. A known file tool always
 * does; an **unnamed** call does once its args carry a `filename` key, so the
 * placeholder card appears at the first argument fragment and fills in as the
 * name and filename resolve — never waiting for the whole call to finish.
 *
 * Now that the file-tool set matches the display-capable set (above), this
 * placeholder heuristic no longer misclassifies a `read_file` (a read is a card
 * anyway); it only risks a transient card for a non-file tool whose args begin
 * with a `filename` key, which flips to a row the moment the name resolves —
 * the same behavior a name-late `create_file` relies on, so it is kept.
 */
export function isFileCall(name: string, args: string): boolean {
  return isFileTool(name) || (name === "" && FILENAME_KEY_PRESENT.test(args));
}

/**
 * Whether a derived `LiveTool` renders as a file card. Uses its precomputed
 * `isFile` (always set by `toLiveTools`), falling back to the name alone for
 * hand-built fixtures that omit it.
 */
export function isFileToolCall(tool: LiveTool): boolean {
  return tool.isFile ?? isFileTool(tool.name);
}

/**
 * The card action for a derived `LiveTool`, using its precomputed `action`
 * (always set by `toLiveTools`) and falling back to its name for hand-built
 * fixtures that omit it.
 */
export function liveToolAction(tool: LiveTool): LiveToolAction | undefined {
  return tool.action ?? fileToolAction(tool.name);
}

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
 * (never mutating the input). Fragments are matched to a call by `index`; `args`
 * is concatenated onto that call's running value (docs §5), and `name` — which
 * the server sends as the **accumulated** function name, i.e. the full name so
 * far on every frame, possibly `""` on the earliest ones (docs §5) — replaces
 * the stored name with its latest non-empty value. It is never concatenated:
 * appending the full name on every fragment repeated it into
 * `create_filecreate_file…` and broke the settled-section match.
 */
export function applyToolCall(
  calls: readonly LiveToolCall[],
  index: number,
  name: string,
  args: string,
): LiveToolCall[] {
  const at = calls.findIndex((call) => call.index === index);
  if (at === -1) {
    return [
      ...calls,
      {
        index,
        name,
        args,
        code: "",
        content: "",
        oldString: "",
        newString: "",
        seeded: false,
      },
    ];
  }
  const existing = calls[at];
  const next = calls.slice();
  next[at] = {
    ...existing,
    // A frame whose name is empty (`""`, the earliest fragments) leaves the
    // stored name alone; any non-empty frame is the authoritative full name.
    name: name === "" ? existing.name : name,
    args: existing.args + args,
  };
  return next;
}

/**
 * Applies one `tool_delta` fragment to the running list, returning a new list
 * (never mutating the input). docs §5 "Live tool calls": `f` names the argument
 * being streamed and `t` is its already-decoded text, so the fragment lands in
 * the matching field (never JSON-parsed):
 *
 *   - `"content"` (create_file) → `content` (also mirrored into `code`);
 *   - `"old_string"` (edit_file) → `oldString`;
 *   - `"new_string"` (edit_file) → `newString`.
 *
 * Keeping the two edit fields apart is what lets the card render an honest diff
 * while the tool writes; concatenating them into one blob showed the user a file
 * that never existed. The legacy four-argument call (no `f`) is treated as
 * `"content"`, so existing callers and hand-built fixtures keep working.
 *
 * A fragment whose `index` has no card yet (e.g. a `tool_delta` that arrives
 * before its `tool_call`) still creates one, so the text is never dropped; such
 * a card is marked `seeded` (its name is authoritative) so a later `tool_call`
 * name never doubles it.
 *
 * The earliest `tool_delta` for a `create_file` arrives before the `tool_call`
 * that carries the name, so the card is created with the name `tool_delta`
 * carries (`"create_file"`/`"edit_file"` — never empty for a real frame), keeping
 * the correct icon and verb while the name is still unknown.
 */
export function applyToolDelta(
  calls: readonly LiveToolCall[],
  index: number,
  name: string,
  fieldOrText: string,
  maybeText?: string,
): LiveToolCall[] {
  // Five arguments is the wire shape (`f`, then `t`); four is the legacy
  // text-only shape, which always meant create_file content. Accept the reverse
  // five-argument order too (text, then field) when the argument names make the
  // field unambiguous, so either caller spelling lands in the right place.
  const KNOWN_FIELDS = new Set(["content", "old_string", "new_string"]);
  let field: string;
  let text: string;
  if (maybeText === undefined) {
    field = "content";
    text = fieldOrText;
  } else if (KNOWN_FIELDS.has(fieldOrText)) {
    field = fieldOrText;
    text = maybeText;
  } else if (KNOWN_FIELDS.has(maybeText)) {
    field = maybeText;
    text = fieldOrText;
  } else {
    field = fieldOrText;
    text = maybeText;
  }

  const at = calls.findIndex((call) => call.index === index);
  if (at === -1) {
    const base: LiveToolCall = {
      index,
      name,
      args: "",
      code: "",
      content: "",
      oldString: "",
      newString: "",
      seeded: name !== "",
    };
    if (field === "old_string") base.oldString = text;
    else if (field === "new_string") base.newString = text;
    else {
      base.content = text;
      base.code = text;
    }
    return [...calls, base];
  }
  const next = calls.slice();
  const existing = calls[at];
  const content = existing.content ?? existing.code;
  const oldString = existing.oldString ?? "";
  const newString = existing.newString ?? "";

  let nextContent = content;
  let nextOld = oldString;
  let nextNew = newString;
  if (field === "old_string") nextOld += text;
  else if (field === "new_string") nextNew += text;
  else nextContent += text;

  // The card's own name is kept whenever it has one; a `tool_delta` never
  // overwrites it with an empty or partial name. The decoded text always lands.
  next[at] = {
    ...existing,
    name: existing.name || name,
    code: nextContent,
    content: nextContent,
    oldString: nextOld,
    newString: nextNew,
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

/** Derives the renderable tool list (name, best-effort filename, live code). */
export function toLiveTools(calls: readonly LiveToolCall[]): LiveTool[] {
  return calls.map((call) => {
    const tool: LiveTool = {
      index: call.index,
      name: call.name,
      filename: filenameFromPartialArgs(call.args),
      code: call.code,
      isFile: isFileCall(call.name, call.args),
      action: fileToolAction(call.name),
    };
    // Only an edit carries before/after text; a create keeps its body in `code`.
    const oldString = call.oldString ?? "";
    const newString = call.newString ?? "";
    if (oldString !== "" || newString !== "") {
      tool.oldString = oldString;
      tool.newString = newString;
    }
    return tool;
  });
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
 * The identity a live call shares with its settled `## Tool:` section: the tool
 * name plus its filename for file tools, or just the name otherwise. A file
 * tool whose filename is not parseable yet falls back to its name.
 */
export function liveToolIdentity(name: string, args: string): string {
  if (!FILENAME_IDENTITY.has(name)) return name;
  const filename = filenameFromPartialArgs(args);
  return filename === null ? name : `${name}\u0000${filename}`;
}

/** The settled-section counterpart of `liveToolIdentity`. */
export function settledToolIdentity(name: string, body: string): string {
  if (!FILENAME_IDENTITY.has(name)) return name;
  const filename = fileNameFromBody(body);
  return filename === null ? name : `${name}\u0000${filename}`;
}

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
