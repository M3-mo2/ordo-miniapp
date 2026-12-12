// app/globals.css carries the rule that keeps the streaming code window inside
// its card. jsdom has no stylesheet cascade, so the guard reads the rule text —
// which is exactly what a regression here would change.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync("app/globals.css", "utf8");

/** The declaration block for a selector, or "" if the selector is absent. */
function block(selector: string): string {
  const at = css.indexOf(selector);
  if (at === -1) return "";
  const open = css.indexOf("{", at);
  const close = css.indexOf("}", open);
  return open === -1 || close === -1 ? "" : css.slice(open + 1, close);
}

describe("the streaming code window", () => {
  const rule = block("[data-tool-code] [data-tool-code-live]");

  it("wraps a long line instead of running off to the right", () => {
    // A streamed line can be one long token (a minified string, a base64 blob).
    // With `white-space: pre` it dragged the card to the right edge of the
    // screen; the window must wrap and come down instead.
    expect(rule).toMatch(/white-space:\s*pre-wrap/);
    expect(rule).not.toMatch(/white-space:\s*pre(?!-wrap)/);
    expect(rule).toMatch(/overflow-wrap:\s*anywhere/);
  });

  it("cannot be widened past the card by its own content", () => {
    expect(rule).toMatch(/max-width:\s*100%/);
  });
});
