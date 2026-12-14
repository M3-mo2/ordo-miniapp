import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ChatThread } from "@/components/chat-thread";
import { preloadMarkdownRenderer } from "@/components/ai-elements/message";

// D4: a 204-character unbroken token used to run to x=1433 in a 288px
// paragraph and was clipped by `<main>`. Prose and inline code wrap anywhere;
// fenced code keeps its own horizontal scroll instead of being cut off.

afterEach(() => cleanup());

beforeAll(async () => {
  await preloadMarkdownRenderer();
});

const TOKEN =
  "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".repeat(3);

describe("long unbroken text", () => {
  it("wraps prose and inline code inside the message column", async () => {
    const view = render(
      <ChatThread
        messages={[
          { role: "assistant", content: `${TOKEN}\n\nUse \`${TOKEN}\` here.` },
        ]}
        streaming={false}
      />,
    );

    const prose = await view.findByTestId("message-prose");
    expect(prose.className).toContain("break-words");
    expect(prose.className).toContain("[overflow-wrap:anywhere]");
    expect(prose.className).toContain("[word-break:break-word]");
    expect(
      view.container.querySelector('[data-streamdown="inline-code"]'),
    ).not.toBeNull();

    const css = readFileSync(join(process.cwd(), "app/globals.css"), "utf8");
    const inlineRule =
      /\[data-streamdown="inline-code"\]\s*\{([\s\S]*?)\}/.exec(css)?.[1] ?? "";
    expect(inlineRule).toContain("overflow-wrap: anywhere");
    expect(inlineRule).toContain("word-break: break-word");

    const codeRule =
      /\[data-streamdown="code-block-body"\]\s*\{([\s\S]*?)\}/.exec(css)?.[1] ??
      "";
    expect(codeRule).toContain("overflow-x: auto");
  });

  it("leaves a fenced long line scrollable in its own block", async () => {
    const view = render(
      <ChatThread
        messages={[
          { role: "assistant", content: "```\n" + TOKEN + "\n```" },
        ]}
        streaming={false}
      />,
    );

    await waitFor(() =>
      expect(view.container.querySelector("pre")).not.toBeNull(),
    );
    expect(view.container.querySelector("pre")?.textContent).toContain(TOKEN);
  });
});
