// lib/tool-calls.ts — the pure assistant-reply tool-section splitter.
//
// When Ordo runs a tool, the tool result is echoed back inside the assistant
// `content` as a Markdown section headed by an ATX heading whose text begins
// with `Tool:`:
//
//   ## Tool: create_file
//
//   Created 'config.py' (698 characters), saved it in this conversation's
//   workspace and delivered it to the user.
//
// This module turns that embedded Markdown into an ordered list of segments so
// the UI can render the tool sections as real cards instead of raw headings.
// It is **pure** and **isomorphic** (no `next/*`, no DOM) so it can be unit
// tested directly and can run while the reply is still streaming.
//
// The split is a presentational transform only: the SSE contract and the
// `StreamEvent` union are untouched.

/** One slice of an assistant reply: either Markdown or a tool section. */
export type MessageSegment =
  | { type: "markdown"; text: string }
  | { type: "tool"; name: string; body: string };

/** One file pulled out of a `read_file` tool body. */
export type ReadFileEntry = { fileName: string | null; content: string };

/**
 * An assistant reply after read-file grouping: Markdown, a single tool section,
 * or a run of consecutive `read_file` results collapsed into one chip group.
 */
export type AssistantBlock =
  | { type: "markdown"; text: string }
  | { type: "tool"; name: string; body: string }
  | { type: "read"; files: ReadFileEntry[] };

/**
 * An ATX heading of any level (1–6 `#`) whose text starts with `Tool:`.
 * Captures the tool name; whitespace around the hashes, the label, and the
 * name is tolerated. Evaluated per line, so the `m` flag only pins `^`/`$`.
 */
const TOOL_HEADING = /^\s*#{1,6}\s*Tool:\s*(.+?)\s*$/m;

/**
 * Finds a `Tool:` heading glued to the end of a non-empty line — i.e. one that
 * is NOT already at a line start. Ordo emits tool sections on their own line
 * (`\n\n## Tool: …`), but if a heading ever arrives directly after the model's
 * inline pre-tool prose (`"…prose. ## Tool: x"`), the line-anchored
 * `TOOL_HEADING` would miss it and the card would silently never render. We
 * insert a line break before such a heading so both Ordo shapes parse the same.
 */
