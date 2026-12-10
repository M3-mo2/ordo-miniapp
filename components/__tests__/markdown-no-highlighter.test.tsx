import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  MessageResponse,
  preloadMarkdownRenderer,
} from "@/components/ai-elements/message";

// The highlighter is a separate dynamic chunk. A plain reply must load the
// Markdown renderer (so formatting works) but never that chunk. The mock
// factory is the import itself: if it runs, Shiki was pulled in.

const { highlighterImported } = vi.hoisted(() => ({
  highlighterImported: vi.fn(),
}));

vi.mock("@streamdown/code", () => {
  highlighterImported();
  return {
    code: {
      name: "shiki",
      type: "code-highlighter",
      supportsLanguage: () => true,
      getSupportedLanguages: () => [],
      getThemes: () => ["github-light", "github-dark"],
      highlight: () => null,
    },
  };
});

afterEach(() => cleanup());

beforeAll(async () => {
  await preloadMarkdownRenderer();
});

describe("no code, no highlighter", () => {
  it("does not import the highlighter for a message without a fence", async () => {
    const { container } = render(
      <MessageResponse>
        {"A plain **answer** with a [link](https://example.test)."}
      </MessageResponse>,
    );

    // Prove the Markdown renderer itself has loaded and run…
    await waitFor(() =>
      expect(container.querySelector('[data-streamdown="strong"]')).not.toBeNull(),
    );

    // …while the highlighter chunk was never requested.
    expect(highlighterImported).not.toHaveBeenCalled();
  });
});
