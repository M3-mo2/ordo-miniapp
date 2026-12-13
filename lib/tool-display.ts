// lib/tool-display.ts — pure formatting helpers for a tool's structured
// `display` payload (docs/miniapp-api.md §5 "Structured tool results").
//
// `create_file`/`edit_file`/`read_file` results carry a `display` object that
// describes the rich card to render: a code block, a before/after diff, or a
// file's contents with a line range. This module turns that object into the
// strings the card shows (a verb, a caption, and — for an edit — the unified
// diff body), and derives a Shiki language id from a filename for the *live*
// card, which has no `display` yet.
//
// It is **pure** and **isomorphic** (no DOM, no `next/*`) so it can be unit
// tested directly and run while a reply is still streaming.

import type {
  ToolDisplay,
  ToolDisplayCreate,
  ToolDisplayEdit,
  ToolDisplayRead,
} from "@/lib/types";

/** Maps a display `action` to the past-tense verb shown on its card. */
const DISPLAY_VERB: Record<ToolDisplay["action"], string> = {
  create: "Created",
  edit: "Edited",
  read: "Read",
};

/** The past-tense verb for a display action (the action itself when unknown). */
export function toolDisplayVerb(action: ToolDisplay["action"]): string {
  return Object.hasOwn(DISPLAY_VERB, action) ? DISPLAY_VERB[action] : action;
}

/**
 * The number of lines in `text`: `0` for an empty string, and a trailing
 * newline adds no extra line (so `"a\n"` is one line, not two). Used for the
 * green `+N` counter on a file card, which counts the live line total as the
 * code streams as well as the settled total.
 */
export function countLines(text: string): number {
  if (text === "") return 0;
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body.split("\n").length;
}

/** Each line of `text` prefixed with `prefix` (a trailing newline is dropped). */
function prefixLines(text: string, prefix: string): string {
  if (text === "") return "";
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body
    .split("\n")
    .map((line) => prefix + line)
    .join("\n");
}

/**
 * The diff body for an `edit_file` display: the removed lines (each prefixed
 * `-`), then the added lines (each prefixed `+`). The `diff` Shiki grammar
 * colors them red/green. `old_string`/`new_string` are the validated before and
 * after text, so no context lines are invented.
 */
export function editDiffText(oldString: string, newString: string): string {
  const removed = prefixLines(oldString, "-");
  const added = prefixLines(newString, "+");
  if (removed === "") return added;
  if (added === "") return removed;
  return `${removed}\n${added}`;
}

/**
 * The caption under an edit card: the line where it starts, how many
 * replacements were made (`replace_all` marks "all"), and truncation.
 */
export function editMetaLabel(display: ToolDisplayEdit): string {
  const count = display.occurrences;
  const parts: string[] = [];
  if (display.start_line > 0) parts.push(`line ${display.start_line}`);
  parts.push(
    `${count} ${count === 1 ? "replacement" : "replacements"}${
      display.replace_all ? " (all)" : ""
    }`,
  );
  if (display.truncated) parts.push("truncated");
  return parts.join(" · ");
}

/** The caption under a create card: line + character counts, and truncation. */
export function createMetaLabel(display: ToolDisplayCreate): string {
  const parts = [
    `${display.lines} ${display.lines === 1 ? "line" : "lines"}`,
    `${display.chars} ${display.chars === 1 ? "char" : "chars"}`,
  ];
  if (display.truncated) parts.push("truncated");
  return parts.join(" · ");
}

/**
 * The caption under a read card: the shown line range and, when the file is
 * longer than the shown slice (or was capped), the total — e.g.
 * `Lines 1–100 of 240 · truncated`. A whole read of a one-line file is just
 * `Line 1`.
 */
export function readRangeLabel(display: ToolDisplayRead): string {
  const { start_line: start, end_line: end, total_lines: total, truncated } = display;
  const shown = end > start ? `Lines ${start}–${end}` : `Line ${start}`;
  // `total` is authoritative; `end` can be a partial when the slice was capped.
  const partial = truncated || (total > 0 && end < total);
  const label = partial ? `${shown} of ${total}` : shown;
  return truncated ? `${label} · truncated` : label;
}

