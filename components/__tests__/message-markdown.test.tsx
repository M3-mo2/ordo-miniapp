import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MessageResponse,
  preloadMarkdownRenderer,
} from "@/components/ai-elements/message";

// The markdown security story rests on Streamdown's DEFAULTS (hast-util-sanitize
// for `src`/`href`, linkSafety on) plus our own `img` override. The override now
// does more than sanitise: a model-written image must never issue a network
// request on render. It renders a clearly labelled link instead, and the CSP's
// `img-src 'self'` blocks a remote <img> if a future renderer regresses.
//
// These tests pin the OUTCOME, not the library's internals: a reply that writes
// a javascript:/data: image or link must produce no <img>, no anchor with that
// href, and nothing that executes.

afterEach(() => cleanup());

beforeAll(async () => {
  await preloadMarkdownRenderer();
});

const GOOD = "https://cdn.example.test/a.png";
const GOOD_IMG = `![ok](${GOOD})`;
const BAD_IMG = "![x](javascript:alert(1))";
const DATA_IMG = "![x](data:image/svg+xml;base64,PHN2Zy8+)";
const BAD_LINK = "[click](javascript:alert(1))";
const GOOD_LINK = "https://example.test/docs";

/** Any attribute anywhere in the tree that carries a script-bearing scheme. */
function scriptBearingAttributes(container: HTMLElement): string[] {
  const hits: string[] = [];
  for (const el of Array.from(container.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      if (/^\s*(javascript|data|vbscript|blob)\s*:/i.test(attr.value)) {
        hits.push(`${el.tagName.toLowerCase()}[${attr.name}]=${attr.value.slice(0, 40)}`);
      }
    }
  }
  return hits;
}

async function renderPlaceholder(markdown: string) {
  const view = render(<MessageResponse>{markdown}</MessageResponse>);
  await waitFor(() =>
    expect(view.container.querySelector('[data-testid="markdown-image-placeholder"]')).not.toBeNull(),
  );
  return view;
}

describe("model images never auto-fetch", () => {
  it("renders a labelled link, not an <img src=https://…>", async () => {
    const { container } = await renderPlaceholder(GOOD_IMG);

    expect(container.querySelector("img")).toBeNull();
    const placeholder = container.querySelector(
      '[data-testid="markdown-image-placeholder"]',
    );
    expect(placeholder?.tagName).toBe("A");
    expect(placeholder?.getAttribute("href")).toBe(GOOD);
    expect(placeholder?.getAttribute("target")).toBe("_blank");
    expect(placeholder?.getAttribute("rel")).toContain("noopener");
    expect(placeholder?.getAttribute("rel")).toContain("noreferrer");
    expect(placeholder?.textContent).toContain("ok");
    expect(placeholder?.textContent).toMatch(/open image/i);
  });

  it("keeps the real URL on the clickable link only", async () => {
    const { container } = await renderPlaceholder(GOOD_IMG);
    const placeholder = container.querySelector(
      '[data-testid="markdown-image-placeholder"]',
    )!;

    // A request exists only as an href the reader can activate. Nothing in the
    // rendered tree has a src/srcset that a browser would fetch on its own.
    expect(placeholder.getAttribute("href")).toBe(GOOD);
    for (const el of Array.from(container.querySelectorAll("*"))) {
      expect(el.getAttribute("src")).toBeNull();
      expect(el.getAttribute("srcset")).toBeNull();
    }
  });

  it("drops a javascript: image while the safe link still renders", async () => {
    const { container } = await renderPlaceholder(`${GOOD_IMG}\n\n${BAD_IMG}`);

    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(scriptBearingAttributes(container)).toEqual([]);
    expect(
      container.querySelectorAll('[data-testid="markdown-image-placeholder"]'),
    ).toHaveLength(1);
  });

  it("drops a data: image while the safe link still renders", async () => {
    const { container } = await renderPlaceholder(`${GOOD_IMG}\n\n${DATA_IMG}`);

    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(scriptBearingAttributes(container)).toEqual([]);
    expect(
      container.querySelectorAll('[data-testid="markdown-image-placeholder"]'),
    ).toHaveLength(1);
  });
});

describe("markdown links", () => {
  it("never emits an anchor carrying a javascript: href", async () => {
    const { container } = render(<MessageResponse>{BAD_LINK}</MessageResponse>);

    await waitFor(() =>
      expect(container.textContent).toContain("click"),
    );
    expect(container.querySelectorAll('a[href^="javascript:"]')).toHaveLength(0);
    expect(scriptBearingAttributes(container)).toEqual([]);
  });
});

describe("link safety", () => {
  it("renders an https link as a confirm button, never a live anchor", async () => {
    const { container } = render(
      <MessageResponse>{`[ok](${GOOD_LINK})`}</MessageResponse>,
    );
    await waitFor(() =>
      expect(
        container.querySelector('button[data-streamdown="link"]'),
      ).not.toBeNull(),
    );

    const buttons = container.querySelectorAll('button[data-streamdown="link"]');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toContain("ok");
    expect(container.querySelector(`a[href="${GOOD_LINK}"]`)).toBeNull();
    expect(container.querySelectorAll("a")).toHaveLength(0);
  });
});

describe("the override cannot be dropped by a caller", () => {
  it("a caller-supplied img component is overridden, not merged", async () => {
    const Caller = () => <span>caller-img-renderer</span>;
    const { container } = render(
      <MessageResponse components={{ img: Caller }}>{GOOD_IMG}</MessageResponse>,
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="markdown-image-placeholder"]'),
      ).not.toBeNull(),
    );

    expect(container.textContent).not.toContain("caller-img-renderer");
    expect(container.querySelector("img")).toBeNull();
  });
});
