import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MessageResponse,
  preloadMarkdownRenderer,
} from "@/components/ai-elements/message";

// A reply with a fence must still be syntax-highlighted. The Markdown renderer
// is lazy and Shiki is lazier still (loaded only when a fence appears), so this
// waits for both: the `<pre>` proves Streamdown rendered, the token span with a
// `--sdm-c` color proves the highlighter actually resolved and ran.

afterEach(() => cleanup());

beforeAll(async () => {
  await preloadMarkdownRenderer();
});

describe("lazy code highlighting", () => {
  it("highlights a fenced code block after the highlighter resolves", async () => {
    const { container } = render(
      <MessageResponse>
        {"Here is the file:\n\n```ts\nconst answer: number = 42;\n```\n"}
      </MessageResponse>,
    );

    await waitFor(
      () => expect(container.querySelector("pre code")).not.toBeNull(),
      { timeout: 20_000 },
    );

    await waitFor(
      () =>
        expect(
          container.querySelector('pre code span[style*="--sdm-c"]'),
        ).not.toBeNull(),
      { timeout: 20_000 },
    );
  });
});
