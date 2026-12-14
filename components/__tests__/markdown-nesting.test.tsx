import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MessageResponse,
  preloadMarkdownRenderer,
} from "@/components/ai-elements/message";
import {
  clampMarkdownNesting,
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
});
