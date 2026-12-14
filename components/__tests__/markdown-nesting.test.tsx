import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MessageResponse,
  preloadMarkdownRenderer,
} from "@/components/ai-elements/message";
import {
  clampMarkdownNesting,
  FLATTENED_QUOTE_MARKER,
  MAX_MARKDOWN_NESTING,
} from "@/lib/markdown-nesting";

afterEach(() => cleanup());

beforeAll(async () => {
  await preloadMarkdownRenderer();
});

describe("nested markdown is clamped before the parser", () => {
  it("flattens 1 000 blockquote levels without dropping the text", () => {
    const source = `${"> ".repeat(1_000)}boom`;
    const clamped = clampMarkdownNesting(source);

    expect(clamped).toContain("boom");
    expect(clamped.match(/>/g)).toHaveLength(MAX_MARKDOWN_NESTING);
    expect(clamped.startsWith("> ".repeat(MAX_MARKDOWN_NESTING))).toBe(true);
  });

  it("renders a 1 000-level reply and keeps its text", async () => {
    const hostile = `${"> ".repeat(1_000)}boom survives`;
    const view = render(<MessageResponse>{hostile}</MessageResponse>);

    await waitFor(() =>
      expect(view.container.textContent).toContain("boom survives"),
    );
    // The real renderer ran (not the plain-text preload fallback).
    expect(view.container.querySelector("[data-markdown-fallback]")).toBeNull();
    expect(view.container.querySelector("blockquote")).not.toBeNull();
  });

  it("caps giant emphasis runs too", () => {
    const clamped = clampMarkdownNesting(`${"*".repeat(50)}text${"*".repeat(50)}`);
    expect(clamped).toContain("text");
    expect(clamped.match(/\*/g)?.length).toBe(6);
  });

  it("D2: leaves fenced code and inline code byte-identical", () => {
    const fenced = "```\n    > x\n****\n```";
    expect(clampMarkdownNesting(fenced)).toBe(fenced);

    const inline = "Use `****` and `    > x` exactly.";
    expect(clampMarkdownNesting(inline)).toBe(inline);

    const link = "[a_b_c****d](https://example.test/a_b_c****d)";
    expect(clampMarkdownNesting(link)).toBe(link);
  });

  it("D2: renders the fenced sample unchanged", async () => {
    const view = render(
      <MessageResponse>{'```\n    > x\n****\n```'}</MessageResponse>,
    );
    await waitFor(() => expect(view.container.querySelector("pre")).not.toBeNull());
    const rendered = view.container.querySelector("pre")?.textContent ?? "";
    // The indentation survived (no `> ` rewrite) and the four-star run did not
    // collapse to three.
    expect(rendered).toContain("    > x");
    expect(rendered).toContain("****");
  });

  it("D5: caps a 16-level quote, keeps every level's text and leaves room", async () => {
    const source = `${"> ".repeat(16)}level sixteen survives`;
    const clamped = clampMarkdownNesting(source);
    expect(clamped).toContain("level sixteen survives");
    expect(clamped).toContain(FLATTENED_QUOTE_MARKER);
    expect(clamped.match(/>/g)).toHaveLength(MAX_MARKDOWN_NESTING);

    const view = render(<MessageResponse>{source}</MessageResponse>);
    await waitFor(() =>
      expect(view.container.textContent).toContain("level sixteen survives"),
    );
    expect(
      view.container.querySelectorAll("blockquote").length,
    ).toBeLessThanOrEqual(MAX_MARKDOWN_NESTING);

    // The stylesheet caps each level's inset at 8px (2px rule + 6px padding).
    const css = readFileSync(join(process.cwd(), "app/globals.css"), "utf8");
    const rule = /\[data-streamdown="blockquote"\]\s*\{([\s\S]*?)\}/.exec(css)?.[1];
    expect(rule).toContain("border-left-width: 2px");
    expect(rule).toContain("padding-inline-start: 6px");
    const perLevel = 2 + 6;
    const viewport = 320;
    // Leave the conversation's horizontal padding out of the estimate: 12
    // levels still leave at least 160px of text column inside 320px.
    expect(viewport - MAX_MARKDOWN_NESTING * perLevel).toBeGreaterThanOrEqual(
      160,
    );
  });

  it("D6: keeps a quote inside its list item (one list, two items)", async () => {
    const source =
      "- item one\n  > quoted inside a list item\n- item two";
    // Depth 1 is within the limit: the line (including its continuation
    // indent) must be untouched.
    expect(clampMarkdownNesting(source)).toBe(source);

    const view = render(<MessageResponse>{source}</MessageResponse>);
    await waitFor(() =>
      expect(view.container.querySelectorAll("li")).toHaveLength(2),
    );
    const lists = view.container.querySelectorAll("ul");
    expect(lists).toHaveLength(1);
    const items = view.container.querySelectorAll("li");
    expect(items).toHaveLength(2);
    expect(items[0].querySelector("blockquote")).not.toBeNull();
  });
});