const GLUED_TOOL_HEADING = /([^\n#])([ \t]*#{1,6}[ \t]*Tool:)/g;

/**
 * The explicit end-of-section marker Ordo appends to every `## Tool:` section.
 * A tool result is arbitrary Markdown, so without a terminator the splitter
 * cannot tell where the tool's result ends and the model's *next* prose begins
 * — it would swallow that prose into the card. Ordo emits this exact token on
 * the wire, in `done.reply`, and in history folding, so all three shapes agree.
 * It is an HTML comment, so it is invisible wherever Markdown is rendered and a
 * client that does not strip it still never shows a stray artifact.
 */
export const TOOL_SECTION_END = "<!-- /tool -->";

/**
 * Splits an assistant reply into Markdown and tool segments.
 *
 * - Text before the first `Tool:` heading is Markdown; the lines between a
 *   tool heading and the next heading (or the section-end marker) are that
 *   tool's body.
 * - A `TOOL_SECTION_END` marker closes the open tool section; text after it is
 *   Markdown again (and a later heading may open another section).
 * - With no tool heading the whole reply is returned verbatim as one Markdown
 *   segment (never trimmed); empty input yields `[]`.
 * - A tool body is trimmed and may be empty. A reply with no terminator (an
 *   older Ordo) keeps the original behavior: trailing text belongs to the
 *   preceding tool.
 * - Robust mid-stream: an incomplete trailing heading is just Markdown/body and
 *   never throws.
 */
export function parseToolCalls(content: string): MessageSegment[] {
  if (content === "") return [];
  // Normalize a heading glued to inline text (`"prose. ## Tool: x"`) into its
  // own line so the line-anchored per-line split below handles both the Ordo
  // (own-line) and the defensive (mid-line) shapes identically.
  const normalized = content.replace(GLUED_TOOL_HEADING, "$1\n$2");
  // Fast path: no tool heading at all — preserve the reply exactly.
  if (!TOOL_HEADING.test(normalized)) {
    return [{ type: "markdown", text: content }];
  }

  const segments: MessageSegment[] = [];
  let markdownLines: string[] = [];
  let tool: { name: string; bodyLines: string[] } | null = null;

  const flushMarkdown = () => {
    if (markdownLines.length === 0) return;
    const text = markdownLines.join("\n").trim();
    if (text !== "") segments.push({ type: "markdown", text });
    markdownLines = [];
  };

  const flushTool = () => {
    if (!tool) return;
    segments.push({
      type: "tool",
      name: tool.name,
      body: tool.bodyLines.join("\n").trim(),
    });
    tool = null;
  };

  // A marker closes whichever section is open; each chunk is then parsed as
  // Markdown until its next heading, so post-tool prose is never absorbed.
  const chunks = normalized.split(TOOL_SECTION_END);
  for (let i = 0; i < chunks.length; i++) {
    for (const line of chunks[i].split("\n")) {
      const match = TOOL_HEADING.exec(line);
      if (match) {
        // A new heading closes whichever region is open, then starts a tool.
        flushMarkdown();
        flushTool();
        tool = { name: match[1].trim(), bodyLines: [] };
      } else if (tool) {
        // Everything up to the next heading is this tool's body.
        tool.bodyLines.push(line);
      } else {
        markdownLines.push(line);
      }
    }
    // The chunk ended on a section-end marker: close the open tool so the next
    // chunk's text resets to Markdown rather than extending the body.
    if (i < chunks.length - 1) flushTool();
  }

  flushMarkdown();
  flushTool();
  return segments;
}

/**
 * The filename embedded in a `read_file` result. Ordo's `read_file` tool
 * prefixes its output with `Contents of '<filename>' (N lines)`, and an empty
 * file yields `'<filename>' is empty.`. Both are matched non-greedily so a name
 * containing an apostrophe still resolves to its final `' …` group. `null` when
 * the body carries no recognizable header (an old server, an error string), so
 * the caller falls back to its own label.
 */
export function readFileName(body: string): string | null {
  const text = body.trimStart();
  const contents = /^Contents of '(.+)'/.exec(text);
  if (contents) return contents[1];
  const empty = /^'(.+)' is empty\./.exec(text);
  return empty ? empty[1] : null;
}

/**
 * Turns one `read_file` tool body into its entry: the filename plus the result
 * text with Ordo's `Contents of …` header line removed (the chip and the
 * expanded panel already name the file, so echoing the header is redundant).
 * An unrecognized body is kept verbatim.
 */
function toReadEntry(body: string): ReadFileEntry {
  const fileName = readFileName(body);
  const text = body.trimStart();
  if (/^Contents of '/.test(text)) {
    const firstNewline = text.indexOf("\n");
    const rest = firstNewline === -1 ? "" : text.slice(firstNewline + 1);
    return { fileName, content: rest.trim() };
  }
  return { fileName, content: body.trim() };
}

/**
 * Collapses `parseToolCalls` output into render blocks, merging *consecutive*
 * `read_file` sections into a single `read` block so N back-to-back reads show
 * as one tidy row of chips instead of N stacked cards. Any non-read segment (a
 * Markdown slice or a different tool) ends the current run, preserving order.
 *
 * Pure and isomorphic, like `parseToolCalls`.
 */
export function groupReadCalls(segments: MessageSegment[]): AssistantBlock[] {
  const blocks: AssistantBlock[] = [];
  let reads: ReadFileEntry[] | null = null;

  const flushReads = () => {
    if (reads) {
      blocks.push({ type: "read", files: reads });
      reads = null;
    }
  };

  for (const segment of segments) {
    if (segment.type === "tool" && segment.name.trim() === "read_file") {
      if (!reads) reads = [];
      reads.push(toReadEntry(segment.body));
      continue;
    }
    flushReads();
    blocks.push(segment);
  }
  flushReads();
  return blocks;
}
