// Clamp nesting before a reply reaches the Markdown parser.
//
// `marked`'s blockquote tokenizer recurses once per `>` level. A model reply
// with 1 000 levels (about 4 KB of "> ") therefore throws
// `RangeError: Maximum call stack size exceeded`, and because the same reply is
// stored, it crashes the tab again on every reload. 12 levels is far more than
// real prose uses; surplus markers are flattened — the text after them is kept.
//
// Emphasis delimiter runs are capped for the same reason: the parser also
// recurses per emphasis level, and a run of thousands of `*` is never real
// formatting. Content is never dropped, only surplus delimiters.

export const MAX_MARKDOWN_NESTING = 12;
const MAX_EMPHASIS_RUN = 3;

/** Case-sensitive runs of `*` or `_`; `***bold italic***` (3) survives. */
const EMPHASIS_RUN = /(\*{4,}|_{4,})/g;

function clampBlockquoteLine(line: string): string {
  let index = 0;
  let depth = 0;

  // A blockquote marker is optional indentation, `>`, then one optional space.
  // Consume every marker so a surplus level cannot reach the parser.
  for (;;) {
    let cursor = index;
    while (line[cursor] === " " || line[cursor] === "\t") cursor += 1;
    if (line[cursor] !== ">") break;
    depth += 1;
    index = cursor + 1;
    if (line[index] === " ") index += 1;
  }

  if (depth === 0) return line;
  const kept = Math.min(depth, MAX_MARKDOWN_NESTING);
  return `${"> ".repeat(kept)}${line.slice(index)}`;
}

/**
 * Returns Markdown whose nesting depth cannot exceed the documented bounds.
 * Safe for any string; never throws and never removes the visible text.
 */
export function clampMarkdownNesting(source: string): string {
  return source
    .split("\n")
    .map((line) =>
      clampBlockquoteLine(line).replace(EMPHASIS_RUN, (run) =>
        run[0].repeat(MAX_EMPHASIS_RUN),
      ),
    )
    .join("\n");
}