/**
 * The short, human sentence for a failed file tool, keyed by the machine code
 * the server sent alongside its result. The raw tool text stays available in
 * the card's details disclosure — it is never led with, but never deleted.
 */
const FILE_ERROR_SENTENCE: Record<string, string> = {
  invalid_filename: "That filename isn't allowed. Use a plain file name.",
  not_found: "That file wasn't found.",
  too_large: "That file is too large to open.",
  permission_denied: "Permission was denied for that file.",
  unknown: "The file tool failed.",
};

/** The human sentence for a file-tool error code (`unknown` when unrecognized). */
export function fileErrorSentence(code: string): string {
  return Object.hasOwn(FILE_ERROR_SENTENCE, code)
    ? FILE_ERROR_SENTENCE[code]
    : FILE_ERROR_SENTENCE.unknown;
}

/**
 * A best-effort machine code read from a failed file tool's raw text, used only
 * when the wire did not carry an explicit `error` code (e.g. older history).
 * The UI still keeps the raw text in the details disclosure.
 */
export function fileErrorCodeFromBody(body: string): string {
  const text = body.toLowerCase();
  if (text.includes("invalid filename") || text.includes("invalid_filename")) {
    return "invalid_filename";
  }
  if (text.includes("permission denied") || text.includes("permission_denied")) {
    return "permission_denied";
  }
  if (text.includes("too large") || text.includes("too_large")) {
    return "too_large";
  }
  if (
    text.includes("not found") ||
    text.includes("not_found") ||
    text.includes("does not exist")
  ) {
    return "not_found";
  }
  return "unknown";
}

/** Whether a file tool's raw body reads as a failure (not a normal result). */
export function isFileErrorBody(body: string): boolean {
  return /^\s*(?:tool\s+)?error\b/i.test(body);
}

/** Maps a filename extension to a Shiki/Streamdown language id. */
const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  py: "python",
  pyi: "python",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  json: "json",
  jsonc: "jsonc",
  html: "html",
  htm: "html",
  css: "css",
  scss: "scss",
  sass: "sass",
  less: "less",
  md: "markdown",
  mdx: "mdx",
  txt: "text",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  rb: "ruby",
  php: "php",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  swift: "swift",
  sql: "sql",
  xml: "xml",
  vue: "vue",
  svelte: "svelte",
  lua: "lua",
  r: "r",
  dart: "dart",
  scala: "scala",
  pl: "perl",
  ex: "elixir",
  exs: "elixir",
  graphql: "graphql",
  gql: "graphql",
  diff: "diff",
  patch: "diff",
};

/** Filenames with no usable extension that name their own language. */
const LANGUAGE_BY_NAME: Record<string, string> = {
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  makefile: "makefile",
  gemfile: "ruby",
  rakefile: "ruby",
};

/**
 * A Shiki/Streamdown language id for a filename, or `"text"` when unknown
 * (docs §5 "Structured tool results": unknown extensions read as plain text).
 * Used by the *live* card, which streams code before any `display` arrives.
 */
export function languageFromFilename(filename: string | null): string {
  if (!filename) return "text";
  const name = filename.toLowerCase().split(/[\\/]/).pop() ?? "";
  if (Object.hasOwn(LANGUAGE_BY_NAME, name)) return LANGUAGE_BY_NAME[name];
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "text";
  const extension = name.slice(dot + 1);
  return Object.hasOwn(LANGUAGE_BY_EXTENSION, extension)
    ? LANGUAGE_BY_EXTENSION[extension]
    : "text";
}

/**
 * Wraps `content` in a fenced code block whose fence is longer than any run of
 * backticks in the content, so a file that itself contains ``` fences renders
 * verbatim (the fence can never be closed early). Language defaults to `text`.
 */
export function toCodeFence(content: string, language: string): string {
  let longest = 0;
  for (const match of content.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  const fence = "`".repeat(Math.max(3, longest + 1));
  const lang = language === "" ? "text" : language;
  return `${fence}${lang}\n${content}\n${fence}`;
}
