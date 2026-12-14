// Clamp nesting before a reply reaches the Markdown parser.
//
// `marked`'s blockquote tokenizer recurses once per `>` level. A model reply
// with 1 000 levels (about 4 KB of "> ") therefore throws
// `RangeError: Maximum call stack size exceeded`, and because the same reply is
// stored, it crashes the tab again on every reload. 12 levels is far more than
// real prose uses; surplus markers are flattened — the text after them is kept,
// and a visible marker names the omitted depth.
//
// Emphasis delimiter runs are capped for the same reason: the parser also
// recurses per emphasis level, and a run of thousands of `*` is never real
// formatting. Content is never dropped, only surplus delimiters.
//
// The clamp is a *block-structure* clamp. Fenced code blocks, inline code spans
// and link destinations are copied byte-for-byte: a model's code sample may
// legitimately contain `> ` or `****`, and rewriting it corrupts something the
// user may copy. A line whose blockquote depth is within the limit is returned
// unchanged, which keeps list continuation indentation (and therefore the
// list+quote structure) intact.

export const MAX_MARKDOWN_NESTING = 12;
const MAX_EMPHASIS_RUN = 3;

/** Marks the flattened tail when a blockquote is deeper than the parser limit. */
export const FLATTENED_QUOTE_MARKER = "… ";

/** A fence opener: up to three spaces, then at least three backticks/tildes. */
const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})/;

/** A fence closer: only whitespace around a run of the same character. */
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;

type Fence = { readonly char: string; readonly length: number };

/** Consumes a blockquote prefix and returns the surviving line plus its depth. */
function clampBlockquoteLine(line: string): { line: string; depth: number } {
  let index = 0;
  let depth = 0;
  // The index just after each marker's optional trailing space.
  const ends: number[] = [];

  // A blockquote marker is optional indentation, `>`, then one optional space.
  // Consume every marker so a surplus level cannot reach the parser.
  for (;;) {
    let cursor = index;
    while (line[cursor] === " " || line[cursor] === "\t") cursor += 1;
    if (line[cursor] !== ">") break;
    depth += 1;
    index = cursor + 1;
    if (line[index] === " ") index += 1;
    ends.push(index);
  }

  // Within the parser's limit the line is already safe; returning it verbatim
  // preserves indentation (a two-space list continuation) and marker spacing.
  if (depth <= MAX_MARKDOWN_NESTING) return { line, depth };

  const prefix = line.slice(0, ends[MAX_MARKDOWN_NESTING - 1]);
  const rest = line.slice(index);
  return {
    line: `${prefix}${FLATTENED_QUOTE_MARKER}${rest}`,
    depth,
  };
}

/**
 * Caps `*{4,}`/`_{4,}` runs, but never inside a fenced block (handled by the
 * caller), an inline code span, or a link destination.
 */
function clampEmphasisLine(line: string): string {
  let out = "";
  let index = 0;

  while (index < line.length) {
    const char = line[index];

    // Inline code: a run of N backticks opens and the same run closes. Copy
    // the whole span untouched; an unmatched opener is ordinary text.
    if (char === "`") {
      let end = index + 1;
      while (line[end] === "`") end += 1;
      const ticks = line.slice(index, end);
      const close = line.indexOf(ticks, end);
      if (close === -1) {
        out += line.slice(index);
        break;
      }
      out += line.slice(index, close + ticks.length);
      index = close + ticks.length;
      continue;
    }

    // A link/image: `[text](destination)`. Keep the full construct as written,
    // so a destination's underscores/stars can never be rewritten.
    if (char === "[") {
      const closeBracket = line.indexOf("]", index + 1);
      if (closeBracket !== -1 && line[closeBracket + 1] === "(") {
        let depth = 1;
        let cursor = closeBracket + 2;
        while (cursor < line.length && depth > 0) {
          if (line[cursor] === "\\") {
            cursor += 2;
            continue;
          }
          if (line[cursor] === "(") depth += 1;
          else if (line[cursor] === ")") depth -= 1;
          cursor += 1;
        }
        if (depth === 0) {
          out += line.slice(index, cursor);
          index = cursor;
          continue;
        }
      }
    }

    // Autolinks (`<https://…>`) are destinations too; copy them verbatim.
    if (char === "<") {
      const close = line.indexOf(">", index + 1);
      if (close !== -1) {
        out += line.slice(index, close + 1);
        index = close + 1;
        continue;
      }
    }

    if (char === "*" || char === "_") {
      let end = index + 1;
      while (line[end] === char) end += 1;
      out += char.repeat(Math.min(end - index, MAX_EMPHASIS_RUN));
      index = end;
      continue;
    }

    out += char;
    index += 1;
  }

  return out;
}

/**
 * Returns Markdown whose nesting depth cannot exceed the documented bounds.
 * Safe for any string; never throws and never removes the visible text.
 */
export function clampMarkdownNesting(source: string): string {
  let fence: Fence | null = null;

  return source
    .split("\n")
    .map((line) => {
      if (fence !== null) {
        const close = FENCE_CLOSE.exec(line);
        if (
          close !== null &&
          close[1][0] === fence.char &&
          close[1].length >= fence.length
        ) {
          fence = null;
        }
        // A fenced line is code: byte-for-byte, including `> ` and `****`.
        return line;
      }

      const open = FENCE_OPEN.exec(line);
      if (open !== null) {
        fence = { char: open[2][0], length: open[2].length };
        return line;
      }

      return clampEmphasisLine(clampBlockquoteLine(line).line);
    })
    .join("\n");
}
