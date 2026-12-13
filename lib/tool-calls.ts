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
  | {
      type: "tool";
      name: string;
      body: string;
      /**
       * True once this section's `<!-- /tool -->` terminator has arrived. A
       * section opened by its heading but not yet closed is `false` while the
       * reply streams; the renderer holds it back then so it does not briefly
       * duplicate the still-live tool card (docs §5). History is always `true`.
       */
      terminated: boolean;
    };

/** A settled tool result from a `tool_result` frame (docs §5). */
export type SettledToolResult = {
  name: string;
  display?: import("@/lib/types").ToolDisplay;
  /** A failed file tool's machine code, when the wire carried one. */
  error?: string;
};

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

  const flushTool = (terminated: boolean) => {
    if (!tool) return;
    segments.push({
      type: "tool",
      name: tool.name,
      body: tool.bodyLines.join("\n").trim(),
      terminated,
    });
    tool = null;
  };

  // A marker closes whichever section is open; each chunk is then parsed as
  // Markdown until its next heading, so post-tool prose is never absorbed. A
  // heading that opens a fresh section also closes the previous one — that
  // previous section's body had no terminator in this shape, so it is treated as
  // terminated (a later heading is itself the boundary).
  const chunks = normalized.split(TOOL_SECTION_END);
  for (let i = 0; i < chunks.length; i++) {
    for (const line of chunks[i].split("\n")) {
      const match = TOOL_HEADING.exec(line);
      if (match) {
        // A new heading closes whichever region is open, then starts a tool.
        flushMarkdown();
        flushTool(true);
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
    if (i < chunks.length - 1) flushTool(true);
  }

  flushMarkdown();
  // The final section has no terminator after it — it is only "settled" if the
  // reply actually ended with the marker (i.e. the last chunk was empty, itself
  // preceded by a marker). Otherwise it is still streaming.
  flushTool(normalized.endsWith(TOOL_SECTION_END));
  return segments;
}

/**
 * Maps the turn's `tool_result` frames onto the finalized reply's `## Tool:`
 * sections, in order, producing the assistant message's `tools[]` array
 * (docs §4 "Structured tool results").
 *
 * The wire `tool_result` index `i` restarts at 0 every round, so several rounds
 * can carry the same index; the reply's sections, by contrast, are a single
 * in-order list. This walks the sections and, for each, takes the next unused
 * `tool_result` of the same name, so a multi-round reply where each round called
 * `create_file` maps each section to its own frame. A section with no matching
 * frame yields `{ name }` only, which the renderer treats as "keep the generic
 * card" (docs §4/§5). Sections without a rich `display` are still returned, so
 * `tools[k]` stays positionally aligned with the k-th section.
 */
export function alignToolResults(
  content: string,
  results: readonly SettledToolResult[],
): SettledToolResult[] {
  const sections = parseToolCalls(content).filter(
    (segment): segment is Extract<MessageSegment, { type: "tool" }> =>
      segment.type === "tool",
  );
  if (sections.length === 0) return [];

  const used = new Array<boolean>(results.length).fill(false);
  return sections.map((section) => {
    const at = results.findIndex(
      (result, index) => !used[index] && result.name === section.name,
    );
    if (at === -1) return { name: section.name };
    used[at] = true;
    return results[at];
  });
}
